# Checklist: Auto Shutdown

Detail ada di [AUTO-SHUTDOWN-PLAN.md](AUTO-SHUTDOWN-PLAN.md). Kotak dicentang hanya setelah selesai **dan** diverifikasi.

Status: **fase 1-5 selesai di kode, belum di-commit dan belum di-deploy.**

## 0. Investigasi dan rencana
- [x] Periksa server, agent, database, dashboard
- [x] Tulis rencana implementasi

## Keputusan (dari kamu)
- [x] Jam operasional: Senin-Jumat 09:00-21:00, Sabtu 09:00-16:00 WIB, Minggu tutup
- [x] Command dikirim 5 menit sebelum tutup, peringatan 5 menit
- [x] Sweep PC yang menyala di luar jam kerja dan hari tutup
- [x] Exception diatur per PC dari dashboard (termasuk PC64)
- [x] Toleransi sebelum buka: 30 menit, bisa dikonfigurasi

## 1. Database dan settings
- [x] 3 kolom exception di `agents`
- [x] Default settings `auto_shutdown_*` (fitur mati secara default)
- [x] `PATCH /api/agents/:id` menerima exception, tercatat di audit log
- [x] Validasi jadwal di `POST /api/settings`
- [x] `go test ./...` server lulus

## 2. Evaluasi jam operasional
- [x] `outsideHours` dan `isExempt` di `server/autoshutdown.go`
- [x] Test: jam, timezone, hari, exception, fitur mati

## 3. Eksekusi
- [x] Buat job dan baris hasil per PC (`pending`, `skipped_exempt`, `skipped_offline`)
- [x] Ticker 1 menit di `main.go`, jeda 3 menit setelah server start, maksimal 1 command per PC per 15 menit
- [x] Batalkan baris `pending` saat PC di-exempt atau fitur dimatikan
- [x] Test: tidak kirim ulang dalam 15 menit, restart server, command kedaluwarsa, tidak di-retry

## 4. Alert
- [x] Alert untuk PC yang masih online 7 menit setelah command
- [x] Tahan alert offline dan "online kembali" akibat auto shutdown
- [x] Test alert (query dan alert masih-online; pemanggilan di `alert.go`/`hub.go` hanya dicek lewat kode)

## 5. Dashboard
- [x] Bagian "Auto Shutdown" di Pengaturan (aktif/mati, jadwal, toleransi pagi)
- [x] Kontrol exception di detail PC, badge di tabel
- [x] Label job auto shutdown dan status skip di riwayat Deploy (tampilan riwayat belum dicek visual)
- [x] Update `API.md`
- [x] Cek di Edge headless dengan agent simulasi

## 6. Rollout
- [ ] Backup database
- [ ] Build `library-server.exe`, salin bersama folder `dashboard` ke server (10.5.39.86), restart `LibraryMonitor`
- [ ] Semua agent versi terbaru (`id.txt` jangan dihapus)
- [ ] Cek apakah PC memakai Deep Freeze
- [ ] Exempt semua PC kecuali 2-3 PC pilot
- [ ] Uji di PC asli: peringatan muncul, PC mati, `shutdown /a` bisa membatalkan, kabel jaringan dicabut
- [ ] Pantau seminggu, lalu perluas per lantai
- [x] Tambah entry di `SESSION_MEMORY.md`

## Di luar scope (perbaikan terpisah)
- [ ] Beri expiry pada job shutdown manual
