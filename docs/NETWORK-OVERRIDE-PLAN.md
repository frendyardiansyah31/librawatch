# Local Network Override — Trace, Diagnosis & Implementation Plan

Status: **M1–M4 (core local fix) implemented and tested, not yet committed. M5
(server sync) and M6 (dashboard) not started — see §F below.** This document
was originally a planning-only trace-and-diagnose pass over the existing
`network_mode` feature, followed by a phased implementation plan for a new
**Local Network Override** capability: when an admin manually re-enables a
disabled adapter (Ethernet or Wi-Fi) directly in Windows, the agent should stop
fighting that change until the next reboot, instead of silently reverting it on
the next WebSocket reconnect.

Written 2026-10-16. Revised 2026-10-16 (Revision 2 — MVP-ready) after a second
pass that corrected three design risks in the original Phase 2 (see §1.8 below):
false-positive override detection, directional MVP scope, and reboot-detection
reliability. Phase 1 (§1.1–§1.7) is unchanged from the first pass — it was
re-verified against the repository, not re-derived — and still only corrected
where the revision review found it under-specified. Phase 2 (everything after
§1.8) is fully replaced. M1–M4 then implemented 2026-10-16 (same day) per the
Revision 2 plan with no further design changes — see §F for the as-built delta
against each milestone's description below.

See also `SESSION_MEMORY.md`'s 2026-10-16 entry (the related "full reinstall
silently resets desired_network_mode" finding) and
`LAPORAN-TEMUAN-WIFI-NETWORK-MODE-18092026.md` (first documented sighting of the
revert-on-reconnect symptom).

---

## Phase 1 — Diagnosis of the existing implementation

### 1.1 Current architecture — components & responsibilities

- **DB (`server/db.go`)** — `agents` table holds `desired_network_mode` (permanent
  intent, admin-set, column default `'both'`), plus `current_network_mode` /
  `network_mode_status` / `network_mode_detail` / `network_mode_updated_at` (the
  agent's last self-reported outcome — db.go:532-536, 798-812, 838-843). **No
  override/manual-state column exists today.** The DB never stores "actual live
  adapter state" except via that self-report, and never stores "this PC has a
  pending manual override" — confirmed by grep, no such field or table exists
  anywhere in the schema.
- **API (`server/api.go:202-236`)** — `POST /agents/:id/network-mode`: persists
  the desired mode first (`SetAgentDesiredNetworkMode`), then does a best-effort
  live push (`hub.SetNetworkMode`) if the agent is online.
- **Commands (`server/commands.go:282-404`)** — `enable_wifi` / `disable_wifi` /
  `enable_lan` / `disable_lan` toggle actions. `computeNetworkModeTransition`
  (line 286) derives the new mode from the agent's *current* desired mode and
  rejects any transition that would leave the PC with zero connectivity. Same
  persist-then-push pattern as the API endpoint, deliberately kept outside the
  generic deploy queue (see the comment block at commands.go:321-339 for why).
- **Hub (`server/hub.go`)** — WebSocket fan-out. There are exactly two senders of
  a `network_mode` push to an agent, confirmed exhaustively by grep:
  - `hub.go:517`, inside `handleMetrics`'s `if c.agentID == ""` block — fires
    once per **fresh WebSocket session** (the agent's first metrics message
    after connecting or reconnecting), re-announcing whatever
    `desired_network_mode` is currently stored.
  - `hub.go:800` (`SetNetworkMode`) — the explicit admin-triggered push, called
    from `api.go:217` and `commands.go:393`.

  Both sends use the **identical wire shape** —
  `{"type":"network_mode","network_mode":"<mode>"}` — with no `job_id` and no
  reason/source field. The agent has no way to distinguish these two cases on
  receipt.
- **Agent reconnect loop (`agent/main.go:276-396`)** — `connectLoop` →
  `runSession`. On every session start, in this exact order: `sendMetrics` (this
  is what triggers the server-side push above) → `replayPendingResults()` →
  `sendPolicyVersionCheck`. The read loop only starts after these three sends
  are already queued.
- **Agent dispatch (`agent/cmdqueue.go`)** — `network_mode` is a **serial**
  command type (line 29), funneled through a single worker goroutine, deduped
  by `job_id` (which is absent for this message type today, so dedup is a
  no-op here), and executed synchronously by `reconcileNetworkMode`.
- **Reconcile (`agent/network.go:121-245`)** — a pure function of live OS state
  vs. desired mode: reads adapter status via `Get-NetAdapter`, enables whatever
  should be up (and polls to confirm it actually came up), only *then* disables
  whatever should be down, re-reads the final truth, and reports it back. It has
  no concept of "pending override" today.
- **Adapter naming (`agent/config.go:90-125`)** — exactly one Wi-Fi adapter and
  one Ethernet adapter, identified by a fixed Windows friendly **Name** (env var
  > override file > hardcoded default `"Wi-Fi"` / `"Ethernet"`). Not GUID, not
  InterfaceIndex, not MAC address.
- **Local persistence precedent already in the codebase (directly reusable)** —
  three independent JSON stores under `C:\LibraryAgent\`, all using the same
  temp-file-then-`os.Rename` atomic-write idiom:
  - `policy_cache.json` (`agent/policycache.go:71,120-133`) — survives a service
    restart, reloaded at boot via `initPolicyCache`.
  - `pending_acks.json` (`agent/ack.go`) — unacknowledged outgoing results,
    **replayed on every session start** (`replayPendingResults`, called at
    main.go:395).
  - `completed_jobs.json` (`agent/cmddedup.go`) — incoming-command dedup memory,
    bounded by TTL and a max entry count.
  - `id.txt` (`agent/config.go:44-60`) — the agent's own persistent UUID
    identity.

### 1.2 Actual call flow (reconnect path)

Verified against the current repository state — not against the stale
`hub.go:517` reference from an earlier conversation, which still happens to be
correct but was re-checked rather than assumed:

```
Agent boots / WebSocket reconnects (connectLoop, main.go:292)
  -> runSession (main.go:373)
     1. sendMetrics(agentID)                    [outgoing message #1]
     2. replayPendingResults()                  [outgoing message #2, queued
                                                  immediately after #1, no wait]
     3. sendPolicyVersionCheck(agentID)          [outgoing message #3]
     4. read-loop goroutine starts

Server readPump (hub.go:132-151) is STRICTLY SEQUENTIAL — it fully handles one
message before calling ReadMessage() again for the next one:
  -> message #1 (metrics) -> handleMetrics (hub.go:485)
       if c.agentID == "" (first message of this session):
         - addClient
         - GetAgentDesiredNetworkMode(agentID)
         - SendToAgent(agentID, {type:"network_mode", mode:<stored>})  <- hub.go:517
         - sendWifiConfigTo(agentID)                                   <- hub.go:526
  -> message #2 (whatever the agent sent second) is only read and processed
     AFTER the response to message #1 has already been queued for delivery
     back to the agent.

Agent read-loop receives network_mode -> handleServerMessage (main.go:455)
  -> submitCommand (serial) -> cmdqueue worker -> reconcileNetworkMode (network.go:121)
  -> compares desired vs. live state, enables/disables adapters, reports
     network_mode_result; if wantWifi && finalWifiEnabled, also triggers
     runWifiSSIDCheckOnce (wifi.go)
```

**Verified fact, not a hypothesis**: because outgoing message #1 (metrics) is
sent before outgoing message #2, and the server's response to message #1 is
produced synchronously inside its own handler — before the server has even read
message #2 — any future "report my local override" message sent at session
start will always lose this race against the server's reconnect-recovery
`network_mode` push, unless either the agent changes what it sends first, or
the defer logic is made independent of message ordering entirely (see §1.4 and
the recommendation in §1.5).

**Multiple reconcile call sites**: none beyond the single one at
`cmdqueue.go:162`, confirmed by grepping for `reconcileNetworkMode`. No ticker,
no poller exists anywhere for this feature — this matches the earlier
session's finding and rules out a hidden periodic "diff against DB" watcher.

### 1.3 Root-cause assessment — why a manual Ethernet enable gets undone

**Verified:**
- `desired_network_mode` is a permanent, DB-resident intent that gets
  re-enforced on every fresh WebSocket session (hub.go:517), not on a periodic
  timer (grep-confirmed — no second call site exists anywhere in the codebase).
- A manual OS-level adapter toggle never writes to the DB.
- `connectLoop`'s reconnect backoff is 5–60 seconds (main.go:280, 294, 303) —
  any TCP/WebSocket break caused by the adapter toggle itself will reconnect
  inside that window, which lines up with previously observed delays.
- `reconcileNetworkMode` disables Ethernet again specifically because
  `wantEth=false && ethFound && ethEnabled==true` evaluates to true
  (network.go:150-152) — this is deterministic given the stored desired mode,
  not probabilistic.

**Hypothesis (plausible, not verified from logs in this task)**: the specific
trigger for a given incident's reconnect is the adapter toggle itself causing a
transient WebSocket break. Other unverified possible triggers: a `pingPeriod` /
`pongWait` timeout (hub.go:18-19, 60s), a `writePump` ping failure during the OS
routing-table churn right after the toggle, or an unrelated, coincidentally
timed network hiccup. Distinguishing between these requires agent.log
timestamps for the specific incident in question.

### 1.4 Windows adapter detection & identification

- Status read via PowerShell `Get-NetAdapter -Name '<name>'` (network.go:56-69)
  — polling only, triggered on demand (inside `reconcileNetworkMode` and the
  new detector this plan proposes), never event-driven. No `WM_DEVICECHANGE` or
  WMI event subscription is used for network adapters anywhere in this repo
  (USB and peripheral watching use polling tickers of their own —
  `usbwatch.go`, `peripheralwatch.go` — a useful idiom to mirror, but it exists
  for those subsystems only).
- Identity is the Windows **friendly adapter Name** (`"Wi-Fi"` / `"Ethernet"` by
  default, overridable via env var or a local text file — config.go:90-125),
  not GUID, InterfaceIndex, or MAC address. This is a deliberate, documented
  trade-off (see the comment at config.go:90-98): the fleet is a small set of
  identically-imaged PCs, so standardizing two adapter names once is considered
  cheaper and safer than a heuristic that could misidentify a virtual adapter
  (Hyper-V vEthernet, VPN TAP, Bluetooth PAN) as the real NIC.
- "Administratively enabled" vs. "link state" is explicitly distinguished:
  `getAdapterStatus` (network.go:51-69) treats any status other than
  `"Disabled"` as enabled — `"Disconnected"` (cable unplugged / no SSID joined)
  still counts as administratively enabled, since `Enable-/Disable-NetAdapter`
  controls admin state, not physical link.
- The code has **no mechanism today** to distinguish an externally/manually
  triggered adapter change from one the agent itself just made — this is
  exactly the gap this feature needs to close (see M2 in Phase 2).
- Multiple adapters of the same type are **not supported** — `config.go`
  resolves exactly one Wi-Fi and one Ethernet adapter. This is an existing,
  accepted limitation; this feature should inherit it rather than attempt to
  fix it as a side effect.
- Adapter rename or GUID change (driver reinstall, hardware replacement): if
  `Get-NetAdapter -Name` finds nothing, `getAdapterStatus` returns
  `found=false`, and `reconcileNetworkMode` simply no-ops for that adapter —
  it logs the mismatch but does not escalate it as an error unless *both*
  adapters end up not-found (in which case `currentMode` becomes `"none"` and
  status is reported as `"error"`). A single renamed adapter silently stops
  being managed with no alerting beyond a log line. This is a pre-existing gap,
  out of scope to fix here, but worth knowing: the override feature should
  reuse the exact same identification call (`getAdapterStatus`) rather than
  introduce a second, divergent way of finding the adapter.
- Windows API behavior that could not be verified from the repository alone and
  would need either experimental confirmation on a real fleet PC or official
  Windows documentation: whether `Enable-/Disable-NetAdapter` ever changes an
  adapter's instance GUID (it should not, per Microsoft's documented behavior,
  but this repository contains no test or log evidence either way).

### 1.5 Agent lifecycle & local persistence

- Agent startup/shutdown: `agentProgram.Start`/`Stop` (main.go, via
  `kardianos/service`) with a graceful WebSocket close on context cancellation
  (main.go:416-423). No distinction is made anywhere between a service restart
  and a full Windows reboot — confirmed by grep, no `GetTickCount`,
  `LastBootUpTime`, or any boot-session marker exists in the repository today.
- Local state files under `C:\LibraryAgent\` (`id.txt`, `token.txt`,
  `policy_cache.json`, `pending_acks.json`, `completed_jobs.json`) are plain
  files on the system drive — they trivially survive a service restart.
- **Deep Freeze interaction (not previously documented in this detail)**:
  `C:\LibraryAgent` lives on `C:` (config.go:12), the same drive Deep Freeze
  protects when enabled. Deep Freeze rolls back any *new* write made while the
  machine is frozen at the *next reboot* — not at service restart. Two
  consequences:
  - This is actually a good fit for "defer the override until reboot": on a
    frozen PC, the override file disappearing at the next reboot is exactly
    the desired end state, achieved for free.
  - It also means a boot-session marker file written during the current
    session will **always appear absent** on the next startup of a frozen PC —
    which could be misread as "first run ever" rather than "a reboot just
    happened" if the marker file's mere presence/absence were the only signal
    used. The uptime-based signal in M3 below (`GetTickCount64`) does not have
    this problem, because it reads live kernel state rather than a persisted
    file, and must be treated as the primary reboot-detection mechanism, with
    Deep Freeze's file-wipe behavior as a harmless, redundant secondary signal.
  - Do not assume a JSON file survives a Windows reboot when Deep Freeze
    protects its location — confirmed true for this codebase's exact state
    directory.
- The existing `pending_acks.json` / `completed_jobs.json` / `policy_cache.json`
  mechanisms are an appropriate, already-proven template for the new override
  state file — no new persistence mechanism needs to be invented (see M3).
- Required survival properties for the new override state, as specified by the
  intended feature behavior:
  - Survive a WebSocket disconnect/reconnect: yes — trivial, it's a local file,
    unaffected by the network layer.
  - Survive an agent service restart: yes — trivial, same reasoning.
  - Survive a Windows reboot: **no, by design** — the feature's whole point is
    to defer enforcement only until the next reboot, at which point the
    override should end and the authoritative server policy should apply
    again.

### 1.6 Database synchronization & command ordering

- Agent-to-server state updates happen only via explicit WebSocket messages
  (metrics every 15s, event reports, command results) — there is no separate
  heartbeat-driven DB sync path for adapter state beyond
  `network_mode_result` (self-reported outcome of a reconcile pass).
- The server can and does send the old desired policy before any
  override-reporting message the agent might send in the same reconnect burst
  — this is the race documented in §1.2, verified directly from the code's
  message ordering and the server's strictly sequential `readPump`.
- Message duplication/delay: already solved generically for OS-mutating
  commands via `job_id` dedup (`cmdqueue.go`'s `completedJobResult`/`cmdActive`
  and `ack.go`'s `pending_acks.json` replay) — a new override-report message
  type should reuse this exact mechanism rather than invent new dedup logic.
- The server currently distinguishes desired state (`desired_network_mode`)
  from actual/reported state (`current_network_mode` + friends) but has no
  third state for "temporarily overridden" — that is the gap M0 fills.
- Authentication/ownership: WebSocket connections are unauthenticated by
  design (`GET /ws` is public — see `docs/adr/0007-public-ws-shared-token.md`
  and CLAUDE.md's Hub description) and agent identity is self-asserted via
  `agent_id` in each message. Any new message type inherits this same trust
  model; it is not a new attack surface meaningfully different from the
  existing `network_mode_result` self-report.
- **Safest way to synchronize a locally detected override without letting
  stale DB state immediately disable the adapter again**: do not depend on
  synchronization timing for correctness at all. Make the defer decision
  entirely local to the agent, checked synchronously inside
  `reconcileNetworkMode` before any adapter action is taken, regardless of
  whether the server has been told about the override yet. The DB/WS sync
  becomes purely informational (dashboard visibility, audit trail, the
  explicit-admin-clears-it workflow) — never a precondition for the override
  itself working correctly. This is the central architectural decision of this
  entire plan; see §1.7.

### 1.7 Error handling & concurrency

- Adapter polling (new, proposed) and WebSocket command processing already
  share one serialization point: the `cmdqueue.go` single-worker channel. A new
  local detector must feed into the *same* serialized path (or be guarded by
  the same `networkMu`, network.go:26) rather than call adapter-mutating logic
  directly from its own goroutine — otherwise it could race the WebSocket-driven
  `reconcileNetworkMode` call's own enable/disable sequence.
- `networkMu` today is purely defensive against two concurrent
  `reconcileNetworkMode` calls (e.g., a duplicate push arriving mid-reconcile);
  it plays no role in the idempotency guarantee itself, which instead comes
  from always re-reading live OS state before acting (network.go:20-25).
- Repeated adapter observations from a naive poller could otherwise create
  duplicate override records on every poll tick for the same ongoing manual
  state — this must be debounced: once an override is recorded for a given
  adapter/reason, subsequent observations of the same already-recorded
  condition must not re-trigger a new record or a new sync attempt.
- The detector must also avoid classifying the agent's *own* `enableAdapter`/
  `disableAdapter` calls (made by `reconcileNetworkMode` itself) as an external
  manual change — a short suppression window immediately following any such
  call is required.
- Network API failures (PowerShell/`Get-NetAdapter` errors) are already
  handled by `reconcileNetworkMode` as partial failures (`errs` accumulation,
  `status = "partial"`/`"error"`) — the same tolerance should extend to the new
  detector: a failed status read is logged and skipped, never treated as "no
  adapter found" or "override detected."

---

## Phase 1 summary

| | |
|---|---|
| Existing capabilities reusable | Atomic JSON persistence idiom (policy cache / acks / dedup store); session-start replay (`replayPendingResults`); serial command worker + per-job dedup (`cmdqueue.go`); idempotent additive-column migration pattern (db.go:532-536); `golang.org/x/sys/windows` already a dependency with `syscall.NewLazyDLL` Win32 syscall precedent already in use twice (`internal/winapi`, `killverify.go`) — `windows.GetTickCount64()` needs zero new dependencies; `generateJobID()` + per-job result pattern. |
| Missing capabilities | No DB field for a pending override; no way to distinguish an explicit admin push from a passive reconnect re-announcement (identical wire shape today); no local adapter-change detector of any kind; no boot-session detection anywhere in the repo. |
| Biggest risk | The message-ordering race in §1.2/§1.6 — any design that depends on the server learning about the override before it re-pushes the stale desired mode is fragile. Avoided entirely by making the defer check agent-local (§1.6, §1.7, and the recommendation below). |
| Smallest maintainable fix | Keep `reconcileNetworkMode` as the single source of truth for adapter actions; add one local, file-backed override check at its entry point; everything else (DB columns, explicit/reconnect distinguishing field, sync message) is additive and non-blocking for correctness. |

---

## 1.8 Revision 2 — three design risks corrected

A second review pass, done before writing any code, found three problems in
the Revision 1 Phase 2 plan above. All three are corrected in the replacement
Phase 2 below; §1.1–§1.7 above needed no new repository evidence to fix them,
only tighter reasoning about code already cited.

1. **False-positive detection relied on a blind time window.** Revision 1's M2
   suppressed the detector "for a short window after `enableAdapter`/
   `disableAdapter`." A fixed window is either too short (a slow
   `Get-NetAdapter` call or a delayed poll tick makes the agent misclassify its
   own action as external) or too long (a genuine manual change made right
   after a reconcile pass gets silently swallowed). Revision 2 replaces this
   with an explicit in-flight marker: `reconcileNetworkMode` records exactly
   which adapter it is about to transition to which state *before* calling
   `enableAdapter`/`disableAdapter`; the detector checks that marker, not a
   clock, before attributing an observed transition to the agent itself. A
   short expiry remains as a safety bound only, not as the detection
   mechanism (§2.2).
2. **The plan silently implied bidirectional protection** (protecting both a
   manually-enabled and a manually-disabled adapter) without checking whether
   the existing `reconcileNetworkMode` phase ordering supports that safely. It
   does not: `network.go`'s Phase 2 disable of adapter B is only permitted
   once Phase 1's enable of adapter A is *confirmed* (network.go:192-211) —
   if a disable-direction override skipped Phase 1's enable of A to "protect"
   A staying off, Phase 2 would then see A as unconfirmed and wrongly refuse
   to disable B too, even though B's disable was legitimately desired. Revision
   2 scopes the MVP to the enable-protection direction only, which never
   touches Phase 1 and therefore never hits this interaction (§2.1).
3. **Reboot detection used wall-clock subtraction with a tolerance window**
   (`time.Now().Add(-uptime)`, compared with "~2 minutes of tolerance"). Wall
   clocks can jump (NTP sync, manual correction, DST) independently of actual
   uptime, which would make an arbitrary tolerance either too loose (misses a
   real reboot) or too tight (false-trips on a routine clock sync). Revision 2
   instead persists the raw monotonic tick count itself and compares it
   directly — `windows.GetTickCount64()` resets to near-zero only on an actual
   reboot and is immune to wall-clock adjustments, so the comparison needs no
   tolerance window at all (§5).

---

## Phase 2 (Revision 2) — MVP-ready implementation plan

### A. Revised diagnosis (delta only — see §1.1–§1.7 for the full trace)

**Confirmed root cause (unchanged from Revision 1, re-verified):** the agent's
only trigger for an adapter action is a `network_mode` WebSocket message; the
only two senders of that message are the passive reconnect re-announcement
(`hub.go:517`) and the explicit admin push (`hub.go:800`); a manual adapter
toggle can itself cause the live WebSocket session to drop and reconnect,
which re-triggers the passive push and makes `reconcileNetworkMode` undo the
manual change. No periodic DB-diff watcher exists anywhere (grep-confirmed).

**Newly confirmed by this revision pass (code-verified, not assumed):**
- The agent parses every inbound server message into a generic
  `map[string]interface{}` (`main.go:456`, `var msg map[string]interface{}`),
  *not* into a typed mirror of `OutgoingMessage`. A new field added to
  `OutgoingMessage` server-side is therefore only usable agent-side once
  `cmdqueue.go`'s `runCommandHandler` (the `"network_mode"` case, lines
  160-162) is changed to explicitly read it out of `cmd.Raw` and pass it into
  `reconcileNetworkMode`'s signature. Adding the field to the Go struct alone
  changes nothing observable on the agent.
- Go's `json:"explicit,omitempty"` on a `bool` drops the field from the wire
  entirely when the value is `false` — so the passive reconnect push
  (`explicit` left at its zero value) and a message from an old server build
  that doesn't know the field at all produce **byte-identical JSON**. This
  means "missing `explicit` defaults to false/non-explicit" is not something
  that needs separate handling — it is the natural, free consequence of how
  the struct is already tagged, not an extra case to code.
- `SetAgentDesiredNetworkMode` (db.go:798) is called from exactly two places —
  `api.go:211` and `commands.go:387` — and both are immediately followed by an
  explicit `hub.SetNetworkMode`/push in the same request. There is **no code
  path where the stored desired mode changes without an explicit push
  following it**. This collapses two of the required-revisions scenarios
  ("desired mode changes" and "explicit command arrives") into a single event
  to design for, not two.
- `Client.readPump` (hub.go:132-151) processes one WebSocket connection's
  messages strictly in arrival order, and a closed connection's in-flight
  messages cannot be delivered into a *different*, later connection — so
  cross-session message reordering is not a real failure mode for this
  single-hub, single-connection-per-agent design. Reordering only needs to be
  reasoned about *within* one session, where TCP already guarantees order.

**Still an assumption, not verified in this task:** which specific low-level
event (ping/pong timeout, routing-table churn from the toggle itself,
unrelated hiccup) causes the WebSocket session to drop during a manual adapter
toggle in the field. Confirming this would need agent.log timestamps from a
live incident; it does not change this plan's design, since the fix no longer
depends on *why* a reconnect happens, only on protecting the override whenever
one does.

### B. Revised architecture & state model

**Minimum required local override state** (one record, zero or one active at
a time per adapter — MVP only ever protects one adapter, Ethernet, per the
primary use case, but the shape is adapter-keyed so it isn't hardcoded to the
name):

```go
type networkOverride struct {
    Adapter       string    // resolved adapter Name (wifiAdapterName()/ethernetAdapterName())
    ProtectEnable bool      // MVP: always true — see §C scope note; present so a future
                             // disable-direction override has somewhere to go without a
                             // reshape of this struct
    Reason        string    // "manual_enable" (MVP's only value)
    DetectedAt    time.Time
    BootTickMs    uint64    // windows.GetTickCount64() at detection time — see §5
}
```

**State transitions:**

| Event | Local override state | Server-visible state (M0 columns) |
|---|---|---|
| Agent startup, baseline sample taken | No override created from this sample alone, regardless of agreement/disagreement with desired mode. Detector's `lastKnown[adapter]` is seeded, nothing else happens. | Unchanged (whatever was last synced, possibly stale — resolved at next status report, §F). |
| Agent-initiated reconciliation (enable/disable call inside `reconcileNetworkMode`) | In-flight marker set immediately before the call, cleared when the detector observes the matching state (or expires after a bounded safety timeout). No override created from this transition. | Unchanged. |
| External manual adapter change (qualifying — adapter becomes enabled while desired mode says it should be disabled, confirmed over two consecutive polls, no in-flight marker active) | Override created/overwritten for that adapter. | Best-effort status report sent immediately (§F); authoritative copy lands at next reconnect regardless. |
| Passive reconnect synchronization (`network_mode` push, `explicit` absent/false) | Unchanged — override is never created or cleared by an inbound message, only read. `reconcileNetworkMode` sees the active override and skips disabling the protected adapter, reporting `"deferred"`. | Status report resent at session start (§F) — this is also the only place staleness gets corrected. |
| Explicit administrator command (`network_mode` push, `explicit: true`) | Cleared unconditionally, then the pushed mode is applied in full (no adapter is protected from this reconcile pass). | Status report sent immediately reflecting the now-inactive override. |
| Windows reboot | Cleared at next startup: persisted `BootTickMs` is greater than the fresh `windows.GetTickCount64()` reading (or the file is simply absent because Deep Freeze rolled it back) — either way, no override survives into the new boot session. | Resolved at next reconnect's status report. |
| Server report failure (agent offline, or the WS send silently drops the message) | No effect — the local override remains authoritative and keeps gating `reconcileNetworkMode` regardless of whether the server ever finds out. | Stays stale until the next successful status report (every reconnect resends the full current snapshot — §F — so staleness is self-healing and bounded by "until next reconnect," the same tolerance already accepted elsewhere in this system, e.g. `current_network_mode`). |

### C. Revised milestone plan

MVP scope, stated explicitly per the required revision: **this plan protects
only a manually-***enabled*** adapter that the stored desired mode says should
be disabled** (the Ethernet-while-wifi-mode case, and symmetrically a
Wi-Fi-while-ethernet-mode case — both are "protect an enable," just on
different adapters). **Protecting a manually-*disabled* adapter from being
re-enabled is explicitly out of scope for this MVP.** Reason, concretely: that
direction would require also gating `reconcileNetworkMode`'s Phase 1 (enable)
step, and Phase 1's completion is a precondition Phase 2's disable-safety
check depends on for the *other* adapter (network.go:192-211) — skipping an
enable to honor a disable-override would therefore risk blocking an unrelated,
legitimate disable on the other adapter. Supporting both directions correctly
needs a redesign of that cross-adapter confirmation gate, which is a
materially bigger change than this MVP's budget; it is deferred, not silently
assumed solved.

#### Core local fix (no server dependency — this alone fixes the reported bug)

**M1 — Protocol field, fully wired (not just declared)**
- **Goal**: give the agent a way to know a `network_mode` push is an explicit
  admin decision, not a passive re-announcement — and actually get that value
  from the wire into `reconcileNetworkMode`'s decision, not just onto the JSON.
- **Files/functions**:
  - `server/hub.go` — add `Explicit bool \`json:"explicit,omitempty"\`` to
    `OutgoingMessage`; set `true` at the two explicit call sites only
    (`api.go:217`, `commands.go:393`'s underlying `hub.SetNetworkMode` call);
    leave unset at the passive push (`hub.go:517`).
  - `agent/cmdqueue.go` — `runCommandHandler`'s `"network_mode"` case
    (lines 160-162): read `explicit, _ := cmd.Raw["explicit"].(bool)`
    alongside the existing `mode, _ := cmd.Raw["network_mode"].(string)`, pass
    both into `reconcileNetworkMode(agentID, mode, explicit)`.
  - `agent/network.go` — change `reconcileNetworkMode`'s signature to accept
    `explicit bool`; this is the function's only call site (confirmed by
    grep), so this is a one-line signature change plus one call-site update,
    not a refactor.
- **Why necessary**: confirmed in §A — the agent decodes into a generic map,
  so the field must be explicitly extracted; this is the one step Revision 1
  only implied and did not verify.
- **Dependencies**: none.
- **Acceptance criteria**: a unit test on `runCommandHandler`/`processCommand`
  (or a thin wrapper exposing the extraction) proves `explicit=true` reaches
  `reconcileNetworkMode` when the raw message carries it, and defaults to
  `false` when absent — covering the "old server" and "passive reconnect"
  cases identically, per §A's `omitempty` finding.
- **Tests before moving on**: case 7 (below) partially — confirms the field
  plumbing compiles and behaves under both presence and absence.

**M2 — Local adapter-change detector with in-flight tracking**
- **Goal**: detect a qualifying external enable without false-positiving on
  the agent's own actions or on startup state.
- **Files/functions**: new `agent/networkoverride.go`.
- **Minimal implementation**:
  - A small in-memory, mutex-guarded map tracks in-flight self-initiated
    transitions: `map[string]pendingSelf{expectEnabled bool, deadline time.Time}`.
    `reconcileNetworkMode` (network.go) calls `markSelfInitiated(adapterName,
    targetEnabled)` immediately before each `enableAdapter`/`disableAdapter`
    call, with a bounded deadline (e.g. 10s — generous enough to cover
    `pollUntilEnabled`'s own worst case of 3×2s=6s plus margin, but only a
    safety bound, never the primary signal).
  - A ticker-driven poll loop (2s interval — same order of magnitude as this
    fleet's other pollers, `usbwatch.go`/`peripheralwatch.go`; Windows offers
    no cheap push notification for adapter admin-state changes that this
    codebase already wires up, so polling is the pragmatic choice for an
    MVP) reuses the existing `getAdapterStatus` (network.go) — no new
    identification mechanism.
  - **Baseline, edge-triggered, not level-triggered**: on the detector's very
    first poll after startup, the observed state is only recorded as
    `lastKnown[adapter]`; no comparison against desired mode happens on that
    first sample, so startup state alone can never create an override
    (satisfies the explicit requirement; also directly resolves test case 2).
  - On every subsequent poll: if `observed == lastKnown[adapter]`, nothing
    happened, continue. If it differs: check `pendingSelf` for that adapter —
    if a matching, not-yet-expired in-flight marker exists, this transition is
    the agent's own action; clear the marker, update `lastKnown`, and do
    nothing else (resolves test case 3). Otherwise it's an external
    transition — if it is a transition *to enabled* on an adapter the stored
    desired mode says should be disabled, re-check once more after the next
    poll tick (one extra confirmation, mirroring `pollUntilEnabled`'s own
    confirm-before-trusting idiom already in network.go) before creating the
    override, to avoid reacting to a one-tick glitch. A transition *to
    disabled* is recorded in `lastKnown` only — no override, per the MVP scope
    decision in §C's preamble.
- **Why necessary**: this is the only genuinely new runtime behavior the
  feature needs.
- **Dependencies**: none; unit-testable against a faked `getAdapterStatus`
  source and a synthetic `pendingSelf` map, mirroring `killverify.go`'s
  `killDeps` injection style.
- **Acceptance criteria**: test cases 1, 2, 3 (below) all pass against this
  milestone in isolation, with `reconcileNetworkMode` stubbed out (M2 does not
  yet need M1/M4 to be testable).
- **Tests before moving on**: cases 1, 2, 3.

**M3 — Local override persistence + reboot detection**
- **Goal**: make the override created by M2 survive a WebSocket drop and a
  service restart, and reliably stop surviving an actual reboot.
- **Files/functions**: `agent/networkoverride.go` (same file), a new
  `overrideFile` var in `agent/config.go` beside the existing
  `pendingAcksFile`/`completedJobsFile` vars.
- **Minimal implementation**:
  - Persist the `networkOverride` struct from §B using the exact
    temp-file-then-`os.Rename` idiom already implemented in `ack.go`'s
    `savePendingResults` — no new persistence mechanism.
  - **Reboot detection, corrected per §1.8 point 3**: store `BootTickMs =
    windows.GetTickCount64()` (uint64, milliseconds since boot) at the moment
    the override is written — not a wall-clock-derived value. At every agent
    startup, before trusting an on-disk override file, read a fresh
    `windows.GetTickCount64()` and compare: if the fresh value is **less
    than** the persisted `BootTickMs`, the system has rebooted since the file
    was written (tick count only resets near zero at an actual reboot — this
    is a monotonic counter, immune to wall-clock/NTP/DST adjustments, so no
    tolerance window is needed at all — a strict `<` comparison is sufficient
    and deterministic). If the fresh value is `>=` the persisted one, it is
    the same boot session (a service restart, or just normal operation), and
    the override is still valid.
  - `windows.GetTickCount64()` requires no new dependency: `golang.org/x/sys/
    windows` is already in `go.mod`, and this codebase already makes
    `syscall.NewLazyDLL`-based Win32 calls twice (`internal/winapi/window.go`,
    `killverify.go`) — same category of call, zero new infrastructure.
  - Malformed/partially-written file: treated as "no override" (same
    fail-safe fallback already used by `loadPolicyCacheFile` on a corrupt
    `policy_cache.json`) — logged as a warning, never fatal. Partial writes
    cannot happen by construction once the temp-file-then-rename idiom is
    used correctly (a reader only ever observes the old file or the fully
    written new one, never a half-write).
  - Deep Freeze: if the drive is frozen, the file may simply not exist at the
    next boot at all (rolled back) — this produces the exact same "no
    override" outcome as the tick-count check catching a reboot on a
    non-frozen PC. The two mechanisms are complementary, not conflicting; the
    tick-count check remains primary because it works identically regardless
    of whether Deep Freeze is enabled, frozen, or absent on a given PC.
  - System clock adjustments: irrelevant to this design, specifically because
    it no longer uses wall-clock time for the comparison (§1.8 point 3) — this
    directly closes the gap the required revisions flagged.
- **Why necessary**: directly addresses the Deep Freeze / reboot-vs-restart
  reliability requirement with a simpler, strictly more reliable mechanism
  than Revision 1's wall-clock-plus-tolerance approach.
- **Dependencies**: M2 (needs something to persist).
- **Acceptance criteria**: cases 4, 5, 9 all pass with the exact persisted/
  cleared file state described below.
- **Tests before moving on**: cases 4, 5, 9.

**M4 — Gate `reconcileNetworkMode` on the override (the actual fix)**
- **Goal**: stop the agent from undoing a protected manual change, correctly
  and only for the adapter actually protected.
- **Files/functions**: `agent/network.go`, `reconcileNetworkMode`
  (network.go:121).
- **Minimal implementation**: at function entry, load the current override
  (M3; already validated as not-stale by M3's own startup check — no need to
  re-check boot session here). Precedence, deterministic and exhaustive:
  1. If `explicit == true` (M1): clear the override unconditionally (any
     adapter, any reason), then proceed with the full existing Phase 1/Phase 2
     logic exactly as it runs today — nothing is protected from an explicit
     command.
  2. Else if an active override exists for an adapter this call would
     otherwise disable: skip *only* that adapter's disable action inside
     Phase 2 (network.go:192-211's existing per-adapter branches already have
     a natural place for one more guard condition) and report status
     `"deferred"` with the override's reason in the output string, instead of
     `"ok"`/`"partial"`/`"error"`. Phase 1 (enable) and the disable logic for
     any *other*, non-overridden adapter run completely unchanged — this is
     safe specifically because the MVP only protects the enable direction
     (§C's scope decision), so Phase 1 is never in conflict with an active
     override to begin with.
  3. Else (no override, or it covers a different adapter than this call would
     touch): existing behavior, byte-for-byte unchanged.
  4. If the override file itself is malformed/unreadable: treated as case 3
     (no override) per M3's fail-safe fallback — never blocks reconciliation.
- **Why necessary**: this is the actual fix; it is local-only and
  race-free (§A) — it does not depend on message ordering, server
  connectivity, or sync timing at all.
- **Dependencies**: M1 (the `explicit` signal), M2/M3 (the override to check).
- **Acceptance criteria**: cases 1, 6, 7, 8, 10, 12 all pass exactly as
  specified below.
- **Tests before moving on**: cases 1, 6, 7, 8, 10, 12 — **this is the
  milestone gate**: do not proceed to server sync (M5) until all of these pass
  against a build with M1–M4 only, server sync entirely absent. This is the
  direct implementation of "the core fix should work locally before server
  reporting or dashboard changes are implemented."

#### Server synchronization (visibility only — M4 must already work without this)

**M5 — Best-effort status snapshot to the server**
- **Goal**: let the server (and eventually the dashboard) know an override is
  active, without that knowledge ever being a precondition for M4's
  correctness.
- **Files/functions**:
  - `server/db.go` — add to the `migrate()` additive-column block (near line
    532, same list-of-pairs idiom already used for the
    `desired_network_mode` family): `network_override_active`
    (INTEGER/bool, default 0), `network_override_reason` (TEXT),
    `network_override_detected_at` (TEXT), `network_override_synced_at`
    (TEXT). No new table — reuses the existing `agents` row per the
    requirement to avoid new structures unless necessary.
  - `agent/main.go` — one new function, `sendOverrideStatus(agentID string)`,
    modeled on the existing `sendPolicyVersionCheck` idiom (main.go/
    policycache.go), **not** on `ack.go`'s durable-result-plus-replay idiom.
    This is a deliberate simplification versus Revision 1: because this
    message is always a full, idempotent snapshot of current override state
    (active-or-not, not a delta), resending it fresh at the start of every
    session already gives it the durability property a one-shot event result
    needs ack+replay machinery for — no new persistence or replay queue is
    needed for this message type. Called at session start (`runSession`,
    alongside the existing `sendPolicyVersionCheck` call) and, best-effort,
    immediately whenever M2 creates or clears an override (if that send is
    dropped because the agent is offline, the next reconnect's session-start
    call resends the same current truth anyway).
  - `server/hub.go` — a new `case "network_override_status":` in
    `handleMessage`, unconditionally overwriting the four new columns for that
    `agent_id` (last-write-wins; §A already established that cross-session
    message reordering is not a real risk here, so no sequence/generation
    number is needed).
- **Why necessary**: per the requirement, the server must *eventually*
  determine whether an override is still active; "eventually, resolved at
  next reconnect" is the same staleness tolerance this codebase already
  accepts for `current_network_mode` while an agent is offline — not a new,
  weaker guarantee invented for this feature.
- **Dependencies**: M4 (something real to report), the M5 DB columns.
- **Acceptance criteria**: cases 11, 13 pass; case 6 above continues to pass
  unmodified — adding M5 must not change M4's standalone behavior at all.
- **Tests before moving on**: cases 11, 13, plus a regression run of M4's full
  case list (1, 6, 7, 8, 10, 12) to prove M5 introduced no dependency.

#### Dashboard (optional, deferred by default)

**M6 — Dashboard badge**
- **Goal**: surface `network_override_active` per agent in the UI.
- **Files**: `dashboard/app.js` / `dashboard/index.html`, `API.md`.
- **Minimal implementation**: read M5's columns through the existing
  agent-listing endpoint; no new backend logic.
- **Dependencies**: M5.
- **Acceptance criteria**: cosmetic only; this milestone can be skipped
  indefinitely without affecting anything else in this plan.

### D. Regression and edge-case tests

1. **Desired `wifi`, Ethernet initially disabled, user enables Ethernet,
   reconnect occurs** — Setup: agent running, detector baseline already
   established with Ethernet disabled. Action: user enables Ethernet via
   Windows, then the WebSocket session drops and reconnects. Expected: M2
   records an override after two confirming polls; M4 sees it on the
   reconnect-triggered `reconcileNetworkMode` call and reports `"deferred"`
   instead of disabling Ethernet; Ethernet stays enabled.
2. **Desired `wifi`, Ethernet already enabled when the agent first starts** —
   Setup: fresh agent start, Ethernet already on from before boot. Action:
   none (just startup). Expected: detector's first poll only seeds
   `lastKnown`, creates no override; the first `reconcileNetworkMode` call (if
   one occurs via the normal reconnect push) disables Ethernet per the
   existing, unmodified desired-state behavior — this is explicitly correct
   per the MVP scope, not a bug.
3. **Agent itself changes adapter states during reconciliation** — Setup:
   override absent, desired mode changes requiring an enable+disable pair.
   Action: `reconcileNetworkMode` runs normally. Expected: each
   `enableAdapter`/`disableAdapter` call sets an in-flight marker first; the
   detector's next poll(s) observe the resulting transitions, match them to
   the markers, and create no override.
4. **Service restarts without a Windows reboot** — Setup: an override is
   active. Action: stop/start the `LibraryAgent` service (not a reboot).
   Expected: override file unchanged on disk; `GetTickCount64()` at the new
   process's startup is `>=` the persisted `BootTickMs`; override remains
   active and continues gating `reconcileNetworkMode`.
5. **Windows reboots** — Setup: an override is active. Action: reboot the PC.
   Expected: fresh `GetTickCount64()` at startup is less than the persisted
   `BootTickMs` (or the file is simply gone, if Deep Freeze rolled it back);
   either way, the override is treated as expired/absent, and normal
   reconciliation against the authoritative server policy resumes.
6. **Passive reconnect command arrives while an override is active** — Setup:
   override active for Ethernet, desired mode still `wifi`. Action: a
   `network_mode` push arrives with `explicit` absent/false (the passive
   reconnect re-announcement). Expected: `reconcileNetworkMode` leaves
   Ethernet untouched, reports `"deferred"`; Wi-Fi's own enable/disable logic
   (unaffected, since it isn't the overridden adapter) runs exactly as before.
7. **Explicit administrator command arrives while an override is active** —
   Setup: same as case 6. Action: an admin pushes a new mode via the dashboard
   (`explicit: true`). Expected: the override is cleared unconditionally;
   the new mode is applied in full, including disabling Ethernet if the new
   mode says so.
8. **Duplicate or delayed `network_mode` messages arrive** — Setup: none
   special. Action: the same message is somehow processed twice (e.g. an
   admin double-submits, producing two genuinely separate explicit pushes).
   Expected: each is handled independently and idempotently — the second
   explicit push's mode simply wins as the final state (last-write-wins,
   explicitly accepted as the chosen simplest-correct semantic, documented
   rather than solved with a sequence number, per §A's finding that
   within-session WebSocket ordering already prevents the reordering this
   would otherwise worry about).
9. **Override JSON is missing, malformed, or partially written** — Setup:
   manually delete, truncate, or corrupt `network_override.json`. Action:
   trigger a `reconcileNetworkMode` call. Expected: treated as "no override"
   (M3/M4's fail-safe fallback); a warning is logged; reconciliation proceeds
   as if no override existed — never blocks or crashes.
10. **Server is unreachable when an override is detected, then becomes
    reachable later** — Setup: agent offline (WebSocket down). Action: M2
    detects a qualifying change while offline, then the agent reconnects.
    Expected: the override protects the adapter locally the entire time,
    regardless of connectivity; once reconnected, `sendOverrideStatus` sends
    the current (active) snapshot at session start, and the DB columns get
    populated for the first time at that point — correctness of the local
    protection never waited on this.
11. **Server has stale active override status after reboot** — Setup: DB
    shows `network_override_active=true` from before a reboot; the agent has
    since rebooted and locally cleared the override (case 5), but hasn't
    reconnected yet. Action: agent reconnects. Expected: `sendOverrideStatus`
    sends the now-inactive snapshot at session start; the server overwrites
    the stale columns; no special reconciliation of "old" vs. "new" server
    state is needed, because the agent always sends its full current truth,
    never a delta.
12. **A non-overridden adapter continues to follow the desired mode** —
    Setup: override active for Ethernet only; desired mode is `wifi`. Action:
    an admin or a reconnect push causes a change that affects Wi-Fi (e.g.
    disabling Wi-Fi via an explicit `ethernet`-only command, with Ethernet's
    override still tracked separately). Expected: Wi-Fi's enable/disable logic
    runs completely unaffected by Ethernet's override — the guard in M4 is
    scoped strictly per-adapter, never a blanket "skip all reconciliation"
    switch.

### E. Final readiness assessment

- **Is the revised plan implementation-ready?** Yes, for the core local fix
  (M1–M4). Every proposed mechanism in those four milestones has been checked
  against actual repository code — the single `reconcileNetworkMode` call
  site, the generic-map message parsing, the `omitempty` wire behavior, the
  existing atomic-JSON idiom, the already-present `golang.org/x/sys/windows`
  dependency — and no new Windows API, dependency, table, or queue is
  required beyond what M1–M4 specify. M5/M6 (server sync, dashboard) are
  readiness-complete as *designs* but intentionally lower-priority and can be
  implemented, deferred, or dropped independently without touching M1–M4.
- **Any unresolved blocker that must be settled before coding?** No
  architectural blocker remains. The one open implementation detail worth a
  final sanity check during M2's build (not a plan-level blocker) is the exact
  confirmation delay chosen for the "two consecutive polls" debounce — 2s
  intervals with one re-check (≈2-4s total latency to confirm an override) is
  this plan's proposal, but the right number is a matter of tuning against
  real hardware adapter-transition timing, not a design decision this
  document needs to pre-commit further than "confirm, don't react to a single
  sample."
- **Smallest milestone that should be implemented first?** M1 (protocol field,
  fully wired) — it is a pure, low-risk, independently testable plumbing
  change with no behavioral effect until M4 consumes it, and every other
  milestone either depends on it (M4) or is independent of it (M2/M3), so
  landing it first de-risks the rest without changing any current behavior.
- **Explicitly deferred work:** protecting a manually-*disabled* adapter
  (bidirectional override support, §C); multi-adapter or adapter-rename/GUID
  robustness (inherited, pre-existing limitation, not this feature's to fix);
  a sequence/generation identifier for cross-message ordering (assessed and
  found unnecessary for this MVP, per §A); the dashboard badge (M6).

### F. Implementation status (as-built, updated 2026-10-16)

**M1–M4 implemented and tested the same day as this revision, no design
deviation from §C above.** Not yet committed to git as of this writing — still
in the working tree. M5 and M6 not started.

| Milestone | Status | Files touched |
|---|---|---|
| M1 — protocol field | Done | `server/hub.go` (`OutgoingMessage.Explicit`, set in `SetNetworkMode`); `agent/cmdqueue.go` (new `parseNetworkModeCommand`); `agent/network.go` (signature) |
| M2 — detector | Done | `agent/networkoverride.go` (new): `startNetworkOverrideWatch`/`pollAdapterOnce`, `markSelfInitiated`/`consumeSelfInitiated` |
| M3 — persistence + reboot detection | Done | `agent/networkoverride.go` (same file); `agent/config.go` (new `overrideFile` var); `agent/main.go` (`initNetworkOverride()` call at startup) |
| M4 — reconciliation gate | Done | `agent/network.go` (`reconcileNetworkMode` calls the new pure `applyNetworkOverrideGate`, in `agent/networkoverride.go`) |
| M5 — server sync | Not started | — |
| M6 — dashboard | Not started | — |

**One implementation detail resolved during the build, not anticipated in
§C's text:** `windows.GetTickCount64()` does not exist in this repository's
pinned `golang.org/x/sys` version (`v0.41.0`) — confirmed by grep against the
module cache, not assumed. M3 instead binds `kernel32.dll`'s `GetTickCount64`
directly via `syscall.NewLazyDLL`, the same idiom `internal/winapi/window.go`
and `killverify.go` already use for other Win32 calls. No new dependency
either way; the plan's reliability argument (monotonic, no tolerance window
needed) is unaffected.

**Testability additions beyond §C's text**, kept deliberately minimal and
consistent with the plan's own "prefer the simplest correct approach" rule:
- `agent/networkoverride.go` exposes two swappable package-level func vars,
  `adapterStatusFn` (wraps `getAdapterStatus`) and `nowBootTickMs` (wraps
  `currentBootTickMs`) — tests substitute fakes for these instead of spawning
  real PowerShell or depending on actual system uptime. Production code never
  touches them; they're always left at their real-function default.
- M4's decision logic was extracted into a pure function,
  `applyNetworkOverrideGate(explicit, ov, wifiName, ethName, needDisableWifi,
  needDisableEth) (outNeedDisableWifi, outNeedDisableEth, deferredAdapter,
  shouldClear)`, in `agent/networkoverride.go`. `reconcileNetworkMode` itself
  only gained one function call plus one conditional side effect
  (`clearNetworkOverride`) — the additive, single-function-diff rollback
  shape §C's M4 entry asked for is preserved; the pure function is what makes
  the decision itself unit-testable without mocking the OS layer.

**Test coverage added** (all passing — `go test ./...` clean in both
modules): `server/networkmode_explicit_test.go` (3 tests — M1's `omitempty`
wire behavior and `SetNetworkMode`'s explicit flag), `agent/cmdqueue_test.go`
(+1 test — `parseNetworkModeCommand` extraction), `agent/networkoverride_test.go`
(23 tests — detector baseline/confirm/self-initiated/scope-boundary behavior,
the gate function's full precedence matrix, file persistence round-trip and
corruption handling, and both reboot-detection branches). This satisfies M4's
milestone gate from §C (test cases 1, 6, 7, 8, 10, 12) without ever calling
real PowerShell or touching a real network adapter from a test.

**Known gap, not yet covered by any test**: the end-to-end path from a real
`reconcileNetworkMode` call through actual `Get-NetAdapter`/`Enable-/Disable-
NetAdapter` execution has no automated test, before or after this feature —
that function has never had unit tests, and this change deliberately did not
introduce OS-call mocking broad enough to add one, matching M4's "keep this
change strictly additive" risk note. Manual verification on a real Windows
PC (or a VM with two adapters named to match `config.go`'s defaults) is still
needed before this ships to the fleet.
