# Laporan Audit & Perbaikan Pendaftaran PWA Orang Tua

- **Tanggal:** 9 Desember 2026
- **Spesifikasi Terkait:** [parent-enrollment-feedback-and-resync.md](specs/parent-enrollment-feedback-and-resync.md) (`APPROVED` oleh Goldfish Security Critic & Goldfish Readiness Auditor)
- **Target Produksi:** `https://www.aksis.co.id` (Proyek Vercel `aksis`, organisasi `netkom-developers-projects`)

---

## 1. Akar Masalah yang Ditemukan dalam Audit

1. **Pemberitahuan Masalah Tidak Terlihat di Layar Ponsel (`#auth-message` Off-Screen):**
   - Pada layar pendaftaran (`#parent-login`), pesan status hanya dirender pada `<p id="auth-message">` di bagian paling atas kartu (di atas 4 kolom input) dengan teks abu-abu biasa tanpa bingkai peringatan, tanpa pengguliran otomatis, tanpa kotak galat di dekat tombol **"Daftar dan masuk"**, dan tanpa *toast* peringatan. Saat pengguna menekan tombol di bagian bawah layar HP, kegagalan terjadi tanpa umpan balik visual yang terlihat.
2. **Validasi HTML5 Bawaan (`pattern` / `max` UTC) Memblokir Diam-Diam:**
   - Atribut `pattern="[0-9]{4,20}"` pada input NISN dan atribut `required` menolak spasi atau karakter arah Unicode tak terlihat hasil salin-tempel dari WhatsApp sehingga `form.onsubmit` tidak terpicu tanpa balon peringatan di WebView seluler.
3. **Pesan Validasi Zod Tertelan Menjadi `"Invalid request body"`:**
   - `ParentSession.parse()` sebelumnya hanya membaca `error.message` tanpa mengekstrak detail Bahasa Indonesia pada `error.details.fieldErrors`.
4. **Wali Terdaftar Terkunci `409 PARENT_ACCOUNT_EXISTS` Setelah Cookie 7-Hari Lama Kedaluwarsa:**
   - Bukti pada `public.api_rate_buckets` mencatat percobaan `/enroll` pada `2026-12-08T17:11:48Z` (`01:11:48 WITA`) yang lolos validasi skema tetapi tertolak sebelum pembuatan akun. Wali yang sebelumnya terdaftar pada Oktober–November 2026 (saat sesi masih berdurasi 7 hari) dan mencoba memindai ulang QR sekolah ditolak dengan `409 PARENT_ACCOUNT_EXISTS` walaupun seluruh data anak, nama wali, dan nomor WA miliknya valid.
5. **Kehilangan Token QR Saat Reload & Gangguan Modal Instalasi PWA:**
   - `enrollmentToken` sebelumnya hanya disimpan di memori JS (hilang saat tab dimuat ulang), belum ada pendengar `hashchange`, dan `<dialog id="aksis-install">` langsung muncul menutupi formulir pendaftaran sebelum orang tua selesai mendaftar.

---

## 2. Ringkasan Perbaikan yang Diterapkan

- **Umpan Balik Galat & Pra-Validasi Jelas (`apps/parent-pwa/src/main.ts`, `apps/parent-pwa/src/styles.css`, `apps/shared/parent-input.ts`):**
  - Menambahkan kotak peringatan `#auth-error-box` (`role="alert"`) berkonflik-kontras tinggi **tepat di atas tombol `"Daftar dan masuk"`**, penyorotan kolom bermasalah (`.input-invalid`), pengguliran otomatis (`scrollIntoView`), teks status proses pada tombol (`"Memeriksa data & menyiapkan akun..."`), dan *toast* galat di bagian atas layar (aman XSS memakai `.textContent`).
  - Mengganti validasi HTML5 bisu dengan `<form id="parent-login" novalidate>` dan pra-validasi Bahasa Indonesia yang menormalisasi karakter tak terlihat Unicode (`\u200B-\u200F`, `\u202A-\u202E`, `\u2066-\u2069`, `\uFEFF`, `\u00A0`), titik/spasi pada NISN, serta berbagai format nomor WhatsApp (`08...`, `+628...`, `628...`, `+6208...`, `8...`).
- **Ekstraksi Pesan Validasi & Ketahanan Token Sesi (`apps/shared/parent-session.ts`):**
  - Mengekstrak pesan Bahasa Indonesia dari `details.fieldErrors` / `formErrors` pada `ParentSession.parse()`.
  - Menyimpan sementara `enrollmentToken` di `sessionStorage` (`aksis.parent.enroll_token`, tidak pernah di `localStorage`) sesuai matriks transisi state, menambahkan pendengar `hashchange` dengan *single-flight guard* pada `start()`, dan menunda modal instalasi PWA hingga pengguna tidak berada di formulir pendaftaran.
- **Sinkronisasi Ulang Wali Terverifikasi & Validasi Fail-Closed (`apps/api/src/schemas/parent-onboarding.ts`, `apps/api/src/routes/parent-onboarding.ts`, `apps/api/src/lib/errors.ts`):**
  - Membungkus `normalizeWhatsApp` di Zod dengan `ctx.addIssue` (menghasilkan `422 VALIDATION_ERROR`, bukan `500`).
  - Menegakkan validasi status sekolah *fail-closed* (`422 QR_TOKEN_INVALID`), pencarian deterministik siswa aktif (`nisn` lalu fallback `student_number`, menyertakan nama sekolah QR pada pesan ketidakcocokan `422 PARENT_LINK_INVALID`), serta mengizinkan *re-sync* (`HTTP 200`, menerbitkan cookie + *device vault* 6 bulan) **hanya** jika ke-5 syarat cocok (QR sekolah aktif, siswa aktif cocok, nomor WA terdaftar & user aktif, tautan `parent_student_links` `ACTIVE` & `verified_at` terisi, dan nama wali cocok setelah normalisasi Unicode + karakter tak terlihat).
  - Melindungi *re-sync* dengan pembatas laju per-akun wali (maks 5/15 menit) dan pencatatan `audit_logs` (`parent.session.resynced`) secara *fail-closed* sebelum `establish()` menulis header cookie/vault.

---

## 3. Bukti Pengujian Lokal

- `npm run typecheck:all` — **LULUS** (seluruh 11 aplikasi: `api`, `admin-web`, `parent-pwa`, `waste-pwa`, `extracurricular-pwa`, `attendance-pwa`, `library-terminal`, `led-gateway`, `command-center`, `card-writer`, `operations-console`).
- `npm test` — **LULUS** (50 berkas uji, 269 pengujian, termasuk pengujian baru di `apps/api/src/routes/parent-onboarding.test.ts` untuk sanitasi Unicode, re-sync wali terdaftar, penolakan nama/anak tidak cocok, rate-limit per-akun, audit fail-closed, fallback `student_number`, dan paritas helper klien-server).
- `npm run test:browser:parent:onboarding` — **LULUS** (`PASS` pada viewport `320px`, `390px`, `768px`, termasuk verifikasi bahwa modal instalasi tidak memblokir `#parent-login`, pra-validasi klien menampilkan `#auth-error-box`, galat server menampilkan `#auth-error-box` & `#auth-message`, `sessionStorage` bersih setelah daftar, serta kelanjutan fitur sesi 6 bulan).
- `npm run vercel-build` — **LULUS** (mempaketkan 10 entrypoint frontend dan build `apps/api`).
