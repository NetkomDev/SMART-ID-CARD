import express from "express";
import request from "supertest";
import { beforeAll, describe, expect, it } from "vitest";

let router: express.Router,
  seal: (value: any) => string,
  read: (req: any) => any,
  guard: express.RequestHandler,
  sealVault: (dt: string) => string,
  readVault: (vault: string) => string | null,
  parseSid: (jwt: string) => string | null,
  maxAgeMs: number;

beforeAll(async () => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "fixture";
  process.env.SESSION_COOKIE_KEY =
    "test-only-session-key-with-at-least-32-characters";
  const module = await import("./parent-session.js");
  router = module.parentSessionRouter;
  seal = module.sealSession;
  read = module.readParentSession;
  guard = module.parentCookieAuth;
  sealVault = module.sealDeviceVault;
  readVault = module.readDeviceVault;
  parseSid = module.parseJwtSessionId;
  maxAgeMs = module.PARENT_SESSION_MAX_AGE_MS;
});

const saved = {
  access_token: "access-secret",
  refresh_token: "refresh-secret",
  csrf: "csrf-fixture",
};

function app() {
  const app = express();
  app.use(express.json());
  app.use("/session", router);
  app.post("/write", guard, (req, res) =>
    res.json({ authorization: req.headers.authorization }),
  );
  app.use(((err: any, _req: any, res: any, _next: any) =>
    res
      .status(err.status ?? 500)
      .json({ error: { code: err.code } })) as express.ErrorRequestHandler);
  return app;
}

describe("encrypted HttpOnly parent sessions, 6-month device vault, and CSRF", () => {
  it("sets parent session lifetime to 185 days (> 6 calendar months)", () => {
    expect(maxAgeMs).toBe(185 * 86_400_000);
    expect(maxAgeMs).toBeGreaterThan(184 * 86_400_000);
  });

  it("encrypts cookie tokens and rejects tampered ciphertext", () => {
    const cookie = seal(saved);
    expect(cookie).not.toContain("access-secret");
    expect(read({ headers: { cookie: `aksis_parent_v2=${cookie}` } })).toEqual(
      saved,
    );
    const bytes = Buffer.from(cookie, "base64url");
    bytes[30] ^= 1;
    expect(
      read({
        headers: {
          cookie: `aksis_parent_v2=${bytes.toString("base64url")}`,
        },
      }),
    ).toBeNull();
  });

  it("encrypts 6-month device vault with domain-separated AES-256-GCM and rejects tampering", () => {
    const dt = "a1b2c3d4".repeat(8);
    const vault = sealVault(dt);
    expect(vault).not.toContain(dt);
    expect(readVault(vault)).toBe(dt);
    // Cookie reader cannot decrypt a vault token and vice versa (domain separation)
    expect(
      read({ headers: { cookie: `aksis_parent_v2=${vault}` } }),
    ).toBeNull();

    const tampered = Buffer.from(vault, "base64url");
    tampered[20] ^= 0xff;
    expect(readVault(tampered.toString("base64url"))).toBeNull();
    expect(readVault("invalid-garbage")).toBeNull();
  });

  it("extracts valid UUID session_id from JWT payload", () => {
    const sid = "7e624044-c251-45b9-9f95-8d5da73877c6";
    const fakeJwt = [
      Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url"),
      Buffer.from(JSON.stringify({ sub: "user-1", session_id: sid })).toString(
        "base64url",
      ),
      "sig",
    ].join(".");
    expect(parseSid(fakeJwt)).toBe(sid);
    expect(parseSid("malformed")).toBeNull();
  });

  it("rejects a browser write without an allowed Origin", async () => {
    await request(app())
      .post("/write")
      .set("cookie", `aksis_parent_v2=${seal(saved)}`)
      .set("x-csrf-token", saved.csrf)
      .expect(403);
    await request(app())
      .post("/write")
      .set("cookie", `aksis_parent_v2=${seal(saved)}`)
      .set("origin", "https://evil.test")
      .set("x-csrf-token", saved.csrf)
      .expect(403);
  });

  it("rejects an allowed-origin write with missing/wrong CSRF", async () => {
    for (const csrf of ["", "wrong"])
      await request(app())
        .post("/write")
        .set("origin", "http://localhost:4173")
        .set("cookie", `aksis_parent_v2=${seal(saved)}`)
        .set("x-csrf-token", csrf)
        .expect(403);
  });

  it("forwards only the decrypted user token when both checks pass", async () => {
    const res = await request(app())
      .post("/write")
      .set("origin", "http://localhost:4173")
      .set("cookie", `aksis_parent_v2=${seal(saved)}`)
      .set("x-csrf-token", saved.csrf)
      .expect(200);
    expect(res.body.authorization).toBe("Bearer access-secret");
  });

  it("requires a session to bootstrap CSRF as read-only without extending unverified cookies", async () => {
    await request(app()).get("/session/csrf").expect(401);
    const res = await request(app())
      .get("/session/csrf")
      .set("cookie", `aksis_parent_v2=${seal(saved)}`)
      .expect(200);
    expect(res.body.data).toEqual({ csrf: saved.csrf });
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("returns 401 before 403 on /session/refresh when cookie is absent so client falls back to /resume", async () => {
    const res = await request(app())
      .post("/session/refresh")
      .set("origin", "http://localhost:4173")
      .set("x-csrf-token", "stale-csrf")
      .send({})
      .expect(401);
    expect(res.body.error.code).toBe("AUTH_REQUIRED");
  });

  it("enforces anti-CSRF preflight header on /session/resume and preserves existing valid cookie on garbage vault", async () => {
    await request(app())
      .post("/session/resume")
      .set("origin", "http://localhost:4173")
      .send({ vault: "a".repeat(60) })
      .expect(403);

    const res = await request(app())
      .post("/session/resume")
      .set("origin", "http://localhost:4173")
      .set("x-parent-vault-resume", "1")
      .set("cookie", `aksis_parent_v2=${seal(saved)}`)
      .send({ vault: "a".repeat(60) })
      .expect(401);
    // Must NOT wipe an already-present valid session cookie when given a bogus vault payload
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  it("allows clean logout via vault intent even after browser cookie was evicted", async () => {
    const vault = sealVault("f0e1d2c3".repeat(8));
    await request(app())
      .post("/session/logout")
      .set("origin", "http://localhost:4173")
      .set("x-parent-session-intent", "1")
      .send({ vault })
      .expect(204);
  });
});
