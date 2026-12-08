# Spesifikasi Teknis: Persistensi Sesi & Sinkronisasi Daftar Anak 6 Bulan pada PWA Orang Tua (`parent-pwa-six-month-persistence`)

**Status:** APPROVED (Diverifikasi oleh Goldfish Security & Design Critic + Goldfish Implementation Readiness Auditor: 0 BLOCKER, 0 MAJOR, 0 NIT)
**Tanggal:** 2026-12-08
**Mode Protokol:** Elephant-Goldfish Model (EGM)

---

## 1. Context & Goals

### 1.1 Hasil Audit & Akar Masalah (Root Cause Analysis)
Berdasarkan audit kode sumber (`apps/api/src/routes/parent-session.ts`, `apps/shared/parent-session.ts`, `apps/parent-pwa/src/main.ts`) serta pemeriksaan langsung konfigurasi Supabase Auth dan tabel `auth.sessions` pada basis data produksi, ditemukan **5 akar masalah** mengapa orang tua siswa yang jarang membuka aplikasi tiba-tiba diminta memindai ulang QR Portal Orang Tua dari sekolah:

1. **Batas Umur Cookie `aksis_parent_v2` Hanya 7 Hari (`maxAge: 7 * 86400_000`):**
   - Pada `apps/api/src/routes/parent-session.ts`, cookie sesi `aksis_parent_v2` dipatok `maxAge: 7 * 86400_000` (7 hari).
   - Padahal di basis data Supabase produksi, sesi wali pada `auth.sessions` aktif tanpa batas (`not_after: null`, `sessions_inactivity_timeout: 0`, `sessions_timebox: 0`) dan relasi siswa di `public.parent_student_links` tetap `ACTIVE`.
   - Ketika orang tua sibuk dan tidak membuka PWA selama lebih dari 7 hari, browser pada ponsel otomatis menghapus cookie `aksis_parent_v2`.

2. **Penghapusan Agresif Daftar Anak Lokal (`clearParentSnapshot()`) di Klien:**
   - Pada `apps/parent-pwa/src/main.ts`, kegagalan validasi sesi awal maupun kegagalan jaringan saat `cachedToday` belum tersedia langsung memanggil `clearParentSnapshot()` dan `loginView()`, menghapus permanen `aksis_parent_snapshot_v4` (daftar anak yang pernah ditautkan di perangkat) lalu menampilkan layar *"Pindai QR Portal Orang Tua dari sekolah untuk mendaftar"*.

3. **Ketergantungan Tunggal pada Cookie HTTP Tanpa Cadangan Kredensial Perangkat Terenkripsi (Mobile OS Cookie Eviction):**
   - Pada perangkat seluler (khususnya iOS Safari / Home Screen WebKit ITP dan sebagian WebView Android), sistem operasi dapat melakukan *eviction* terhadap *cookie jar* HTTP ketika PWA lama tidak dibuka berminggu-minggu meskipun `maxAge` panjang, sementara `IndexedDB` dan `localStorage` PWA tetap utuh.

4. **Kerapuhan Rotasi Sekali-Pakai `refresh_token` Supabase Saat Sinyal Seluler Terputus:**
   - Konfigurasi Supabase produksi mengaktifkan `refresh_token_rotation_enabled: true` (`security_refresh_token_reuse_interval: 10` detik, `jwt_exp: 3600` detik). Jika respons `POST /api/v1/parent/session/refresh` terputus di tengah jalan setelah server Supabase merotasi token (>10 detik), ponsel masih menyimpan cookie lama. Pada percobaan berikutnya, Supabase mendeteksi *refresh token reuse*, mencabut sesi, dan `parent-session.ts` memanggil `clear(res)` yang mengeluarkan orang tua secara permanen.

5. **Tidak Ada *Auto-Sync* Saat PWA Kembali Aktif dari Background (`visibilitychange`):**
   - PWA di layar utama ponsel sering tidak dimuat ulang ketika dibuka kembali dari latar belakang setelah berhari-hari, sehingga sesi dan data harian anak tidak disegarkan otomatis saat `document.visibilityState === "visible"`.

### 1.2 Tujuan Teknis (Goals)
1. Menjamin PWA Orang Tua **tetap tersinkron otomatis dengan akun wali dan seluruh daftar anak yang pernah ditautkan pada perangkat tersebut minimal selama 6 bulan penuh (185 hari — melampaui panjang maksimum 6 bulan kalender 184 hari)** sejak terakhir aplikasi dibuka (*sliding 185-day lease*), tanpa meminta pindai ulang QR Portal Orang Tua dari sekolah.
2. Membangun persistensi sesi tiga lapis yang tahan gangguan jaringan dan *cookie eviction* tanpa menurunkan standar keamanan Zero-Trust & PostgreSQL RLS:
   - **Lapisan 1:** Cookie `HttpOnly` terenkripsi AES-256-GCM (`aksis_parent_v2`) dengan `maxAge` **185 hari** yang diperpanjang (*sliding renewal*) hanya pada endpoint yang telah memverifikasi keabsahan sesi di server.
   - **Lapisan 2:** Tabel basis data `public.parent_device_sessions` (masa aktif bergulir 185 hari, idempoten terhadap sinyal putus, *write-throttled* tiap 6 jam untuk mencegah *lock contention* jam sibuk gerbang sekolah, memangkas sesi `auth.sessions` lama agar tabel tidak tumbuh tanpa batas, dan terintegrasi penuh dengan pencabutan *Logout* serta *Personal Recovery QR*).
   - **Lapisan 3:** *Encrypted Device Vault* (`x-parent-vault`, ciphertext AES-256-GCM 128-bit auth tag yang hanya dapat didekripsi server) yang dicadangkan ganda di `IndexedDB` dan `localStorage` + `navigator.storage.persist()`, sehingga bila OS ponsel menghapus cookie browser setelah berbulan-bulan tidak dibuka, PWA memulihkan sesi secara transparan melalui `POST /api/v1/parent/session/resume`.
3. Melindungi snapshot daftar anak (`ParentOfflineSnapshot` yang diikat ke `userId` dan dicerminkan di `localStorage` + `IndexedDB`) agar **tidak pernah terhapus** oleh kondisi offline, timeout jaringan, atau gangguan server transien (`429`/`5xx`).
4. Meng-upgrade secara otomatis sesi orang tua yang saat ini masih aktif ke persistensi 6 bulan melalui alur *refresh* terproteksi tanpa perlu login ulang.

### 1.3 Batasan Teknis & Keamanan yang Mengikat
- Browser klien **tidak pernah** menerima atau menyimpan `access_token`, `refresh_token`, `device_token` mentah, maupun token QR mentah (`64-char hex`) di `localStorage` atau `IndexedDB`. Header `x-parent-vault` wajib berupa ciphertext AES-256-GCM yang disegel dengan kunci rahasia server.
- PostgreSQL Row-Level Security (RLS), `public.is_individual_parent()`, dan `public.can_access_parent_child(student_id)` tetap menjadi batas otorisasi akhir untuk seluruh data anak.
- Server wajib menerapkan prinsip **fail-closed**: pada lingkungan non-test (`config.NODE_ENV !== "test"`), ketiadaan `config.SUPABASE_SERVICE_ROLE_KEY` wajib menghasilkan `503 SERVER_UNAVAILABLE` (tidak pernah melewatkan pemeriksaan pencabutan di basis data).
- Kegagalan transien basis data atau upstream Supabase Auth (`5xx` / timeout) **dilarang** menghasilkan status `401` atau memanggil `clear(res)`, sehingga perangkat orang tua tidak pernah kehilangan sesi 6 bulannya akibat gangguan infrastruktur sementara.

---

## 2. Architecture & Data Flow

### 2.1 Konvensi Path & Diagram Alur Pemulihan Sesi 6 Bulan
- **Konvensi Prefix URL:** Router Express dipasang pada `/api/v1/parent` (`parentsRouter`) dan `/api/v1/parent/session` (`parentSessionRouter`). Di sisi klien, instance `ParentSession` memiliki `base = import.meta.env.VITE_API_BASE_URL ?? "/api/v1"`, sehingga pemanggilan `portal.request("/parent/children")` mengarah ke `/api/v1/parent/children`, dan `portal.sessionFetch("resume", ...)` mengarah ke `/api/v1/parent/session/resume`.

```text
[Orang Tua Membuka PWA Setelah Minggu/Bulan Tidak Dibuka]
   │
   ├─► 1. Pra-Pemeriksaan URL & Lock Sinkron (0ms):
   │      - Jika URL memuat `#token=` (QR sekolah baru) atau `#parent_recovery=` (QR pemulihan admin),
   │        ATAU `localStorage.getItem("aksis.parent.locked") === "1"`:
   │        TUNDA render snapshot lama (cegah kebocoran data lintas akun pada perangkat bersama).
   │      - Selain itu: baca `ParentOfflineSnapshot` dari `localStorage` (0ms); bila kosong, `await`
   │        pemulihan dari `IndexedDB` (`aksis_parent_vault_db`). Bila `children.length > 0`,
   │        segera render Dashboard Daftar Anak (`dashboardVisible = true`).
   │      - Panggil `navigator.storage?.persist?.()` & kirim pending logout tombstone bila ada.
   │
   └─► 2. Handshake Sesi Latar Belakang (`ParentSession.start()` -> `"authenticated" | "unauthenticated" | "offline"`):
          │
          ├─► GET /api/v1/parent/session/csrf (read-only, tidak memperpanjang lease tanpa verifikasi)
          │     ├─► [200 OK -> Cookie Tersedia]:
          │     │     Panggil GET /api/v1/parent/session/context:
          │     │       ├─► Jika JWT expired (401) -> `refreshOrResume()` di bawah `navigator.locks`:
          │     │       │     1. Cek ulang `GET /csrf` (adopsi CSRF baru bila tab lain sudah me-refresh).
          │     │       │     2. `POST /refresh`: verifikasi `parent_device_sessions` (wajib belum dicabut)
          │     │       │        + coba `auth.refreshSession` atau fallback `mintParentAuthSession`
          │     │       │        + perbarui Cookie 185 hari & header `x-parent-vault`.
          │     │       ├─► Jika `/context` 200 OK tetapi klien belum memiliki `vault` lokal (sesi lama):
          │     │       │     Panggil satu kali `POST /refresh` untuk menerbitkan `device_token` 185 hari.
          │     │       └─► Jika `/context` + `/refresh` + `/resume` ditolak definitif `401`/`403`:
          │     │             Kembalikan `"unauthenticated"`.
          │     │
          │     └─► [401 AUTH_REQUIRED -> Cookie Hilang / Terhapus OS]:
          │           Baca ciphertext `vault` dari `localStorage` / `IndexedDB`:
          │             ├─► [Vault Tersedia]:
          │             │     Di bawah `navigator.locks`: cek ulang `GET /csrf` -> bila masih 401,
          │             │     `POST /api/v1/parent/session/resume` (`X-Parent-Vault-Resume: 1`, `{ vault }`)
          │             │     -> Server verifikasi tag AES-256-GCM -> RPC `verify_and_touch_parent_device_session`
          │             │     -> `mintParentAuthSession` + hapus `auth.sessions` lama perangkat ini
          │             │     -> Pasang Cookie HttpOnly 185 hari + `x-parent-vault` -> Lanjut `/context`
          │             │     -> Kembalikan `"authenticated"` (tanpa tanya QR!).
          │             │
          │             └─► [Vault Kosong ATAU Server Menolak Definitif `401`/`403`]:
          │                   Hapus vault lokal -> Kembalikan `"unauthenticated"`.
          │
          └─► [Offline / Timeout / HTTP 429 / HTTP 5xx]:
                Kembalikan `"offline"` -> Pertahankan vault & Dashboard Daftar Anak
                + Tampilkan banner `"Mode Offline · Menampilkan data tersimpan di HP"`.
```

### 2.2 Modifikasi Skema Basis Data (`supabase/migrations/202612080001_parent_six_month_device_sessions.sql`)

#### 2.2.1 Interaksi dengan Skema Eksisting
- Pada sistem eksisting (`202610300010_parent_session_revocation.sql` dan `202610310001_parent_qr_onboarding.sql`):
  - `public.parent_revoked_sessions(session_id uuid primary key, user_id uuid)` mencabut JWT spesifik berdasarkan UUID `auth.jwt()->>'session_id'` (bukan berdasarkan timestamp `iat`), sehingga sesi baru dengan `session_id` berbeda yang diterbitkan setelah `consume_parent_recovery` langsung valid tanpa konflik detik yang sama.
  - Akun wali yang dibuat melalui QR sekolah memiliki `auth.users.raw_app_meta_data->>'parent_passwordless' = 'true'`, `email_confirmed_at IS NOT NULL`, `coalesce(raw_app_meta_data->>'portal_access', 'false') <> 'true'`, tidak terdaftar di `public.qr_access_tokens`, serta memiliki baris aktif di `public.users(id, is_active = true, deleted_at is null)` dan `public.parent_profiles(user_id)`. Akun wali berbasis email terverifikasi memenuhi syarat yang sama tanpa flag `parent_passwordless`. Keduanya memenuhi syarat `public.is_individual_parent()` dan middleware `individual` di Express.

#### 2.2.2 DDL Tabel `public.parent_device_sessions`
```sql
create table public.parent_device_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  last_auth_session_id uuid,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '185 days'),
  revoked_at timestamptz
);

create index parent_device_sessions_active_user_idx
  on public.parent_device_sessions(user_id, last_seen_at asc, created_at asc)
  where revoked_at is null;

create index parent_device_sessions_expires_idx
  on public.parent_device_sessions(expires_at);

alter table public.parent_device_sessions enable row level security;
revoke all on public.parent_device_sessions from public, anon, authenticated;
grant all on public.parent_device_sessions to service_role;
```

#### 2.2.3 Kontrak Eksak Fungsi RPC PostgreSQL
Seluruh fungsi di bawah menggunakan `language plpgsql security definer set search_path = pg_catalog, public` dan secara eksplisit mencabut hak eksekusi dari `public, anon, authenticated` serta hanya memberikan `EXECUTE` kepada `service_role`:

1. **`public.issue_parent_device_session(p_user_id uuid, p_token_hash text, p_auth_session_id uuid default null) returns timestamptz`:**
   - Validasi input: jika `p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$'`, lempar `raise exception 'Hash sesi perangkat tidak valid' using errcode = '22023';`.
   - Validasi kelayakan wali & kunci baris user untuk serialisasi konkuren (`FOR UPDATE`):
     ```sql
     perform 1
     from auth.users a
     join public.users u on u.id = a.id
     where a.id = p_user_id
       and a.email_confirmed_at is not null
       and coalesce(a.raw_app_meta_data->>'portal_access', 'false') <> 'true'
       and (to_jsonb(a)->>'deleted_at') is null
       and ((to_jsonb(a)->>'banned_until') is null or (to_jsonb(a)->>'banned_until')::timestamptz <= now())
       and not exists (select 1 from public.qr_access_tokens q where q.auth_user_id = a.id)
       and u.is_active
       and u.deleted_at is null
     for update of u;
     if not found then
       raise exception 'Akun wali tidak aktif atau tidak valid' using errcode = '42501';
     end if;
     ```
     *(Catatan kompatibilitas: ekspresi `to_jsonb(a)->>'banned_until'` dan `to_jsonb(a)->>'deleted_at'` bekerja aman baik pada skema penuh GoTrue produksi maupun pada `supabase/tests/auth_stub.sql`).*
   - **Pembersihan Oportunistik Baris Mati & Sesi Auth Yatim:**
     - Hapus baris `auth.sessions` yang tertaut pada sesi perangkat yang sudah kedaluwarsa atau telah dicabut >30 hari, lalu hapus baris mati tersebut dari `public.parent_device_sessions`:
       ```sql
       delete from auth.sessions s
       using public.parent_device_sessions d
       where d.last_auth_session_id = s.id
         and d.user_id = s.user_id
         and (d.expires_at <= now() or d.revoked_at < now() - interval '30 days')
         and (d.user_id = p_user_id or d.expires_at <= now() - interval '7 days');

       delete from public.parent_device_sessions
       where (user_id = p_user_id and (expires_at <= now() or revoked_at < now() - interval '30 days'))
          or expires_at <= now() - interval '7 days';
       ```
   - **Eviksi LRU Maksimal 10 Perangkat Aktif per Wali:**
     - Untuk perangkat aktif (`user_id = p_user_id and revoked_at is null and expires_at > now()`), urutkan dari yang paling baru dipakai (`order by last_seen_at desc, created_at desc offset 9`). Setiap baris ke-10 dan seterusnya (yang paling lama tidak dipakai / LRU):
       - Masukkan `last_auth_session_id` (bila tidak null) ke `public.parent_revoked_sessions(session_id, user_id) on conflict do nothing` dan hapus dari `auth.sessions`.
       - Set `revoked_at = now()`, `last_auth_session_id = null`.
   - Sisipkan baris baru `(user_id, token_hash, last_auth_session_id, expires_at)` dengan `expires_at = now() + interval '185 days'` dan kembalikan `expires_at`.
   - Privilege:
     ```sql
     revoke all on function public.issue_parent_device_session(uuid, text, uuid) from public, anon, authenticated;
     grant execute on function public.issue_parent_device_session(uuid, text, uuid) to service_role;
     ```

2. **`public.verify_and_touch_parent_device_session(p_token_hash text, p_new_auth_session_id uuid default null) returns uuid`:**
   - Jika `p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$'`, kembalikan `null`.
   - Cari baris `d` pada `public.parent_device_sessions` bergabung dengan `auth.users a` dan `public.users u` yang memenuhi:
     - `d.token_hash = p_token_hash`
     - `d.revoked_at is null`
     - `d.expires_at > now()`
     - `a.email_confirmed_at is not null`
     - `coalesce(a.raw_app_meta_data->>'portal_access', 'false') <> 'true'`
     - `(to_jsonb(a)->>'deleted_at') is null`
     - `((to_jsonb(a)->>'banned_until') is null or (to_jsonb(a)->>'banned_until')::timestamptz <= now())`
     - `not exists (select 1 from public.qr_access_tokens q where q.auth_user_id = a.id)`
     - `u.is_active and u.deleted_at is null`
   - Jika tidak ditemukan, kembalikan `null`.
   - **Pemangkasan `auth.sessions` Lama Saat Penggantian Sesi:**
     - Jika `p_new_auth_session_id is not null` dan `d.last_auth_session_id is not null` dan `d.last_auth_session_id <> p_new_auth_session_id`:
       - `delete from auth.sessions where id = d.last_auth_session_id and user_id = d.user_id;`
   - **Write-Throttled Sliding Renewal (6 Jam):**
     - Jalankan `UPDATE` pada `public.parent_device_sessions` **hanya** apabila `(p_new_auth_session_id is not null and d.last_auth_session_id is distinct from p_new_auth_session_id)` **ATAU** `d.last_seen_at < now() - interval '6 hours'`:
       ```sql
       update public.parent_device_sessions
       set last_seen_at = now(),
           expires_at = greatest(expires_at, now() + interval '185 days'),
           last_auth_session_id = coalesce(p_new_auth_session_id, last_auth_session_id)
       where id = d.id;
       ```
   - Kembalikan `d.user_id`.
   - Privilege:
     ```sql
     revoke all on function public.verify_and_touch_parent_device_session(text, uuid) from public, anon, authenticated;
     grant execute on function public.verify_and_touch_parent_device_session(text, uuid) to service_role;
     ```

3. **`public.revoke_parent_device_session(p_token_hash text) returns void`:**
   - Jika `p_token_hash is null or p_token_hash !~ '^[a-f0-9]{64}$'`, langsung `return;`.
   - Mengunci dan memperbarui baris aktif `where token_hash = p_token_hash and revoked_at is null`:
     - Jika `last_auth_session_id` tidak null: masukkan ke `public.parent_revoked_sessions(session_id, user_id) on conflict do nothing` dan `delete from auth.sessions where id = last_auth_session_id and user_id = d.user_id`.
     - Set `revoked_at = now()`, `last_auth_session_id = null`.
   - Privilege:
     ```sql
     revoke all on function public.revoke_parent_device_session(text) from public, anon, authenticated;
     grant execute on function public.revoke_parent_device_session(text) to service_role;
     ```

4. **Definisi Mandiri Pembaruan `public.consume_parent_recovery(p_hash text) returns uuid`:**
   - `create or replace function public.consume_parent_recovery(p_hash text) returns uuid language plpgsql security definer set search_path = pg_catalog, public`
   - Mengambil `r.* into t` dari `public.parent_recovery_tokens r join public.users u on u.id = r.user_id join public.schools sc on sc.id = r.school_id` dengan syarat `r.token_hash = p_hash and r.used_at is null and r.revoked_at is null and r.expires_at > now()`, `u.is_active and u.deleted_at is null`, `sc.is_active and sc.status = 'ACTIVE' and sc.deleted_at is null`, serta `exists (select 1 from public.parent_student_links l join public.students s on s.id = l.student_id and s.school_id = l.school_id where l.parent_user_id = r.user_id and l.school_id = r.school_id and l.status = 'ACTIVE' and l.verified_at is not null and s.is_active and s.deleted_at is null) for update of r`.
   - Jika tidak ditemukan, `return null;`.
   - `update public.parent_recovery_tokens set used_at = now() where id = t.id;`
   - Mencabut seluruh JWT dan sesi Auth lama milik `t.user_id`:
     - `insert into public.parent_revoked_sessions(session_id, user_id) select id, user_id from auth.sessions where user_id = t.user_id on conflict do nothing;`
     - `update public.parent_device_sessions set revoked_at = now(), last_auth_session_id = null where user_id = t.user_id and revoked_at is null;`
     - `delete from auth.sessions where user_id = t.user_id;`
   - Mencatat audit: `insert into public.audit_logs(school_id, actor_user_id, action, resource_type, resource_id) values (t.school_id, t.user_id, 'parent.recovery.used', 'parent', t.user_id);`
   - `return t.user_id;`
   - Privilege dipertahankan: `revoke all on function public.consume_parent_recovery(text) from public, anon, authenticated; grant execute on function public.consume_parent_recovery(text) to service_role;`.

---

### 2.3 Kontrak Kriptografi, Konfigurasi & API Backend

#### 2.3.1 Konfigurasi Secret & Format Biner Wire (`apps/api/src/config.ts`, `apps/api/src/app.ts`, `apps/api/src/routes/parent-session.ts`)
1. **Variabel Konfigurasi (`apps/api/src/config.ts`):**
   - Pertahankan `SESSION_COOKIE_KEY: z.string().default("")` dan `SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).default("")`.
   - Tambahkan `SESSION_COOKIE_PREVIOUS_KEY: z.string().default("")` untuk mendukung rotasi secret tanpa memutus vault 6 bulan yang sudah beredar.
2. **CORS Header Exposure (`apps/api/src/app.ts`):**
   - Perbarui middleware CORS menjadi `app.use(cors({ origin: config.corsOrigins, credentials: true, exposedHeaders: ["x-parent-vault"] }));`.
3. **Konstanta & Format Biner `sealDeviceVault` / `readDeviceVault` (`apps/api/src/routes/parent-session.ts`):**
   - `export const PARENT_SESSION_MAX_AGE_MS = 185 * 86_400_000;` (15.984.000.000 ms = 185 hari).
   - `const VAULT_HEADER = "x-parent-vault";`
   -Sumber secret aktif: `const primarySecret = config.SESSION_COOKIE_KEY || config.SUPABASE_SERVICE_ROLE_KEY;` (wajib `primarySecret.length >= 32`, jika kurang lempar `ApiError(503, "SERVER_UNAVAILABLE", "Konfigurasi sesi belum tersedia.")`). Daftar secret dekripsi: `[primarySecret, ...(config.SESSION_COOKIE_PREVIOUS_KEY.length >= 32 ? [config.SESSION_COOKIE_PREVIOUS_KEY] : [])]`.
   - Derivasi kunci terpisah domain:
     - Cookie Key: `createHash("sha256").update(\`aksis-parent-cookie-v2:\${secret}\`).digest()` (32 byte).
     - Vault Key: `createHash("sha256").update(\`aksis-parent-vault-v1:\${secret}\`).digest()` (32 byte).
   - `export function sealDeviceVault(deviceToken: string): string`:
     - Validasi `/^[a-f0-9]{64}$/.test(deviceToken)` (lempar `Error` bila tidak sesuai).
     - `iv = randomBytes(12)`; `cipher = createCipheriv("aes-256-gcm", vaultKey(primarySecret), iv)`.
     - Plaintext UTF-8: `JSON.stringify({ v: 1, dt: deviceToken })`.
     - `ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])`; `authTag = cipher.getAuthTag()` (16 byte).
     - Wire format: `Buffer.concat([iv /* byte 0..12 */, authTag /* byte 12..28 */, ciphertext /* byte 28.. */]).toString("base64url")`.
   - `export function readDeviceVault(vault: string): string | null`:
     - Decode `input = Buffer.from(vault, "base64url")`. Jika `input.length <= 28` atau `vault.length > 512`, kembalikan `null`.
     - Iterasi setiap `secret` pada daftar secret dekripsi: coba dekripsi AES-256-GCM dengan `iv = input.subarray(0, 12)`, `authTag = input.subarray(12, 28)`, `ciphertext = input.subarray(28)`.
     - Parse JSON dan validasi `parsed?.v === 1 && typeof parsed?.dt === "string" && /^[a-f0-9]{64}$/.test(parsed.dt)`. Kembalikan `parsed.dt` jika cocok, atau `null` jika semua kunci gagal.
   - `export function parseJwtSessionId(accessToken: string): string | null`:
     - Membaca segmen payload JWT (`accessToken.split(".")[1]`), decode `base64url`, parse JSON, dan mengembalikan `payload.session_id` apabila cocok dengan regex UUID `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i`, selain itu `null`.

#### 2.3.2 Helper `mintParentAuthSession` (`apps/api/src/routes/parent-onboarding.ts`)
- `export async function mintParentAuthSession(userId: string, options?: { requirePasswordlessMeta?: boolean }): Promise<Session>`:
  - Memanggil `admin.auth.admin.getUserById(userId)`.
  - **Pemisahan Error Transien vs Auth Invalid:**
    - Jika `error` terjadi dan `error.status && error.status >= 500` (atau tidak ada `error.status` akibat network error), lempar `new ApiError(503, "SERVER_UNAVAILABLE", "Layanan autentikasi sedang sibuk. Coba beberapa saat lagi.")`.
    - Jika `!account?.user` atau `!account.user.email` atau `!account.user.email_confirmed_at` atau `account.user.app_metadata?.portal_access` atau `(account.user as any).deleted_at` atau `(account.user.banned_until && Date.parse(account.user.banned_until) > Date.now())` atau `(options?.requirePasswordlessMeta && account.user.app_metadata?.parent_passwordless !== true)`:
      - Lempar `options?.requirePasswordlessMeta ? invalid() : new ApiError(401, "AUTH_INVALID", "Akun orang tua tidak aktif.")`.
  - **Retry Terukur Terhadap Tabrakan OTP Konkuren GoTrue:**
    - Lakukan loop maksimal 3 percobaan (`attempt = 0..2`):
      1. `generateLink({ type: "magiclink", email: account.user.email })` -> bila gagal, lempar `ApiError(503, "SERVER_UNAVAILABLE", ...)`.
      2. `createPublicClient().auth.verifyOtp({ token_hash: link.properties.hashed_token, type: "magiclink" })` -> bila berhasil dan `data.session` ada, kembalikan `data.session`.
      3. Bila gagal karena tabrakan OTP konkuren (`attempt < 2`), tunggu `60 + Math.floor(Math.random() * 80)` ms lalu ulangi.
    - Jika setelah 3 percobaan tetap gagal, lempar `new ApiError(503, "SERVER_UNAVAILABLE", "Sesi belum dapat diperbarui saat ini. Coba kembali.")` (tidak pernah melempar `401` agar vault klien tidak terhapus!).
- Tanda tangan `mountParentOnboarding`:
  `export function mountParentOnboarding(router: Router, establish: (res: Response, session: Session, userId?: string) => Promise<string> | string)`
  - Pada `/enroll`: `const csrf = await establish(res, await mintParentAuthSession(account.user.id, { requirePasswordlessMeta: true }), account.user.id);`
  - Pada `/recover-qr`: `const csrf = await establish(res, await mintParentAuthSession(userId, { requirePasswordlessMeta: true }), userId);`

#### 2.3.3 Kontrak Eksak Endpoint `parentSessionRouter` (`/api/v1/parent/session/*`)
Seluruh respons pada `parentSessionRouter` selalu menyetel `res.setHeader("cache-control", "private, no-store")` (kecuali `GET /csrf` yang menyetel `"no-store"` agar kompatibel dengan unit test `expect(res.headers["cache-control"]).toBe("no-store")`).

1. **Kebijakan Fail-Closed Service Role (`getDeviceSessionAdmin()`):**
   - Jika `!config.SUPABASE_SERVICE_ROLE_KEY`:
     - Bila `config.NODE_ENV === "test"`, kembalikan `null`.
     - Selain itu, lempar `new ApiError(503, "SERVER_UNAVAILABLE", "Konfigurasi sesi server belum lengkap.")`.

2. **Penerbitan & Pencabutan Sesi Lama (`establishSession(req, res, session, userId)`):**
   - Membaca `prev = readParentSession(req)`. Jika `prev?.device_token` ada dan `admin = getDeviceSessionAdmin()` tersedia, panggil `await admin.rpc("revoke_parent_device_session", { p_token_hash: sha256(prev.device_token) })` secara *best-effort* agar tidak menyisakan baris yatim.
   - Jika `admin` tersedia dan `userId` ada: bangkitkan `deviceToken = randomBytes(32).toString("hex")`, panggil `const { error } = await admin.rpc("issue_parent_device_session", { p_user_id: userId, p_token_hash: sha256(deviceToken), p_auth_session_id: parseJwtSessionId(session.access_token) })`. Jika `error`, lempar `new ApiError(503, "SERVER_UNAVAILABLE", "Sesi perangkat belum dapat disimpan.")`.
   - Bangkitkan `csrf = randomBytes(24).toString("base64url")`, panggil `save(res, { access_token: session.access_token, refresh_token: session.refresh_token, csrf, ...(deviceToken ? { device_token: deviceToken } : {}) })`, dan kembalikan `csrf`.
   - Digunakan oleh `/enroll`, `/recover-qr`, `/login`, dan `/restore`.

3. **`GET /csrf` (Read-Only):**
   - Membaca `saved = readParentSession(req)`.
   - `res.setHeader("cache-control", "no-store");`
   - Jika `!saved`, lempar `401 AUTH_REQUIRED`.
   - **Tidak** memanggil `save(res, saved)` dan **tidak** memperpanjang lease tanpa verifikasi DB. Mengirim `sendData(res, { csrf: saved.csrf })`.

4. **`POST /refresh` (Urutan `401` Sebelum `403` + Self-Healing + Fail-Closed):**
   - Langkah 1: `const saved = readParentSession(req); if (!saved) throw new ApiError(401, "AUTH_REQUIRED", "Masuk dengan akun orang tua.");`
   - Langkah 2: `if (req.header("x-csrf-token") !== saved.csrf) throw new ApiError(403, "FORBIDDEN", "Sesi formulir tidak valid. Muat ulang halaman.");`
   - Langkah 3: Ambil `admin = getDeviceSessionAdmin()`.
   - Langkah 4: Jika `saved.device_token` ada dan `admin` tersedia:
     - Panggil `const { data: verifiedUserId, error: verifyErr } = await admin.rpc("verify_and_touch_parent_device_session", { p_token_hash: sha256(saved.device_token), p_new_auth_session_id: null })`.
     - Jika `verifyErr`: **jangan** panggil `clear(res)` -> lempar `503 SERVER_UNAVAILABLE`.
     - Jika `!verifiedUserId` (berarti perangkat telah dicabut / recovery HP hilang / >185 hari): panggil `clear(res)` -> lempar `401 AUTH_INVALID`.
   - Langkah 5: Coba `const { data, error } = await createPublicClient().auth.refreshSession({ refresh_token: saved.refresh_token })`.
     - **Bila `refreshSession` Berhasil (`!error && data.session && !data.user?.app_metadata?.portal_access`):**
       - `let deviceToken = saved.device_token;`
       - Jika `!deviceToken && admin && data.user?.id`: terbitkan `deviceToken` baru melalui `issue_parent_device_session` dengan `{ p_user_id: data.user.id, p_token_hash: sha256(deviceToken), p_auth_session_id: parseJwtSessionId(data.session.access_token) }` (upgrade otomatis sesi warisan ke 185 hari sekaligus melacak `auth.sessions` sejak awal!). Bila RPC error, lempar `503 SERVER_UNAVAILABLE`.
       - Simpan `save(res, { access_token: data.session.access_token, refresh_token: data.session.refresh_token, csrf: saved.csrf, ...(deviceToken ? { device_token: deviceToken } : {}) })` dan kirim `sendData(res, { csrf: saved.csrf })`.
     - **Bila `refreshSession` Gagal:**
       - Jika `saved.device_token` dan `verifiedUserId` tersedia (dari Langkah 4):
         - Panggil `const freshSession = await mintParentAuthSession(verifiedUserId)` (bila GoTrue 5xx, ini melempar `503` tanpa `clear(res)`!).
         - Perbarui `last_auth_session_id` (sekaligus memangkas `auth.sessions` lama!) melalui `await admin!.rpc("verify_and_touch_parent_device_session", { p_token_hash: sha256(saved.device_token), p_new_auth_session_id: parseJwtSessionId(freshSession.access_token) })`.
         - Simpan `save(res, { access_token: freshSession.access_token, refresh_token: freshSession.refresh_token, csrf: saved.csrf, device_token: saved.device_token })` dan kirim `sendData(res, { csrf: saved.csrf })`.
       - Selain itu (tidak punya `device_token` dan refresh Supabase gagal dengan status 400/401): panggil `clear(res)` dan lempar `401 AUTH_INVALID`. (Jika `error.status >= 500`, lempar `503 SERVER_UNAVAILABLE` tanpa `clear(res)`).

5. **`POST /resume` (Anti-CSRF Preflight + Rate Limiter + Pemulihan Cookie 185 Hari):**
   - Dipasang sebelum `parentSessionRouter.use(parentCookieAuth, ...)` (melewati `checkOrigin` yang menolak request tanpa header `Origin` yang diizinkan).
   - **Anti-CSRF Header Check:** Wajib menyertakan header `req.header("x-parent-vault-resume") === "1"`; jika tidak ada, lempar `403 FORBIDDEN` tanpa `clear(res)`.
   - **Validasi Body (`validate`):** `z.object({ vault: z.string().min(40).max(512) }).strict()` -> bila gagal, middleware `validate` mengembalikan `422 VALIDATION_ERROR` tanpa menyentuh cookie atau DB.
   - **Dekripsi In-Memory (Sebelum Rate Limit DB / Query DB):**
     - `const deviceToken = readDeviceVault(req.body.vault);`
     - Jika `!deviceToken`: hanya panggil `clear(res)` apabila `!readParentSession(req)` (jangan pernah merusak cookie valid yang sudah ada!), lalu lempar `401 AUTH_INVALID`.
   - **Rate Limiting (`throttleResume`):**
     - Jika `admin = getDeviceSessionAdmin()` tidak tersedia, lempar `503 SERVER_UNAVAILABLE` (tanpa `clear(res)`).
     - Hitung key rate limit HMAC-SHA256 atas IP klien (`parent-resume:${address}`) via `admin.rpc("increment_api_rate", { p_key, p_window_ms: 900_000 })` dengan batas **20 request per 15 menit** per IP (`429 RATE_LIMITED` bila terlampaui, `503 SERVER_UNAVAILABLE` bila RPC gagal — keduanya tanpa `clear(res)`).
   - **Verifikasi DB & Penerbitan Sesi:**
     - Panggil `const { data: userId, error: rpcErr } = await admin.rpc("verify_and_touch_parent_device_session", { p_token_hash: sha256(deviceToken), p_new_auth_session_id: null })`.
     - Jika `rpcErr`: lempar `503 SERVER_UNAVAILABLE` (tanpa `clear(res)`).
     - Jika `!userId`: panggil `clear(res)` dan lempar `401 AUTH_INVALID`.
     - Panggil `const freshSession = await mintParentAuthSession(userId)` (melempar `503` bila GoTrue bermasalah, atau `401` bila akun dinonaktifkan).
     - Simpan `last_auth_session_id` baru via `await admin.rpc("verify_and_touch_parent_device_session", { p_token_hash: sha256(deviceToken), p_new_auth_session_id: parseJwtSessionId(freshSession.access_token) })`.
     - Bangkitkan `csrf = randomBytes(24).toString("base64url")`, panggil `save(res, { access_token: freshSession.access_token, refresh_token: freshSession.refresh_token, csrf, device_token: deviceToken })`, dan kirim `sendData(res, { csrf })` (`200 OK`).

6. **`POST /logout` (Bekerja dengan Cookie Aktif, JWT Kedaluwarsa, Maupun Tanpa Cookie via Vault):**
   - Dipasang sebelum `requireAuth` (tetap melewati `checkOrigin`) dengan body schema opsional `z.object({ vault: z.string().max(512).optional() }).strict()`.
   - Membaca `saved = readParentSession(req)` dan `vaultToken = req.body?.vault ? readDeviceVault(req.body.vault) : null`.
   - Otorisasi anti-Logout-CSRF:
     - Jika `saved` ada: wajib `req.header("x-csrf-token") === saved.csrf || req.header("x-parent-session-intent") === "1"`. Jika tidak terpenuhi, lempar `403 FORBIDDEN`.
     - Jika `!saved` dan `!vaultToken`: jika `req.header("x-parent-session-intent") === "1"`, cukup `clear(res)` dan kembalikan `204`; selain itu lempar `401 AUTH_REQUIRED`.
   - Panggil `clear(res)`.
   - Jika `admin = getDeviceSessionAdmin()` tersedia: cabut `saved?.device_token` dan/atau `vaultToken` melalui `admin.rpc("revoke_parent_device_session", { p_token_hash })`.
   - Jika `saved?.access_token` ada: jalankan *best-effort* `createUserClient(saved.access_token).rpc("revoke_current_parent_session")` dan `signOut({ scope: "local" })` dalam `try/catch` (agar JWT yang sudah kedaluwarsa tidak menggagalkan pencabutan sesi perangkat), lalu kembalikan `res.status(204).send()`.

7. **`GET /context` (Tetap Murni Read-Only):**
   - Berada di bawah `parentSessionRouter.use(parentCookieAuth, requireAuth, individual)`.
   - Tidak memutasi cookie atau menerbitkan `device_token` (menghindari *race condition* penimpaan cookie paralel).

---

### 2.4 Arsitektur Klien (`apps/shared/parent-vault-store.ts`, `apps/shared/parent-session.ts`, `apps/parent-pwa/src/main.ts`)

#### 2.4.1 Modul Penyimpanan Bersama `apps/shared/parent-vault-store.ts`
Satu modul terpusat di `apps/shared/parent-vault-store.ts` mengelola penyimpanan redundan `localStorage` + `IndexedDB` dengan aman:
- Konstanta:
  - `IDB_NAME = "aksis_parent_vault_db"`, `IDB_VERSION = 1`, `IDB_STORE = "kv"`.
  - `LS_VAULT_KEY = "aksis.parent.vault.v1"`.
  - `LS_PENDING_LOGOUT_KEY = "aksis.parent.pending_logout_vault"`.
  - `LS_LOCKED_KEY = "aksis.parent.locked"`.
  - `LS_SNAPSHOT_KEY = "aksis_parent_snapshot_v4"`.
- Seluruh operasi `indexedDB` dibungkus `try/catch` dan `Promise.race` dengan timeout **1500 ms** sehingga mode privat Safari/Firefox atau `SecurityError` tidak pernah menggantungkan UI.
- API yang diekspor:
  - `readStoredVault(): Promise<string | null>` (baca `localStorage[LS_VAULT_KEY]`; jika kosong baca `IDB["vault"]` dan sinkronkan balik ke `localStorage`).
  - `writeStoredVault(vault: string): Promise<void>` (hanya menulis bila `localStorage.getItem(LS_LOCKED_KEY) !== "1"`, menulis ke `localStorage` dan `await` transaksi `IDB["vault"]`).
  - `clearStoredVault(): Promise<void>` (hapus dari `localStorage` dan `IDB["vault"]`).
  - `stashPendingLogoutVault(vault: string | null): void` & `consumePendingLogoutVault(): string | null`.
  - `readStoredSnapshotSync<T>(): T | null` (baca sinkron 0ms dari `localStorage[LS_SNAPSHOT_KEY]`).
  - `readStoredSnapshotAsync<T>(): Promise<T | null>` (baca sinkron dulu; bila kosong baca dari `IDB["snapshot"]` dan pulihkan ke `localStorage`).
  - `writeStoredSnapshot<T>(snapshot: T): Promise<void>` (hanya menulis bila `localStorage.getItem(LS_LOCKED_KEY) !== "1"`, tulis ke `localStorage` dan `IDB["snapshot"]`).
  - `clearStoredSnapshot(): Promise<void>` (hapus `LS_SNAPSHOT_KEY` dari `localStorage` dan key `"snapshot"` dari `IDB`).
  - `purgeAllParentClientStorage(): Promise<void>` (hapus `LS_VAULT_KEY`, `LS_SNAPSHOT_KEY`, serta key `"vault"` dan `"snapshot"` di `IDB`).

#### 2.4.2 Pengelola Sesi `ParentSession` (`apps/shared/parent-session.ts`)
- Properti tambahan:
  - `private epoch = 0;`
  - `private abortController = new AbortController();`
  - `onPurge?: () => void;` (callback opsional agar state memori `main.ts` selalu bersih serentak saat `logout()` atau pencabutan sesi).
- Helper penangkap header `captureVault(res: Response, requestEpoch: number): Promise<void>`:
  - Membaca `const vault = res.headers.get("x-parent-vault");`.
  - Jika `vault && requestEpoch === this.epoch && localStorage.getItem(LS_LOCKED_KEY) !== "1"`, panggil `await writeStoredVault(vault)`.
- Helper `flushPendingLogout(): Promise<void>`:
  - Jika `pending = consumePendingLogoutVault()` ada, kirim *best-effort* `POST ${this.base}/parent/session/logout` (`headers: { "content-type": "application/json", "x-parent-session-intent": "1" }`, `body: JSON.stringify({ vault: pending })`). Jika gagal karena jaringan offline (`TypeError`), kembalikan ke `stashPendingLogoutVault(pending)` untuk dicoba lagi saat online.
- **Kontrak Tri-State `start(): Promise<"authenticated" | "unauthenticated" | "offline">`:**
  1. Bersihkan key warisan (`aksis.portal.PARENT.v1`, `aksis_parent_legacy_*`), panggil `navigator.storage?.persist?.().catch(() => {})` dan `void this.flushPendingLogout()`.
  2. Ekstrak URL hash/query (`token`, `parent_recovery`, `access_token`, `refresh_token`, `type=recovery`) dan bersihkan dari address bar (`history.replaceState`).
  3. **Alur Auth Eksplisit dari URL:**
     - Jika `this.recoveryToken` ada: hapus `LS_LOCKED_KEY` terlebih dahulu, panggil `recover-qr`, bersihkan snapshot lama di storage (`await clearStoredSnapshot()`), panggil `this.onPurge?.()`, dan simpan `x-parent-vault`.
     - Jika `access && refresh` ada: hapus `LS_LOCKED_KEY` terlebih dahulu, panggil `restore`, bersihkan snapshot lama di storage (`await clearStoredSnapshot()`), panggil `this.onPurge?.()`, dan simpan `x-parent-vault`.
     - Jika `this.enrollmentToken` ada: langsung kembalikan `"unauthenticated"` tanpa menghapus vault lama di storage (penghapusan vault/snapshot lama ditunda sampai form `enroll()` benar-benar berhasil disubmit).
  4. Jika `localStorage.getItem(LS_LOCKED_KEY) === "1"`, kembalikan `"unauthenticated"`.
  5. **Langkah Verifikasi Sesi & Auto-Resume:**
     - Panggil `GET ${this.base}/parent/session/csrf`:
       - Bila gagal karena jaringan (`!(err instanceof PortalError)` atau `err.status >= 500` atau `err.status === 429`), kembalikan `"offline"`.
       - Bila gagal dengan `err.status === 401`:
         - Jalankan `await this.refreshOrResume("")` (mencoba `/resume` dari vault lokal di bawah `navigator.locks`).
         - Bila `refreshOrResume` melempar `PortalError` status `401` atau `403`, kembalikan `"unauthenticated"`.
         - Bila `refreshOrResume` melempar error jaringan/`5xx`/`429`, kembalikan `"offline"`.
       - Bila `200 OK`: set `this.csrf = csrf.csrf`.
     - Panggil `this.context = await this.request<PortalContext>("/parent/session/context")`:
       - Jika berhasil (`200 OK`):
         - Pastikan `localStorage.removeItem(LS_LOCKED_KEY)`.
         - **Upgrade Otomatis Sesi Lama:** Jika `!(await readStoredVault())`, panggil satu kali `await this.runUnderLock(() => this.publicRequest("refresh", {}))` secara *best-effort* agar sesi lama langsung memperoleh cookie 185 hari + `x-parent-vault`.
         - Kembalikan `"authenticated"`.
       - Jika melempar `PortalError` dengan `status === 401` atau `status === 403`:
         - Panggil `await clearStoredVault()`, `this.clear()`, dan kembalikan `"unauthenticated"`.
       - Jika melempar error jaringan / `5xx` / `429`:
         - Kembalikan `"offline"`.
- **Algoritma `refreshOrResume(staleCsrf: string)` di Bawah `navigator.locks` (`"aksis.parent.refresh.v2"`):**
  1. Tangkap `reqEpoch = this.epoch`.
  2. Panggil `GET ${this.base}/parent/session/csrf` (`cache: "no-store"`):
     - Jika `200 OK`:
       - Jika `staleCsrf && data.csrf !== staleCsrf`: tab lain sudah memperbarui sesi! Set `this.csrf = data.csrf` dan selesai (`return`).
       - Set `this.csrf = data.csrf`, lalu coba `POST ${this.base}/parent/session/refresh` (dengan `x-csrf-token: this.csrf`, **tanpa** rekursi `request()`). Jika `200 OK`, `await this.captureVault(res, reqEpoch)` dan selesai (`return`).
       - Jika `/refresh` mengembalikan status selain `401` dan `403` (misal `503` atau error jaringan), langsung lempar error tersebut (jangan hapus vault!).
  3. (Sampai di sini berarti `GET /csrf` mengembalikan `401` ATAU `/refresh` ditolak `401`/`403`):
     - Muat `const vault = await readStoredVault()`.
     - Jika `!vault`: panggil `this.clear()` dan lempar `new PortalError("Sesi berakhir.", 401, "AUTH_REQUIRED")`.
     - Panggil `POST ${this.base}/parent/session/resume` dengan header `{ "content-type": "application/json", "x-parent-vault-resume": "1" }` dan body `JSON.stringify({ vault })` (**tanpa** rekursi):
       - Jika `200 OK`: `localStorage.removeItem(LS_LOCKED_KEY)` **sebelum** memanggil `await this.captureVault(res, reqEpoch)`, set `this.csrf = body.data.csrf`, selesai (`return`).
       - Jika status `401` atau `403`: `await clearStoredVault()`, `this.clear()`, lempar `PortalError(..., 401, "AUTH_INVALID")`.
       - Jika status `429`, `5xx`, atau error jaringan: lempar error apa adanya **tanpa** memanggil `clearStoredVault()`.
- **Metode `enroll`, `login`, dan `logout`:**
  - `enroll(body)`: menghapus `LS_LOCKED_KEY` sebelum menangkap header `x-parent-vault` dari `POST /parent/session/enroll`, membersihkan `this.enrollmentToken = ""`, menghapus snapshot lama (`await clearStoredSnapshot()` + `this.onPurge?.()`), lalu memanggil `await this.start()`.
  - `login(email, password)`: menghapus `LS_LOCKED_KEY` sebelum menangkap header `x-parent-vault` dari `POST /parent/session/login`, menghapus snapshot lama (`await clearStoredSnapshot()` + `this.onPurge?.()`), lalu memanggil `await this.start()`.
  - `logout()`:
    1. `this.epoch++; this.abortController.abort(); this.abortController = new AbortController();`
    2. Baca `oldVault = await readStoredVault()`.
    3. Set `localStorage.setItem(LS_LOCKED_KEY, "1")`, panggil `await purgeAllParentClientStorage()`, `this.onPurge?.()`, dan `const oldCsrf = this.csrf; this.clear()`.
    4. Kirim `POST ${this.base}/parent/session/logout` dengan header `{ "content-type": "application/json", "x-csrf-token": oldCsrf, "x-parent-session-intent": "1" }` dan body `JSON.stringify(oldVault ? { vault: oldVault } : {})`. Bila gagal karena offline, panggil `stashPendingLogoutVault(oldVault)`.

#### 2.4.3 Siklus Hidup UI & Sinkronisasi di `apps/parent-pwa/src/main.ts`
1. **Struktur `ParentOfflineSnapshot` & Fallback `ParentTodayData`:**
   - Tambahkan properti opsional `userId?: string` pada `interface ParentOfflineSnapshot`.
   - Fungsi `createFallbackTodayData(child: Child): ParentTodayData` memenuhi kontrak tipe penuh `ParentTodayData`:
     ```ts
     function createFallbackTodayData(child: Child): ParentTodayData {
       const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Makassar";
       return {
         student_id: child.student_id,
         timezone: tz,
         as_of: new Date().toISOString(),
         profile: {
           full_name: child.full_name,
           first_name: child.full_name.split(/\s+/)[0] ?? "Siswa",
           school_name: child.school_name,
           class_name: child.class_name ?? "Belum ada kelas",
           photo_url: child.photo_url ?? null
         },
         events: []
       };
     }
     ```
2. **Pemisahan `purgeLocalParentData()` dari `loginView()`:**
   - `function purgeLocalParentData()` menghapus cache memori (`parentMemoryCache.clear()`, `cachedChildren = null`, `cachedParentName = ""`, `selectedChildId = ""`) dan memanggil `void purgeAllParentClientStorage()`. Didaftarkan juga ke `portal.onPurge = () => { parentMemoryCache.clear(); cachedChildren = null; cachedParentName = ""; selectedChildId = ""; };`.
   - `loginView()` **tidak** memanggil `purgeLocalParentData()` di dalamnya; pemanggil yang memang berniat menghapus sesi tercabut wajib memanggil `purgeLocalParentData()` secara eksplisit sebelum `loginView()`.
3. **Urutan Eksak `async function start()` di `main.ts`:**
   - Periksa URL saat ini secara sinkron: `const rawUrl = new URL(location.href); const rawHash = new URLSearchParams(rawUrl.hash.slice(1)); const hasIncomingAuthUrl = Boolean(rawHash.get("token") || rawUrl.searchParams.get("token") || rawHash.get("parent_recovery") || rawHash.get("access_token"));`
   - `const isLocked = localStorage.getItem("aksis.parent.locked") === "1";`
   - Jika `!hasIncomingAuthUrl && !isLocked`:
     - Baca sinkron `let snapshot = loadParentSnapshot();` (0ms).
     - Jika `!snapshot`, `snapshot = await loadParentSnapshotFromIdb();`.
     - Jika `snapshot?.children?.length`:
       - Render `renderDashboardUI(cachedChildren, targetChild, cachedToday ?? createFallbackTodayData(targetChild))` sehingga `dashboardVisible = true` seketika!
   - Panggil `const authState = await portal.start();`:
     - Jika `authState === "unauthenticated"`:
       - Bila `Boolean(portal.enrollmentToken)`: cukup bersihkan cache memori UI (`resetMemoryCache()`) dan panggil `loginView(); return;` tanpa menghapus `vault` di storage sebelum form `enroll()` benar-benar disubmit.
       - Selain itu: panggil `await purgeLocalParentData(); loginView(); return;`.
     - Jika `authState === "offline"`:
       - Bila `dashboardVisible`: panggil `showOfflineNotice(); return;`.
       - Bila `!dashboardVisible`: tampilkan `loginView("Koneksi internet sedang terputus. Periksa jaringan lalu coba kembali.", true); return;` (tanpa memanggil `purgeLocalParentData()`).
     - Jika `authState === "authenticated"`:
       - Selalu muat snapshot tersimpan terkini (`const persisted = snapshot ?? (await readStoredSnapshotAsync<ParentOfflineSnapshot>());`).
       - Periksa isolasi akun perangkat bersama: apabila `(persisted?.userId && portal.context?.id && persisted.userId !== portal.context.id)` **ATAU** `(hasIncomingAuthUrl && persisted && persisted.userId !== portal.context?.id)`, panggil `await purgeLocalParentData()` dan set `dashboardVisible = false`.
       - Simpan `saveParentSnapshot({ userId: portal.context?.id })`.
       - Tangani `aksis.parent.recovery` (ubah password) bila ada; selain itu jalankan `dashboardVisible ? void fetchDashboardData(selectedChildId) : await dashboard()`.
4. **Algoritma Single-Flight `recheckAndSync()` (`online` & `visibilitychange`):**
   - Variabel modul: `let syncPromise: Promise<void> | null = null; let lastSyncCompletedAt = 0;`.
   - `async function recheckAndSync(force = false): Promise<void>`:
     - Guard: jika `localStorage.getItem("aksis.parent.locked") === "1"` atau `Boolean(portal.enrollmentToken)` atau `document.querySelector("#parent-login") !== null` (pengguna sedang mengisi form pendaftaran QR!), langsung `return`.
     - Jika `!force && Date.now() - lastSyncCompletedAt < 60_000`, langsung `return`.
     - Jika `syncPromise` sedang berjalan, kembalikan `syncPromise`.
     - `syncPromise = (async () => { ... })().finally(() => { syncPromise = null; });`:
       - Jika `!portal.connected`: panggil `const state = await portal.start();`. Jika `state === "unauthenticated"`, panggil `purgeLocalParentData(); loginView(); return;`. Jika `state === "offline"`, `if (dashboardVisible) showOfflineNotice(); return;`.
       - Jika `portal.connected`: panggil `const ok = await fetchDashboardData(selectedChildId || undefined); if (ok) lastSyncCompletedAt = Date.now();`.
   - Pada `fetchDashboardData`: di blok `catch (err)`:
     - Hanya jika `err instanceof PortalError && (err.status === 401 || err.status === 403)`: panggil `purgeLocalParentData(); loginView("Sesi akses berakhir atau telah dicabut. Silakan minta QR pemulihan kepada admin sekolah.", true);`.
     - Untuk semua error lainnya: jika `dashboardVisible`, panggil `showOfflineNotice()`; jika belum `dashboardVisible` tetapi `cachedChildren?.length`, render fallback anak + `showOfflineNotice()`.
   - Listener:
     - `window.addEventListener("online", () => { document.getElementById("offline-badge-bar")?.remove(); void portal.flushPendingLogout(); void recheckAndSync(true); });`
     - `document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void recheckAndSync(false); });`
     - `window.addEventListener("storage", event => { if (event.key === "aksis.parent.locked" && event.newValue === "1") { portal.clear(); void purgeLocalParentData(); loginView("Sesi dikunci dari tab lain. Masuk kembali."); } });`
5. **Teks UI Halaman *Akses Saya* (`profileView()` di `apps/parent-pwa/src/main.ts`):**
   - Perbarui blok `.persistent-access-note` menjadi:
     ```html
     <div class="persistent-access-note">
       <strong>Sinkronisasi perangkat aktif (6 bulan)</strong>
       <span>Perangkat ini tetap terhubung otomatis dengan daftar anak Anda minimal 6 bulan sejak terakhir dibuka tanpa perlu memindai ulang QR sekolah.</span>
     </div>
     ```

---

## 3. Edge Cases & Failure Modes

| No | Skenario / Mode Kegagalan | Perilaku Sistem yang Dijamin |
| --- | --- | --- |
| 1 | Orang tua tidak membuka PWA selama **1 minggu, 2 bulan, hingga 6 bulan (185 hari)** | Cookie `aksis_parent_v2` (`maxAge: 185 hari`) maupun vault terenkripsi masih valid. Saat dibuka, daftar anak tampil 0ms; sesi Supabase disegarkan dan masa aktif 185 hari bergulir maju. |
| 2 | OS ponsel (iOS WebKit ITP / Android) **menghapus cookie browser** setelah berminggu-minggu tidak dibuka | `GET /csrf` `401` -> `refreshOrResume` membaca `vault` dari `localStorage`/`IndexedDB` -> `POST /resume` memasang ulang cookie `HttpOnly` 185 hari -> data anak tersinkron tanpa layar QR. |
| 3 | Tabrakan multi-tab saat cookie hilang / kedaluwarsa bersamaan | `navigator.locks` menserialisasikan `refreshOrResume`; tab kedua memeriksa `GET /csrf` terlebih dahulu di dalam lock dan langsung mengadopsi CSRF baru dari tab pertama tanpa menimpa cookie. |
| 4 | Tabrakan `generateLink` / gangguan `5xx` sementara pada Supabase Auth / PostgreSQL | `mintParentAuthSession` melakukan *retry* terukur pada tabrakan OTP dan mengembalikan `503 SERVER_UNAVAILABLE` (bukan `401`) bila upstream gagal, sehingga vault 6 bulan klien tidak pernah terhapus karena gangguan server. |
| 5 | Orang tua membuka PWA saat **offline / sinyal terputus** (termasuk ketika `localStorage` sempat kosong namun `IndexedDB` utuh) | `start()` memulihkan snapshot dari `IndexedDB` sebelum memutuskan UI, menampilkan daftar anak + banner `"Mode Offline"`, dan sinkron otomatis saat `online` / `visibilitychange`. |
| 6 | Ponsel orang tua **hilang** dan admin menerbitkan **QR Pribadi (`recover-qr`)** di ponsel baru | `consume_parent_recovery` mencabut `parent_revoked_sessions`, mencabut seluruh `parent_device_sessions`, dan menghapus `auth.sessions` lama. Ponsel hilang yang masih memegang cookie maupun vault ditolak `401` pada `/context`, `/refresh`, dan `/resume`, lalu `ParentSession.start()` mengembalikan `"unauthenticated"` dan menghapus daftar anak lokal pada ponsel hilang tersebut. |
| 7 | Orang tua menekan **Keluar (Logout)** (saat online, offline, atau saat cookie sudah hilang) | `epoch++` membatalkan request *in-flight* agar tidak menghidupkan ulang vault/snapshot; storage klien langsung dibersihkan; `POST /logout` menerima `{ vault }` untuk mencabut DB meskipun cookie hilang; bila offline, *tombstone* `pending_logout_vault` dicabut ke server saat kembali online. |
| 8 | Perangkat bersama (*shared device*): Wali B memindai `#token=` atau `#parent_recovery=` pada HP bekas Wali A | Deteksi `hasIncomingAuthUrl` mencegah 0ms render snapshot Wali A; `snapshot.userId !== context.id` memastikan data akun sebelumnya dibersihkan sebelum menyimpan akun baru; seluruh `aksis.parent.locked` dibersihkan saat sesi baru terbentuk. |
| 9 | Pertumbuhan tabel `auth.sessions` dan `public.parent_device_sessions` dalam jangka panjang | Kolom `last_auth_session_id` memangkas sesi `auth.sessions` lama setiap kali sesi diganti/dicabut/dieviksi LRU (>10 perangkat), dan baris kedaluwarsa dihapus secara oportunistik. |

---

## 4. Step-by-Step Implementation Plan

### Langkah 1: Migrasi SQL & Pengujian Integrasi PostgreSQL
- [ ] Buat `supabase/migrations/202612080001_parent_six_month_device_sessions.sql` sesuai DDL & ke-4 fungsi RPC pada Bagian 2.2.
- [ ] Perbarui `supabase/tests/parent_onboarding_integration.sql` untuk menguji:
  - Hak akses tabel & fungsi (`anon` dan `authenticated` ditolak langsung pada tabel & ke-3 RPC baru).
  - Penerbitan sesi perangkat 185 hari, pemangkasan `auth.sessions` lama via `last_auth_session_id`, *write-throttling* 6 jam & *sliding window* pada `verify_and_touch_parent_device_session`, serta eviksi LRU batas 10 perangkat.
  - Penolakan otomatis untuk sesi kedaluwarsa (`expires_at <= now()`), sesi dicabut (`revoke_parent_device_session`), akun wali nonaktif (`users.is_active = false`), dan akun *banned* (`banned_until > now()`).
  - Pencabutan seluruh `parent_device_sessions` lama ketika `consume_parent_recovery` dijalankan.

### Langkah 2: Backend API (`apps/api/src/config.ts`, `apps/api/src/app.ts`, `apps/api/src/routes/parent-onboarding.ts`, `apps/api/src/routes/parent-session.ts`)
- [ ] Tambahkan `SESSION_COOKIE_PREVIOUS_KEY` di `apps/api/src/config.ts` dan `exposedHeaders: ["x-parent-vault"]` di `apps/api/src/app.ts`.
- [ ] Ekspor `mintParentAuthSession` dengan retry OTP & pemisahan `503` vs `401` di `apps/api/src/routes/parent-onboarding.ts`.
- [ ] Perbarui `apps/api/src/routes/parent-session.ts` (cookie 185 hari, `sealDeviceVault` / `readDeviceVault` dengan dukungan rotasi kunci, `GET /csrf` read-only, `POST /refresh` 401-sebelum-403 + verifikasi DB fail-closed + self-healing, `POST /resume` dengan header `x-parent-vault-resume: 1` + rate limit, dan `POST /logout` dengan dukungan `{ vault }`).
- [ ] Perbarui `apps/api/src/routes/parent-session.test.ts` untuk menguji `PARENT_SESSION_MAX_AGE_MS` (185 hari), `sealDeviceVault`/`readDeviceVault` (termasuk tamper detection & rotasi kunci), urutan `401` vs `403` pada `/refresh`, penolakan missing header / vault palsu pada `/resume` tanpa merusak cookie aktif, dan fail-closed service role.

### Langkah 3: Klien PWA Orang Tua (`apps/shared/parent-vault-store.ts`, `apps/shared/parent-session.ts`, `apps/parent-pwa/src/main.ts`, `apps/parent-pwa/README.md`)
- [ ] Buat `apps/shared/parent-vault-store.ts` untuk manajemen `localStorage` + `IndexedDB` (`aksis_parent_vault_db` v1) ber-timeout aman.
- [ ] Perbarui `apps/shared/parent-session.ts` dengan tri-state `start()`, `refreshOrResume()` multi-tab safe di bawah `navigator.locks`, `epoch` anti-resurrection saat `logout()`, dan *offline logout tombstone*.
- [ ] Perbarui `apps/parent-pwa/src/main.ts` sesuai Bagian 2.4.3 (`userId` snapshot binding, pemisahan `purgeLocalParentData()`, `createFallbackTodayData()`, guard URL `#token`/`#parent_recovery`, `recheckAndSync()` single-flight pada `online` + `visibilitychange`, dan catatan *Akses Saya* 6 bulan).
- [ ] Perbarui `apps/parent-pwa/README.md` dan pastikan `npm run format:check` lulus.

### Langkah 4: Verifikasi Lengkap, Migrasi Produksi, Deployment Vercel & GitHub Commit
- [ ] Jalankan `npm run test:db:parent:local` dan `npm run test:db:all` pada PostgreSQL lokal terisolasi.
- [ ] Perbarui `tooling/test-parent-onboarding.mjs` untuk ikut menguji skenario: (a) penghapusan seluruh cookie browser setelah pendaftaran -> reload halaman -> pemulihan otomatis melalui `POST /session/resume` langsung ke `.parent-grid` tanpa layar *"Pindai QR Portal"*, (b) mode offline tidak menghapus daftar anak, dan (c) klik **Keluar** mencabut cookie + vault sehingga reload berikutnya kembali ke layar awal. Jalankan `npm run test:browser:parent:onboarding`.
- [ ] Jalankan `npm run format:check`, `npm run verify`, dan `npm run vercel-build`.
- [ ] Terapkan migrasi `202612080001_parent_six_month_device_sessions` ke Supabase produksi (`mzurocuwgoqwooilxuvv`), deploy ke Vercel **aksis** (`www.aksis.co.id`), jalankan `npm run verify:production`, tulis laporan bukti di `docs/LAPORAN_PERSISTENSI_6_BULAN_PWA_ORANG_TUA_2026-12-08.md`, serta commit dan push ke GitHub (`origin/main`).
