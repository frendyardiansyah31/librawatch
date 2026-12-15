package main

import (
	"context"
	"encoding/json"
	"os"
	"sync"
	"syscall"
	"time"
)

// kernel32's GetTickCount64 — same syscall.NewLazyDLL idiom already used by
// agent/internal/winapi/window.go and agent/killverify.go for other Win32
// calls this codebase needs; golang.org/x/sys/windows (the version pinned in
// go.mod) does not export this particular function, so it's bound directly
// rather than adding a dependency this repo can't actually use.
var (
	kernel32           = syscall.NewLazyDLL("kernel32.dll")
	procGetTickCount64 = kernel32.NewProc("GetTickCount64")
)

// Local Network Override — see docs/NETWORK-OVERRIDE-PLAN.md for the full
// design. This file implements milestones M2 (detector) and M3 (persistence
// + reboot detection); M4 (the actual reconcileNetworkMode gate) lives in
// agent/network.go.
//
// MVP scope, deliberately directional: this only ever protects an adapter
// the user just turned ON against being turned back OFF by the next
// reconcile pass. Protecting a manually-*disabled* adapter from being
// re-enabled is explicitly out of scope — see the plan's §C for why (it
// would need to also gate reconcileNetworkMode's Phase 1 enable step, which
// Phase 2's cross-adapter confirmation check depends on for the OTHER
// adapter).
type networkOverride struct {
	Adapter    string    `json:"adapter"`
	Reason     string    `json:"reason"`
	DetectedAt time.Time `json:"detected_at"`
	// BootTickMs is currentBootTickMs() at the moment this override was
	// written — milliseconds since boot, monotonic, immune to wall-clock/NTP/
	// DST adjustments. A reboot resets the counter near zero, so comparing a
	// FRESH tick count against this stored value needs no tolerance window:
	// fresh < stored is unambiguous proof a reboot happened since.
	BootTickMs uint64 `json:"boot_tick_ms"`
}

var overrideCache = struct {
	mu sync.RWMutex
	ov *networkOverride
}{}

// currentNetworkOverride returns the active override, or nil if none — the
// single read path both the detector and network.go's reconcileNetworkMode
// (M4) use.
func currentNetworkOverride() *networkOverride {
	overrideCache.mu.RLock()
	defer overrideCache.mu.RUnlock()
	return overrideCache.ov
}

// setNetworkOverride records ov as the active override, in memory and on
// disk.
func setNetworkOverride(ov *networkOverride) {
	overrideCache.mu.Lock()
	overrideCache.ov = ov
	overrideCache.mu.Unlock()
	if err := saveNetworkOverrideFile(ov); err != nil {
		logMsg("WARN", "failed to persist network override: %v", err)
	}
	logMsg("INFO", "network override: created (adapter=%s, reason=%s)", ov.Adapter, ov.Reason)
}

// clearNetworkOverride removes the active override, in memory and on disk.
// Safe to call when there is none.
func clearNetworkOverride(reason string) {
	overrideCache.mu.Lock()
	had := overrideCache.ov != nil
	overrideCache.ov = nil
	overrideCache.mu.Unlock()
	if !had {
		return
	}
	deleteNetworkOverrideFile()
	logMsg("INFO", "network override: cleared (%s)", reason)
}

// ── last-known desired mode ──────────────────────────────────────────────
//
// The agent never persisted desired_network_mode anywhere before this
// feature — reconcileNetworkMode only ever saw it as a parameter. The
// detector needs a reference to judge "does this adapter disagree with what
// the server last told us," so reconcileNetworkMode now records it here on
// every call.

var lastDesiredModeCache = struct {
	mu   sync.RWMutex
	mode string
}{}

func setLastDesiredMode(mode string) {
	lastDesiredModeCache.mu.Lock()
	lastDesiredModeCache.mode = mode
	lastDesiredModeCache.mu.Unlock()
}

// getLastDesiredMode returns "" if reconcileNetworkMode has never run this
// session yet. The detector treats that as "nothing to compare against,"
// never as a qualifying disagreement — it would rather miss a legitimate
// override window at the very start of a session than guess.
func getLastDesiredMode() string {
	lastDesiredModeCache.mu.RLock()
	defer lastDesiredModeCache.mu.RUnlock()
	return lastDesiredModeCache.mode
}

// desiredWants mirrors reconcileNetworkMode's own wantWifi/wantEth
// derivation — kept as one shared helper so the detector and the reconciler
// can never silently disagree about what a given mode means.
func desiredWants(mode string) (wantWifi, wantEth bool) {
	return mode == "wifi" || mode == "both", mode == "ethernet" || mode == "both"
}

// ── in-flight self-initiated transition tracking ────────────────────────
//
// Replaces a blind time-based suppression window (see
// docs/NETWORK-OVERRIDE-PLAN.md §1.8 point 1 for why that was wrong): the
// agent records exactly which adapter it is about to drive to which state,
// before it acts, so the detector can attribute the resulting observation to
// itself precisely instead of guessing from elapsed time.

type pendingSelfChange struct {
	expectEnabled bool
	deadline      time.Time
}

var selfChangeTracker = struct {
	mu      sync.Mutex
	pending map[string]pendingSelfChange
}{pending: map[string]pendingSelfChange{}}

// selfInitiatedGrace bounds how long a marker is honored if the detector
// never gets to observe the matching state — a safety fallback only, never
// the primary attribution mechanism (that's the marker's presence/match
// itself). Generous enough to cover pollUntilEnabled's own worst case
// (adapterVerifyPoll * adapterVerifyInterval = 6s) plus margin.
const selfInitiatedGrace = 10 * time.Second

// markSelfInitiated records that reconcileNetworkMode is about to drive
// adapter to targetEnabled. Called immediately before each
// enableAdapter/disableAdapter call in agent/network.go.
func markSelfInitiated(adapter string, targetEnabled bool) {
	selfChangeTracker.mu.Lock()
	defer selfChangeTracker.mu.Unlock()
	selfChangeTracker.pending[adapter] = pendingSelfChange{
		expectEnabled: targetEnabled,
		deadline:      time.Now().Add(selfInitiatedGrace),
	}
}

// consumeSelfInitiated reports whether (adapter, observedEnabled) matches a
// still-valid marker set by markSelfInitiated, clearing it if so. A false
// return means the detector must treat the transition as external. An
// expired marker is dropped (and reported as no-match) rather than left to
// accumulate.
func consumeSelfInitiated(adapter string, observedEnabled bool) bool {
	selfChangeTracker.mu.Lock()
	defer selfChangeTracker.mu.Unlock()
	p, ok := selfChangeTracker.pending[adapter]
	if !ok {
		return false
	}
	if time.Now().After(p.deadline) {
		delete(selfChangeTracker.pending, adapter)
		return false
	}
	if p.expectEnabled != observedEnabled {
		// Not yet the expected state (still mid-transition) — leave the
		// marker in place; this particular observation isn't the one it's
		// waiting for.
		return false
	}
	delete(selfChangeTracker.pending, adapter)
	return true
}

// ── persistence (M3) — same atomic temp-file-then-rename idiom already used
// by ack.go/cmddedup.go/policycache.go ──────────────────────────────────

func loadNetworkOverrideFile() *networkOverride {
	data, err := os.ReadFile(overrideFile)
	if err != nil {
		return nil
	}
	var ov networkOverride
	if err := json.Unmarshal(data, &ov); err != nil {
		logMsg("WARN", "network override file corrupt, ignoring: %v", err)
		return nil
	}
	return &ov
}

func saveNetworkOverrideFile(ov *networkOverride) error {
	data, err := json.Marshal(ov)
	if err != nil {
		return err
	}
	tmp := overrideFile + ".tmp"
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	return os.Rename(tmp, overrideFile)
}

func deleteNetworkOverrideFile() {
	if err := os.Remove(overrideFile); err != nil && !os.IsNotExist(err) {
		logMsg("WARN", "failed to remove network override file: %v", err)
	}
}

// currentBootTickMs returns milliseconds since boot (kernel32's
// GetTickCount64) — monotonic, immune to wall-clock/NTP/DST adjustments,
// resets near zero only on an actual reboot.
func currentBootTickMs() uint64 {
	r1, _, _ := procGetTickCount64.Call()
	return uint64(r1)
}

// nowBootTickMs and adapterStatusFn are indirections over currentBootTickMs
// and getAdapterStatus respectively, swappable by tests (save/restore the
// package var) so the detector and reboot-detection logic are exercisable
// without a real Win32 call or a real Get-NetAdapter/PowerShell invocation.
// Production code always leaves them at their real-function default.
var (
	nowBootTickMs   = currentBootTickMs
	adapterStatusFn = getAdapterStatus
)

// initNetworkOverride loads any persisted override at agent startup and
// discards it if the system has rebooted since it was written (see the
// BootTickMs doc comment above for why this comparison needs no tolerance
// window). If Deep Freeze rolled the file back entirely, loadNetworkOverrideFile
// simply returns nil and this is a no-op — both paths converge on the same
// "no override" outcome. A malformed file is treated as "no override," never
// fatal, same fail-safe fallback as loadPolicyCacheFile.
func initNetworkOverride() {
	ov := loadNetworkOverrideFile()
	if ov == nil {
		return
	}
	if nowBootTickMs() < ov.BootTickMs {
		logMsg("INFO", "network override: system rebooted since it was recorded (adapter=%s), discarding", ov.Adapter)
		deleteNetworkOverrideFile()
		return
	}
	overrideCache.mu.Lock()
	overrideCache.ov = ov
	overrideCache.mu.Unlock()
	logMsg("INFO", "network override: restored from disk (adapter=%s, reason=%s, detected_at=%s)",
		ov.Adapter, ov.Reason, ov.DetectedAt.Format(time.RFC3339))
}

// ── detector (M2) ─────────────────────────────────────────────────────────

// networkOverridePollInterval: Windows offers no cheap push notification for
// adapter admin-state changes that this codebase already wires up, so
// polling is the pragmatic MVP choice. 2s matches the order of magnitude of
// this fleet's other pollers (usbwatch.go, peripheralwatch.go).
const networkOverridePollInterval = 2 * time.Second

// adapterWatchState is one adapter's detector bookkeeping — not safe for
// concurrent use, but only ever touched from startNetworkOverrideWatch's own
// goroutine.
type adapterWatchState struct {
	resolveName   func() string
	wants         func(mode string) bool
	haveBaseline  bool
	lastEnabled   bool
	pendingEnable bool // awaiting one more confirming poll before creating an override
}

// startNetworkOverrideWatch polls both adapters for the lifetime of ctx,
// creating an override the first time it observes an MVP-qualifying change:
// an adapter transitioning to enabled while the last-known desired mode says
// it should be disabled, confirmed on two consecutive polls, and not
// attributable to the agent's own reconcileNetworkMode action.
//
// Edge-triggered, not level-triggered: the first poll after startup for each
// adapter only seeds its baseline and can never itself create an override —
// this is what satisfies "do not create an override solely because the
// initial adapter state disagrees with the desired mode."
func startNetworkOverrideWatch(ctx context.Context, agentID string) {
	watches := []*adapterWatchState{
		{resolveName: wifiAdapterName, wants: func(m string) bool { w, _ := desiredWants(m); return w }},
		{resolveName: ethernetAdapterName, wants: func(m string) bool { _, e := desiredWants(m); return e }},
	}

	ticker := time.NewTicker(networkOverridePollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			mode := getLastDesiredMode()
			for _, w := range watches {
				pollAdapterOnce(agentID, mode, w)
			}
		}
	}
}

// pollAdapterOnce runs one detector tick for a single adapter. Split out of
// startNetworkOverrideWatch so the transition logic is unit-testable without
// a real ticker or real Get-NetAdapter calls.
func pollAdapterOnce(agentID, mode string, w *adapterWatchState) {
	name := w.resolveName()
	_, found, enabled, err := adapterStatusFn(name)
	if err != nil || !found {
		return // transient failure or adapter not found — skip this tick, never treated as a change
	}

	if !w.haveBaseline {
		w.haveBaseline = true
		w.lastEnabled = enabled
		return
	}

	if enabled == w.lastEnabled {
		w.pendingEnable = false // no transition in progress
		return
	}

	// A transition happened.
	if consumeSelfInitiated(name, enabled) {
		w.lastEnabled = enabled
		w.pendingEnable = false
		return
	}

	if !enabled {
		// Became disabled: MVP does not protect this direction (see this
		// file's package doc comment).
		w.lastEnabled = enabled
		w.pendingEnable = false
		return
	}

	// Became enabled externally. Only a qualifying change if we actually
	// know a desired mode yet AND it disagrees with this adapter being on.
	if mode == "" || w.wants(mode) {
		w.lastEnabled = enabled
		w.pendingEnable = false
		return
	}

	if !w.pendingEnable {
		// First sighting of this disagreement — require one more confirming
		// poll before acting, so a single glitchy tick can't create an
		// override. Deliberately does NOT update lastEnabled yet, so the
		// next tick re-evaluates the same transition instead of treating it
		// as already-settled.
		w.pendingEnable = true
		return
	}

	// Confirmed on two consecutive polls.
	w.pendingEnable = false
	w.lastEnabled = enabled
	setNetworkOverride(&networkOverride{
		Adapter:    name,
		Reason:     "manual_enable",
		DetectedAt: time.Now(),
		BootTickMs: nowBootTickMs(),
	})
}

// applyNetworkOverrideGate is the pure decision core of M4's reconciliation
// guard (agent/network.go's reconcileNetworkMode calls this) — no OS/IO side
// effects, so it's directly unit-testable. explicit and ov are read-only
// inputs; needDisableWifi/needDisableEth are the disable intents
// reconcileNetworkMode already computed from live state vs. desired mode.
//
// Precedence (docs/NETWORK-OVERRIDE-PLAN.md §D):
//  1. explicit==true always clears whatever override exists and is obeyed
//     in full — the disable intents pass through unchanged.
//  2. Otherwise, an active override blocks only the disable intent for the
//     adapter it names; the other adapter's intent, and both enable
//     intents (untouched by this function — Phase 1 never conflicts with an
//     enable-direction-only override), are unaffected.
//  3. No override, or it names neither adapter this call would disable:
//     pure passthrough, byte-for-byte today's existing behavior.
func applyNetworkOverrideGate(explicit bool, ov *networkOverride, wifiName, ethName string, needDisableWifi, needDisableEth bool) (outNeedDisableWifi, outNeedDisableEth bool, deferredAdapter string, shouldClear bool) {
	if explicit {
		return needDisableWifi, needDisableEth, "", ov != nil
	}
	if ov == nil {
		return needDisableWifi, needDisableEth, "", false
	}
	switch {
	case needDisableWifi && ov.Adapter == wifiName:
		return false, needDisableEth, wifiName, false
	case needDisableEth && ov.Adapter == ethName:
		return needDisableWifi, false, ethName, false
	default:
		return needDisableWifi, needDisableEth, "", false
	}
}
