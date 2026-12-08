# Spesifikasi Teknis: Perbaikan Umpan Balik Pendaftaran & Sinkronisasi Ulang Akun Wali pada PWA Orang Tua

- **Status:** `APPROVED` (Disetujui oleh Goldfish Security Critic & Goldfish Readiness Auditor — 0 BLOCKER, 0 MAJOR)
- **Tanggal:** 9 Desember 2026
- **Lingkungan & Dependensi Terverifikasi:**
  - Node.js `>=22.12.0`, Express `^5.1.0`, TypeScript `^5.9.2`, Zod `^4.1.8` (`package.json` baris 75 — mendukung penuh `z.iso.date()`).
  - PostgreSQL / Supabase dengan fungsi RPC eksisting:
    - `public.increment_api_rate(p_key text, p_window_ms int) returns jsonb` (`supabase/migrations/202610300006_distributed_limits.sql` — mewajibkan `p_key ~ '^[a-f0-9]{64}$'` dan mengembalikan `jsonb_build_object('total_hits', b.total_hits, 'reset_at', b.reset_at)`).
    - `public.enroll_parent_portal(p_token_hash text, p_user_id uuid, p_nisn text, p_dob date, p_name text, p_phone text) returns uuid` (`supabase/migrations/202610310001_parent_qr_onboarding.sql` — mencocokkan siswa via `WHERE s.school_id = q.school_id AND s.nisn = p_nisn AND s.date_of_birth = p_dob AND s.is_active AND s.deleted_at IS NULL`, serta memeriksa `p_phone ~ '^\+628[0-9]{8,11}$'`).
    - Constraint tabel `public.parent_portal_identities`: `CHECK (phone ~ '^\+628[0-9]{8,11}$')` dan `UNIQUE (school_id, phone)`.
    - Tabel `public.audit_logs`: kolom `NOT NULL` terdiri dari `id` (default `gen_random_uuid()`), `school_id` (`uuid`), `action` (`varchar`), `resource_type` (`varchar`), `metadata` (`jsonb`, default `'{}'::jsonb`), dan `occurred_at` (default `now()`); kolom opsional `actor_user_id`, `resource_id`, `request_id`, `route`, `http_status`, `before_data`, `after_data`.
  - Fakta Data Produksi Terverifikasi (Desember 2026):
    - `0` siswa aktif memiliki `nisn IS NULL` atau kosong, dan `0` siswa aktif memiliki `student_number` non-digit di luar `^[0-9]{4,20}$`.
    - `0` akun wali terdaftar di `parent_portal_identities` kehilangan `raw_app_meta_data->>'parent_passwordless' = 'true'` di `auth.users`, dan seluruh tautan aktif memiliki `parent_student_links.verified_at IS NOT NULL`.
- **Komponen Terdampak:**
  - `apps/shared/parent-input.ts` *(file helper bersama baru untuk sanitasi karakter tak terlihat & normalisasi input wali)*
  - `apps/api/src/schemas/parent-onboarding.ts`
  - `apps/api/src/routes/parent-onboarding.ts`
  - `apps/api/src/routes/parent-onboarding.test.ts`
  - `apps/shared/parent-session.ts`
  - `apps/parent-pwa/src/main.ts`
  - `apps/parent-pwa/src/styles.css`
  - `tooling/test-parent-onboarding.mjs`

---

## 1. Context & Goals

### 1.1 Temuan Audit Forensik
Orang tua siswa melaporkan bahwa saat mengisi seluruh data anak (NISN, Tanggal Lahir), Nama Lengkap Orang Tua/Wali, serta Nomor WhatsApp pada layar pendaftaran PWA Orang Tua (`#parent-login`) lalu menekan tombol **"Daftar dan masuk"**, aplikasi gagal masuk **tanpa menampilkan pemberitahuan masalah apa pun**.

Hasil investigasi kode sumber dan basis data produksi menemukan 5 akar masalah yang saling berkaitan:

1. **Pesan Galat Tidak Terlihat di Layar HP (Off-Screen & Tanpa Kontras Visual):**
   - Pada `apps/parent-pwa/src/main.ts` (baris 723–744), `<p id="auth-message" role="status">` diletakkan **di bagian paling atas kartu**, di atas keempat kolom input dan teks bantuan, dengan warna abu-abu biasa (`color: var(--muted)` tanpa bingkai merah, tanpa ikon, tanpa `scrollIntoView`, tanpa kotak galat di dekat tombol **"Daftar dan masuk"**, dan tanpa *toast*).
   - Di layar ponsel, saat orang tua menggulir ke bawah dan menekan **"Daftar dan masuk"**, `#auth-message` berada di luar area pandang atas (*scrolled off-screen*) dan teks tombol tidak menunjukkan indikator proses yang jelas.
2. **Validasi HTML5 Bawaan Browser Memblokir Submit Secara Diam-Diam (`pattern` & `max` UTC):**
   - `<input name="nisn" pattern="[0-9]{4,20}" required>` menolak spasi atau karakter arah Unicode tak terlihat hasil salin-tempel WhatsApp (`\u200B-\u200F`, `\u202A-\u202E`, `\u2066-\u2069`, `\uFEFF`, `\u00A0`). Saat kolom `nisn` di atas gagal validasi HTML5 sementara layar sedang tergulir di bagian bawah, WebView seluler sering kali tidak merender balon *tooltip* bawaan dan `form.onsubmit` tidak pernah dipanggil.
   - Atribut `max="${new Date().toISOString().slice(0,10)}"` memakai tanggal UTC, bukan tanggal zona waktu lokal perangkat.
3. **Detail Validasi Zod Tertelan Menjadi `"Invalid request body"` & Normalisasi Nomor WA Ketat:**
   - Middleware `apps/api/src/middleware/validate.ts` membungkus kegagalan Zod ke `ApiError(422, "VALIDATION_ERROR", "Invalid request body", result.error.flatten())`. `ParentSession.parse()` di `apps/shared/parent-session.ts` hanya membaca `body?.error?.message` dan mengabaikan array string di `body?.error?.details?.fieldErrors`.
   - `normalizeWhatsApp()` belum membersihkan karakter arah Unicode hasil salin nomor dari WhatsApp (`\u202A+62 822-9347-9347\u202C`), titik pemisah (`0822.9347.9347`), awalan ganda `+6208...` / `6208...`, maupun ketikan tanpa angka `0` di depan (`82293479347`).
4. **Penolakan `409 PARENT_ACCOUNT_EXISTS` terhadap Orang Tua Lama yang Cookie 7-Harinya Sudah Kedaluwarsa:**
   - Pada `public.api_rate_buckets`, tercatat `total_hits = 3` pada `2026-12-08T17:11:48Z` (`01:11:48 WITA`) tanpa baris baru di `auth.users` maupun `audit_logs`, membuktikan bahwa permintaan mencapai `POST /api/v1/parent/session/enroll` dan tertolak sebelum `enroll_parent_portal`.
   - Wali yang mendaftar pada Oktober–November 2026 sebelumnya memakai cookie sesi 7 hari yang sudah kedaluwarsa sebelum fitur *device vault* 6 bulan tayang. Ketika wali yang sama memindai ulang QR Portal Orang Tua sekolah dan mengisi kembali data anaknya + nama wali + nomor WA yang sama, endpoint `/enroll` langsung melempar `409 PARENT_ACCOUNT_EXISTS`.
5. **Kehilangan `enrollmentToken` Saat Reload / `hashchange` & Gangguan Modal Instalasi PWA:**
   - `ParentSession.start()` menghapus `#token=...` dari URL (`history.replaceState`) dan hanya menyimpan `this.enrollmentToken` di memori JS sehingga hilang saat tab dimuat ulang.
   - Tidak ada pendengar `hashchange` di `window` bila tab `/parent/` sudah terbuka, dan `promptOrOfferInstall()` langsung membuka `<dialog id="aksis-install">` di atas `#parent-login` sebelum orang tua sempat mengisi formulir.

### 1.2 Tujuan Desain (Goals)
1. **Umpan Balik Galat & Proses yang Pasti Terlihat (Zero-Silent-Failure UX):**
   - Merender kotak peringatan merah berkonflik-kontras tinggi (`#auth-error-box`, `role="alert"`) **tepat di atas tombol `"Daftar dan masuk"`**, memperbarui `#auth-message` di bagian atas kartu, dan menampilkan *toast* galat di bagian **atas** layar (bebas XSS via `.textContent`, tidak tertutup papan ketik virtual, dan tanpa `role="alert"` ganda).
   - Menggunakan `<form id="parent-login" novalidate>` dengan sanitasi otomatis dan pra-validasi Bahasa Indonesia yang eksplisit.
2. **Sinkronisasi Ulang Wali Terdaftar Secara Aman (Verified Returning-Guardian Re-Sync):**
   - Mengizinkan wali yang sudah terdaftar di `parent_portal_identities` untuk masuk kembali dan mendapatkan cookie + *device vault* 6 bulan (185 hari) melalui formulir QR Sekolah **hanya jika kelima faktor berikut terpenuhi secara bersamaan**:
     1. Token QR Sekolah valid (`role_code = 'PARENT'`, belum dicabut, belum kedaluwarsa) **dan** relasi sekolah terbukti aktif (`is_active = true`, `status = 'ACTIVE'`, `deleted_at IS NULL` — **fail-closed**).
     2. Tepat 1 siswa aktif ditemukan di sekolah pemilik QR berdasarkan kecocokan `nisn` (atau fallback `student_number` jika kueri `nisn` menghasilkan 0 baris) **dan** `date_of_birth`.
     3. Nomor WhatsApp terdaftar di `parent_portal_identities` pada `school_id` tersebut dan menunjuk ke `public.users` aktif (`is_active = true`, `deleted_at IS NULL`).
     4. Akun wali tersebut sudah memiliki tautan aktif terverifikasi (`parent_student_links` dengan `status = 'ACTIVE'` dan `verified_at IS NOT NULL`) ke `child.id` di `school_id` tersebut.
     5. Nama wali yang dikirim cocok secara identik setelah normalisasi Unicode & pembersihan karakter tak terlihat (`normalizeGuardianName(profileRow.full_name) === normalizeGuardianName(full_name)`) dengan `parent_profiles.full_name`.
   - Melindungi jalur *re-sync* dengan pembatas laju per-akun wali (`parent-resync:<user_id>`, maksimal 5 percobaan per 15 menit, **fail-closed**) selain pembatas laju per-IP (`throttle`, maksimal 10 percobaan per 15 menit), serta menerapkan **fail-closed durable audit** (`parent.session.resynced` dengan metadata jejak keamanan non-PII) **sebelum** `establish(res, ...)` menulis cookie/vault.
3. **Pesan Diagnostik Spesifik Tanpa Kebocoran Lintas-Sekolah & Bebas XSS:**
   - Membedakan galat QR tidak valid (`QR_TOKEN_INVALID`) dari ketidakcocokan data siswa di sekolah pemilik QR (`PARENT_LINK_INVALID`, menyertakan nama sekolah pemilik QR tanpa kueri ke sekolah lain dan tanpa memisahkan galat NISN vs Tanggal Lahir), serta merender seluruh teks galat ke DOM menggunakan `.textContent`.
4. **Matriks Transisi State `enrollmentToken` yang Deterministik:**
   - Mengelola `aksis.parent.enroll_token` di `sessionStorage` (tidak pernah di `localStorage`) dengan aturan prioritas yang tegas terhadap sesi 6 bulan aktif, membersihkan token mati saat `QR_TOKEN_INVALID` atau setelah autentikasi berhasil, mendukung `hashchange` dengan *single-flight guard*, dan menunda modal instalasi PWA hingga pengguna keluar dari layar formulir pendaftaran.

### 1.3 Batasan Risiko & Keamanan (Constraints & Threat Mitigation)
- **Tanpa Rahasia di `localStorage`:** Token QR mentah (`token` / `parent_recovery`), JWT Supabase, maupun refresh token tidak pernah disimpan di `localStorage`.
- **Mitigasi Risiko Data Semi-Publik pada Re-Sync Tanpa OTP:** Karena arsitektur Portal Orang Tua bersifat *passwordless* tanpa gateway OTP WhatsApp (sesuai pemberitahuan eksplisit pada UI: *"Nomor belum diverifikasi melalui WhatsApp"*), jalur *re-sync* dibatasi ketat hanya untuk pasangan `(wali, siswa)` yang **sudah tertaut aktif sebelumnya**, wajib mencocokkan nama lengkap wali terdaftar + nomor WA terdaftar + NISN + Tanggal Lahir + QR aktif sekolah, dibatasi maksimal 5 percobaan / 15 menit per `user_id`, dan selalu menulis jejak audit ke `public.audit_logs` beserta hash HMAC IP terpotong (`ip_hmac`, 16 karakter hex, bukan IP mentah) dan `user_agent` terpotong (maks 120 karakter) untuk kebutuhan audit keamanan sekolah. Apabila sebuah HP hilang/dicuri, admin sekolah tetap menggunakan mekanisme **QR Pemulihan Pribadi** (`consume_parent_recovery`) yang mencabut seluruh sesi lama wali di `parent_revoked_sessions`.

---

## 2. Architecture & Data Flow

### 2.1 Diagram Alur Pendaftaran & Sinkronisasi Ulang (`POST /api/v1/parent/session/enroll`)

```text
[PWA Orang Tua: <form id="parent-login" novalidate>]
   │
   ├─ 1. Pra-validasi & Sanitasi Klien (menggunakan helper bersama apps/shared/parent-input.ts):
   │     - stripInvisible(): ganti \u00A0 -> " ", hapus [\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]
   │     - NISN (name="nisn"): stripInvisible + hapus [\s.-] -> wajib /^\d{4,20}$/
   │     - Tanggal Lahir (name="date_of_birth"): wajib /^\d{4}-\d{2}-\d{2}$/ & <= getLocalTodayIso()
   │     - Nama Wali (name="full_name"): normalizeWhitespace(stripInvisible) -> wajib 3..200 karakter
   │     - Nomor WA (name="phone"): normalizeWhatsAppInput() (+6208.., +628.., 6208.., 628.., 08.., 8..)
   │       -> wajib menghasilkan +628\d{8,11}
   │     - Token QR: pastikan portal.enrollmentToken /^[a-f0-9]{64}$/ tersedia
   │     (Gagal -> sorot input .input-invalid, tulis .textContent ke #auth-error-box, #auth-message, & toast atas)
   │
   ▼
[POST /api/v1/parent/session/enroll]
   │
   ├─ 2. Middleware validate({ body: parentEnrollmentSchema }) [Zod v4.1.8]:
   │     - Sanitasi identik di server; kegagalan phone ditangkap via ctx.addIssue (422 VALIDATION_ERROR, BUKAN 500).
   │
   ├─ 3. Middleware throttle (IP HMAC):
   │     - increment_api_rate(hmacKey("parent-onboard:" + address), 900_000)
   │     - Normalisasi array/objek bucket -> !Number.isFinite(hits) => 503; hits > 10 => 429 RATE_LIMITED.
   │
   ├─ 4. Verifikasi Token QR & Status Sekolah (FAIL-CLOSED):
   │     - SELECT school_id, expires_at, revoked_at, role_code, schools(name, is_active, status, deleted_at)
   │       FROM qr_access_tokens WHERE token_hash = sha256(token)
   │     - Normalisasi school = Array.isArray(q?.schools) ? q.schools[0] : q?.schools
   │     - Jika !q || role_code !== "PARENT" || revoked_at || expired || !school || !school.is_active
   │       || school.status !== "ACTIVE" || school.deleted_at:
   │       => 422 QR_TOKEN_INVALID
   │
   ├─ 5. Pencocokan Deterministik Siswa Aktif di Sekolah Pemilik QR (q.school_id):
   │     - Kueri 1: SELECT id, nisn FROM students WHERE school_id = q.school_id AND nisn = nisn
   │                AND date_of_birth = date_of_birth AND is_active = true AND deleted_at IS NULL LIMIT 2
   │     - Jika Kueri 1 menghasilkan 0 baris, jalankan Kueri 2 (fallback student_number):
   │                SELECT id, nisn FROM students WHERE school_id = q.school_id AND student_number = nisn
   │                AND date_of_birth = date_of_birth AND is_active = true AND deleted_at IS NULL LIMIT 2
   │     - Jika hasil akhir !== 1 baris (0 baris atau >1 baris ambigu):
   │       => 422 PARENT_LINK_INVALID (menyertakan school.name)
   │
   ├─ 6. Pemeriksaan Identitas Nomor WhatsApp di Sekolah Tersebut:
   │     - SELECT user_id FROM parent_portal_identities WHERE school_id = q.school_id AND phone = phone
   │
   ├───► [CABANG A: Belum Terdaftar (existing == null)]
   │       - Validasi canonicalNisn = child.nisn?.trim(); jika kosong => 422 PARENT_LINK_INVALID
   │       - Buat akun passwordless di Supabase Auth (guardian_<rand>@aksis.local)
   │       - Panggil RPC enroll_parent_portal(..., p_nisn: canonicalNisn, ...)
   │         (Jika gagal -> deleteUser; code === "23505" => 409 PARENT_ACCOUNT_EXISTS; lainnya => 422)
   │       - session = await mintParentAuthSession(account.user.id, { requirePasswordlessMeta: true })
   │       - csrf = await establish(res, session, account.user.id)
   │       - HTTP 201 { success: true, data: { csrf } } + Set-Cookie + X-Parent-Vault
   │
   └───► [CABANG B: Sudah Terdaftar (existing.user_id ditemukan)]
           - 6B.1 Rate-limit per-akun wali (FAIL-CLOSED):
             increment_api_rate(hmacKey("parent-resync:" + existing.user_id), 900_000)
             -> error / !Number.isFinite(hits) => 503 SERVER_UNAVAILABLE
             -> hits > 5 => 429 RATE_LIMITED
           - 6B.2 Verifikasi 3 tabel akun & tautan:
             1) public.users (id = existing.user_id) -> wajib is_active === true && deleted_at === null
             2) public.parent_profiles (user_id = existing.user_id) -> wajib
                normalizeGuardianName(profileRow.full_name) === normalizeGuardianName(full_name)
             3) public.parent_student_links (school_id = q.school_id, parent_user_id = existing.user_id,
                student_id = child.id, status = 'ACTIVE') -> wajib ditemukan & verified_at !== null
             - Jika SALAH SATU tidak terpenuhi => 409 PARENT_ACCOUNT_EXISTS
           - 6B.3 Mint sesi Auth:
             session = await mintParentAuthSession(existing.user_id, { requirePasswordlessMeta: true })
             (Jika akun Auth diblokir/dihapus/bukan passwordless -> melempar 422 PARENT_LINK_INVALID;
              jika GoTrue gangguan -> melempar 503 SERVER_UNAVAILABLE)
           - 6B.4 Tulis Durable Audit Log SEBELUM establish() (FAIL-CLOSED):
             INSERT INTO public.audit_logs (
               school_id, actor_user_id, action, resource_type, resource_id, route, http_status, metadata
             ) VALUES (
               q.school_id, existing.user_id, 'parent.session.resynced', 'parent', existing.user_id,
               '/api/v1/parent/session/enroll', 200,
               { student_id: child.id, source: 'SCHOOL_QR_RESYNC', ip_hmac: ipKey.slice(0, 16), ua: uaSlice }
             )
             - Jika auditError:
               Cabut sesi yang telanjur di-mint (kompensasi via parent_revoked_sessions / admin.signOut)
               dan lempar fromDatabaseError(auditError) SEBELUM establish() menulis header apa pun!
           - 6B.5 Tulis Cookie & Device Vault 6 Bulan:
             csrf = await establish(res, session, existing.user_id)
             HTTP 200 { success: true, data: { csrf } } + Set-Cookie + X-Parent-Vault
```

### 2.2 Modul Sanitasi Bersama & Skema Validasi Zod v4

#### A. Modul Sanitasi Klien (`apps/shared/parent-input.ts`) & Server (`apps/api/src/schemas/parent-onboarding.ts`)
Karena `apps/api/tsconfig.json` mengunci `"rootDir": "src"`, kode di dalam `apps/api/src/` tidak boleh mengimpor dari luar `apps/api/src/`. Oleh karena itu:
1. `apps/api/src/schemas/parent-onboarding.ts` mengekspor `stripInvisible`, `cleanNisnInput`, `cleanFullNameInput`, `normalizeGuardianName`, dan `normalizeWhatsApp` untuk seluruh kebutuhan backend (`apps/api`).
2. `apps/shared/parent-input.ts` mengekspor fungsi sanitasi yang 100% identik ditambah `getLocalTodayIso` untuk kebutuhan frontend (`apps/parent-pwa`), dan kesamaan output kedua modul diverifikasi secara langsung di dalam unit test Vitest (`apps/api/src/routes/parent-onboarding.test.ts`).

Definisi fungsi eksak:
- `stripInvisible(value: string): string`:
  ```ts
  export function stripInvisible(value: string): string {
    return value
      .replace(/\u00A0/g, " ")
      .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, "");
  }
  ```
- `cleanNisnInput(value: string): string`:
  `stripInvisible(value).trim().replace(/[\s.-]/g, "")`
- `cleanFullNameInput(value: string): string`:
  `stripInvisible(value).normalize("NFKC").trim().replace(/\s+/g, " ")`
- `normalizeGuardianName(value: string): string`:
  `cleanFullNameInput(value).toLowerCase()`
- `normalizeWhatsApp(value: string): string`:
  ```ts
  export function normalizeWhatsApp(value: string): string {
    const cleaned = stripInvisible(value).trim().replace(/[\s().-]/g, "");
    let local = "";
    if (cleaned.startsWith("+620")) local = cleaned.slice(4);
    else if (cleaned.startsWith("+62")) local = cleaned.slice(3);
    else if (cleaned.startsWith("620")) local = cleaned.slice(3);
    else if (cleaned.startsWith("62")) local = cleaned.slice(2);
    else if (cleaned.startsWith("0")) local = cleaned.slice(1);
    else if (cleaned.startsWith("8")) local = cleaned;
    if (!/^8\d{8,11}$/.test(local)) {
      throw new Error("Gunakan nomor WhatsApp Indonesia yang valid, misalnya 081234567890.");
    }
    return `+62${local}`;
  }
  ```
  *(Catatan keselarasan skema DB: pola `/^8\d{8,11}$/` menghasilkan `+628\d{8,11}` yang sesuai persis dengan constraint PostgreSQL `parent_portal_identities_phone_check: phone ~ '^\+628[0-9]{8,11}$'`).*
- `getLocalTodayIso(now = new Date()): string`:
  ```ts
  export function getLocalTodayIso(now = new Date()): string {
    const y = String(now.getFullYear());
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  ```

#### B. Skema Server: `apps/api/src/schemas/parent-onboarding.ts` (Zod `^4.1.8`)
- Wajib membungkus `normalizeWhatsApp` dengan `try / catch` + `ctx.addIssue` agar **tidak pernah** melempar unhandled runtime `Error` (`HTTP 500`), melainkan selalu menghasilkan `ZodError` (`HTTP 422 VALIDATION_ERROR` dengan `details.fieldErrors.phone`):
  ```ts
  const phone = z.string().max(60, "Nomor WhatsApp terlalu panjang.").transform((value, ctx) => {
    try {
      return normalizeWhatsApp(value);
    } catch (error) {
      ctx.addIssue({ code: "custom", message: (error as Error).message });
      return z.NEVER;
    }
  });

  const maxServerIsoDate = () =>
    new Date(Date.now() + 14 * 60 * 60 * 1000).toISOString().slice(0, 10);

  export const parentEnrollmentSchema = z.object({
    token: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{64}$/, "Sesi Kode QR pendaftaran tidak valid. Silakan pindai ulang QR Portal Orang Tua dari sekolah."),
    nisn: z
      .string()
      .transform(cleanNisnInput)
      .pipe(z.string().regex(/^\d{4,20}$/, "NISN anak harus berupa 4 hingga 20 digit angka.")),
    date_of_birth: z.iso
      .date("Tanggal lahir anak wajib diisi dengan format tanggal yang benar.")
      .refine((val) => val <= maxServerIsoDate(), "Tanggal lahir anak tidak boleh berada di masa depan."),
    full_name: z
      .string()
      .transform(cleanFullNameInput)
      .pipe(
        z
          .string()
          .min(3, "Nama lengkap orang tua/wali minimal 3 karakter.")
          .max(200, "Nama lengkap orang tua/wali maksimal 200 karakter."),
      ),
    phone,
  }).strict();
  ```

### 2.3 Matriks State `enrollmentToken`, Resolusi Galat Zod, & Batas Galat Jaringan (`apps/shared/parent-session.ts`)

1. **Penyimpanan Sementara `SS_ENROLL_TOKEN_KEY = "aksis.parent.enroll_token"` di `sessionStorage`:**
   - Dibungkus helper `readSessionEnrollToken()`, `writeSessionEnrollToken(token)`, `clearSessionEnrollToken()` di dalam `try/catch` (tidak pernah menyentuh `localStorage`).
   - **Matriks Transisi State Eksplisit di `ParentSession.start()`:**

     | Token Baru di URL (`#token` / `?token`) | Token Tersimpan di `sessionStorage` | Status Sesi Perangkat (Cookie / Vault 6 Bulan) | Perilaku `ParentSession.start()` |
     | :--- | :--- | :--- | :--- |
     | **Ada** (`/^[a-f0-9]{64}$/`) | Apa pun | Apa pun | Simpan ke `this.enrollmentToken` & `writeSessionEnrollToken()`, bersihkan URL dengan `history.replaceState`, langsung kembalikan `"unauthenticated"` agar `#parent-login` tampil (pengguna sengaja memindai QR pendaftaran baru). |
     | Tidak ada (`#parent_recovery` atau `access_token` ada) | Apa pun | Apa pun | Bersihkan `this.enrollmentToken = ""` & `clearSessionEnrollToken()`, jalankan alur pemulihan. |
     | Tidak ada | **Ada** (`/^[a-f0-9]{64}$/`) | **Sesi Aktif Valid** (`!isSessionLocked()` & `/csrf` atau `/resume` + `/context` sukses) | Begitu `/parent/session/context` berhasil (`"authenticated"`), bersihkan residu `this.enrollmentToken = ""` & `clearSessionEnrollToken()` lalu kembalikan `"authenticated"`. |
     | Tidak ada | **Ada** (`/^[a-f0-9]{64}$/`) | **Tidak Ada Sesi Aktif** (`isSessionLocked()` atau `/csrf` + `/resume` mengembalikan `401`/`403`) | Pulihkan `this.enrollmentToken = sessionToken` lalu kembalikan `"unauthenticated"` sehingga formulir `#parent-login` tetap bertahan setelah tab dimuat ulang (*reload*). |
     | Tidak ada | Tidak ada | Tidak Ada Sesi Aktif | `this.enrollmentToken = ""`, kembalikan `"unauthenticated"` (tampil layar instruksi pindai QR). |

   - **Pembersihan pada `enroll()` dan `logout()`:**
     - Di awal `enroll(body)`: jika `!this.enrollmentToken`, coba `this.enrollmentToken = readSessionEnrollToken()`. Jika tetap `!/^[a-f0-9]{64}$/.test(this.enrollmentToken)`, lempar `new PortalError("Sesi Kode QR pendaftaran tidak ditemukan atau sudah berakhir. Silakan pindai ulang QR Portal Orang Tua dari sekolah.", 422, "QR_TOKEN_MISSING")`.
     - Jika `this.publicRequest("enroll", ...)` melempar `PortalError` dengan `error.code === "QR_TOKEN_INVALID"`, segera jalankan `this.enrollmentToken = ""` dan `clearSessionEnrollToken()` agar token QR yang sudah dicabut/mati tidak tertahan di `sessionStorage`, lalu lempar kembali `PortalError` tersebut agar UI menampilkan pesan galatnya.
     - Jika `this.publicRequest("enroll", ...)` berhasil: jalankan `this.enrollmentToken = ""` dan `clearSessionEnrollToken()` sebelum memanggil `this.start()`.
     - Di `logout()`: jalankan `this.enrollmentToken = ""` dan `clearSessionEnrollToken()`.

2. **Ekstraksi Array `fieldErrors` Zod di `ParentSession.parse()`:**
   - Pada `validate.ts`, `result.error.flatten()` menghasilkan `{ formErrors: string[], fieldErrors: Record<string, string[] | undefined> }`.
   - Fungsi `resolveApiErrorMessage(errObj: unknown): string`:
     - Jika `errObj` memiliki `details.fieldErrors` bertipe objek non-null: iterasi urutan key prioritas `["token", "nisn", "date_of_birth", "full_name", "phone"]` diikuti `Object.keys(fieldErrors)` lainnya; untuk setiap key, jika `Array.isArray(fieldErrors[key])`, ambil elemen pertama bertipe `string` yang setelah `.trim()` tidak kosong, lalu kembalikan string tersebut.
     - Jika belum ketemu dan `Array.isArray(details?.formErrors)`, ambil elemen string pertama yang tidak kosong.
     - Jika `errObj.message` bernilai `"Invalid request body"` atau `"Invalid request query"` atau `"Invalid request params"`, kembalikan `"Data yang dimasukkan belum lengkap atau formatnya belum sesuai. Periksa kembali isian formulir."`.
     - Selain itu kembalikan `typeof errObj?.message === "string" && errObj.message.trim() ? errObj.message : "Layanan belum dapat dihubungi."`.

3. **Batas Tanggung Jawab Error Jaringan (`TypeError` vs Respons HTTP `503` Offline):**
   - `ParentSession.publicRequest()` dan `ParentSession.request()` **tidak** mengubah atau membungkus `TypeError` bawaan `fetch`, serta tetap melempar `PortalError(message, 503, "SERVER_UNAVAILABLE")` saat menerima respons HTTP `503`. Dengan demikian, `ParentSession.isTransientError()` dan seluruh perilaku mode offline `503` pada `start()` / `recheckAndSync()` (termasuk skenario E2E Case B di `tooling/test-parent-onboarding.mjs`) **tetap berjalan identik 100% tanpa perubahan**.
   - Penerjemahan `TypeError` jaringan menjadi pesan ramah pengguna (*"Koneksi internet terputus atau server belum dapat dihubungi. Periksa jaringan HP Anda lalu coba lagi."*) dilakukan **khusus** di blok `catch` `form.onsubmit` pada `loginView()` ketika pengguna menekan tombol **"Daftar dan masuk"**.

### 2.4 Antarmuka Formulir `#parent-login`, Keamanan XSS DOM, & Single-Flight `start()` (`apps/parent-pwa/src/main.ts` & `apps/parent-pwa/src/styles.css`)

1. **Struktur Eksak DOM `<form id="parent-login" novalidate>`:**
   - Empat input dengan atribut `name` eksak yang wajib dipertahankan:
     1. `<input name="nisn" inputmode="numeric" autocomplete="off" maxlength="30" placeholder="Contoh: 0075849305">`
     2. `<input name="date_of_birth" type="date" max="${esc(getLocalTodayIso())}">`
     3. `<input name="full_name" autocomplete="name" maxlength="200" placeholder="Sesuai nama orang tua / wali">`
     4. `<input name="phone" type="tel" autocomplete="tel" inputmode="tel" maxlength="40" placeholder="081234567890">`
     *(Atribut validasi HTML5 bawaan `required`, `pattern`, dan `minlength` pada keempat input tersebut dihapus agar browser/WebView tidak pernah memblokir `form.onsubmit` secara diam-diam di luar layar).*
   - Hanya ada **satu** elemen `<button>` di dalam `#parent-login`, yaitu `<button type="submit">Daftar dan masuk</button>` (menjaga kompatibilitas penuh selector `#parent-login button`).
   - Tepat di atas `<button type="submit">`, dirender kotak peringatan:
     `<div id="auth-error-box" class="auth-error-box" role="alert" hidden></div>`
     *(Tanpa `aria-live="assertive"` redundan karena `role="alert"` sudah implisit assertive).*
   - Di atas `<form id="parent-login">`, elemen `<p id="auth-message" class="auth-status-banner" role="status">` tetap dipertahankan.

2. **Aturan Pra-Validasi Klien & Siklus Status Submit:**
   - Setiap elemen `<input>` pada `#parent-login` memiliki pendengar `input` yang langsung menghapus kelas `.input-invalid` dan `aria-invalid="true"` pada kolom tersebut saat pengguna memperbaiki ketikan.
   - Urutan pra-validasi saat `form.onsubmit` dipanggil (sebelum request jaringan):
     1. `nisn = cleanNisnInput(rawNisn)` -> jika `!/^\d{4,20}$/.test(nisn)`: tandai input `nisn` dengan `.input-invalid`, fokuskan, tampilkan pesan: `"Masukkan NISN anak yang benar (4 hingga 20 digit angka)."`
     2. `date_of_birth = rawDob.trim()` -> jika `!/^\d{4}-\d{2}-\d{2}$/.test(date_of_birth)`: tandai input `date_of_birth`, tampilkan: `"Pilih tanggal lahir anak terlebih dahulu."`; jika `date_of_birth > getLocalTodayIso()`: tandai input `date_of_birth`, tampilkan: `"Tanggal lahir anak tidak boleh melebihi tanggal hari ini."`
     3. `full_name = cleanFullNameInput(rawName)` -> jika `full_name.length < 3`: tandai input `full_name`, tampilkan: `"Masukkan nama lengkap orang tua atau wali (minimal 3 karakter)."`
     4. `phone` via `normalizeWhatsApp(rawPhone)` -> jika melempar error: tandai input `phone`, tampilkan pesan dari `normalizeWhatsApp` (`"Gunakan nomor WhatsApp Indonesia yang valid, misalnya 081234567890."`).
   - Saat pra-validasi lolos dan pengiriman dimulai:
     - `button.disabled = true;`
     - `button.textContent = "Memeriksa data & menyiapkan akun...";`
     - `errorBox.hidden = true; errorBox.textContent = "";`
     - `status.className = "auth-status-banner is-loading";`
     - `status.textContent = "Memeriksa data dan menyiapkan akun…";`
   - Saat terjadi galat (pra-validasi, `PortalError`, maupun `TypeError` jaringan):
     - Seluruh penulisan pesan galat ke DOM **wajib** menggunakan `.textContent` (dilarang keras memakai `.innerHTML`):
       - `status.className = "auth-status-banner is-error";`
       - `status.textContent = errMsg;`
       - `errorBox.textContent = "⚠️ " + errMsg;`
       - `errorBox.hidden = false;`
       - `showToastNotification("⚠️ " + errMsg, "error");`
       - `errorBox.scrollIntoView({ behavior: "smooth", block: "nearest" });`
     - Jika `error instanceof PortalError && (error.code === "QR_TOKEN_INVALID" || error.code === "QR_TOKEN_MISSING")`, pesan tetap ditampilkan jelas pada `#auth-message`, `#auth-error-box`, dan *toast* tanpa merender ulang layar secara paksa sehingga orang tua dapat membaca instruksi untuk memindai QR terbaru dari sekolah.
     - Pada blok `finally`: `button.disabled = false; button.textContent = "Daftar dan masuk";`.

3. **Keamanan & Styling Kelas CSS `showToastNotification(msg: string, variant: "info" | "error" = "info")`:**
   - Hapus elemen `.parent-toast` yang masih aktif di `document.body` sebelum menyisipkan toast baru (mencegah penumpukan DOM saat tombol diklik berulang).
   - Buat `<div class="parent-toast ${variant === "error" ? "is-error" : ""}">`, isi teks **hanya** dengan `toast.textContent = msg;` (tanpa `innerHTML`, tanpa atribut `role="alert"` agar tidak dibaca ganda oleh pembaca layar).
   - Kelas CSS terpisah di `apps/parent-pwa/src/styles.css` (menghindari tabrakan `top` vs `bottom`):
     - `.parent-toast`: `position: fixed; bottom: 24px; top: auto; left: 50%; transform: translateX(-50%); background: #0f172a; color: #fff; border: 1px solid #2563eb; ...; z-index: 100001;` (durasi `4000ms`).
     - `.parent-toast.is-error`: `top: max(18px, env(safe-area-inset-top)); bottom: auto; background: #991b1b; color: #fff; border: 1.5px solid #fca5a5; box-shadow: 0 12px 28px rgba(153, 27, 27, 0.35);` (durasi `5500ms`).

4. **Single-Flight `start()`, Evaluasi `hasIncomingAuthUrl`, Pendengar `hashchange`, & Penundaan `promptOrOfferInstall()`:**
   - Di awal `runStart()` (fungsi internal `start()`), evaluasi `rawUrl` dan `hasIncomingAuthUrl` **sebelum** `await portal.start()` dipanggil (sebelum `history.replaceState` menghapus hash URL).
   - Jangan memanggil `promptOrOfferInstall()` di awal `runStart()`. Sebaliknya, buat helper `maybeOfferInstall()`:
     - Hanya jalankan `if (!isInstalled() && !portal.enrollmentToken && !document.querySelector("#parent-login")) void promptOrOfferInstall();` setelah `dashboard()` berhasil dirender atau saat `loginView()` dirender **tanpa** token QR (`hasQR === false`). Dengan demikian `<dialog id="aksis-install">` tidak pernah menutupi formulir pendaftaran `#parent-login`.
   - Lindungi `start()` dengan *single-flight guard* di level modul:
     ```ts
     let startInFlight: Promise<void> | null = null;
     let startQueued = false;
     async function start(): Promise<void> {
       if (startInFlight) {
         startQueued = true;
         return startInFlight;
       }
       startInFlight = (async () => {
         do {
           startQueued = false;
           await runStart();
         } while (startQueued);
       })().finally(() => {
         startInFlight = null;
       });
       return startInFlight;
     }
     ```
   - Daftarkan `window.addEventListener("hashchange", ...)` **satu kali di level modul** (di bagian bawah `apps/parent-pwa/src/main.ts` bersama listener global lainnya):
     ```ts
     window.addEventListener("hashchange", () => {
       const h = location.hash;
       if (h.includes("token=") || h.includes("parent_recovery=") || h.includes("access_token=")) {
         void start();
       }
     });
     ```

---

## 3. Edge Cases & Failure Modes

| Skenario / Mode Kegagalan | Perilaku Sistem yang Dirancang |
| :--- | :--- |
| **Wali lama (Oktober–November 2026) memindai ulang QR sekolah setelah cookie 7 hari habis, termasuk jika `parent_profiles.full_name` di DB mengandung karakter tak terlihat** | `normalizeGuardianName` membersihkan karakter tak terlihat + `NFKC` pada kedua sisi (`profileRow.full_name` & input `full_name`), memverifikasi 5 syarat, menulis `audit_logs` (`parent.session.resynced`) terlebih dahulu (*fail-closed*), lalu memanggil `establish()` untuk menerbitkan cookie + *device vault* 6 bulan (`HTTP 200`). |
| **Pihak lain mencoba masuk ke nomor WA wali terdaftar memakai nama wali berbeda atau anak lain yang belum tertaut** | Ditolak dengan `HTTP 409 PARENT_ACCOUNT_EXISTS` tanpa membuat user baru dan tanpa menerbitkan sesi. Percobaan dicatat pada bucket `parent-resync:<user_id>`. |
| **Brute-force nama wali terhadap kombinasi `(QR, NISN, DOB, WA)`** | Bucket `parent-resync:<user_id>` memblokir percobaan ke-6 dalam 15 menit dengan `HTTP 429 RATE_LIMITED`. Kegagalan RPC rate-limit bersifat *fail-closed* (`HTTP 503`). |
| **Sekolah pemilik QR berstatus nonaktif / dihapus (`school == null` atau `status !== 'ACTIVE'`)** | Pemeriksaan sekolah bersifat *fail-closed* -> langsung ditolak dengan `HTTP 422 QR_TOKEN_INVALID`. |
| **Wali salah memindai QR sekolah jenjang lain (mis. QR SMP untuk anak SD)** | Server menolak dengan `HTTP 422 PARENT_LINK_INVALID` yang menyebutkan nama sekolah pemilik QR (dirender dengan `.textContent` bebas XSS) tanpa melakukan kueri siswa lintas sekolah. |
| **Nomor WA disalin dari WhatsApp (`\u202A+62 822-9347-9347\u202C`), diketik `+620812...`, `0812.3456.7890`, atau `81234567890`** | `normalizeWhatsApp` di klien dan server membersihkan seluruh karakter tak terlihat/pemisah dan menormalisasi ke `+6281234567890`. Bila tidak valid, Zod mengembalikan `422 VALIDATION_ERROR` via `ctx.addIssue` (bukan `500`). |
| **Insert `audit_logs` gagal pada jalur *re-sync*** | Sesi Auth yang baru di-*mint* segera dicabut melalui kompensasi (`parent_revoked_sessions` + `admin.auth.admin.signOut`) dan request gagal `HTTP 500/503` **sebelum** `establish()` menulis header `Set-Cookie` atau `X-Parent-Vault`. |
| **Perangkat sudah memiliki sesi 6 bulan aktif, atau token QR di `sessionStorage` ternyata sudah dicabut (`QR_TOKEN_INVALID`)** | Mengikuti matriks Bagian 2.3: residu `sessionStorage` dibersihkan saat sesi aktif terverifikasi tanpa `#token` baru di URL, serta langsung dihapus bila `/enroll` mengembalikan `QR_TOKEN_INVALID`. |
| **Gangguan jaringan saat menekan "Daftar dan masuk" vs gangguan `503` saat membuka dashboard offline** | `form.onsubmit` menerjemahkan `TypeError` jaringan menjadi pesan Bahasa Indonesia di `#auth-error-box` + *toast* atas; sementara `ParentSession` tetap menjaga penanganan `503` / mode offline dashboard tanpa perubahan. |

---

## 4. Step-by-Step Implementation Plan

### Langkah 1: Buat Modul Sanitasi Klien (`apps/shared/parent-input.ts`) & Perbarui Skema API (`apps/api/src/schemas/parent-onboarding.ts`)
- Buat `apps/shared/parent-input.ts` untuk `apps/parent-pwa` berisi `stripInvisible`, `cleanNisnInput`, `cleanFullNameInput`, `normalizeGuardianName`, `normalizeWhatsApp` (mendukung `+620`, `+62`, `620`, `62`, `0`, `8`), dan `getLocalTodayIso`.
- Perbarui `apps/api/src/schemas/parent-onboarding.ts` (tetap di bawah `apps/api/src` sesuai `"rootDir": "src"` pada `apps/api/tsconfig.json`):
  - Ekspor `stripInvisible`, `cleanNisnInput`, `cleanFullNameInput`, `normalizeGuardianName`, dan `normalizeWhatsApp` dengan logika identik `apps/shared/parent-input.ts`.
  - Bungkus `normalizeWhatsApp` dalam `.transform((value, ctx) => { try { ... } catch (err) { ctx.addIssue({ code: "custom", message: (err as Error).message }); return z.NEVER; } })`.
  - Gunakan `z.iso.date(...).refine(...)` dan pesan galat Bahasa Indonesia eksplisit untuk setiap field.

### Langkah 2: Perbarui Endpoint `/enroll` secara Fail-Closed (`apps/api/src/routes/parent-onboarding.ts`)
- Definisikan helper `hmacKey = (scope: string) => createHmac("sha256", config.SUPABASE_SERVICE_ROLE_KEY).update(scope).digest("hex")` menggunakan `createHmac` dari `"node:crypto"` dan `config` dari `"../config.js"`.
- Buat helper `checkRateBucket(admin, scope, windowMs, maxHits, limitMessage)` yang menormalisasi `const bucket = Array.isArray(data) ? data[0] : data; const hits = Number(bucket?.total_hits);` secara **fail-closed** (`error || !Number.isFinite(hits)` -> `ApiError(503, "SERVER_UNAVAILABLE", "Pendaftaran belum tersedia. Hubungi admin sekolah.")`; `hits > maxHits` -> `ApiError(429, "RATE_LIMITED", limitMessage)`), lalu gunakan baik di middleware `throttle` (`maxHits = 10`) maupun di jalur *re-sync* per-akun (`maxHits = 5`).
- Validasi `qr_access_tokens` + `schools(name,is_active,status,deleted_at)` secara **fail-closed** (`invalidQr()` -> `422 QR_TOKEN_INVALID`).
- Cari siswa aktif secara deterministik memakai `.limit(2)` pada `.eq("nisn", nisn)` lalu fallback `.eq("student_number", nisn)` jika 0 baris; bila total baris cocok `!== 1`, lempar `invalidChild(school.name)` (`422 PARENT_LINK_INVALID`).
- Pada Cabang B (`existing` ditemukan di `parent_portal_identities`):
  1. Jalankan `checkRateBucket(admin, "parent-resync:" + existing.user_id, 900_000, 5, "Terlalu banyak percobaan masuk ulang pada nomor WA ini. Coba kembali dalam 15 menit.")`.
  2. Periksa `users`, `parent_profiles` (memakai `normalizeGuardianName`), dan `parent_student_links` (`status = 'ACTIVE'`, `verified_at` tidak null). Jika tidak cocok, lempar `ApiError(409, "PARENT_ACCOUNT_EXISTS", "Nomor WhatsApp ini sudah terdaftar di sekolah ini, namun Nama Lengkap Wali atau data anak tidak sesuai dengan pendaftaran awal. Pastikan Nama Lengkap Wali sama persis seperti saat pertama mendaftar, atau minta QR Pemulihan Pribadi kepada admin sekolah.")`.
  3. Panggil `const session = await mintParentAuthSession(existing.user_id, { requirePasswordlessMeta: true })`.
  4. Insert `public.audit_logs` (`action: "parent.session.resynced"`, `school_id: q.school_id`, `actor_user_id: existing.user_id`, `resource_type: "parent"`, `resource_id: existing.user_id`, `route: "/api/v1/parent/session/enroll"`, `http_status: 200`, `metadata: { student_id: child.id, source: "SCHOOL_QR_RESYNC", ip_hmac: ipKey.slice(0, 16), ua: String(req.header("user-agent") ?? "").slice(0, 120) }`). Jika `auditError`, lakukan kompensasi `await admin.auth.admin.signOut(session.access_token, "local").catch(() => undefined)` dan lempar `fromDatabaseError(auditError)` **sebelum** memanggil `establish()`.
  5. Panggil `const csrf = await establish(res, session, existing.user_id)` dan kembalikan `sendData(res, { csrf }, 200)`.
- Pada Cabang A (`existing == null`): pastikan `const canonicalNisn = child.nisn?.trim(); if (!canonicalNisn) throw invalidChild(school.name);` dan teruskan `p_nisn: canonicalNisn` ke `enroll_parent_portal`.

### Langkah 3: Perbarui & Perluas Unit Test (`apps/api/src/routes/parent-onboarding.test.ts`)
- Perbarui mock `qr_access_tokens` agar menyertakan `schools: { name: "SMA Contoh", is_active: true, status: "ACTIVE", deleted_at: null }` dan `child = { id: "child-a", nisn: "0012345678" }`, serta dukung `.limit()` dan `.insert()` pada mock builder `f.from`.
- Pertahankan seluruh 8 pengujian keamanan eksisting dan tambahkan pengujian baru untuk:
  1. Sanitasi nomor WA (`\u202a+62 812-3456-7890\u202c`, `+62081234567890`, `81234567890`) & NISN berspasi (`"0012 3456 78"`), serta kepastian nomor WA tidak valid menghasilkan `422 VALIDATION_ERROR` (bukan `500`).
  2. Penolakan *fail-closed* `422 QR_TOKEN_INVALID` saat `schools` bernilai `null` atau `status !== "ACTIVE"`.
  3. Keberhasilan *re-sync* wali terdaftar (termasuk saat `parent_profiles.full_name` di DB memiliki karakter tak terlihat `\u200B`) -> `HTTP 200`, cookie `HttpOnly`, insert `audit_logs` dipanggil **sebelum** cookie disetel, tanpa `createUser`.
  4. Kegagalan *fail-closed* ketika insert `audit_logs` pada jalur *re-sync* mengembalikan error DB -> tidak ada header `Set-Cookie` yang bocor dan `signOut` kompensasi dipanggil.
  5. Penolakan `409 PARENT_ACCOUNT_EXISTS` bila nama wali berbeda atau tautan siswa tidak aktif, serta `429 RATE_LIMITED` saat bucket `parent-resync:<user_id>` > 5 (termasuk normalisasi respons array `[{ total_hits: 6 }]`).
  6. Fallback pencocokan siswa melalui `student_number` saat pencarian `nisn` pertama menghasilkan `[]`.

### Langkah 4: Perbarui `ParentSession` (`apps/shared/parent-session.ts`)
- Implementasikan `SS_ENROLL_TOKEN_KEY = "aksis.parent.enroll_token"` sesuai matriks Bagian 2.3 (termasuk pembersihan saat sesi aktif terverifikasi, saat `enroll()` sukses, saat `QR_TOKEN_INVALID`, dan saat `logout()`).
- Implementasikan `resolveApiErrorMessage()` pada `parse()` untuk membaca array `details.fieldErrors[key]` dan `details.formErrors`.
- Jalankan Prettier pada `apps/shared/parent-session.ts` agar `npm run format:check` tetap lulus.

### Langkah 5: Perbarui UI/UX `#parent-login`, Toast Bebas XSS, & Single-Flight `start()` (`apps/parent-pwa/src/main.ts` & `apps/parent-pwa/src/styles.css`)
- Perbarui `showToastNotification(msg, variant)` menggunakan kelas `.parent-toast` / `.parent-toast.is-error`, penghapusan toast sebelumnya, dan `.textContent`.
- Perbarui `loginView()` dengan `<form id="parent-login" novalidate>`, keempat input standar, `#auth-error-box` (`role="alert"`) tepat di atas tombol submit, pra-validasi Bahasa Indonesia, penulisan `.textContent` pada seluruh elemen status/galat, penanganan `TypeError` jaringan di `form.onsubmit`, serta pemulihan label tombol di `finally`.
- Terapkan *single-flight guard* pada `start()`, evaluasi `hasIncomingAuthUrl` sebelum `portal.start()`, tunda `promptOrOfferInstall()` melalui `maybeOfferInstall()`, dan pasang listener `hashchange` satu kali di level modul.
- Tambahkan kelas `.auth-status-banner`, `.auth-error-box`, `input.input-invalid`, dan `.parent-toast` / `.parent-toast.is-error` di `apps/parent-pwa/src/styles.css`.

### Langkah 6: Perbarui Browser E2E Test (`tooling/test-parent-onboarding.mjs`)
- Tambahkan pengujian pra-validasi klien (menampilkan `#auth-error-box` secara terlihat di dekat tombol submit tanpa request jaringan), pengujian kegagalan API `/session/enroll` (memastikan `#auth-error-box` tidak `hidden` dan `#auth-message` diperbarui), pengujian ketahanan `reload()` via `sessionStorage` dengan `localStorage` tetap bersih 0% dari token QR, serta pastikan tidak ada `<dialog open>` yang menghalangi `#parent-login`.
- Pastikan seluruh pengujian *device vault* 6 bulan, mode offline `503`, logout eksplisit, dan pemulihan QR pribadi lulus 100%.

### Checklist Verifikasi Akhir
- [ ] `npm run format:check` lulus.
- [ ] `npm run typecheck:all` lulus tanpa error TypeScript.
- [ ] `npm test` lulus seluruh unit test.
- [ ] `npm run test:browser:parent:onboarding` lulus pada viewport `320px`, `390px`, dan `768px`.
- [ ] `npm run vercel-build` lulus membangun seluruh bundel produksi.
- [ ] Push ke `origin/main` men-deploy ke proyek Vercel `aksis` (`https://www.aksis.co.id`) dan `npm run verify:production` lulus `200 OK`.
- [ ] Laporan audit & bukti pengujian/deployment dicatat di `docs/` tanpa nilai secret atau `.env`.
