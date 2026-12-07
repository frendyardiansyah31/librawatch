# Plan: Update Agent button

Written and implemented 2026-12-07. Not yet tried on a real PC: the checklist under Tests is still open.

As built: the pending update is stored in `pending_agent_update.json`, not in `pending_self_update.json`, and the script is `agent/update.ps1` run through a one-off task `LibraryAgentUpdate`.

## Goal

Update agents from the dashboard without the shared folder, its password, or `ambil_file2.bat`.

## How you'd use it

1. Build `deploy/agent.exe`.
2. Dashboard > Deploy > **Update Agent**: pick `agent.exe`. It uploads on pick, like File Deploy.
3. Select PCs, click **Update Agent**.
4. Each PC ends up as `success`, or `failed` and still running the old agent.

## Flow on the PC

1. Agent receives an `agent_update` job with a filename and SHA-256.
2. If its own exe already has that hash, report `success` and stop. This makes retries harmless.
3. Download to `C:\LibraryAgent\agent.new.exe` and verify the hash. A mismatch or missing hash means `failed`.
4. Write the checkpoint (`pending_self_update.json`) with the expected hash.
5. Start a detached PowerShell helper, which:
   1. stops the service or scheduled task,
   2. renames `agent.exe` to `agent.old.exe` and `agent.new.exe` to `agent.exe`,
   3. starts it again,
   4. waits 90 seconds for the new agent to write `connected.ok`,
   5. if that never appears, puts `agent.old.exe` back and starts it.
6. On startup the agent compares its own hash with the checkpoint and reports `success` or `failed`.

`id.txt`, `token.txt` and `server.txt` are never touched.

Rollback is the important part. Without it, one bad build means walking to every PC.

## Changes

| Where | What |
|---|---|
| `agent/selfupdate.go` | Download, helper script, `connected.ok`, compare hash instead of file time for this job type |
| `agent/cmdqueue.go`, `agent/main.go` | Route `agent_update`, run it serially |
| `agent/metrics.go` | Report version as `1.1.0+<first 8 chars of exe hash>` |
| `server/api.go` | Accept `agent_update` in `validateDeployRequest` (`.exe` only) |
| `server/deploy.go` | Send filename and checksum. Unlike `file_deploy`, don't dispatch if the checksum fails |
| `dashboard/` | Update Agent tab, version column showing which PCs differ from the uploaded file |
| `API.md` | New job type |

Same deploy queue, same `/api/upload`, same `/api/file/:filename`. No database change.

## Service and scheduled task

PCs are installed two ways: Windows service (`install.bat`) and scheduled task (`push_all.ps1`). The helper checks which one exists and uses `Stop-Service`/`Start-Service` or `schtasks /End`/`/Run`.

## Limits

- Agents older than this feature ignore the job. They need one last update the old way. The dashboard should only allow PCs whose version contains `+`.
- A frozen Deep Freeze PC loses the update on reboot. Thaw first.
- If the server goes down during an update, the PC rolls back. Run it again.
- Offline PCs get the job when they reconnect. Set an expiry if you don't want that.
- `/ws` and `/api/file/` are plain HTTP without login. Someone able to intercept LAN traffic could swap the binary and the checksum. `file_deploy` has the same exposure today. Signing the exe would fix it and is not in this plan.

## Tests

- [ ] Hash mismatch: nothing is replaced, job `failed`
- [ ] Already up to date: `success`, no restart
- [ ] PC64, service install: good build updates and reports `success`
- [ ] PC64: a test build that crashes on start, or never connects, gets rolled back
- [ ] One PC installed as a scheduled task
- [ ] Update while a USB or network-mode job is queued

## Rollout

PC64, then 2-3 pilot PCs, then one floor at a time.
