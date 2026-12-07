# Server-side auto shutdown: investigation and implementation plan

Written 2026-12-07 against branch `feat/kiosk-remote-management`. Implemented the same day (phases 1 to 5), not deployed. Sections 2 to 5 describe the code as it was before. Line numbers will drift, so search by function name.

## 1. Executive summary

Most of the machinery already exists. The deploy queue (`deploy_jobs` / `deploy_results`) has job IDs, expiry, result acks, a no-retry rule for destructive commands and per-PC history. The agent already deduplicates by `job_id` and rejects expired commands.

So the feature is:

- one new server file (`server/autoshutdown.go`) with a ticker,
- three columns on `agents` for exceptions,
- a few `settings` keys,
- a settings section and a per-PC control in the dashboard,
- a fix so 60 intentional shutdowns don't send 60 offline alerts.

**No agent code changes and no new WebSocket message type.** The shutdown is an ordinary `exec` job.

Two things to know before reading further:

1. The existing manual Shutdown button creates jobs with no expiry. A PC that is offline when you click it will shut down the next time it connects. That is current behaviour, not part of this feature, but it is the exact failure this feature must avoid (see section 15).
2. Fleet agents must be builds that include commit `642edce` (2026-09-07). Older ones ignore `expire_at` and don't deduplicate.

## 2. Existing architecture overview

| Part | What it is | Entry point |
|---|---|---|
| Server | Go, Gin, `modernc.org/sqlite`, Windows service `LibraryMonitor` | `server/main.go` `main()` |
| Agent | Go, service or scheduled task, always SYSTEM | `agent/main.go` `connectLoop`, `runSession` |
| Shared | Logic both sides must agree on | `shared/command.go` `IsDestructivePayload` |
| Dashboard | Vanilla JS, one page, tabs and modals, no router | `dashboard/index.html`, `dashboard/app.js` `showTab`, `api()` |
| Database | One SQLite file, one pooled connection, migrations in code | `server/db.go` `migrate()`, `addColumnIfMissing` |

**Background workers.** There is no scheduler library. There are plain `time.Ticker` goroutines: `Alerter.StartOfflineChecker` (2 min), `Deployer.StartLeaseSweeper` (30 s), an hourly metrics purge in `main.go`, auth cleanup in `auth.go`, and `batcher.go`. The new scheduler follows the same pattern.

**Auth.** One admin account, session token, no roles (`server/auth.go` `AuthManager.Middleware`), optional IP allowlist (`adminIPWhitelist`). `/ws` takes an optional shared token (`ServeWS`). An empty admin username disables auth.

**Logging.** `slog` to `logs/server.log`, `audit_logs` table (`InsertAuditLog`), `alerts` table (`Alerter.fire`), agent log at `C:\LibraryAgent\agent.log`.

## 3. Relevant components

### PC management

| Topic | Finding | Where |
|---|---|---|
| Registration | First `metrics` message upserts the row. No enrol step | `hub.go` `handleMetrics`, `db.go` `UpsertAgent` |
| Agent ID | Random UUID in `C:\LibraryAgent\id.txt`. Deleting it creates a new PC | `agent/config.go` `loadOrCreateID` |
| Heartbeat | Metrics every 15 s. Server pings every 54 s, read deadline 60 s, extended by pong only | `agent/main.go` `sendInterval`, `hub.go` `readPump`, `writePump` |
| Online truth | `Hub.IsOnline` (in-memory socket map) | `hub.go` |
| Disconnect | `removeClient` sets `status='offline'` and `last_seen=now` | `hub.go`, `db.go` `UpdateAgentStatus` |
| Reconnect | Agent backoff 5 s to 60 s plus jitter. Server then pumps the queue | `connectLoop`, `Deployer.DispatchPending` |
| Per-PC config | Columns on `agents`: `device_group`, `floor`, `mesh_id`, `desired_network_mode` | `db.go` `migrate()`, `PATCH /api/agents/:id` |

`agents.status` can be stale: nothing resets it at server startup, so a PC that powered off while the server was down can still read `online`. The scheduler must use `Hub.IsOnline`.

**Where the exception goes:** columns on `agents`, next to the other per-PC settings. `UpsertAgent` doesn't touch columns it doesn't list, so heartbeats can't overwrite it. `DeleteAgent` needs no change.

### Database tables that matter

| Table | Columns used by this feature |
|---|---|
| `agents` | `id`, `hostname`, `status`, `last_seen` |
| `deploy_jobs` | `id`, `type`, `payload`, `args`, `targets`, `status`, `priority`, `expire_at`, `created_by`, `created_at` |
| `deploy_results` | `job_id`, `agent_id`, `status`, `output`, `executed_at`, `lease_until`, `retry_count`, `max_retry`, `exit_code`, `duration_ms` |
| `command_requests` | Sidecar for `/api/v1/commands` only. Not used here |
| `settings` | `key`, `value` |
| `audit_logs` | `ts`, `action`, `target`, `detail`, `ip` |

Migrations: `CREATE TABLE IF NOT EXISTS` plus `addColumnIfMissing`, run on every start. Foreign keys are on, with no cascade.

### Existing shutdown paths

All three send `psShutdown = "Stop-Computer -Force"` (`server/commands.go`) as an `exec` job:

- Dashboard: `shutdownSelectedAgents`, `shutdownComputer` through `POST /api/v1/commands`
- MCP: `shutdown_pc` through `dispatchPCJob` (`server/mcp.go`)
- Command API: `actionToJob("shutdown")`

## 4. Current command lifecycle

```
Deployer.CreateJob        deploy_jobs row + one 'pending' deploy_results row per PC
Deployer.PumpAgent        AcquireNextJob: 'pending' -> 'running' + lease (one per PC, skips expired)
Deployer.dispatch         Hub.SendToAgent; if it fails, back to 'pending'
agent handleServerMessage submitCommand: dedup by job_id, single worker queue
agent processCommand      expire_at check, then executeCommand -> runPSCommand
agent sendDurableResult   saved to pending_acks.json and completed_jobs.json, then sent
hub handleExecResult      UpdateDeployResult (fenced by attempt), replies exec_result_ack
```

Server to agent (`OutgoingMessage`):

```json
{"type":"exec","job_id":"<uuid>","attempt":0,"payload":"Stop-Computer -Force",
 "expire_at":"2026-12-07T17:17:00+07:00"}
```

Agent to server:

```json
{"type":"exec_result","agent_id":"<uuid>","job_id":"<uuid>","attempt":0,
 "status":"success","output":"","exit_code":0,"duration_ms":850}
```

Server ack: `{"type":"exec_result_ack","job_id":"<uuid>"}`

Answers to the specific questions:

| Question | Answer |
|---|---|
| Command IDs? | Yes, `deploy_jobs.id` |
| Expiry? | Yes. Server skips it in `AcquireNextJob`, `sweepExpiredPending` marks it `expired`, agent checks again in `processCommand` |
| Acknowledgment? | Result only. There is no "received" message. `running` means the server queued it on the socket |
| Offline queue? | Yes, `pending` rows wait until reconnect or expiry |
| Duplicates? | Agent keeps finished job IDs for 24 h (max 256) and in-flight IDs in memory |
| Lost result on shutdown? | Lease expires (setting `lease_minutes`, default 10). `IsDestructivePayload` jobs become `failed`, "execution unconfirmed", never retried |
| History? | `deploy_jobs` + `deploy_results`, shown in the Deploy tab |

## 5. Gap analysis

| Requirement | Today | Needed |
|---|---|---|
| Operating hours per weekday | None | Settings key + evaluation function |
| Timezone | `wibLoc` (Asia/Jakarta, fixed +07:00 fallback), `nowWIB()` | Nothing |
| Scheduler | Ticker pattern only | New ticker |
| Per-PC exception | None | 3 columns, API, UI |
| Not run for offline PCs | Queue holds jobs | Don't queue offline PCs, 2 minute expiry |
| Skip reasons in history | Only dispatched targets get rows | Insert `skipped_*` rows |
| Delivery, execution, failure | Covered | Nothing |
| Offline confirmation | `Hub.IsOnline` | Check after the countdown, store a timestamp |
| User warning | `Stop-Computer -Force` is immediate | `shutdown.exe` with a countdown |
| Alert noise | Offline and recovery alerts per PC | Suppress for auto shutdown |

## 6. Recommended architecture

```
ticker (1 min)
  -> feature enabled? server up for 3 minutes? now outside operating hours?
  -> pick PCs: registered, and no auto-shutdown sent to it in the last 15 minutes
  -> one deploy_jobs row (type exec, expire_at now+2m, created_by 'auto-shutdown')
  -> deploy_results rows:
       exempt   -> 'skipped_exempt'  (output: reason)
       offline  -> 'skipped_offline'
       else     -> 'pending'
  -> PumpAgent for each pending row
  -> existing WebSocket, agent, result and ack path
  -> 7 minutes later: still connected -> alert
```

Your proposed flow fits. The only change: exempt and offline PCs get rows too, so the history explains every PC.

### Scheduling rules

Decided 2026-12-07: open Monday to Friday 09:00-21:00 and Saturday 09:00-16:00 WIB, closed Sunday.

- **Outside hours** means from `close - 5 minutes` until the next opening. The first command goes out at 20:55 on weekdays and 15:55 on Saturday, so PCs are off at closing time.
- **Sweep, not one-shot.** PCs switched on at night or on a closed day are shut down too, with the same 5 minute warning.
- **Morning allowance.** No sweep in the 30 minutes before opening (08:30 with a 09:00 opening), so staff can switch PCs on to prepare. Configurable.
- **One command per PC per 15 minutes.** Taken from `deploy_results` history, so it survives a restart and no `last_run` setting is needed. 15 minutes is longer than the countdown, so Windows never gets a second shutdown while one is pending.
- **No empty jobs.** Create a job only when at least one PC will be sent a command. `skipped_*` rows are written only for the first run of a closed period (20:55 on weekdays, 15:55 on Saturday), otherwise history fills with offline PCs.
- **No overnight hours.** Require `open < close`.
- **Startup grace.** Do nothing for the first 3 minutes, so agents can reconnect.

Someone working after hours will be shut down again 15 minutes after aborting or powering back on. Exempt that PC (with an end date) to stop it.

### The command

```
shutdown.exe /s /f /t 300 /c 'The library is closing. This PC will shut down in 5 minutes. Save your work.'
```

- Still `type: exec`, and `IsDestructivePayload` already matches `shutdown /s`, so it is never retried.
- Gives anyone still sitting there a warning, and gives an admin 5 minutes to send `shutdown /a` from the existing Deploy tab.
- `success` then means "Windows accepted the countdown", not "powered off".
- **Requires investigation:** that the warning is visible to the logged-in user when the command comes from the SYSTEM agent. Test on one real PC.

Keep `psShutdown` unchanged for manual shutdowns.

## 7. Database change plan

All additive, in `migrate()` with `addColumnIfMissing`:

| Table | Column | Type |
|---|---|---|
| `agents` | `auto_shutdown_exempt` | `INTEGER NOT NULL DEFAULT 0` |
| `agents` | `auto_shutdown_exempt_reason` | `TEXT NOT NULL DEFAULT ''` |
| `agents` | `auto_shutdown_exempt_until` | `TEXT NOT NULL DEFAULT ''` (`YYYY-MM-DD`, empty = permanent) |

A PC is exempt when `exempt = 1` and (`until` is empty or `until >= today`). Temporary exceptions cost one column and one comparison, with no cleanup job.

`settings` keys, seeded in `InitDefaultSettings`:

| Key | Default |
|---|---|
| `auto_shutdown_enabled` | `false` |
| `auto_shutdown_open_grace_minutes` | `30` (allowed 0 to 180) |
| `auto_shutdown_schedule` | Monday to Friday 09:00-21:00, Saturday 09:00-16:00 |

Schedule format. `day` follows Go's `time.Weekday` (0 = Sunday). A missing day is closed.

```json
[{"day":1,"open":"09:00","close":"21:00"},{"day":2,"open":"09:00","close":"21:00"}]
```

It must be an array: `POST /api/settings` stores strings and arrays correctly, but turns objects into Go's `%v` text.

No new tables, nothing in `config.yaml`.

## 8. Backend plan

**New: `server/autoshutdown.go`**

- `isExempt(agent, today) bool` (pure)
- `outsideHours(now, schedule, openGraceMinutes) bool` (pure)
- `runAutoShutdown(db, hub, deployer, now)`: builds the job and rows
- `alertStillOnline(db, hub, alerter, now)`
- `StartAutoShutdown(db, hub, deployer)`: 1 minute ticker calling the two above

Constants, not settings: countdown 5 min, resend gap 15 min, command expiry 2 min.

Build the job with `InsertDeployJob` and `InsertDeployResult` (`MaxRetry: 0`), then call `PumpAgent`. This is the same approach `createWakeCommand` takes. `CreateJob` can't be used as is because it only creates rows for targets it will dispatch to, and fails with zero targets. Insert all rows before pumping.

After `PumpAgent`, a row still `pending` for a PC that is no longer connected becomes `skipped_offline`. Do that with `UPDATE ... WHERE status='pending'` so it can't overwrite a claim.

A PC busy with another job keeps its row `pending`; if that job outlasts 2 minutes the shutdown expires. Leave priority at 0 so a running or queued install is not cut off.

**Modify**

- `server/main.go`: `go StartAutoShutdown(db, hub, deployer)` next to the other workers.
- `server/db.go`: columns, defaults, new fields on `AgentWithMetrics`, and both `SELECT`s in `GetAllAgents` and `GetAgentByID`. The new queries live in `autoshutdown.go`.
- `server/api.go` `PATCH /agents/:id`: accept `auto_shutdown_exempt`, `auto_shutdown_exempt_reason`, `auto_shutdown_exempt_until`. Validate the date, cap the reason length, audit it, and cancel that PC's pending auto-shutdown row.
- `server/api.go` `POST /settings`: validate the schedule and morning allowance the way `wol_networks` is validated, audit changes to `auto_shutdown_*`, and cancel pending rows when disabled.
- `server/alert.go` and `server/hub.go`: see below.
- `API.md` (and `docs/openapi.yaml` if it covers `PATCH /agents/:id`).

**Alert suppression.** Add one helper, `wasAutoShutdown(agentID, lastSeen)`: true if this PC has a dispatched auto-shutdown row whose job was created in the 15 minutes before `lastSeen`.

- `checkOfflineAgents`: skip the offline alert when true.
- `handleMetrics`: skip `CheckRecovery` when true (it already loads the old row, which has `LastSeen`).

Exempt PCs that drop offline at night still alert.

## 9. Windows agent plan

**No code changes.** Already in place:

| Requirement | Existing code |
|---|---|
| Validate expiry | `agent/cmdqueue.go` `processCommand`, `sendExpiredResult` |
| Execute | `agent/executor.go` `executeCommand`, `runPSCommand` |
| Report result and errors | `sendExecResult`, `agent/ack.go` `sendDurableResult` |
| No double execution | `submitCommand`, `agent/cmddedup.go` |

Limits to accept:

- There is no receipt ack. Adding one would not make any decision safer.
- Expiry uses the PC's clock. A fast clock rejects the command (safe). A slow clock only matters for late delivery, and delivery only happens over a live socket within the server's 2 minute window.
- **Unknown:** whether fleet PCs run Deep Freeze frozen. If so, `pending_acks.json` and `completed_jobs.json` are lost on reboot, so a result not sent before power-off is gone. The server copes: the row ends as `failed` "unconfirmed" and offline confirmation is recorded separately.
- **Unknown:** which agent build each PC runs. `agent_version` is a hand-set constant, so don't rely on it. Push the current `agent.exe` before enabling, keeping `id.txt` and `token.txt`.

## 10. Frontend plan

Extend what's there, no new page.

| Need | Place |
|---|---|
| Enable switch, morning allowance, 7 day rows | New "Auto Shutdown" section in `#modal-settings`; extend `loadSettings` / `saveSettings` |
| Exempt checkbox, reason, until date | Expanded PC row, next to "Mode Jaringan" (`loadAgentDetail`) |
| See exempt PCs and why | Badge by hostname in `renderAgents`, reason as tooltip |
| History and skip reasons | Deploy tab history: `renderDeployHistory`, `loadJobResults` |
| Styles for new statuses | `dashboard/style.css`, `.result-status.*` |

In history, label jobs with `created_by = 'auto-shutdown'` and show per row:

| Row | Meaning |
|---|---|
| `skipped_exempt` | Exempt, with reason |
| `skipped_offline` | Not connected at run time |
| `expired` | PC was busy or didn't get it in time |
| `running` | Sent, no result yet |
| `error` | Windows refused (also raises the existing `deploy_failed` alert) |
| `success` | Windows accepted the countdown. If the PC is still online 7 minutes later, an alert is raised |
| `failed` | No result came back. Not retried |
| `cancelled` | Admin cancelled, exempted or disabled before sending |

The history list shows the 30 latest jobs, so old nights scroll off. Fine for now.

## 11. Shutdown safety and failure handling

| # | Case | Handling |
|---|---|---|
| 1 | Offline at run time | `skipped_offline`, nothing queued |
| 2 | Disconnects right after receiving | Lease expires, `failed` unconfirmed, no retry |
| 3 | Same command twice | Agent re-sends the stored result |
| 4 | Server restarts mid-run | No resend within 15 min (read from history). Leftover `pending` rows die at 2 min. Unsent rows are not recovered |
| 5 | Expires before execution | Rejected by server queue or by agent as `expired` |
| 6 | Active exception | Never gets a `pending` row |
| 7 | Exception changed during a run | Pending row cancelled. Already sent: send `shutdown /a` within 5 min |
| 8 | Reconnects after expiry | `AcquireNextJob` skips it |
| 9 | Windows shutdown fails | `error`, existing alert, no retry |
| 10 | Result never reaches server | `failed` unconfirmed; a replayed result later corrects it. The still-online alert covers the gap |

**Still-online alert.** 7 to 15 minutes after a command, a PC that is still connected raises `auto_shutdown_failed` (Alerts tab, Telegram, email), at most once an hour per PC. No alert means the PC disconnected. There is no per-PC "confirmed off" record; that column was dropped to keep the schema small.

**Emergency stop.** Untick the setting. This stops future runs and cancels pending rows. Commands already delivered are counting down; send `shutdown /a` from the Deploy tab. The existing job cancel button does not abort a countdown.

Manual shutdown from the dashboard, API or MCP ignores exceptions. Exceptions apply to the schedule only. Say so in the UI.

## 12. Testing strategy

Unit tests in `server/autoshutdown_test.go`, passing `now` as an argument:

| Test | Cases |
|---|---|
| Hours | 20:54 and 20:55, during the night, 08:29 and 08:30, a changed or zero allowance, opening time, Saturday 15:54 and 15:55, Saturday night to Monday, invalid schedule |
| Timezone | A UTC `now` evaluates as Jakarta time and weekday |
| Weekdays | Each day, closed day, Sunday = 0 |
| Exceptions | None, permanent, until today, until yesterday |
| Disabled | Never runs |

Integration tests with a temp SQLite DB and a `Hub` with fake clients (see `kill_identity_test.go` and `networkmode_explicit_test.go`):

- Mix of online, offline and exempt PCs gives the right row statuses and sends
- Next tick creates nothing, a tick after 15 minutes targets PCs still online
- New `Deployer` on the same DB (restart) creates nothing
- Row not delivered before `expire_at` is never dispatched
- Expired lease on the auto payload is `failed`, not retried
- Exempting or disabling cancels pending rows
- No offline alert for auto-shutdown PCs, still one for others
- Schedule validation on `POST /api/settings`

Already covered, just run them: duplicate delivery and expiry (`agent/cmddedup_test.go`, `cmdqueue_test.go`), destructive detection (`shared/command_test.go`). Add the new command string to that last one.

On real hardware, because nothing above proves it:

- Warning visible to a logged-in user
- PC actually powers off, result arrives
- `shutdown /a` aborts the countdown
- Pull the network cable mid-countdown
- `shutdown` already pending, so the second one fails and shows `error`

## 13. Risk assessment

| Risk | Mitigation |
|---|---|
| Server, staff or Veyon master PC gets shut down (all PCs are eligible by default) | Exempt them before enabling. Feature ships disabled |
| Evening event, PCs shut down mid-use | Disable or exempt for the day; 5 minute warning; open question 1 |
| Wrong server clock | Check Windows time sync on the server |
| Old agent ignores expiry or dedup | Update agents first |
| Reinstalled PC gets a new ID and loses its exception | Keep `id.txt` (see `SESSION_MEMORY.md` 2026-10-16) |
| Wrong server clock sweeps PCs during real opening hours | Time sync; global disable |
| 60 offline and recovery alerts a day | Suppression in section 8 |
| Database migration | Additive columns only. Back up the DB file first. An old binary ignores them |
| Rollback to an old binary | Safe, the schedule just stops |
| WebSocket compatibility | No protocol change |
| Two server instances on one DB | Not supported today either. Don't run a second one against the live DB |
| Shutdown after reconnect | Offline PCs never queued, 2 min expiry checked on both sides |
| Weak transport auth (no TLS, shared token) | Existing risk. This feature adds no new endpoint |

## 14. Implementation sequence

Each phase builds, tests and can be committed alone. Nothing shuts a PC down until phase 3, and then only if enabled.

| Phase | Objective | Files | Expected behaviour | Tests | Needs |
|---|---|---|---|---|---|
| 1. Schema and settings | Columns, defaults, queries, validation | `db.go`, `api.go` | Settings and exceptions save and read through the API | Validation, `PATCH` round trip | none |
| 2. Evaluation | `isExempt`, `outsideHours` | new `autoshutdown.go` + test | No runtime effect | Hours, timezone, weekday, exception | 1 |
| 3. Run and dispatch | Job creation, ticker, cancel on exempt or disable | `autoshutdown.go`, `main.go`, `db.go`, `api.go` | History rows appear at closing time | Integration list | 2 |
| 4. Alerts | Still-online alert, suppression | `autoshutdown.go`, `alert.go`, `hub.go`, `db.go` | Alert only for PCs that stayed on | Alert tests | 3 |
| 5. Dashboard | Settings section, per-PC control, history labels | `dashboard/*`, `API.md` | Admin can do everything without the API | Manual click-through | 1, 3, 4 |
| 6. Rollout | Update agents, pilot, widen | none | See below | Hardware list | all |

Agent and database phases from your outline are merged or dropped: the agent needs no work.

Rollout:

1. Back up the database. Build with `cd server && go build -o ../library-server.exe .` and restart `LibraryMonitor`.
2. Make sure all agents are current.
3. With the feature still off, exempt every PC except 2 or 3 pilot PCs.
4. Enable, watch the first run in person.
5. After a week, remove exemptions floor by floor, keeping the permanent ones.

PC64 is not permanently exempt. It follows the schedule unless you tick its exemption.

## 15. Open questions and decisions

Decided 2026-12-07:

- Monday to Friday 09:00-21:00 WIB, Saturday 09:00-16:00 WIB, Sunday closed.
- Command sent 5 minutes before closing, with a 5 minute warning.
- Sweep PCs left on outside hours and on closed days.
- No sweep in the 30 minutes before opening, configurable in Settings.
- Exemption is configured per PC from the dashboard, including PC64. Nothing is hard-coded.

Still open:

| # | Question | Recommendation |
|---|---|---|
| 1 | How are weekday holidays and late events handled? | Disable or exempt for the day. A holiday on an open day is swept only from 5 minutes before that day's closing |
| 2 | Are PCs Deep Freeze frozen? | Check before the pilot |
| 3 | Is a fixed Asia/Jakarta timezone acceptable? | Yes |
| 4 | Should manual shutdown jobs get an expiry too? | Yes, as a separate small fix |
