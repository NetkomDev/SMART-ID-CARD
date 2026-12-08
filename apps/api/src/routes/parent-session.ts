import { isIP } from "node:net";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
} from "node:crypto";
import {
  Router,
  type Request,
  type Response,
  type RequestHandler,
} from "express";
import type { Session } from "@supabase/supabase-js";
import { z } from "zod";
import { config } from "../config.js";
import { ApiError, fromDatabaseError } from "../lib/errors.js";
import {
  createPublicClient,
  createServiceClient,
  createUserClient,
} from "../lib/supabase.js";
import { sendData } from "../lib/responses.js";
import { asyncHandler } from "../middleware/async-handler.js";
import { requireAuth } from "../middleware/auth.js";
import { validate } from "../middleware/validate.js";
import {
  mintParentAuthSession,
  mountParentOnboarding,
} from "./parent-onboarding.js";

const COOKIE = "aksis_parent_v2";
const VAULT_HEADER = "x-parent-vault";
export const PARENT_SESSION_MAX_AGE_MS = 185 * 86_400_000;

export type Saved = {
  access_token: string;
  refresh_token: string;
  csrf: string;
  device_token?: string;
};

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function getPrimarySecret(): string {
  const secret = config.SESSION_COOKIE_KEY || config.SUPABASE_SERVICE_ROLE_KEY;
  if (secret.length < 32) {
    throw new ApiError(
      503,
      "SERVER_UNAVAILABLE",
      "Konfigurasi sesi belum tersedia.",
    );
  }
  return secret;
}

function getDecryptionSecrets(): string[] {
  const secrets = [getPrimarySecret()];
  if (
    config.SESSION_COOKIE_PREVIOUS_KEY &&
    config.SESSION_COOKIE_PREVIOUS_KEY.length >= 32 &&
    config.SESSION_COOKIE_PREVIOUS_KEY !== secrets[0]
  ) {
    secrets.push(config.SESSION_COOKIE_PREVIOUS_KEY);
  }
  return secrets;
}

function cookieKey(secret: string) {
  return createHash("sha256")
    .update(`aksis-parent-cookie-v2:${secret}`)
    .digest();
}

function vaultKey(secret: string) {
  return createHash("sha256")
    .update(`aksis-parent-vault-v1:${secret}`)
    .digest();
}

export function sealSession(value: Saved): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    cookieKey(getPrimarySecret()),
    iv,
  );
  const data = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64url");
}

export function readParentSession(req: Request): Saved | null {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((v) => v.trim())
    .find((v) => v.startsWith(`${COOKIE}=`))
    ?.slice(COOKIE.length + 1);
  if (!cookie) return null;

  let input: Buffer;
  try {
    input = Buffer.from(cookie, "base64url");
  } catch {
    return null;
  }
  if (input.length <= 28) return null;

  for (const secret of getDecryptionSecrets()) {
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        cookieKey(secret),
        input.subarray(0, 12),
      );
      decipher.setAuthTag(input.subarray(12, 28));
      const value = JSON.parse(
        Buffer.concat([
          decipher.update(input.subarray(28)),
          decipher.final(),
        ]).toString("utf8"),
      );
      if (
        typeof value.access_token === "string" &&
        typeof value.refresh_token === "string" &&
        typeof value.csrf === "string" &&
        (value.device_token === undefined ||
          (typeof value.device_token === "string" &&
            /^[a-f0-9]{64}$/.test(value.device_token)))
      ) {
        return value as Saved;
      }
    } catch {
      /* Try next key */
    }
  }
  return null;
}

export function sealDeviceVault(deviceToken: string): string {
  if (!/^[a-f0-9]{64}$/.test(deviceToken)) {
    throw new Error("Invalid device token format");
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    vaultKey(getPrimarySecret()),
    iv,
  );
  const payload = JSON.stringify({ v: 1, dt: deviceToken });
  const ciphertext = Buffer.concat([
    cipher.update(payload, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString(
    "base64url",
  );
}

export function readDeviceVault(vault: string): string | null {
  if (!vault || typeof vault !== "string" || vault.length > 512) return null;
  let input: Buffer;
  try {
    input = Buffer.from(vault, "base64url");
  } catch {
    return null;
  }
  if (input.length <= 28) return null;

  for (const secret of getDecryptionSecrets()) {
    try {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        vaultKey(secret),
        input.subarray(0, 12),
      );
      decipher.setAuthTag(input.subarray(12, 28));
      const parsed = JSON.parse(
        Buffer.concat([
          decipher.update(input.subarray(28)),
          decipher.final(),
        ]).toString("utf8"),
      );
      if (
        parsed?.v === 1 &&
        typeof parsed?.dt === "string" &&
        /^[a-f0-9]{64}$/.test(parsed.dt)
      ) {
        return parsed.dt;
      }
    } catch {
      /* Try next key */
    }
  }
  return null;
}

export function parseJwtSessionId(accessToken: string): string | null {
  try {
    const parts = accessToken.split(".");
    if (!parts[1]) return null;
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    );
    const sid = payload?.session_id;
    return typeof sid === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        sid,
      )
      ? sid
      : null;
  } catch {
    return null;
  }
}

function getDeviceSessionAdmin() {
  if (!config.SUPABASE_SERVICE_ROLE_KEY) {
    if (config.NODE_ENV === "test") return null;
    throw new ApiError(
      503,
      "SERVER_UNAVAILABLE",
      "Konfigurasi sesi server belum lengkap.",
    );
  }
  return createServiceClient();
}

function save(res: Response, value: Saved) {
  res.cookie(COOKIE, sealSession(value), {
    httpOnly: true,
    secure: config.NODE_ENV === "production" || process.env.VERCEL === "1",
    sameSite: "strict",
    path: "/api/v1/parent",
    maxAge: PARENT_SESSION_MAX_AGE_MS,
  });
  if (value.device_token) {
    res.setHeader(VAULT_HEADER, sealDeviceVault(value.device_token));
  }
  res.setHeader("cache-control", "private, no-store");
}

function clear(res: Response) {
  res.clearCookie(COOKIE, {
    path: "/api/v1/parent",
    httpOnly: true,
    secure: config.NODE_ENV === "production" || process.env.VERCEL === "1",
    sameSite: "strict",
  });
  res.setHeader("cache-control", "private, no-store");
}

async function establishParentSession(
  req: Request | undefined,
  res: Response,
  session: Session,
  userId?: string,
): Promise<string> {
  const admin = getDeviceSessionAdmin();
  if (req && admin) {
    const prev = readParentSession(req);
    if (prev?.device_token) {
      try {
        await admin.rpc("revoke_parent_device_session", {
          p_token_hash: sha256(prev.device_token),
        });
      } catch {
        /* Ignore */
      }
    }
  }

  let deviceToken: string | undefined;
  if (admin && userId) {
    const candidate = randomBytes(32).toString("hex");
    const { error } = await admin.rpc("issue_parent_device_session", {
      p_user_id: userId,
      p_token_hash: sha256(candidate),
      p_auth_session_id: parseJwtSessionId(session.access_token),
    });
    if (error) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Sesi perangkat belum dapat disimpan.",
      );
    }
    deviceToken = candidate;
  }

  const csrf = randomBytes(24).toString("base64url");
  save(res, {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    csrf,
    ...(deviceToken ? { device_token: deviceToken } : {}),
  });
  return csrf;
}

const checkOrigin: RequestHandler = (req, _res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.header("origin");
  const allowed = new Set([
    new URL(config.PUBLIC_APP_URL).origin,
    ...config.corsOrigins,
  ]);
  if (!origin || !allowed.has(origin)) {
    return next(
      new ApiError(403, "FORBIDDEN", "Asal permintaan tidak diizinkan."),
    );
  }
  next();
};

const checkCsrf: RequestHandler = (req, _res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const saved = readParentSession(req);
  if (!saved || req.header("x-csrf-token") !== saved.csrf) {
    return next(
      new ApiError(
        403,
        "FORBIDDEN",
        "Sesi formulir tidak valid. Muat ulang halaman.",
      ),
    );
  }
  next();
};

/** Bearer API clients still use JWT/RLS. Browser cookies additionally require Origin and CSRF. */
export const parentCookieAuth: RequestHandler = (req, res, next) => {
  res.setHeader("cache-control", "private, no-store");
  if (req.header("authorization")) return next();
  const saved = readParentSession(req);
  if (!saved) {
    return next(
      new ApiError(401, "AUTH_REQUIRED", "Masuk dengan akun orang tua."),
    );
  }
  checkOrigin(req, res, (err) => {
    if (err) return next(err);
    checkCsrf(req, res, (csrfError) => {
      if (csrfError) return next(csrfError);
      req.headers.authorization = `Bearer ${saved.access_token}`;
      next();
    });
  });
};

const individual: RequestHandler = asyncHandler(async (req, _res, next) => {
  const user = req.auth!.user;
  if (!user.email_confirmed_at || user.app_metadata?.portal_access) {
    throw new ApiError(
      403,
      "FORBIDDEN",
      "Gunakan akun pribadi orang tua dari QR sekolah atau QR pribadi admin.",
    );
  }
  const { error } = await req.auth!.client.rpc("ensure_parent_profile", {
    p_name: user.user_metadata?.full_name || user.email!.split("@")[0],
  });
  if (error) throw fromDatabaseError(error);
  next();
});

const credentials = z
  .object({ email: z.email(), password: z.string().min(8).max(128) })
  .strict();

export const parentSessionRouter = Router();
parentSessionRouter.use((_req, res, next) => {
  res.setHeader("cache-control", "private, no-store");
  next();
});
parentSessionRouter.use(checkOrigin);

mountParentOnboarding(parentSessionRouter, async (res, session, userId) =>
  establishParentSession(res.req as Request | undefined, res, session, userId),
);

parentSessionRouter.post(
  "/login",
  validate({ body: credentials }),
  asyncHandler(async (req, res) => {
    const { data, error } = await createPublicClient().auth.signInWithPassword(
      req.body,
    );
    if (
      error ||
      !data.session ||
      !data.user.email_confirmed_at ||
      data.user.app_metadata?.portal_access
    ) {
      throw new ApiError(
        401,
        "INVALID_CREDENTIALS",
        "Email/password tidak sesuai atau email belum diverifikasi.",
      );
    }
    const client = createUserClient(data.session.access_token);
    const { error: profileError } = await client.rpc("ensure_parent_profile", {
      p_name:
        data.user.user_metadata?.full_name || req.body.email.split("@")[0],
    });
    if (profileError) throw fromDatabaseError(profileError);
    const csrf = await establishParentSession(
      req,
      res,
      data.session,
      data.user.id,
    );
    sendData(res, { csrf });
  }),
);

parentSessionRouter.post(
  "/register",
  validate({
    body: credentials.extend({ full_name: z.string().trim().min(1).max(200) }),
  }),
  asyncHandler(async (req, res) => {
    const { email, password, full_name } = req.body;
    const { error } = await createPublicClient().auth.signUp({
      email,
      password,
      options: {
        data: { full_name },
        emailRedirectTo: new URL("/parent/", config.PUBLIC_APP_URL).href,
      },
    });
    if (error) {
      throw new ApiError(
        422,
        "VALIDATION_ERROR",
        "Pendaftaran belum dapat diproses. Coba kembali atau hubungi sekolah.",
      );
    }
    sendData(
      res,
      { message: "Periksa email untuk verifikasi, lalu masuk." },
      202,
    );
  }),
);

parentSessionRouter.post(
  "/forgot",
  validate({ body: z.object({ email: z.email() }).strict() }),
  asyncHandler(async (req, res) => {
    await createPublicClient().auth.resetPasswordForEmail(req.body.email, {
      redirectTo: new URL("/parent/", config.PUBLIC_APP_URL).href,
    });
    sendData(
      res,
      {
        message:
          "Jika akun tersedia, petunjuk pemulihan dikirim melalui email.",
      },
      202,
    );
  }),
);

parentSessionRouter.post(
  "/restore",
  validate({
    body: z
      .object({
        access_token: z.string().min(1),
        refresh_token: z.string().min(1),
      })
      .strict(),
  }),
  asyncHandler(async (req, res) => {
    const client = createPublicClient();
    const { data, error } = await client.auth.setSession(req.body);
    if (
      error ||
      !data.session ||
      !data.user?.email_confirmed_at ||
      data.user.app_metadata?.portal_access
    ) {
      throw new ApiError(401, "AUTH_INVALID", "Tautan sesi tidak valid.");
    }
    const csrf = await establishParentSession(
      req,
      res,
      data.session,
      data.user.id,
    );
    sendData(res, { csrf });
  }),
);

parentSessionRouter.post(
  "/refresh",
  asyncHandler(async (req, res) => {
    const saved = readParentSession(req);
    if (!saved) {
      throw new ApiError(401, "AUTH_REQUIRED", "Masuk dengan akun orang tua.");
    }
    if (req.header("x-csrf-token") !== saved.csrf) {
      throw new ApiError(
        403,
        "FORBIDDEN",
        "Sesi formulir tidak valid. Muat ulang halaman.",
      );
    }

    const admin = getDeviceSessionAdmin();
    let verifiedUserId: string | null = null;
    if (saved.device_token && admin) {
      const { data, error } = await admin.rpc(
        "verify_and_touch_parent_device_session",
        {
          p_token_hash: sha256(saved.device_token),
          p_new_auth_session_id: null,
        },
      );
      if (error) {
        throw new ApiError(
          503,
          "SERVER_UNAVAILABLE",
          "Layanan verifikasi sesi sedang sibuk.",
        );
      }
      if (!data) {
        clear(res);
        throw new ApiError(
          401,
          "AUTH_INVALID",
          "Sesi perangkat telah berakhir atau dicabut.",
        );
      }
      verifiedUserId = String(data);
    }

    let refreshData: Awaited<
      ReturnType<
        ReturnType<typeof createPublicClient>["auth"]["refreshSession"]
      >
    >;
    try {
      refreshData = await createPublicClient().auth.refreshSession({
        refresh_token: saved.refresh_token,
      });
    } catch {
      if (!verifiedUserId || !saved.device_token) {
        throw new ApiError(
          503,
          "SERVER_UNAVAILABLE",
          "Layanan sesi sedang tidak dapat dihubungi.",
        );
      }
      refreshData = {
        data: { user: null, session: null },
        error: null,
      } as unknown as typeof refreshData;
    }

    const { data, error } = refreshData;
    if (!error && data.session && !data.user?.app_metadata?.portal_access) {
      let deviceToken = saved.device_token;
      if (!deviceToken && admin && data.user?.id) {
        const candidate = randomBytes(32).toString("hex");
        const { error: issueError } = await admin.rpc(
          "issue_parent_device_session",
          {
            p_user_id: data.user.id,
            p_token_hash: sha256(candidate),
            p_auth_session_id: parseJwtSessionId(data.session.access_token),
          },
        );
        if (issueError) {
          throw new ApiError(
            503,
            "SERVER_UNAVAILABLE",
            "Sesi perangkat belum dapat diperbarui.",
          );
        }
        deviceToken = candidate;
      }
      save(res, {
        access_token: data.session.access_token,
        refresh_token: data.session.refresh_token,
        csrf: saved.csrf,
        ...(deviceToken ? { device_token: deviceToken } : {}),
      });
      sendData(res, { csrf: saved.csrf });
      return;
    }

    if (saved.device_token && verifiedUserId && admin) {
      const freshSession = await mintParentAuthSession(verifiedUserId);
      try {
        await admin.rpc("verify_and_touch_parent_device_session", {
          p_token_hash: sha256(saved.device_token),
          p_new_auth_session_id: parseJwtSessionId(freshSession.access_token),
        });
      } catch {
        /* Ignore */
      }
      save(res, {
        access_token: freshSession.access_token,
        refresh_token: freshSession.refresh_token,
        csrf: saved.csrf,
        device_token: saved.device_token,
      });
      sendData(res, { csrf: saved.csrf });
      return;
    }

    const upstreamStatus = (error as { status?: number } | null)?.status;
    if (upstreamStatus && upstreamStatus >= 500) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Layanan sesi sedang sibuk. Coba kembali.",
      );
    }

    clear(res);
    throw new ApiError(401, "AUTH_INVALID", "Sesi berakhir. Masuk kembali.");
  }),
);

parentSessionRouter.post(
  "/resume",
  (req, _res, next) => {
    if (req.header("x-parent-vault-resume") !== "1") {
      return next(
        new ApiError(
          403,
          "FORBIDDEN",
          "Header pemulihan sesi perangkat diperlukan.",
        ),
      );
    }
    next();
  },
  validate({
    body: z.object({ vault: z.string().min(40).max(512) }).strict(),
  }),
  asyncHandler(async (req, res) => {
    const deviceToken = readDeviceVault(req.body.vault);
    if (!deviceToken) {
      if (!readParentSession(req)) clear(res);
      throw new ApiError(
        401,
        "AUTH_INVALID",
        "Sesi perangkat tidak valid atau sudah berakhir.",
      );
    }

    const admin = getDeviceSessionAdmin();
    if (!admin) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Konfigurasi sesi server belum lengkap.",
      );
    }

    const forwarded =
      process.env.VERCEL === "1"
        ? req.header("x-forwarded-for")?.split(",")[0]?.trim()
        : undefined;
    const address = forwarded && isIP(forwarded) ? forwarded : req.ip;
    const rateKey = createHmac("sha256", config.SUPABASE_SERVICE_ROLE_KEY)
      .update(`parent-resume:${address}`)
      .digest("hex");
    const { data: rateData, error: rateError } = await admin.rpc(
      "increment_api_rate",
      { p_key: rateKey, p_window_ms: 900_000 },
    );
    if (rateError || !rateData) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Layanan pemulihan sesi sedang sibuk.",
      );
    }
    if (Number(rateData.total_hits) > 20) {
      throw new ApiError(
        429,
        "RATE_LIMITED",
        "Terlalu banyak permintaan sinkronisasi sesi. Coba beberapa saat lagi.",
      );
    }

    const { data: userId, error: verifyError } = await admin.rpc(
      "verify_and_touch_parent_device_session",
      {
        p_token_hash: sha256(deviceToken),
        p_new_auth_session_id: null,
      },
    );
    if (verifyError) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Layanan verifikasi sesi sedang sibuk.",
      );
    }
    if (!userId) {
      clear(res);
      throw new ApiError(
        401,
        "AUTH_INVALID",
        "Sesi perangkat telah berakhir atau dicabut.",
      );
    }

    const freshSession = await mintParentAuthSession(String(userId));
    try {
      await admin.rpc("verify_and_touch_parent_device_session", {
        p_token_hash: sha256(deviceToken),
        p_new_auth_session_id: parseJwtSessionId(freshSession.access_token),
      });
    } catch {
      /* Ignore */
    }

    const csrf = randomBytes(24).toString("base64url");
    save(res, {
      access_token: freshSession.access_token,
      refresh_token: freshSession.refresh_token,
      csrf,
      device_token: deviceToken,
    });
    sendData(res, { csrf });
  }),
);

parentSessionRouter.post(
  "/logout",
  validate({
    body: z.object({ vault: z.string().max(512).optional() }).strict(),
  }),
  asyncHandler(async (req, res) => {
    const saved = readParentSession(req);
    const vaultToken = req.body?.vault ? readDeviceVault(req.body.vault) : null;
    const hasIntent = req.header("x-parent-session-intent") === "1";

    if (saved) {
      if (req.header("x-csrf-token") !== saved.csrf && !hasIntent) {
        throw new ApiError(
          403,
          "FORBIDDEN",
          "Sesi formulir tidak valid. Muat ulang halaman.",
        );
      }
    } else if (!vaultToken) {
      if (hasIntent) {
        clear(res);
        res.status(204).send();
        return;
      }
      throw new ApiError(401, "AUTH_REQUIRED", "Sesi browser diperlukan.");
    }

    clear(res);
    const admin = getDeviceSessionAdmin();
    if (admin) {
      const hashes = new Set<string>();
      if (saved?.device_token) hashes.add(sha256(saved.device_token));
      if (vaultToken) hashes.add(sha256(vaultToken));
      for (const h of hashes) {
        try {
          await admin.rpc("revoke_parent_device_session", { p_token_hash: h });
        } catch {
          /* Ignore */
        }
      }
    }

    if (saved?.access_token) {
      try {
        const userClient = createUserClient(saved.access_token);
        await userClient.rpc("revoke_current_parent_session");
        const pub = createPublicClient();
        await pub.auth.setSession({
          access_token: saved.access_token,
          refresh_token: saved.refresh_token,
        });
        await pub.auth.signOut({ scope: "local" });
      } catch {
        /* Expired JWT during logout is safe because device_token and cookie are already revoked */
      }
    }

    clear(res);
    res.status(204).send();
  }),
);

parentSessionRouter.get("/csrf", (req, res) => {
  const saved = readParentSession(req);
  res.setHeader("cache-control", "no-store");
  if (!saved) {
    throw new ApiError(401, "AUTH_REQUIRED", "Masuk dengan akun orang tua.");
  }
  sendData(res, { csrf: saved.csrf });
});

parentSessionRouter.use(parentCookieAuth, requireAuth, individual);

parentSessionRouter.get("/context", (req, res) => {
  const saved = readParentSession(req);
  res.setHeader("cache-control", "no-store");
  sendData(res, {
    id: req.auth!.user.id,
    user_id: req.auth!.user.id,
    role_code: "PARENT",
    school_id: "",
    school_name: "Sekolah anak terhubung",
    metadata: {},
    csrf: saved?.csrf,
  });
});

parentSessionRouter.post(
  "/password",
  validate({
    body: z.object({ password: z.string().min(12).max(128) }).strict(),
  }),
  asyncHandler(async (req, res) => {
    const client = createPublicClient();
    const saved = readParentSession(req);
    if (!saved) {
      throw new ApiError(401, "AUTH_REQUIRED", "Sesi browser diperlukan.");
    }
    const { error: sessionError } = await client.auth.setSession({
      access_token: saved.access_token,
      refresh_token: saved.refresh_token,
    });
    if (sessionError) throw new ApiError(401, "AUTH_INVALID", "Sesi berakhir.");
    const { error } = await client.auth.updateUser({
      password: req.body.password,
    });
    if (error) {
      throw new ApiError(
        422,
        "VALIDATION_ERROR",
        "Password belum dapat diubah.",
      );
    }
    await client.auth.signOut({ scope: "global" });
    clear(res);
    res.status(204).send();
  }),
);
