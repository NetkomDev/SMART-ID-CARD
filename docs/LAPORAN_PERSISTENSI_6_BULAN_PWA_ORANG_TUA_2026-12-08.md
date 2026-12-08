# Laporan Audit & Implementasi Persistensi Sesi 6 Bulan PWA Orang Tua

**Tanggal:** 2026-12-08
**Spesifikasi Teknis (EGM Approved):** [`docs/specs/parent-pwa-six-month-persistence.md`](./specs/parent-pwa-six-month-persistence.md)
**Target Produksi:** `https://www.aksis.co.id` (Proyek Vercel `aksis` — `netkom-developers-projects`)

---

## 1. Hasil Audit Akar Masalah (Mengapa PWA Orang Tua Meminta Pindai QR Ulang)

1. **Umur Cookie Sesi (`aksis_parent_v2`) Hanya 7 Hari (`maxAge: 7 * 86400_000`):**
   - Pada `apps/api/src/routes/parent-session.ts`, cookie sesi orang tua sebelumnya dipatok keras 7 hari, padahal sesi wali di basis data Supabase (`auth.sessions`, `not_after: null`) dan tautan anak (`public.parent_student_links`) masih aktif tanpa batas.
   - Setiap kali orang tua tidak membuka aplikasi selama >7 hari, browser pada ponsel otomatis menghapus cookie `aksis_parent_v2`.
2. **Penghapusan Agresif Daftar Anak Lokal (`clearParentSnapshot()`):**
   - Pada `apps/parent-pwa/src/main.ts`, kegagalan pembacaan cookie maupun gangguan jaringan sementara langsung memanggil `clearParentSnapshot()` dan `loginView()`, menghapus daftar anak yang sudah pernah dimasukkan di perangkat dan melempar orang tua ke layar *"Pindai QR Portal Orang Tua dari sekolah untuk mendaftar"*.
3. **Ketergantungan Tunggal pada Cookie Browser Tanpa Cadangan Sesi Perangkat Terenkripsi:**
   - Pada iOS Safari / Home Screen WebKit dan sebagian Android WebView, sistem operasi dapat melakukan *cookie eviction* pada PWA yang jarang dibuka meskipun `maxAge` diperpanjang, sementara `IndexedDB` dan `localStorage` tetap bertahan.
4. **Kerapuhan Rotasi Sekali-Pakai `refresh_token` Supabase pada Sinyal Seluler:**
   - Dengan `refresh_token_rotation_enabled: true` (`reuse_interval: 10s`), terputusnya koneksi seluler saat proses `/api/v1/parent/session/refresh` menyebabkan ponsel gagal menerima cookie baru, sehingga percobaan berikutnya dianggap *token reuse* oleh Supabase dan sesi dicabut permanen.

---

## 2. Solusi Arsitektur yang Diterapkan (Persistensi Bergulir Minimal 6 Bulan / 185 Hari)

1. **Tabel & RPC Basis Data `public.parent_device_sessions` (`202612080001_parent_six_month_device_sessions.sql`):**
   - Menyimpan lease sesi perangkat wali selama **185 hari** (melampaui panjang maksimum 6 bulan kalender 184 hari) dengan perpanjangan otomatis (*sliding window*) setiap aplikasi aktif digunakan (*write-throttled* tiap 6 jam untuk efisiensi beban basis data).
   - Dilindungi penuh oleh PostgreSQL RLS (`revoke all` dari `public, anon, authenticated`; hanya diakses melalui fungsi `security definer` khusus `service_role`).
   - Memangkas baris `auth.sessions` lama secara otomatis melalui `last_auth_session_id` dan menerapkan eviksi LRU maksimal 10 perangkat aktif per wali.
   - Terintegrasi penuh dengan pencabutan keamanan: tombol **Keluar** mencabut sesi perangkat tersebut seketika, dan pemakaian **QR Pemulihan Pribadi Admin (`consume_parent_recovery`)** saat ganti HP/HP hilang langsung mencabut seluruh sesi 6 bulan pada HP lama.
2. **Cookie `HttpOnly` 185 Hari + *Encrypted Device Vault* (`x-parent-vault`) & Endpoint `POST /api/v1/parent/session/resume`:**
   - `PARENT_SESSION_MAX_AGE_MS` dinaikkan dari 7 hari menjadi **185 hari** (`185 * 86_400_000` ms).
   - Server mengirimkan ciphertext AES-256-GCM terpisah domain (`x-parent-vault`, tidak pernah mengekspos token mentah ke JavaScript) yang disimpan secara redundan di `IndexedDB` (`aksis_parent_vault_db`) dan `localStorage` (`aksis.parent.vault.v1`) dengan `navigator.storage.persist()`.
   - Apabila OS ponsel menghapus cookie browser setelah berbulan-bulan tidak dibuka, `ParentSession` otomatis memulihkan sesi dan cookie 185 hari melalui `POST /api/v1/parent/session/resume` di balik layar tanpa pernah menampilkan layar pindai QR sekolah.
   - Pada `POST /api/v1/parent/session/refresh`, kegagalan rotasi `refresh_token` Supabase otomatis dipulihkan (*self-healing*) melalui verifikasi `parent_device_sessions` dan `mintParentAuthSession`.
   - Sesi orang tua yang sudah aktif sebelum pembaruan ini otomatis di-upgrade ke skema 185 hari saat aplikasi dibuka.
3. **Perlindungan Snapshot Daftar Anak & Mode Offline Tahan Gangguan:**
   - `ParentOfflineSnapshot` diikat ke `userId` (aman pada perangkat bersama) dan dicerminkan di `localStorage` serta `IndexedDB`.
   - Gangguan jaringan, mode offline, timeout, maupun error server transien (`429`/`5xx`) **tidak pernah** menghapus daftar anak atau menampilkan layar QR; aplikasi tetap menampilkan daftar anak beserta indikator `"Mode Offline"` dan otomatis menyinkronkan data saat sinyal kembali (`online`) atau saat aplikasi dibuka kembali dari latar belakang (`visibilitychange`).

---

## 3. Bukti Pengujian & Verifikasi Produksi

- **Review Protokol EGM (Elephant-Goldfish Model):** Spesifikasi diuji oleh 2 subagen Goldfish independen (*Security & Design Critic* dan *Implementation Readiness Auditor*) hingga mencapai status **APPROVED (`0 BLOCKER`, `0 MAJOR`, `0 NIT`)**.
- **Typecheck Monorepo (`npm run typecheck:all`):** Lulus 100% pada seluruh 11 aplikasi (`api` + 10 frontend).
- **Unit & Integration Tests (`npm test`):** Lulus 100% pada seluruh 50 berkas uji Vitest (termasuk 11 pengujian kriptografi cookie/vault 185 hari, anti-CSRF preflight `/session/resume`, urutan `401` sebelum `403` pada `/session/refresh`, dan pencabutan `/session/logout`).
- **Verifikasi Migrasi PostgreSQL 17 Produksi (`mzurocuwgoqwooilxuvv`):**
  - Migrasi `parent_six_month_device_sessions` berhasil diterapkan.
  - Uji transaksional (`BEGIN ... ROLLBACK`) membuktikan `rls_enabled: true`, `authenticated_blocked: true`, masa berlaku `> 184 days` (185 hari), verifikasi aktif, dan penolakan seketika pasca-pencabutan.
- **Browser E2E Headless Chrome (`npm run test:browser:parent:onboarding`):**
  - Lulus seluruh skenario: pendaftaran QR awal, simulasi penghapusan cookie browser setelah berbulan-bulan tidak dibuka (pemulihan otomatis dari `IndexedDB` via `/session/resume` langsung ke `.parent-grid` tanpa layar *"Pindai QR Portal"*), ketahanan daftar anak saat server `503`/offline, pencabutan penuh saat klik **Keluar**, dan pemulihan QR pribadi di viewport `320px`, `390px`, dan `768px`.
- **Deployment & Verifikasi Produksi Vercel (`https://www.aksis.co.id`):**
  - Bundel produksi PWA Orang Tua terbaru (`assets/index-av5NLZY4.js`) dan endpoint `POST /api/v1/parent/session/resume` (`access-control-expose-headers: x-parent-vault`, `cache-control: private, no-store`) telah aktif di `https://www.aksis.co.id`.
  - `npm run verify:production`: **PASS** (`10 entrypoints, API health, authentication boundary, and production assets verified at https://www.aksis.co.id`).
