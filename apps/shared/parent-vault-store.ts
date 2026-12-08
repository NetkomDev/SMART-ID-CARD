export const IDB_NAME = "aksis_parent_vault_db";
export const IDB_VERSION = 1;
export const IDB_STORE = "kv";

export const LS_VAULT_KEY = "aksis.parent.vault.v1";
export const LS_PENDING_LOGOUT_KEY = "aksis.parent.pending_logout_vault";
export const LS_LOCKED_KEY = "aksis.parent.locked";
export const LS_SNAPSHOT_KEY = "aksis_parent_snapshot_v4";

const IDB_TIMEOUT_MS = 1500;

function withTimeout<T>(work: Promise<T>, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, IDB_TIMEOUT_MS);

    work
      .then((val) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(val);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      });
  });
}

function openVaultDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return withTimeout(
    new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    }),
    null,
  );
}

async function idbGet<T>(key: string): Promise<T | null> {
  const db = await openVaultDb();
  if (!db) return null;
  return withTimeout(
    new Promise<T | null>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve((req.result as T) ?? null);
        req.onerror = () => resolve(null);
        tx.oncomplete = () => db.close();
        tx.onerror = () => {
          db.close();
          resolve(null);
        };
      } catch {
        db.close();
        resolve(null);
      }
    }),
    null,
  );
}

async function idbPut<T>(key: string, value: T): Promise<void> {
  const db = await openVaultDb();
  if (!db) return;
  await withTimeout(
    new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        tx.objectStore(IDB_STORE).put(value, key);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    }),
    undefined,
  );
}

async function idbDelete(keys: string[]): Promise<void> {
  const db = await openVaultDb();
  if (!db) return;
  await withTimeout(
    new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, "readwrite");
        const store = tx.objectStore(IDB_STORE);
        for (const k of keys) store.delete(k);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          resolve();
        };
      } catch {
        db.close();
        resolve();
      }
    }),
    undefined,
  );
}

function safeLsGet(key: string): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(key)
      : null;
  } catch {
    return null;
  }
}

function safeLsSet(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    /* Ignore quota/private mode errors */
  }
}

function safeLsRemove(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    /* Ignore private mode errors */
  }
}

export function isSessionLocked(): boolean {
  return safeLsGet(LS_LOCKED_KEY) === "1";
}

export async function readStoredVault(): Promise<string | null> {
  const fromLs = safeLsGet(LS_VAULT_KEY);
  if (fromLs && fromLs.length >= 40) return fromLs;
  const fromIdb = await idbGet<string>("vault");
  if (typeof fromIdb === "string" && fromIdb.length >= 40) {
    if (!isSessionLocked()) safeLsSet(LS_VAULT_KEY, fromIdb);
    return fromIdb;
  }
  return null;
}

export async function writeStoredVault(vault: string): Promise<void> {
  if (!vault || vault.length < 40 || isSessionLocked()) return;
  safeLsSet(LS_VAULT_KEY, vault);
  await idbPut("vault", vault);
}

export async function clearStoredVault(): Promise<void> {
  safeLsRemove(LS_VAULT_KEY);
  await idbDelete(["vault"]);
}

export function stashPendingLogoutVault(vault: string | null): void {
  if (vault && vault.length >= 40) {
    safeLsSet(LS_PENDING_LOGOUT_KEY, vault);
  }
}

export function consumePendingLogoutVault(): string | null {
  const val = safeLsGet(LS_PENDING_LOGOUT_KEY);
  if (val) safeLsRemove(LS_PENDING_LOGOUT_KEY);
  return val;
}

export function readStoredSnapshotSync<T>(): T | null {
  const raw = safeLsGet(LS_SNAPSHOT_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export async function readStoredSnapshotAsync<T>(): Promise<T | null> {
  const syncVal = readStoredSnapshotSync<T>();
  if (syncVal) return syncVal;
  const idbVal = await idbGet<T>("snapshot");
  if (idbVal && !isSessionLocked()) {
    try {
      safeLsSet(LS_SNAPSHOT_KEY, JSON.stringify(idbVal));
    } catch {
      /* Ignore */
    }
  }
  return idbVal;
}

export async function writeStoredSnapshot<T>(snapshot: T): Promise<void> {
  if (isSessionLocked()) return;
  try {
    safeLsSet(LS_SNAPSHOT_KEY, JSON.stringify(snapshot));
  } catch {
    /* Ignore */
  }
  await idbPut("snapshot", snapshot);
}

export async function clearStoredSnapshot(): Promise<void> {
  safeLsRemove(LS_SNAPSHOT_KEY);
  await idbDelete(["snapshot"]);
}

export async function purgeAllParentClientStorage(): Promise<void> {
  safeLsRemove(LS_VAULT_KEY);
  safeLsRemove(LS_SNAPSHOT_KEY);
  await idbDelete(["vault", "snapshot"]);
}
