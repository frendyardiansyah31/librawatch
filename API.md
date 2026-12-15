# API Endpoints — Library Monitor

Referensi cepat semua endpoint HTTP yang ada di `server/main.go` dan `server/api.go`.
Base URL: `http://<server-ip>:<port>` (default port lihat `config.yaml`).

## Auth & akses

- Semua route di bawah prefix `/api/*` (kecuali yang ditandai **public**) melewati:
  1. `adminMiddleware` — whitelist IP admin (`auth.admin_cidrs` di config.yaml), kalau kosong = tidak dibatasi.
  2. `authMgr.Middleware()` — butuh session/token dari login (bcrypt + cookie/token, lihat `server/auth*.go`).
- Login pakai rate limiter (`NewLoginRateLimiter`) untuk cegah brute force.
- `/ws` dan `/api/file/:filename` sengaja **public** (tanpa auth) karena dipakai agent, bukan dashboard user.

## Public (tanpa login)

| Method | Path | Fungsi |
|---|---|---|
| GET | `/ws` | WebSocket endpoint, dipakai 60 PC agent untuk connect & kirim metrics |
| GET | `/` | Serve dashboard `index.html` (masih kena `adminMiddleware` / IP whitelist) |
| GET | `/m` | Mobile Lite (`dashboard/mobile/`), kena `adminMiddleware`. Login dan token sama dengan desktop; tidak ada endpoint API baru |
| GET | `/static/*` | Static files dashboard (html/js/css) |
| POST | `/api/login` | Login, dapat session/token |
| GET | `/api/file/:filename` | Download file upload (installer) oleh agent, ada proteksi path traversal + extension whitelist |

## Auth (login + admin IP whitelist)

### Session
| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/logout` | Logout, hapus session |

### Agents
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/agents` | List semua agent (PC) |
| GET | `/api/agents/:id` | Detail 1 agent |
| GET | `/api/agents/:id/metrics` | History metrics CPU/RAM 24 jam (untuk sparkline) |
| GET | `/api/agents/:id/processes` | List proses yang jalan di PC tsb |
| POST | `/api/agents/:id/kill` | Kill proses di PC (body: `pid` atau `name`), tercatat di audit log |
| POST | `/api/agents/:id/deepfreeze` | Freeze / thaw / cek status Deep Freeze 1 PC. Body: `{"action":"freeze"\|"thaw"\|"status"}`. Password `DFC.exe` diambil server-side dari `deepfreeze.password` di `config.yaml` — tak pernah di body, response, atau audit log. |
| PATCH | `/api/agents/:id` | Update `mesh_id` (link ke MeshCentral) |
| DELETE | `/api/agents/:id` | Hapus agent dari database, tercatat di audit log |
| GET | `/api/agents/:id/logs` | Ambil isi `agent.log` dari PC via WebSocket relay (query `lines`, default 50) |

**`POST /api/agents/:id/deepfreeze`** — satu jalur untuk tiga aksi Deep Freeze, semua lewat
antrean `deploy_jobs` yang sama seperti deploy job lain (bukan queue baru):
- `{"action":"freeze"}` → `DFC.exe <pw> /BOOTFROZEN` (PC balik ke kondisi awal tiap reboot).
- `{"action":"thaw"}` → `DFC.exe <pw> /BOOTTHAWED` (perubahan disimpan).
- `{"action":"status"}` → `DFC.exe get /ISFROZEN`, read-only, **tidak butuh password**.

Response:
- `freeze` / `thaw` → `{"job_id","status"}` — `status` = `dispatched` (PC online, terkirim
  sekarang) atau `pending` (PC offline, job jalan otomatis saat PC reconnect).
- `status` → `{"status","job_id"[,"detail"]}` — `status` = `frozen` / `thawed` / `offline` /
  `pending` / `error`. Server poll internal ±8 detik nunggu balasan agen; `pending` berarti
  agen belum balas — caller bisa lanjut poll `GET /api/deploy/:id`. `detail` diisi untuk
  `error` / `unknown` (output mentah dari agen).

Password `DFC.exe` di-inject server-side dari `deepfreeze.password` (`config.yaml`) — tak
pernah diterima dari body, dikembalikan di response, atau ditulis ke audit log. Kalau
`deepfreeze.password` kosong: `freeze` / `thaw` → `400`; `status` tetap jalan. Audit log
mencatat action `deepfreeze_freeze` / `deepfreeze_thaw` / `deepfreeze_status` dengan
`ip` = client IP. Agen tak ditemukan → `404`.

### Alerts
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/alerts` | List alert terakhir (query `limit`, default 100, max 1000) |

Alert types: `cpu_high`, `ram_high` (threshold + 3x consecutive check), `blacklisted_app`
(cooldown 60 menit per app per agent), `offline`, `recovery`, dan `peripheral_removed`
(Peripheral Tamper Detection — keyboard/mouse terlepas, dipicu dari event
`peripheral_removed`, lihat bagian Events).

### Settings
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/settings` | Ambil semua setting (threshold CPU/RAM, Telegram, Email, blacklist, wol_networks, wifi_target_ssids, wifi_allowed_ssids, floor_map_layout, dll) |
| POST | `/api/settings` | Update setting (key-value, langsung berlaku tanpa restart). Khusus `wifi_target_ssids`/`wifi_allowed_ssids`: langsung di-broadcast ke semua agent yang online lewat WS (`wifi_config` message), gak nunggu reconnect (lihat `agent/wifi.go` — SSID auto-connect ke `UIII Library`, forget SSID di luar allowlist) |

### Applications (Application Catalog — Phase 1)
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/applications` | List katalog aplikasi (query `status`: `pending_review`\|`allowed`\|`blocked`\|`ignored`, dan/atau `category_id`) |
| GET | `/api/applications/:id` | Detail 1 aplikasi + daftar sighting per device |
| PATCH | `/api/applications/:id` | Update `status` dan/atau `category_id`, tercatat di audit log |
| GET | `/api/categories` | List kategori aplikasi (seed default: Browser, Office, Academic, Programming, Graphic Design, Multimedia, Games, Remote Access, Utilities, System) |

Setiap proses yang dilaporkan agent (termasuk yang sebelumnya difilter karena CPU/RAM
rendah — filter itu sudah dihapus di Phase 1) diproses lewat `Catalog.Observe`
(`server/catalog.go`): dedupe per executable path → upsert ke `applications` (identity
key `exe_name + company`) → aplikasi baru otomatis masuk `status=pending_review`, tidak
perlu ditambahkan manual ke blacklist. **Enforcement/aksi kill masih 100% pakai mekanisme
blacklist teks yang lama (`settings.blacklist`)** — status `blocked` di katalog ini murni
untuk pencatatan/review di Phase 1, belum otomatis memicu kill (lihat rencana Policy
Engine di fase berikutnya).

### Events (Phase 2 — System Policy Enforcement)
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/events` | List event lintas semua PC (query `agent_id`, `type`, `limit` default 100) |
| GET | `/api/agents/:id/events` | Event timeline 1 PC (query `type`, `limit` default 50) |

Event types: `usb_inserted`, `usb_removed` (Module 1), `download_created`, `download_deleted`
(Module 2), `wallpaper_changed`, `theme_changed` (Module 3), `config_changed` (Module 4 — Run/
RunOnce registry + Scheduled Tasks), `software_installed`, `software_removed`,
`software_updated` (Module 5 — otomatis masuk ke Application Catalog Phase 1 yang sama via
`UpsertApplicationByProduct`, tidak bikin record duplikat), `exec_policy` (Module 6 — proses
yang jalan dari lokasi terpantau: Downloads/Desktop/Temp/USB), `peripheral_connected`,
`peripheral_removed` (Peripheral Tamper Detection — agent memantau keyboard/mouse via
`Win32_Keyboard`/`Win32_PointingDevice` setiap 5 detik dan membandingkan dengan snapshot
sebelumnya; device dianggap lepas setelah absen 2 polling berturut-turut. `peripheral_removed`
juga otomatis memicu alert asli — lihat bagian Alerts).

Setiap event dievaluasi lewat Policy Engine (`server/policy.go`) terhadap tabel
`policy_rules` sebelum disimpan — field `action` pada tiap event (`log`/`notify`/`blocked`/
`deleted`/`killed`) adalah hasil keputusan itu, bukan hardcoded.

### Policy Rules (Phase 2 — Module 8 Policy Engine)
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/policy-rules` | List semua rule (aktif maupun nonaktif) |
| POST | `/api/policy-rules` | Buat rule baru |
| PATCH | `/api/policy-rules/:id` | Update rule |
| DELETE | `/api/policy-rules/:id` | Hapus rule |

Body rule: `{name, event_type, category_id, file_extension, execution_location, device_group,
action, enabled}` — semua field filter (`event_type`, `category_id`, `file_extension`,
`execution_location`, `device_group`) opsional, kosong berarti "berlaku untuk semua". `action`
wajib salah satu dari `log`\|`notify`\|`block`\|`delete`\|`kill`. Matching: rule dengan filter
paling spesifik (field non-kosong terbanyak) yang menang kalau ada beberapa rule cocok
sekaligus; kalau tidak ada rule cocok, default `log`.

**Catatan enforcement per action**: `kill` benar-benar mematikan proses (reuse mekanisme
kill yang sama dengan tombol kill manual/Phase 1 auto-kill) — hanya berlaku untuk Module 6
(proses berjalan dari lokasi terpantau). `delete` benar-benar menghapus file — hanya berlaku
untuk Module 2 (file di Downloads/Desktop/Documents). `block` untuk USB/desktop/config
**dicatat saja, belum benar-benar memblokir** (USB device tidak dinonaktifkan, wallpaper/
config tidak di-restore otomatis) — sesuai scope Phase 2 yang eksplisit menunda enforcement
level itu. `notify` mengirim Telegram/email lewat `Alerter.NotifyEvent` (`server/alert.go`) —
infrastruktur yang sama dipakai alert CPU/RAM/blacklist/offline, bukan modul notifikasi baru.

**Catatan hasil live-testing** (dijalankan end-to-end di mesin Windows asli, bukan simulasi):
tiga bug ditemukan dan diperbaiki sebelum Phase 2 dianggap selesai —
1. `agent_version`/`windows_version`/`disk_capacity_gb` (sebenarnya field Phase 1) ternyata
   tidak pernah sampai ke `agents` table karena `IncomingMessage` di `server/hub.go` belum
   punya field-nya — sudah diperbaiki, tervalidasi lewat agent asli.
2. Identity resolution katalog aplikasi (`Catalog.Observe`) bisa terpecah jadi 2 row untuk
   app yang sama (mis. banyak proses `chrome.exe`) karena metadata (`company`) cuma dikirim
   sekali per path per sesi agent — proses lain yang share path yang sama kirim `company`
   kosong dan bikin row baru. Diperbaiki dengan resolve identity lewat `app_sightings` yang
   sudah ada dulu, baru fallback ke `UpsertApplication` kalau path benar-benar baru.
3. `PolicyEngine.EvaluateProcesses` (Module 6) sempat manggil `hub.KillProcess` **synchronous**
   dari goroutine `readPump` koneksi yang sama — deadlock karena balasan `kill_result` dari
   agent tidak pernah kebaca (proses tetap ke-kill via `taskkill`, tapi event tercatat
   `action=log` bukan `killed`). Diperbaiki jadi `go p.actOnExecution(...)`, sama seperti pola
   `Alerter.autoKill` yang sudah ada.

Module 5 (Install Detection) tidak bisa di-live-test penuh di sesi ini karena butuh akses
tulis ke `HKLM\...\Uninstall` yang perlu elevasi admin (di produksi agent jalan sebagai
SYSTEM lewat Task Scheduler sehingga punya akses ini) — kode-nya pakai pola
`RegNotifyChangeKeyValue` yang identik dengan Module 3/4 yang sudah tervalidasi.

### Agents — device group (Phase 2)
`PATCH /api/agents/:id` (endpoint yang sudah ada) sekarang juga menerima field opsional
`device_group` (string bebas, dipakai sebagai salah satu dimensi matching di `policy_rules`)
selain `mesh_id` yang sudah ada — keduanya sekarang pakai pointer JSON supaya bisa update
salah satu tanpa mereset yang lain.

### Auto shutdown (`server/autoshutdown.go`)
Di luar jam operasional, server mengirim `shutdown.exe /s /f /t 300` (peringatan 5 menit) ke PC
yang online dan tidak dikecualikan. Agent tidak perlu perubahan.

`PATCH /api/agents/:id` menerima exception per PC. `reason` dan `until` hanya dibaca bersama flag-nya:
```json
{"auto_shutdown_exempt": true, "auto_shutdown_exempt_reason": "server", "auto_shutdown_exempt_until": "2026-12-31"}
```
`until` kosong = permanen. `GET /api/agents` mengembalikan ketiga field itu.

Key di `GET/POST /api/settings`:

| Key | Default | Isi |
|---|---|---|
| `auto_shutdown_enabled` | `false` | Mematikan fitur juga membatalkan command yang belum terkirim |
| `after_hours_report_enabled` | `true` | Laporan Telegram/email berisi PC (tidak dikecualikan) yang menyala di luar jam operasional. Satu kali per PC per periode tutup, mulai 2 menit setelah jam tutup. Jalan walau auto shutdown mati |
| `mute_alerts_open_hours` | `true` | Alert CPU, RAM, offline dan recovery tidak dikirim ke Telegram/email selama jam operasional (tetap tercatat di dashboard) |
| `auto_shutdown_open_grace_minutes` | `30` | 0-180, tidak ada sweep sekian menit sebelum buka |
| `auto_shutdown_schedule` | Sen-Jum 09-21, Sab 09-16 | `[{"day":1,"open":"09:00","close":"21:00"}]`, `day` 0 = Minggu, hari tanpa entry = tutup. Array kosong = tidak pernah jalan |

Riwayat ada di `GET /api/deploy` (`created_by: "auto-shutdown"`), status tambahan `skipped_exempt`
dan `skipped_offline`. PC yang masih online 7 menit setelah command memunculkan alert
`auto_shutdown_failed`. Command yang sudah terkirim hanya bisa dibatalkan dengan `shutdown /a`.

### Audit
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/audit` | List audit log (siapa melakukan apa: kill process, delete agent, deploy, upload, dll) |

### Health & Stats
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/health` | Status server: uptime, jumlah agent online |
| GET | `/api/stats` | Ringkasan: jumlah online, jumlah alert hari ini |

### Deploy
| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/deploy` | Buat deploy job baru ke satu/banyak PC (body: `type`, `payload`, `args`, `targets[]`). `expire_at` kosong = kedaluwarsa 24 jam |
| GET | `/api/agent-build` | Info `agent.exe` di folder uploads (`exists`, `sha`, `size`, `uploaded_at`). Job `type: "agent_update"`, `payload: "agent.exe"` memasang file itu di PC target |
| GET | `/api/deploy` | List semua deploy job, dengan `summary` (jumlah PC per status) |
| GET | `/api/deploy/:id` | Detail 1 job + hasil per PC |
| DELETE | `/api/deploy/:id` | Cancel deploy job |
| GET | `/api/uploads` | Daftar file yang sudah diupload (`name`, `size`, `modified`), terbaru di atas. `agent.exe` tidak ikut |
| POST | `/api/upload` | Upload installer (`.exe`, `.msi`, `.bat`, `.ps1` saja). Line ending `.bat` otomatis diubah ke CRLF (LF-only bikin `cmd.exe` salah lompat ke label) |

Deploy `type` yang didukung (divalidasi di `validateDeployRequest`, `server/api.go`):
- `exec` — jalankan PowerShell command bebas (max 8192 karakter)
- `winget` — format wajib `winget install|uninstall --id <PackageID>`
- `file_deploy` — jalankan file yang sudah diupload
- `deepfreeze` — payload harus `thaw` / `freeze` / `query_df`
- `install_ssh` — install SSH di PC target, tanpa payload

### Test Notifikasi
| Method | Path | Fungsi |
|---|---|---|
| POST | `/api/test/telegram` | Kirim pesan test ke Telegram bot |
| POST | `/api/test/email` | Kirim email test |

### Logs
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/logs` | Tail `logs/server.log` (query `lines`, default 100, max 10000) |

## API v1 (`/api/v1/*`) — untuk integrasi eksternal

Prefix terpisah dari `/api/*` (Fase 1), didaftarkan sendiri di `server/main.go` tapi lewat
middleware yang sama (`adminMiddleware` + `authMgr.Middleware()` — butuh session/token login
yang sama dengan dashboard, bukan auth terpisah).

### Computers (`server/computers.go`)
| Method | Path | Fungsi |
|---|---|---|
| GET | `/api/v1/computers` | List komputer terkelola (read-only), untuk konsumer eksternal seperti Veyon sync worker |

Query param opsional (bisa dikombinasikan, exact match, case-sensitive):
- `floor` — filter berdasarkan lantai, mis. `?floor=Floor%204`
- `hostname` — filter berdasarkan hostname, mis. `?hostname=PC-01`

Diurutkan `hostname ASC`. Response **array JSON polos** (bukan `{success,data}` seperti
`/api/v1/clients`), field per komputer: `hostname`, `ip_address`, `mac_address`, `floor` —
semua dibaca langsung dari tabel `agents` yang sudah ada, tidak ada tabel baru.

Contoh response (`200 OK`):
```json
[
  {
    "hostname": "PC-01",
    "ip_address": "10.10.1.25",
    "mac_address": "00:11:22:33:44:55",
    "floor": "Floor 4"
  }
]
```

Kalau tidak ada komputer yang cocok dengan filter: `200 OK` dengan array kosong `[]` (bukan
404 — kosong itu hasil valid, bukan error). Error DB internal → `500` dengan body
`{"error": "<pesan>"}`, konsisten dengan endpoint lain di file ini. Tidak ada validasi `400`
untuk `floor`/`hostname` karena keduanya kolom free-text di `agents` (sama seperti `PATCH
/api/agents/:id`) — tidak ada enum untuk divalidasi, nilai apa pun yang tidak match cukup
menghasilkan array kosong.

## Kiosk PC resepsionis (`server/kiosk.go`)

Tidak pakai login dashboard. Pakai `Authorization: Bearer <token>` dengan dua token di `config.yaml`:
`auth.kiosk_api_token` (Next.js) dan `auth.kiosk_pc_token` (app kiosk). Token kosong = selalu `401`.
Kalau keduanya diisi sama, API management dimatikan.

| Method | Path | Token | `admin_cidrs` | Fungsi |
|---|---|---|---|---|
| POST | `/api/v1/kiosk-heartbeat` | PC | tidak | PC lapor status, terima config dan command. Dipanggil tiap 5 detik |
| GET | `/api/v1/kiosks` | API | ya | Daftar PC, status, config, command terakhir |
| PUT | `/api/v1/kiosks/:name/config` | API | ya | Simpan config |
| POST | `/api/v1/kiosks/:name/command` | API | ya | Buat command |

`:name` = nama komputer Windows, tidak case-sensitive (disimpan huruf besar). PC muncul sendiri setelah
heartbeat pertama; `404` kalau belum pernah.

**Heartbeat**

```json
{"pcName":"RECEPTION-01","appVersion":"1.1.0","appliedVersion":1,
 "url":"https://checkin-library.uiii.ac.id/","browserRunning":true,"configError":"",
 "commandResult":{"id":"<commandId>","ok":true,"error":""}}
```

```json
{"config":{"version":2,"enabled":true,"url":"https://checkin-library.uiii.ac.id/","idleSeconds":360},
 "command":{"id":"<commandId>","name":"reopen_browser"}}
```

- `config` = `null` sampai config pertama disimpan. `command` = `null` kalau tidak ada.
- `commandResult` opsional, hanya diterima untuk command yang sudah `delivered` dengan `id` yang cocok.
- Fragment di `url` (`#...`) dibuang sebelum disimpan.

**Config**: `{"enabled":true,"url":"https://...","idleSeconds":360,"requestedBy":"admin"}` ke `{"configVersion":2}`.
`url` tanpa fragment dan userinfo, dan harus terdaftar di setting `kiosk_allowed_hosts` (JSON array,
default `["checkin-library.uiii.ac.id"]`, ubah lewat `POST /api/settings`). Isi entry:

- `"nama.host"` mengizinkan `https` di host itu.
- `"http://host:port"` mengizinkan `http` biasa, hanya untuk host dan port itu. Untuk server LAN tanpa TLS.

`POST /api/settings` mengganti seluruh array, jadi kirim semua entry sekaligus. `idleSeconds` 10-86400.

**Command**: `{"name":"reopen_browser"|"restart_app","requestedBy":"admin"}` ke
`{"commandId","status":"pending","expiresAt"}`. `409` kalau masih ada yang `pending`.

Status command: `pending`, `delivered`, `ok`, `error`, `expired`. Command dikirim paling banyak sekali:
kalau balasan heartbeat hilang, statusnya tetap `delivered` dan harus dibuat ulang manual. `pending` lebih
dari 60 detik jadi `expired`. `online` = heartbeat dalam 20 detik terakhir.

Perubahan config dan command tercatat di audit log (`kiosk_config`, `kiosk_command`). Belum ada endpoint
untuk menghapus PC; baris lama harus dihapus langsung dari tabel `kiosk_pcs`.

## MCP (Model Context Protocol) — untuk OpenClaw/bot, bukan dashboard

| Method | Path | Fungsi |
|---|---|---|
| ANY | `/mcp` | MCP server (Streamable HTTP transport, lihat `server/mcp.go`). Tool: `get_online_pcs`, `restart_pc`, `shutdown_pc`, `freeze_pc`, `thaw_pc`, `check_deepfreeze_status`, `kill_process` |

- Auth terpisah dari dashboard: header `Authorization: Bearer <auth.mcp_token>` (static token di `config.yaml`, kosong = auth nonaktif — sama pola dengan `auth.token` untuk agent WebSocket). Tetap kena `adminMiddleware` (IP whitelist) kalau `admin_cidrs` diisi.
- `get_online_pcs`: tanpa input, output `{"count": N, "pcs": [{"hostname","ip","last_seen"}, ...]}`. Field `username` (user Windows yang login) sengaja belum ada — tidak ada kode di agent/server yang mengumpulkan data itu.
- `restart_pc({"hostname"})` / `shutdown_pc({"hostname"})`: resolve hostname → agent (case-insensitive) → kirim job lewat `Deployer.CreateJob` yang sama dipakai panel deploy dashboard (`type=exec`, payload tetap `Restart-Computer -Force` / `Stop-Computer -Force`, bukan command bebas dari caller).
- `freeze_pc({"hostname"})` / `thaw_pc({"hostname"})`: sama alur, tapi `type=deepfreeze` dengan payload `"freeze"`/`"thaw"` — job ini sudah ada sebelumnya di `agent/deepfreeze.go` (`DFC.exe <password> /BOOTFROZEN` atau `/BOOTTHAWED`), MCP tool cuma nyambungin lewat hostname. Password diambil dari `deepfreeze.password` di `config.yaml`, tidak pernah dikirim balik ke caller atau masuk audit log. Kalau `deepfreeze.password` kosong, tool langsung error tanpa membuat job.
- `kill_process({"hostname","process_name"})`: resolve hostname → agent → `hub.KillProcess(agentID, 0, process_name)`, mekanisme sinkron yang sama dipakai tombol kill di dashboard (`taskkill /F /IM <process_name>` di sisi agent). **Beda dari tool aksi lain**: nunggu balasan asli dari agent (bukan fire-and-forget), timeout 10 detik. PC harus online — kalau offline atau tidak balas dalam 10 detik, tool error (`"agent not online"` / `"kill request timed out"`), tidak ada audit log untuk percobaan yang gagal. Kalau sukses, output `{"hostname","process_name","output"}` — `output` adalah teks asli dari `taskkill` (mis. `"SUCCESS: The process \"chrome.exe\" ... has been terminated."`), dicatat di `audit_logs` dengan `ip="mcp"`.
- `check_deepfreeze_status({"hostname"})`: kirim job `type=deepfreeze` payload `"query_df"` (read-only, tanpa password), lalu **nunggu** hasil balik dari agent (poll `deploy_results` tiap 300ms, max 8 detik) — beda dari 4 tool aksi di atas yang fire-and-forget. Output `{"hostname","status","detail"}` — `status` = `"frozen"` / `"thawed"` / `"offline"` (PC lagi mati, langsung balas tanpa nunggu) / `"unknown"` (PC online tapi tidak balas dalam 8 detik, atau balasannya tidak dikenali) / `"error"` (DFC.exe gagal jalan di PC, detail di field `detail`). **Catatan penting**: sebelumnya `agent/deepfreeze.go` salah interpretasi exit code DFC.exe — exit code 1 (artinya FROZEN, status valid) dianggap error. Sudah diperbaiki supaya query_df sekarang benar membedakan exit 1=FROZEN, exit 0=THAWED, kode lain=error asli. **Agent yang sudah ter-deploy di 60 PC perlu di-rebuild & redeploy** supaya perbaikan ini berlaku — sebelum itu, `check_deepfreeze_status` ke PC lama akan selalu balas `"error"` saat PC-nya benar-benar FROZEN.
- Semua 4 action tool (`restart_pc`/`shutdown_pc`/`freeze_pc`/`thaw_pc`) output `{"hostname","job_id","status"}` — `status` = `"dispatched"` (PC online, langsung terkirim) atau `"pending"` (PC offline, jalan otomatis saat reconnect, sama seperti deploy job lain). Tercatat di `audit_logs` dengan `ip="mcp"`. Hostname yang tidak ditemukan → tool error, job tidak dibuat.

---
*Generated dari source code `server/main.go` + `server/api.go`. Update file ini kalau nambah/ubah endpoint.*
