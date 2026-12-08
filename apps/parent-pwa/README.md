# AKSIS Kontrol Orang Tua

## Overview
Portal keluarga dengan profil siswa, kehadiran, poin Bank Sampah, kunjungan perpustakaan, dan jadwal/status ekstrakurikuler. Tema hijau dan mint mengikuti portal Bank Sampah dengan susunan kartu dari referensi desain orang tua.

Jalankan `npm run dev:parent`; build produksi: `npm run build:parent`.

## Interface
- `Child`: Model data anak tertaut (`student_id`, `school_name`, `full_name`, `student_number`, `class_name`, `relationship`, `photo_url`).
- `ParentTodayData`: Ringkasan aktivitas hari ini (`profile`, `attendance`, `waste`, `library`, `extracurricular`, `events`).
- `ParentOfflineSnapshot`: Snapshot data persisten yang diikat ke `userId` dan dicerminkan di `localStorage` (`aksis_parent_snapshot_v4`) serta `IndexedDB` (`aksis_parent_vault_db`) untuk 0ms cold-start dan ketahanan offline jangka panjang.
- `ParentSession`: Pengelola sesi orang tua dengan persistensi bergulir **185 hari (> 6 bulan)** berbasis Cookie `HttpOnly` terenkripsi AES-256-GCM (`aksis_parent_v2`) dan cadangan *Encrypted Device Vault* (`x-parent-vault` via `/api/v1/parent/session/resume`).
- `showSyncBar`: Indikator sinkronisasi data latar belakang non-blocking (progress bar halus 3px) tanpa mengunci UI.
- `showOfflineNotice`: Banner status mode offline ketika koneksi internet terputus tanpa menendang pengguna ke form login.

## Invariants
- Peluncuran aplikasi (Cold Start) me-render dashboard secara instan (0ms) dari snapshot lokal tanpa flicker form login pada pengguna yang sudah terotentikasi.
- Sinkronisasi database berjalan di latar belakang (SWR pattern) tanpa memblokir interaksi sentuhan/klik pengguna (tanpa full-screen blocking overlay).
- Perangkat yang sudah terdaftar tetap tersinkron otomatis dengan akun wali dan seluruh daftar anak yang pernah ditautkan minimal selama **6 bulan penuh (185 hari *sliding lease*)** sejak terakhir dibuka—bahkan apabila OS ponsel sempat menghapus cookie browser atau sinyal seluler sempat terputus—tanpa meminta pindai ulang QR Portal Orang Tua dari sekolah.
- Mode offline dan kegagalan jaringan transien (`5xx` / timeout) tidak pernah menghapus daftar anak lokal; aplikasi tetap menampilkan data aktivitas terakhir dengan indikator `"Mode Offline"`, dan otomatis sinkronisasi ulang saat jaringan kembali (`online`) maupun saat aplikasi kembali dibuka dari latar belakang (`visibilitychange`).
- QR sekolah membuka sesi; orang tua menghubungkan anak menggunakan NISN/nomor siswa dan tanggal lahir. Hubungan anak dibatasi oleh `auth.uid()` serta `session_id`.
- RPC `get_parent_child_today` menyediakan ringkasan dan waktu pembaruan. Hari/bulan serta format jam memakai zona waktu sekolah.
- Poin berasal dari `waste_transactions.points_earned`. Setoran tanpa nilai poin diberi keterangan; UI tidak mengasumsikan konversi berat ke poin.
- Jadwal ekskul berasal dari sesi hari ini, mengecualikan kegiatan dibatalkan dan keanggotaan tidak aktif. Status hadir, izin, tidak hadir, dan belum presensi berbeda. Detail menampilkan semua sesi hari ini.
- `students.photo_url` bersifat opsional. Tanpa foto atau jika foto gagal dimuat, avatar memakai inisial siswa.
- Service worker hanya menyimpan aset/shell portal, tidak menyimpan respons API atau data anak.
- Popup instalasi PWA langsung muncul hampir bersamaan saat tampil di browser (`!isInstalled()`), dan tidak muncul lagi bila dibuka dari ikon launcher di HP.
- Logout pengguna membersihkan snapshot offline persisten dari `localStorage`.

## Side Effects
- Menyimpan cache profil dan data snapshot anak di browser `localStorage` (`aksis_parent_snapshot_v4`).
- Mengirimkan permintaan HTTP ke `/parent/session`, `/parent/children`, dan `/parent/children/:id/today`.

## Verification
- Run: `npm run build:parent && npm test && npm run test:db:parent:local && npm run test:browser:parent:onboarding`

