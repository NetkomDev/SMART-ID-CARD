import { PortalError, type PortalContext } from "./portal-session";
import {
  LS_LOCKED_KEY,
  clearStoredSnapshot,
  clearStoredVault,
  consumePendingLogoutVault,
  isSessionLocked,
  purgeAllParentClientStorage,
  readStoredVault,
  stashPendingLogoutVault,
  writeStoredVault,
} from "./parent-vault-store";

export type ParentAuthState = "authenticated" | "unauthenticated" | "offline";

const SS_ENROLL_TOKEN_KEY = "aksis.parent.enroll_token";
const QR_HEX_RE = /^[a-f0-9]{64}$/;

function readSessionEnrollToken(): string {
  try {
    if (typeof sessionStorage !== "undefined") {
      const val = sessionStorage.getItem(SS_ENROLL_TOKEN_KEY) ?? "";
      return QR_HEX_RE.test(val) ? val : "";
    }
  } catch {
    /* Ignore storage access restrictions */
  }
  return "";
}

function writeSessionEnrollToken(token: string): void {
  try {
    if (typeof sessionStorage !== "undefined" && QR_HEX_RE.test(token)) {
      sessionStorage.setItem(SS_ENROLL_TOKEN_KEY, token);
    }
  } catch {
    /* Ignore storage access restrictions */
  }
}

function clearSessionEnrollToken(): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(SS_ENROLL_TOKEN_KEY);
    }
  } catch {
    /* Ignore storage access restrictions */
  }
}

function resolveApiErrorMessage(errObj: unknown): string {
  const err = errObj as {
    message?: unknown;
    details?: {
      formErrors?: unknown;
      fieldErrors?: Record<string, unknown>;
    };
  } | null;

  const fieldErrors = err?.details?.fieldErrors;
  if (fieldErrors && typeof fieldErrors === "object") {
    const priorityKeys = [
      "token",
      "nisn",
      "date_of_birth",
      "full_name",
      "phone",
    ];
    const allKeys = [
      ...priorityKeys,
      ...Object.keys(fieldErrors).filter((k) => !priorityKeys.includes(k)),
    ];
    for (const key of allKeys) {
      const list = fieldErrors[key];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item === "string" && item.trim()) {
            return item.trim();
          }
        }
      }
    }
  }

  const formErrors = err?.details?.formErrors;
  if (Array.isArray(formErrors)) {
    for (const item of formErrors) {
      if (typeof item === "string" && item.trim()) {
        return item.trim();
      }
    }
  }

  const rawMsg = typeof err?.message === "string" ? err.message.trim() : "";
  if (
    rawMsg === "Invalid request body" ||
    rawMsg === "Invalid request query" ||
    rawMsg === "Invalid request params"
  ) {
    return "Data yang dimasukkan belum lengkap atau formatnya belum sesuai. Periksa kembali isian formulir.";
  }

  return rawMsg || "Layanan belum dapat dihubungi.";
}

/**
 * Parent credentials stay in an encrypted HttpOnly cookie (185 days) backed up by
 * an opaque server-encrypted AES-256-GCM device vault in IndexedDB + localStorage.
 * Browser JavaScript never receives or stores raw access, refresh, device, or QR tokens in localStorage.
 */
export class ParentSession {
  context: PortalContext | null = null;
  private csrf = "";
  enrollmentToken = "";
  recoveryToken = "";
  private refreshing: Promise<void> | null = null;
  private epoch = 0;
  private abortController = new AbortController();
  onPurge?: () => void;

  constructor(private base = "/api/v1") {}

  get connected() {
    return this.context !== null;
  }

  clear() {
    this.context = null;
    this.csrf = "";
  }

  private unlockStorage() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.removeItem(LS_LOCKED_KEY);
      }
    } catch {
      /* Ignore */
    }
  }

  private lockStorage() {
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(LS_LOCKED_KEY, "1");
      }
    } catch {
      /* Ignore */
    }
  }

  private async captureVault(res: Response, reqEpoch: number): Promise<void> {
    const vault = res.headers.get("x-parent-vault");
    if (vault && reqEpoch === this.epoch && !isSessionLocked()) {
      await writeStoredVault(vault);
    }
  }

  private async parse<T>(res: Response, reqEpoch = this.epoch): Promise<T> {
    await this.captureVault(res, reqEpoch);
    if (res.status === 204) return undefined as T;
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.success) {
      throw new PortalError(
        resolveApiErrorMessage(body?.error),
        res.status,
        body?.error?.code ?? "SERVER_UNAVAILABLE",
      );
    }
    return body.data;
  }

  private isTransientError(error: unknown): boolean {
    if (error instanceof PortalError) {
      return error.status >= 500 || error.status === 429;
    }
    return true;
  }

  private runUnderLock<T>(work: () => Promise<T>): Promise<T> {
    if (typeof navigator !== "undefined" && navigator.locks) {
      return navigator.locks.request(
        "aksis.parent.refresh.v2",
        work,
      ) as Promise<T>;
    }
    return work();
  }

  async flushPendingLogout(): Promise<void> {
    const pending = consumePendingLogoutVault();
    if (!pending) return;
    try {
      await fetch(`${this.base}/parent/session/logout`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-parent-session-intent": "1",
        },
        body: JSON.stringify({ vault: pending }),
        cache: "no-store",
      });
    } catch {
      stashPendingLogoutVault(pending);
    }
  }

  async publicRequest<T>(path: string, body: unknown): Promise<T> {
    const reqEpoch = this.epoch;
    const res = await fetch(`${this.base}/parent/session/${path}`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": this.csrf,
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: this.abortController.signal,
    });
    return this.parse<T>(res, reqEpoch);
  }

  private async refreshOrResume(staleCsrf: string): Promise<void> {
    if (this.refreshing) return this.refreshing;

    const work = async () => {
      const reqEpoch = this.epoch;

      // 1. Re-check /csrf inside the lock in case a sibling tab already refreshed/resumed
      try {
        const csrfRes = await fetch(`${this.base}/parent/session/csrf`, {
          credentials: "same-origin",
          cache: "no-store",
          signal: this.abortController.signal,
        });
        if (csrfRes.ok) {
          const csrfData = await this.parse<{ csrf: string }>(
            csrfRes,
            reqEpoch,
          );
          if (staleCsrf && csrfData.csrf !== staleCsrf) {
            this.csrf = csrfData.csrf;
            return;
          }
          this.csrf = csrfData.csrf;

          const refreshRes = await fetch(
            `${this.base}/parent/session/refresh`,
            {
              method: "POST",
              credentials: "same-origin",
              headers: {
                "content-type": "application/json",
                "x-csrf-token": this.csrf,
              },
              body: "{}",
              cache: "no-store",
              signal: this.abortController.signal,
            },
          );
          if (refreshRes.ok) {
            const refreshed = await this.parse<{ csrf: string }>(
              refreshRes,
              reqEpoch,
            );
            this.csrf = refreshed.csrf;
            return;
          }
          if (refreshRes.status !== 401 && refreshRes.status !== 403) {
            await this.parse(refreshRes, reqEpoch);
          }
        } else if (csrfRes.status !== 401 && csrfRes.status !== 403) {
          await this.parse(csrfRes, reqEpoch);
        }
      } catch (err) {
        if (this.isTransientError(err)) throw err;
      }

      // 2. Cookie is missing or refresh failed: attempt transparent 6-month device vault resume
      const vault = await readStoredVault();
      if (!vault) {
        this.clear();
        throw new PortalError(
          "Masuk dengan akun orang tua.",
          401,
          "AUTH_REQUIRED",
        );
      }

      const resumeRes = await fetch(`${this.base}/parent/session/resume`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-parent-vault-resume": "1",
        },
        body: JSON.stringify({ vault }),
        cache: "no-store",
        signal: this.abortController.signal,
      });

      if (resumeRes.ok) {
        this.unlockStorage();
        const resumed = await this.parse<{ csrf: string }>(resumeRes, reqEpoch);
        this.csrf = resumed.csrf;
        return;
      }

      if (resumeRes.status === 401 || resumeRes.status === 403) {
        await clearStoredVault();
        this.clear();
        throw new PortalError(
          "Sesi perangkat telah berakhir atau dicabut.",
          401,
          "AUTH_INVALID",
        );
      }

      await this.parse(resumeRes, reqEpoch);
    };

    this.refreshing = Promise.resolve(this.runUnderLock(work)).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async start(): Promise<ParentAuthState> {
    try {
      if (typeof localStorage !== "undefined") {
        for (const key of Object.keys(localStorage)) {
          if (
            key === "aksis.portal.PARENT.v1" ||
            key.startsWith("aksis_parent_legacy_")
          ) {
            localStorage.removeItem(key);
          }
        }
      }
    } catch {
      /* Ignore */
    }

    try {
      if (typeof navigator !== "undefined" && navigator.storage?.persist) {
        void navigator.storage.persist().catch(() => undefined);
      }
    } catch {
      /* Ignore */
    }

    void this.flushPendingLogout();

    const url = new URL(location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    const rawSchoolToken =
      fragment.get("token") || url.searchParams.get("token");
    const hasFreshUrlEnrollToken = Boolean(
      rawSchoolToken && QR_HEX_RE.test(rawSchoolToken),
    );
    const recoveryToken = fragment.get("parent_recovery");
    if (hasFreshUrlEnrollToken && rawSchoolToken) {
      this.enrollmentToken = rawSchoolToken;
      writeSessionEnrollToken(rawSchoolToken);
    }
    if (recoveryToken && QR_HEX_RE.test(recoveryToken)) {
      this.recoveryToken = recoveryToken;
    }
    const access = fragment.get("access_token");
    const refresh = fragment.get("refresh_token");
    const recovery = fragment.get("type") === "recovery";
    if (url.hash || url.searchParams.has("token")) {
      url.hash = "";
      url.searchParams.delete("token");
      history.replaceState({}, "", url.pathname + url.search);
    }

    if (this.recoveryToken) {
      const token = this.recoveryToken;
      this.recoveryToken = "";
      this.enrollmentToken = "";
      clearSessionEnrollToken();
      this.unlockStorage();
      await clearStoredSnapshot();
      this.onPurge?.();
      await this.publicRequest("recover-qr", { token });
    }

    if (access && refresh) {
      this.enrollmentToken = "";
      clearSessionEnrollToken();
      this.unlockStorage();
      await clearStoredSnapshot();
      this.onPurge?.();
      await this.publicRequest("restore", {
        access_token: access,
        refresh_token: refresh,
      });
      if (recovery) sessionStorage.setItem("aksis.parent.recovery", "1");
    }

    // Row 1 of State Matrix: Fresh QR scan in URL explicitly opens enrollment form
    if (hasFreshUrlEnrollToken && this.enrollmentToken) {
      return "unauthenticated";
    }

    const cachedEnrollToken =
      (QR_HEX_RE.test(this.enrollmentToken) ? this.enrollmentToken : "") ||
      readSessionEnrollToken();

    if (isSessionLocked()) {
      this.enrollmentToken = cachedEnrollToken;
      return "unauthenticated";
    }

    const reqEpoch = this.epoch;
    try {
      const csrfRes = await fetch(`${this.base}/parent/session/csrf`, {
        credentials: "same-origin",
        cache: "no-store",
        signal: this.abortController.signal,
      });
      if (csrfRes.status === 401) {
        await this.refreshOrResume("");
      } else {
        const csrf = await this.parse<{ csrf: string }>(csrfRes, reqEpoch);
        this.csrf = csrf.csrf;
      }
    } catch (error) {
      this.clear();
      if (
        error instanceof PortalError &&
        (error.status === 401 || error.status === 403)
      ) {
        this.enrollmentToken = cachedEnrollToken;
        return "unauthenticated";
      }
      if (this.isTransientError(error)) {
        return "offline";
      }
      throw error;
    }

    try {
      this.context = await this.request<PortalContext>(
        "/parent/session/context",
      );
      // Row 3 of State Matrix: Active authenticated session clears any stale sessionStorage QR token
      this.enrollmentToken = "";
      clearSessionEnrollToken();
      this.unlockStorage();

      // Upgrade active legacy cookies lacking a local 6-month device vault once in background
      if (!(await readStoredVault())) {
        await this.runUnderLock(async () => {
          if (!(await readStoredVault()) && this.csrf) {
            await this.publicRequest("refresh", {}).catch(() => undefined);
          }
        }).catch(() => undefined);
      }

      return "authenticated";
    } catch (error) {
      if (
        error instanceof PortalError &&
        (error.status === 401 || error.status === 403)
      ) {
        await clearStoredVault();
        this.clear();
        this.enrollmentToken = cachedEnrollToken;
        return "unauthenticated";
      }
      this.clear();
      if (this.isTransientError(error)) {
        return "offline";
      }
      throw error;
    }
  }

  async enroll(body: {
    nisn: string;
    date_of_birth: string;
    full_name: string;
    phone: string;
  }) {
    if (!QR_HEX_RE.test(this.enrollmentToken)) {
      this.enrollmentToken = readSessionEnrollToken();
    }
    if (!QR_HEX_RE.test(this.enrollmentToken)) {
      throw new PortalError(
        "Sesi Kode QR pendaftaran tidak ditemukan atau sudah berakhir. Silakan pindai ulang QR Portal Orang Tua dari sekolah.",
        422,
        "QR_TOKEN_MISSING",
      );
    }

    this.unlockStorage();
    try {
      await this.publicRequest("enroll", {
        ...body,
        token: this.enrollmentToken,
      });
    } catch (error) {
      if (error instanceof PortalError && error.code === "QR_TOKEN_INVALID") {
        this.enrollmentToken = "";
        clearSessionEnrollToken();
      }
      throw error;
    }

    this.enrollmentToken = "";
    clearSessionEnrollToken();
    await clearStoredSnapshot();
    this.onPurge?.();
    return this.start();
  }

  async login(email: string, password: string) {
    this.unlockStorage();
    await this.publicRequest("login", { email, password });
    await clearStoredSnapshot();
    this.onPurge?.();
    return this.start();
  }

  async request<T>(
    path: string,
    init: RequestInit = {},
    retry = true,
  ): Promise<T> {
    const reqEpoch = this.epoch;
    const headers = new Headers(init.headers);
    headers.set("x-csrf-token", this.csrf);
    if (init.body) headers.set("content-type", "application/json");
    const response = await fetch(`${this.base}${path}`, {
      ...init,
      credentials: "same-origin",
      headers,
      cache: "no-store",
      signal: init.signal ?? this.abortController.signal,
    });
    if ((response.status === 401 || response.status === 403) && retry) {
      // Only auto-refresh on 401, or on 403 when CSRF desynced across tabs
      let shouldRefresh = response.status === 401;
      if (response.status === 403 && this.csrf) {
        const cloneBody = await response
          .clone()
          .json()
          .catch(() => null);
        if (
          cloneBody?.error?.code === "FORBIDDEN" &&
          String(cloneBody?.error?.message ?? "").includes("Sesi formulir")
        ) {
          shouldRefresh = true;
        }
      }
      if (shouldRefresh) {
        await this.refreshOrResume(this.csrf);
        return this.request<T>(path, init, false);
      }
    }
    if (response.status === 401) {
      this.clear();
    }
    return this.parse<T>(response, reqEpoch);
  }

  async logout() {
    this.epoch++;
    this.abortController.abort();
    this.abortController = new AbortController();
    this.enrollmentToken = "";
    clearSessionEnrollToken();

    const oldVault = await readStoredVault();
    const oldCsrf = this.csrf;

    this.lockStorage();
    await purgeAllParentClientStorage();
    this.onPurge?.();
    this.clear();

    try {
      await fetch(`${this.base}/parent/session/logout`, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": oldCsrf,
          "x-parent-session-intent": "1",
        },
        body: JSON.stringify(oldVault ? { vault: oldVault } : {}),
        cache: "no-store",
      });
    } catch {
      stashPendingLogoutVault(oldVault);
    }
  }
}
