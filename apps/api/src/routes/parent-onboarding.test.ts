import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  getUserById: vi.fn(),
  generateLink: vi.fn(),
  verifyOtp: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("../lib/supabase.js", () => ({
  createServiceClient: () => ({ from: f.from, rpc: f.rpc, auth: { admin: f } }),
  createPublicClient: () => ({ auth: { verifyOtp: f.verifyOtp } }),
}));

import { mountParentOnboarding } from "./parent-onboarding.js";
import * as serverInput from "../schemas/parent-onboarding.js";

const input = {
  token: "a".repeat(64),
  nisn: "0012345678",
  date_of_birth: "2010-01-02",
  full_name: "Wali Siswa",
  phone: "081234567890",
};

let qrRow: any;
let nisnRows: any[];
let studentNumberRows: any[];
let existing: { user_id: string } | null;
let userRow: any;
let profileRow: any;
let linkRow: any;
let auditError: any;
let auditInserts: any[];
let ipRatePayload: any;
let resyncRatePayload: any;
let rpcCallIndex: number;
let enrollError: object | null;
let recovered: string | null;
let callOrder: string[];

function app() {
  const app = express(),
    router = express.Router();
  app.use(express.json());
  mountParentOnboarding(router, (res) => {
    callOrder.push("establish");
    res.cookie("test-session", "encrypted", { httpOnly: true });
    return "csrf";
  });
  app.use(router);
  app.use(((err: any, _req: any, res: any, _next: any) =>
    res
      .status(err.status ?? 500)
      .json({
        success: false,
        error: { code: err.code, message: err.message, details: err.details },
      })) as express.ErrorRequestHandler);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  qrRow = {
    school_id: "school-a",
    role_code: "PARENT",
    revoked_at: null,
    expires_at: null,
    schools: {
      name: "SMA Negeri 3 Contoh",
      is_active: true,
      status: "ACTIVE",
      deleted_at: null,
    },
  };
  nisnRows = [{ id: "child-a", nisn: "0012345678" }];
  studentNumberRows = [];
  existing = null;
  userRow = null;
  profileRow = null;
  linkRow = null;
  auditError = null;
  auditInserts = [];
  ipRatePayload = { total_hits: 1 };
  resyncRatePayload = { total_hits: 1 };
  rpcCallIndex = 0;
  enrollError = null;
  recovered = "parent-a";
  callOrder = [];

  f.from.mockImplementation((table: string) => {
    let queriedColumn = "";
    const q: any = {};
    q.select = vi.fn(() => q);
    q.eq = vi.fn((col: string) => {
      if (col === "nisn" || col === "student_number") queriedColumn = col;
      return q;
    });
    q.is = vi.fn(() => q);
    q.limit = vi.fn(async () => ({
      data: queriedColumn === "student_number" ? studentNumberRows : nisnRows,
      error: null,
    }));
    q.maybeSingle = vi.fn(async () => {
      if (table === "qr_access_tokens") return { data: qrRow, error: null };
      if (table === "parent_portal_identities")
        return { data: existing, error: null };
      if (table === "users") return { data: userRow, error: null };
      if (table === "parent_profiles")
        return { data: profileRow, error: null };
      if (table === "parent_student_links")
        return { data: linkRow, error: null };
      return { data: null, error: null };
    });
    q.insert = vi.fn(async (payload: any) => {
      if (table === "audit_logs") {
        callOrder.push("audit_logs.insert");
        auditInserts.push(payload);
        return { error: auditError };
      }
      return { error: null };
    });
    return q;
  });

  f.rpc.mockImplementation(async (name: string) => {
    if (name === "increment_api_rate") {
      rpcCallIndex++;
      return {
        data: rpcCallIndex === 1 ? ipRatePayload : resyncRatePayload,
        error: null,
      };
    }
    if (name === "consume_parent_recovery") {
      return { data: recovered, error: null };
    }
    return { data: "child-a", error: enrollError };
  });

  f.createUser.mockResolvedValue({ data: { user: { id: "parent-a" } } });
  f.deleteUser.mockResolvedValue({ error: null });
  f.signOut.mockResolvedValue({ error: null });
  f.getUserById.mockResolvedValue({
    data: {
      user: {
        email: "internal@aksis.local",
        app_metadata: { parent_passwordless: true },
      },
    },
  });
  f.generateLink.mockResolvedValue({
    data: { properties: { hashed_token: "server-only" } },
  });
  f.verifyOtp.mockResolvedValue({
    data: {
      session: {
        access_token: "secret-access",
        refresh_token: "secret-refresh",
      },
    },
  });
});

describe("guardian enrollment, sanitization, and verified returning-guardian re-sync", () => {
  it("provisions a unique guardian and returns only CSRF with a cookie", async () => {
    const res = await request(app()).post("/enroll").send(input).expect(201);
    expect(res.body.data).toEqual({ csrf: "csrf" });
    expect(res.headers["set-cookie"]?.[0]).toContain("HttpOnly");
    expect(JSON.stringify(res.body)).not.toContain("secret-access");
    expect(f.rpc).toHaveBeenCalledWith(
      "enroll_parent_portal",
      expect.objectContaining({
        p_phone: "+6281234567890",
        p_nisn: "0012345678",
        p_user_id: "parent-a",
      }),
    );
    expect(f.createUser.mock.calls[0]?.[0]?.app_metadata).toEqual({
      parent_passwordless: true,
    });
  });

  it("does not sign into an existing WA identity using child knowledge alone", async () => {
    existing = { user_id: "another-parent" };
    userRow = { id: "another-parent", is_active: true, deleted_at: null };
    profileRow = { full_name: "Wali Asli Terdaftar" };
    linkRow = { id: "link-1", status: "ACTIVE", verified_at: "2026-10-31T00:00:00Z" };

    const res = await request(app()).post("/enroll").send(input).expect(409);
    expect(res.body.error.code).toBe("PARENT_ACCOUNT_EXISTS");
    expect(f.createUser).not.toHaveBeenCalled();
    expect(f.generateLink).not.toHaveBeenCalled();
  });

  it("does not sign into an existing WA identity when child is not actively linked to that guardian", async () => {
    existing = { user_id: "parent-existing" };
    userRow = { id: "parent-existing", is_active: true, deleted_at: null };
    profileRow = { full_name: "Wali Siswa" };
    linkRow = null;

    await request(app()).post("/enroll").send(input).expect(409);
    expect(f.createUser).not.toHaveBeenCalled();
    expect(f.generateLink).not.toHaveBeenCalled();
  });

  it("re-syncs a verified returning guardian (including legacy invisible Unicode chars in DB) with fail-closed audit before establish", async () => {
    existing = { user_id: "parent-returning" };
    userRow = { id: "parent-returning", is_active: true, deleted_at: null };
    profileRow = { full_name: "\u200BWali\u00A0  Siswa\u202C" };
    linkRow = {
      id: "link-1",
      status: "ACTIVE",
      verified_at: "2026-10-31T08:00:00Z",
    };

    const res = await request(app())
      .post("/enroll")
      .set("user-agent", "Mozilla/5.0 Mobile Safari")
      .send({
        ...input,
        nisn: " 0012 3456 78 ",
        full_name: "wali siswa",
        phone: "\u202A+62 0812-3456-7890\u202C",
      })
      .expect(200);

    expect(res.body.data).toEqual({ csrf: "csrf" });
    expect(res.headers["set-cookie"]?.[0]).toContain("HttpOnly");
    expect(f.createUser).not.toHaveBeenCalled();
    expect(callOrder).toEqual(["audit_logs.insert", "establish"]);
    expect(auditInserts).toHaveLength(1);
    expect(auditInserts[0]).toMatchObject({
      school_id: "school-a",
      actor_user_id: "parent-returning",
      action: "parent.session.resynced",
      resource_type: "parent",
      resource_id: "parent-returning",
      http_status: 200,
    });
    expect(auditInserts[0].metadata.student_id).toBe("child-a");
    expect(auditInserts[0].metadata.ip_hmac).toMatch(/^[a-f0-9]{16}$/);
  });

  it("fails closed without leaking session cookies and signs out minted token if audit_logs insert fails during re-sync", async () => {
    existing = { user_id: "parent-returning" };
    userRow = { id: "parent-returning", is_active: true, deleted_at: null };
    profileRow = { full_name: "Wali Siswa" };
    linkRow = {
      id: "link-1",
      status: "ACTIVE",
      verified_at: "2026-10-31T08:00:00Z",
    };
    auditError = { code: "XX000", message: "audit write failed" };

    const res = await request(app()).post("/enroll").send(input).expect(500);
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(f.signOut).toHaveBeenCalledWith("secret-access", "local");
    expect(callOrder).toEqual(["audit_logs.insert"]);
  });

  it("enforces per-account rate limit (including array RPC payloads) on returning-guardian re-sync attempts", async () => {
    existing = { user_id: "parent-returning" };
    resyncRatePayload = [{ total_hits: 6 }];

    const res = await request(app()).post("/enroll").send(input).expect(429);
    expect(res.body.error.code).toBe("RATE_LIMITED");
    expect(f.generateLink).not.toHaveBeenCalled();
  });

  it("fails closed with 422 QR_TOKEN_INVALID when school relation is missing or inactive", async () => {
    qrRow.schools = null;
    const res1 = await request(app()).post("/enroll").send(input).expect(422);
    expect(res1.body.error.code).toBe("QR_TOKEN_INVALID");

    qrRow.schools = {
      name: "SMA Nonaktif",
      is_active: false,
      status: "INACTIVE",
      deleted_at: null,
    };
    const res2 = await request(app()).post("/enroll").send(input).expect(422);
    expect(res2.body.error.code).toBe("QR_TOKEN_INVALID");
  });

  it("falls back to student_number when primary nisn lookup returns zero rows and passes canonical nisn to RPC", async () => {
    nisnRows = [];
    studentNumberRows = [{ id: "child-b", nisn: "0099887766" }];

    await request(app())
      .post("/enroll")
      .send({ ...input, nisn: "20260123", phone: "81234567890" })
      .expect(201);

    expect(f.rpc).toHaveBeenCalledWith(
      "enroll_parent_portal",
      expect.objectContaining({
        p_nisn: "0099887766",
        p_phone: "+6281234567890",
      }),
    );
  });

  it("does not create an Auth account for incorrect child details and names the QR school in message", async () => {
    nisnRows = [];
    const res = await request(app()).post("/enroll").send(input).expect(422);
    expect(res.body.error.code).toBe("PARENT_LINK_INVALID");
    expect(res.body.error.message).toContain("SMA Negeri 3 Contoh");
    expect(f.createUser).not.toHaveBeenCalled();
  });

  it("compensates Auth creation if transactional enrollment fails", async () => {
    enrollError = { code: "23505" };
    await request(app()).post("/enroll").send(input).expect(409);
    expect(f.deleteUser).toHaveBeenCalledWith("parent-a");
    expect(f.generateLink).not.toHaveBeenCalled();
  });

  it("blocks excessive attempts before child lookup", async () => {
    ipRatePayload = { total_hits: 11 };
    await request(app()).post("/enroll").send(input).expect(429);
    expect(f.from).not.toHaveBeenCalled();
  });

  it("rejects malformed phone numbers with 422 VALIDATION_ERROR and Indonesian fieldErrors (never 500)", async () => {
    const res = await request(app())
      .post("/enroll")
      .send({ ...input, phone: "bad" })
      .expect(422);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details?.fieldErrors?.phone?.[0]).toContain(
      "WhatsApp Indonesia",
    );
    expect(f.rpc).not.toHaveBeenCalled();
  });

  it("does not exchange a used/expired personal QR for a session", async () => {
    recovered = null;
    await request(app())
      .post("/recover-qr")
      .send({ token: input.token })
      .expect(401);
    expect(f.generateLink).not.toHaveBeenCalled();
  });

  it("exchanges a valid personal QR without exposing Auth tokens", async () => {
    const res = await request(app())
      .post("/recover-qr")
      .send({ token: input.token })
      .expect(200);
    expect(res.body.data).toEqual({ csrf: "csrf" });
    expect(f.getUserById).toHaveBeenCalledWith("parent-a");
  });

  it("keeps client and server sanitization helpers in 100% behavioral parity", async () => {
    const sharedModuleUrl = new URL(
      "../../../shared/parent-input.ts",
      import.meta.url,
    ).href;
    const clientInput = await import(sharedModuleUrl);

    const samplesPhones = [
      "081234567890",
      "81234567890",
      "+62 812-3456-7890",
      "\u202A+62 0822.9347.9347\u202C",
      "62085255369505",
    ];
    for (const p of samplesPhones) {
      expect(clientInput.normalizeWhatsApp(p)).toBe(
        serverInput.normalizeWhatsApp(p),
      );
    }

    const sampleNames = [
      "  Andi   Akbar ",
      "\u200BMutmainna\u00A0Dahlan\u202C",
    ];
    for (const n of sampleNames) {
      expect(clientInput.normalizeGuardianName(n)).toBe(
        serverInput.normalizeGuardianName(n),
      );
    }

    expect(clientInput.cleanNisnInput(" \u202A0075-849.305\u202C ")).toBe(
      serverInput.cleanNisnInput(" \u202A0075-849.305\u202C "),
    );
  });
});
