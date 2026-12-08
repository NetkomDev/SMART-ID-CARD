import { isIP } from "node:net";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Request, Router, RequestHandler, Response } from "express";
import type { Session } from "@supabase/supabase-js";
import { config } from "../config.js";
import { ApiError, fromDatabaseError } from "../lib/errors.js";
import { createPublicClient, createServiceClient } from "../lib/supabase.js";
import { sendData } from "../lib/responses.js";
import { asyncHandler } from "../middleware/async-handler.js";
import { validate } from "../middleware/validate.js";
import {
  normalizeGuardianName,
  parentEnrollmentSchema,
  parentRecoverySchema,
} from "../schemas/parent-onboarding.js";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const hmacKey = (scope: string) =>
  createHmac("sha256", config.SUPABASE_SERVICE_ROLE_KEY).update(scope).digest("hex");

const invalid = () =>
  new ApiError(
    422,
    "PARENT_LINK_INVALID",
    "QR atau data anak tidak sesuai. Periksa kembali atau hubungi admin sekolah.",
  );

const invalidQr = () =>
  new ApiError(
    422,
    "QR_TOKEN_INVALID",
    "Kode QR Portal Orang Tua tidak valid, sudah kedaluwarsa, atau telah diganti oleh admin sekolah. Silakan pindai QR terbaru dari sekolah.",
  );

const invalidChild = (schoolName?: string) =>
  new ApiError(
    422,
    "PARENT_LINK_INVALID",
    schoolName
      ? `Data NISN atau Tanggal Lahir anak tidak sesuai dengan daftar siswa aktif di ${schoolName}. Pastikan Anda memindai QR dari sekolah yang benar dan periksa kembali data anak.`
      : "QR atau data anak tidak sesuai. Periksa kembali NISN dan Tanggal Lahir anak atau hubungi admin sekolah.",
  );

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveClientIpKey(req: Request): string {
  // Durable across serverless instances. Never store NISN, DOB, WA or raw QR in rate keys.
  // Vercel overwrites this edge header; outside Vercel rely on Express's trusted proxy configuration.
  const forwarded =
    process.env.VERCEL === "1"
      ? req.header("x-forwarded-for")?.split(",")[0]?.trim()
      : undefined;
  const address = forwarded && isIP(forwarded) ? forwarded : req.ip;
  return hmacKey(`parent-onboard:${address}`);
}

async function checkRateBucket(
  admin: ReturnType<typeof createServiceClient>,
  bucketKey: string,
  windowMs: number,
  maxHits: number,
  limitMessage: string,
): Promise<void> {
  const { data, error } = await admin.rpc("increment_api_rate", {
    p_key: bucketKey,
    p_window_ms: windowMs,
  });
  const bucket = (Array.isArray(data) ? data[0] : data) as
    | { total_hits?: number | string }
    | null
    | undefined;
  const hits = Number(bucket?.total_hits);
  if (error || !Number.isFinite(hits)) {
    throw new ApiError(
      503,
      "SERVER_UNAVAILABLE",
      "Pendaftaran belum tersedia. Hubungi admin sekolah.",
    );
  }
  if (hits > maxHits) {
    throw new ApiError(429, "RATE_LIMITED", limitMessage);
  }
}

const throttle: RequestHandler = asyncHandler(async (req, _res, next) => {
  await checkRateBucket(
    createServiceClient(),
    resolveClientIpKey(req),
    900_000,
    10,
    "Terlalu banyak percobaan. Coba kembali dalam 15 menit.",
  );
  next();
});

export async function mintParentAuthSession(
  userId: string,
  options?: { requirePasswordlessMeta?: boolean },
): Promise<Session> {
  const admin = createServiceClient();
  let accountResult: Awaited<ReturnType<typeof admin.auth.admin.getUserById>>;
  try {
    accountResult = await admin.auth.admin.getUserById(userId);
  } catch {
    throw new ApiError(
      503,
      "SERVER_UNAVAILABLE",
      "Layanan autentikasi sedang sibuk. Coba beberapa saat lagi.",
    );
  }

  const { data: account, error } = accountResult;
  if (error) {
    const status = (error as { status?: number }).status;
    if (!status || status >= 500) {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Layanan autentikasi sedang sibuk. Coba beberapa saat lagi.",
      );
    }
    throw options?.requirePasswordlessMeta
      ? invalid()
      : new ApiError(
          401,
          "AUTH_INVALID",
          "Akun orang tua tidak ditemukan atau telah dinonaktifkan.",
        );
  }

  const user = account?.user as
    | (typeof account.user & {
        deleted_at?: string | null;
        banned_until?: string | null;
      })
    | null;
  const isBanned = Boolean(
    user?.banned_until && Date.parse(user.banned_until) > Date.now(),
  );
  const missingPasswordless = options?.requirePasswordlessMeta
    ? !user?.app_metadata?.parent_passwordless
    : false;
  const missingConfirmed = options?.requirePasswordlessMeta
    ? false
    : !user?.email_confirmed_at && !user?.app_metadata?.parent_passwordless;

  if (
    !user?.email ||
    user.app_metadata?.portal_access ||
    user.deleted_at ||
    isBanned ||
    missingPasswordless ||
    missingConfirmed
  ) {
    throw options?.requirePasswordlessMeta
      ? invalid()
      : new ApiError(401, "AUTH_INVALID", "Akun orang tua tidak aktif.");
  }

  // Retry up to 3 times if concurrent magiclink issuance for the same guardian collides in GoTrue.
  for (let attempt = 0; attempt < 3; attempt++) {
    let linkResult: Awaited<ReturnType<typeof admin.auth.admin.generateLink>>;
    try {
      linkResult = await admin.auth.admin.generateLink({
        type: "magiclink",
        email: user.email,
      });
    } catch {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Sesi belum dapat dibuat. Coba kembali beberapa saat lagi.",
      );
    }
    if (linkResult.error || !linkResult.data?.properties?.hashed_token) {
      if (attempt < 2) {
        await sleep(60 + Math.floor(Math.random() * 80));
        continue;
      }
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Sesi belum dapat dibuat. Minta QR pribadi kepada admin.",
      );
    }

    let otpResult: Awaited<
      ReturnType<ReturnType<typeof createPublicClient>["auth"]["verifyOtp"]>
    >;
    try {
      otpResult = await createPublicClient().auth.verifyOtp({
        token_hash: linkResult.data.properties.hashed_token,
        type: "magiclink",
      });
    } catch {
      throw new ApiError(
        503,
        "SERVER_UNAVAILABLE",
        "Sesi belum dapat diperbarui saat ini. Coba kembali.",
      );
    }
    if (!otpResult.error && otpResult.data?.session) {
      return otpResult.data.session;
    }
    if (attempt < 2) {
      await sleep(60 + Math.floor(Math.random() * 80));
    }
  }

  throw new ApiError(
    503,
    "SERVER_UNAVAILABLE",
    "Sesi belum dapat dibuat. Minta QR pribadi kepada admin.",
  );
}

type QrSchoolRow = {
  name: string;
  is_active: boolean;
  status: string;
  deleted_at: string | null;
};

type QrTokenRow = {
  school_id: string;
  expires_at: string | null;
  revoked_at: string | null;
  role_code: string;
  schools?: QrSchoolRow | QrSchoolRow[] | null;
};

type StudentLookupRow = {
  id: string;
  nisn: string | null;
};

export function mountParentOnboarding(
  router: Router,
  establish: (
    res: Response,
    session: Session,
    userId?: string,
  ) => Promise<string> | string,
) {
  router.post(
    "/enroll",
    validate({ body: parentEnrollmentSchema }),
    throttle,
    asyncHandler(async (req, res) => {
      const { token, nisn, date_of_birth, full_name, phone } = req.body as {
        token: string;
        nisn: string;
        date_of_birth: string;
        full_name: string;
        phone: string;
      };
      const admin = createServiceClient();

      const { data: rawQr, error: qError } = await admin
        .from("qr_access_tokens")
        .select(
          "school_id,expires_at,revoked_at,role_code,schools(name,is_active,status,deleted_at)",
        )
        .eq("token_hash", hash(token))
        .maybeSingle();
      if (qError) throw fromDatabaseError(qError);

      const q = rawQr as QrTokenRow | null;
      const school = Array.isArray(q?.schools) ? q.schools[0] : q?.schools;
      if (
        !q ||
        q.role_code !== "PARENT" ||
        q.revoked_at ||
        (q.expires_at && Date.parse(q.expires_at) <= Date.now()) ||
        !school ||
        !school.is_active ||
        school.status !== "ACTIVE" ||
        Boolean(school.deleted_at)
      ) {
        throw invalidQr();
      }

      const findStudentBy = async (column: "nisn" | "student_number") => {
        const { data, error } = await admin
          .from("students")
          .select("id,nisn")
          .eq("school_id", q.school_id)
          .eq(column, nisn)
          .eq("date_of_birth", date_of_birth)
          .eq("is_active", true)
          .is("deleted_at", null)
          .limit(2);
        if (error) throw fromDatabaseError(error);
        return (data ?? []) as StudentLookupRow[];
      };

      let matches = await findStudentBy("nisn");
      if (matches.length === 0) {
        matches = await findStudentBy("student_number");
      }
      if (matches.length !== 1) throw invalidChild(school.name);
      const child = matches[0]!;

      const { data: existing, error: identityError } = await admin
        .from("parent_portal_identities")
        .select("user_id")
        .eq("school_id", q.school_id)
        .eq("phone", phone)
        .maybeSingle();
      if (identityError) throw fromDatabaseError(identityError);

      if (existing) {
        await checkRateBucket(
          admin,
          hmacKey(`parent-resync:${existing.user_id}`),
          900_000,
          5,
          "Terlalu banyak percobaan masuk ulang pada nomor WA ini. Coba kembali dalam 15 menit.",
        );

        const [userRes, profileRes, linkRes] = await Promise.all([
          admin
            .from("users")
            .select("id,is_active,deleted_at")
            .eq("id", existing.user_id)
            .maybeSingle(),
          admin
            .from("parent_profiles")
            .select("full_name")
            .eq("user_id", existing.user_id)
            .maybeSingle(),
          admin
            .from("parent_student_links")
            .select("id,status,verified_at")
            .eq("school_id", q.school_id)
            .eq("parent_user_id", existing.user_id)
            .eq("student_id", child.id)
            .eq("status", "ACTIVE")
            .maybeSingle(),
        ]);
        if (userRes.error) throw fromDatabaseError(userRes.error);
        if (profileRes.error) throw fromDatabaseError(profileRes.error);
        if (linkRes.error) throw fromDatabaseError(linkRes.error);

        const userRow = userRes.data as {
          id: string;
          is_active: boolean;
          deleted_at: string | null;
        } | null;
        const profileRow = profileRes.data as {
          full_name: string | null;
        } | null;
        const linkRow = linkRes.data as {
          id: string;
          status: string;
          verified_at: string | null;
        } | null;

        const isVerifiedReturningGuardian =
          userRow?.is_active === true &&
          !userRow.deleted_at &&
          Boolean(profileRow?.full_name) &&
          normalizeGuardianName(profileRow!.full_name!) ===
            normalizeGuardianName(full_name) &&
          linkRow?.status === "ACTIVE" &&
          Boolean(linkRow.verified_at);

        if (!isVerifiedReturningGuardian) {
          throw new ApiError(
            409,
            "PARENT_ACCOUNT_EXISTS",
            "Nomor WhatsApp ini sudah terdaftar di sekolah ini, namun Nama Lengkap Wali atau data anak tidak sesuai dengan pendaftaran awal. Pastikan Nama Lengkap Wali sama persis seperti saat pertama mendaftar, atau minta QR Pemulihan Pribadi kepada admin sekolah.",
          );
        }

        const session = await mintParentAuthSession(existing.user_id, {
          requirePasswordlessMeta: true,
        });

        const ipKey = resolveClientIpKey(req);
        const ua = String(req.header("user-agent") ?? "").slice(0, 120);
        const { error: auditError } = await admin.from("audit_logs").insert({
          school_id: q.school_id,
          actor_user_id: existing.user_id,
          action: "parent.session.resynced",
          resource_type: "parent",
          resource_id: existing.user_id,
          route: "/api/v1/parent/session/enroll",
          http_status: 200,
          metadata: {
            student_id: child.id,
            source: "SCHOOL_QR_RESYNC",
            ip_hmac: ipKey.slice(0, 16),
            ua,
          },
        });
        if (auditError) {
          try {
            await admin.auth.admin.signOut(session.access_token, "local");
          } catch {
            /* Best-effort compensation before fail-closed abort */
          }
          throw fromDatabaseError(auditError);
        }

        const csrf = await establish(res, session, existing.user_id);
        sendData(res, { csrf }, 200);
        return;
      }

      const canonicalNisn = child.nisn?.trim();
      if (!canonicalNisn) throw invalidChild(school.name);

      const { data: account, error: accountError } =
        await admin.auth.admin.createUser({
          email: `guardian_${randomBytes(24).toString("hex")}@aksis.local`,
          password: randomBytes(48).toString("base64url"),
          email_confirm: true,
          app_metadata: { parent_passwordless: true },
          user_metadata: { full_name },
        });
      if (accountError || !account.user) {
        throw new ApiError(
          503,
          "SERVER_UNAVAILABLE",
          "Akun wali belum dapat dibuat.",
        );
      }
      const { error: enrollError } = await admin.rpc("enroll_parent_portal", {
        p_token_hash: hash(token),
        p_user_id: account.user.id,
        p_nisn: canonicalNisn,
        p_dob: date_of_birth,
        p_name: full_name,
        p_phone: phone,
      });
      if (enrollError) {
        await admin.auth.admin.deleteUser(account.user.id);
        if (enrollError.code === "23505") {
          throw new ApiError(
            409,
            "PARENT_ACCOUNT_EXISTS",
            "Nomor WA sudah terdaftar. Minta QR pribadi kepada admin sekolah.",
          );
        }
        throw invalidChild(school.name);
      }
      const csrf = await establish(
        res,
        await mintParentAuthSession(account.user.id, {
          requirePasswordlessMeta: true,
        }),
        account.user.id,
      );
      sendData(res, { csrf }, 201);
    }),
  );

  router.post(
    "/recover-qr",
    validate({ body: parentRecoverySchema }),
    throttle,
    asyncHandler(async (req, res) => {
      const { data: userId, error } = await createServiceClient().rpc(
        "consume_parent_recovery",
        { p_hash: hash(req.body.token) },
      );
      if (error) throw fromDatabaseError(error);
      if (!userId) {
        throw new ApiError(
          401,
          "PORTAL_ACCESS_INVALID",
          "QR pribadi tidak valid, sudah digunakan, atau kedaluwarsa. Minta QR baru kepada admin.",
        );
      }
      const csrf = await establish(
        res,
        await mintParentAuthSession(userId, { requirePasswordlessMeta: true }),
        userId,
      );
      sendData(res, { csrf });
    }),
  );
}
