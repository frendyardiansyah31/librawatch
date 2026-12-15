package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// withTempOverrideFile redirects the override store to a temp dir so `go
// test` never touches the real C:\LibraryAgent — same rationale as
// withTempCmdFiles (cmddedup_test.go).
func withTempOverrideFile(t *testing.T) {
	t.Helper()
	orig := overrideFile
	overrideFile = filepath.Join(t.TempDir(), "network_override.json")
	t.Cleanup(func() { overrideFile = orig })
}

// resetNetworkOverrideState clears every package-level var this feature
// touches, so tests never leak state into each other regardless of order.
func resetNetworkOverrideState(t *testing.T) {
	t.Helper()
	overrideCache.mu.Lock()
	overrideCache.ov = nil
	overrideCache.mu.Unlock()

	lastDesiredModeCache.mu.Lock()
	lastDesiredModeCache.mode = ""
	lastDesiredModeCache.mu.Unlock()

	selfChangeTracker.mu.Lock()
	selfChangeTracker.pending = map[string]pendingSelfChange{}
	selfChangeTracker.mu.Unlock()

	origStatus, origTick := adapterStatusFn, nowBootTickMs
	t.Cleanup(func() {
		adapterStatusFn = origStatus
		nowBootTickMs = origTick
	})
}

// ── M2: detector / pollAdapterOnce ──────────────────────────────────────

// fakeAdapterStatus builds an adapterStatusFn stub returning a fixed
// (found, enabled) pair regardless of which name is queried — sufficient
// since each test only watches one adapter at a time.
func fakeAdapterStatus(found, enabled bool) func(string) (string, bool, bool, error) {
	return func(string) (string, bool, bool, error) {
		if !found {
			return "NotFound", false, false, nil
		}
		status := "Disabled"
		if enabled {
			status = "Up"
		}
		return status, true, enabled, nil
	}
}

// Case 2 (plan §D): initial state alone must never create an override, no
// matter how it disagrees with the desired mode.
func TestPollAdapterOnce_BaselineNeverCreatesOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	adapterStatusFn = fakeAdapterStatus(true, true) // Ethernet already enabled
	setLastDesiredMode("wifi")                      // disagrees with Ethernet being on

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("baseline sample must not create an override, got %+v", ov)
	}
	if !w.haveBaseline || !w.lastEnabled {
		t.Error("baseline should be recorded as enabled")
	}
}

// Case 1/confirmation requirement: a real external enable, held across two
// polls, creates an override on the second confirming poll — not the first.
func TestPollAdapterOnce_ExternalEnableConfirmedOverTwoPolls(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("wifi") // Ethernet should be off

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // baseline: disabled

	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // first sighting of enabled
	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("first sighting must not yet create an override, got %+v", ov)
	}

	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // confirming poll
	ov := currentNetworkOverride()
	if ov == nil {
		t.Fatal("confirmed external enable should create an override")
	}
	if ov.Adapter != "Ethernet" || ov.Reason != "manual_enable" {
		t.Errorf("unexpected override: %+v", ov)
	}
}

// A one-tick blip (enabled then back to disabled before the confirming
// poll) must never create an override.
func TestPollAdapterOnce_SingleBlipDoesNotConfirm(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("wifi")

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // baseline

	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // glitch up

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // back down before confirming

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("a single-tick blip must never create an override, got %+v", ov)
	}
}

// Case 3: a transition the agent itself caused (markSelfInitiated) must
// never be classified as an external override, even though it disagrees
// with... nothing, since it's the agent enforcing desired mode. This tests
// the attribution path specifically.
func TestPollAdapterOnce_SelfInitiatedTransitionIgnored(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("wifi") // Ethernet should be off — but the enable below is the agent's own, for a different adapter's confirmation step in a real run; here we just prove attribution

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // baseline: disabled

	markSelfInitiated("Ethernet", true) // the agent is about to enable it itself
	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // even across two polls

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("a self-initiated transition must never create an override, got %+v", ov)
	}
}

// MVP scope: becoming disabled externally must never create an override
// (bidirectional protection is explicitly out of scope).
func TestPollAdapterOnce_ExternalDisableNeverCreatesOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("both") // Ethernet should be ON

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w) // baseline: enabled

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("becoming disabled must never create an override (out of MVP scope), got %+v", ov)
	}
}

// An enable that AGREES with the desired mode (no disagreement) must never
// create an override, confirmed or not.
func TestPollAdapterOnce_AgreeingEnableNeverCreatesOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("both") // Ethernet SHOULD be on

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("an enable that agrees with desired mode must never create an override, got %+v", ov)
	}
}

// Before reconcileNetworkMode has ever run this session, the desired mode is
// unknown ("") — a disagreement can't be judged, so no override either.
func TestPollAdapterOnce_UnknownDesiredModeNeverCreatesOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	// setLastDesiredMode deliberately not called — mode stays "".

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}

	adapterStatusFn = fakeAdapterStatus(true, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	adapterStatusFn = fakeAdapterStatus(true, true)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("unknown desired mode must never create an override, got %+v", ov)
	}
}

// An adapter not found (renamed/missing) must be skipped, never treated as
// "became disabled" or any other transition.
func TestPollAdapterOnce_AdapterNotFoundSkipped(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	setLastDesiredMode("wifi")

	w := &adapterWatchState{resolveName: func() string { return "Ethernet" }, wants: func(m string) bool { _, e := desiredWants(m); return e }}
	adapterStatusFn = fakeAdapterStatus(false, false)
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)

	if w.haveBaseline {
		t.Error("a not-found adapter must not even establish a baseline")
	}
	adapterStatusFn = func(string) (string, bool, bool, error) { return "", false, false, errors.New("ps failure") }
	pollAdapterOnce("agent-1", getLastDesiredMode(), w)
	if ov := currentNetworkOverride(); ov != nil {
		t.Fatalf("a status-check error must never create an override, got %+v", ov)
	}
}

// ── M2: self-initiated marker mechanics ─────────────────────────────────

func TestSelfInitiated_MarkAndConsume(t *testing.T) {
	resetNetworkOverrideState(t)

	if consumeSelfInitiated("Ethernet", true) {
		t.Error("no marker set yet — must not match")
	}
	markSelfInitiated("Ethernet", true)
	if consumeSelfInitiated("Ethernet", false) {
		t.Error("wrong observed state must not match (mid-transition)")
	}
	if !consumeSelfInitiated("Ethernet", true) {
		t.Error("matching observed state must consume the marker")
	}
	if consumeSelfInitiated("Ethernet", true) {
		t.Error("marker must be cleared after being consumed once")
	}
}

func TestSelfInitiated_ExpiredMarkerIgnored(t *testing.T) {
	resetNetworkOverrideState(t)
	selfChangeTracker.mu.Lock()
	selfChangeTracker.pending["Ethernet"] = pendingSelfChange{expectEnabled: true, deadline: time.Now().Add(-time.Second)}
	selfChangeTracker.mu.Unlock()

	if consumeSelfInitiated("Ethernet", true) {
		t.Error("an expired marker must not match even if the state matches")
	}
}

// ── M4: pure gate decision ───────────────────────────────────────────────

func TestApplyNetworkOverrideGate_NoOverridePassthrough(t *testing.T) {
	w, e, deferred, clear := applyNetworkOverrideGate(false, nil, "Wi-Fi", "Ethernet", true, false)
	if !w || e || deferred != "" || clear {
		t.Errorf("no override: expected passthrough, got w=%v e=%v deferred=%q clear=%v", w, e, deferred, clear)
	}
}

// Case 6: a passive (non-explicit) push must protect the overridden adapter
// and leave the other adapter's intent untouched.
func TestApplyNetworkOverrideGate_PassiveRespectsOverride(t *testing.T) {
	ov := &networkOverride{Adapter: "Ethernet"}
	w, e, deferred, clear := applyNetworkOverrideGate(false, ov, "Wi-Fi", "Ethernet", true, true)
	if !w {
		t.Error("the non-overridden adapter's (wifi's) disable intent must be unaffected")
	}
	if e {
		t.Error("the overridden adapter's (ethernet's) disable intent must be cleared")
	}
	if deferred != "Ethernet" {
		t.Errorf("deferredAdapter = %q, want Ethernet", deferred)
	}
	if clear {
		t.Error("a passive push must never clear the override")
	}
}

// Case 7: an explicit push always clears the override and is obeyed in
// full, regardless of which adapter it would disable.
func TestApplyNetworkOverrideGate_ExplicitClearsAndObeys(t *testing.T) {
	ov := &networkOverride{Adapter: "Ethernet"}
	w, e, deferred, clear := applyNetworkOverrideGate(true, ov, "Wi-Fi", "Ethernet", true, true)
	if !w || !e {
		t.Errorf("explicit must obey both disable intents in full, got w=%v e=%v", w, e)
	}
	if deferred != "" {
		t.Errorf("explicit must never report a deferred adapter, got %q", deferred)
	}
	if !clear {
		t.Error("explicit with an active override must report shouldClear=true")
	}
}

// An explicit push with no override active must not spuriously report
// shouldClear (clearNetworkOverride is a safe no-op either way, but the
// pure function's contract should still be precise).
func TestApplyNetworkOverrideGate_ExplicitNoOverride(t *testing.T) {
	_, _, _, clear := applyNetworkOverrideGate(true, nil, "Wi-Fi", "Ethernet", true, true)
	if clear {
		t.Error("explicit with no override active must report shouldClear=false")
	}
}

// Case 12: an override on one adapter must never affect the other
// adapter's disable intent, even when both would otherwise be disabled.
func TestApplyNetworkOverrideGate_OnlyNamedAdapterProtected(t *testing.T) {
	ov := &networkOverride{Adapter: "Wi-Fi"}
	w, e, deferred, _ := applyNetworkOverrideGate(false, ov, "Wi-Fi", "Ethernet", true, true)
	if w {
		t.Error("Wi-Fi (the overridden adapter) must be protected")
	}
	if !e {
		t.Error("Ethernet (not overridden) must still be disabled as desired")
	}
	if deferred != "Wi-Fi" {
		t.Errorf("deferredAdapter = %q, want Wi-Fi", deferred)
	}
}

// An override that doesn't match either adapter currently needing a disable
// (e.g. stale, or for an adapter that isn't being touched this call) must
// be a pure passthrough.
func TestApplyNetworkOverrideGate_OverrideNotApplicableThisCall(t *testing.T) {
	ov := &networkOverride{Adapter: "Ethernet"}
	w, e, deferred, clear := applyNetworkOverrideGate(false, ov, "Wi-Fi", "Ethernet", true, false)
	if !w || e {
		t.Errorf("ethernet isn't being disabled this call, so the override has nothing to do: got w=%v e=%v", w, e)
	}
	if deferred != "" || clear {
		t.Errorf("got deferred=%q clear=%v, want both zero", deferred, clear)
	}
}

// ── M3: persistence + reboot detection ──────────────────────────────────

func TestNetworkOverrideFile_RoundTrip(t *testing.T) {
	withTempOverrideFile(t)
	ov := &networkOverride{Adapter: "Ethernet", Reason: "manual_enable", DetectedAt: time.Now().Truncate(time.Second), BootTickMs: 123456}

	if err := saveNetworkOverrideFile(ov); err != nil {
		t.Fatalf("save: %v", err)
	}
	loaded := loadNetworkOverrideFile()
	if loaded == nil || loaded.Adapter != ov.Adapter || loaded.BootTickMs != ov.BootTickMs {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", loaded, ov)
	}

	deleteNetworkOverrideFile()
	if loadNetworkOverrideFile() != nil {
		t.Error("file should be gone after delete")
	}
}

// Case 9: a missing or corrupt file must be treated as "no override," never
// fatal.
func TestNetworkOverrideFile_MissingOrCorrupt(t *testing.T) {
	withTempOverrideFile(t)
	if loadNetworkOverrideFile() != nil {
		t.Error("a never-written file must load as nil")
	}
	if err := os.WriteFile(overrideFile, []byte("{not json"), 0644); err != nil {
		t.Fatalf("write corrupt file: %v", err)
	}
	if loadNetworkOverrideFile() != nil {
		t.Error("a corrupt file must load as nil, not panic or error out")
	}
}

// Case 4: a service restart without a reboot (tick count only increased)
// must keep the override.
func TestInitNetworkOverride_ServiceRestartKeepsOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)

	ov := &networkOverride{Adapter: "Ethernet", Reason: "manual_enable", DetectedAt: time.Now(), BootTickMs: 100000}
	if err := saveNetworkOverrideFile(ov); err != nil {
		t.Fatalf("save: %v", err)
	}
	nowBootTickMs = func() uint64 { return 150000 } // same boot session, more uptime

	initNetworkOverride()

	if got := currentNetworkOverride(); got == nil || got.Adapter != "Ethernet" {
		t.Fatalf("override should survive a same-session restart, got %+v", got)
	}
}

// Case 5: a real reboot (fresh tick count less than the persisted value)
// must discard the override and remove the file.
func TestInitNetworkOverride_RebootClearsOverride(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)

	ov := &networkOverride{Adapter: "Ethernet", Reason: "manual_enable", DetectedAt: time.Now(), BootTickMs: 100000}
	if err := saveNetworkOverrideFile(ov); err != nil {
		t.Fatalf("save: %v", err)
	}
	nowBootTickMs = func() uint64 { return 5000 } // fresh boot, low uptime so far

	initNetworkOverride()

	if got := currentNetworkOverride(); got != nil {
		t.Fatalf("override must be discarded after a detected reboot, got %+v", got)
	}
	if loadNetworkOverrideFile() != nil {
		t.Error("the stale override file should have been removed")
	}
}

// Case 9 (Deep Freeze variant): file simply absent at startup — same "no
// override" outcome as a detected reboot, no error either way.
func TestInitNetworkOverride_MissingFileIsNoOp(t *testing.T) {
	resetNetworkOverrideState(t)
	withTempOverrideFile(t)
	initNetworkOverride()
	if got := currentNetworkOverride(); got != nil {
		t.Fatalf("no file should mean no override, got %+v", got)
	}
}

// ── desiredWants / last-known mode plumbing ─────────────────────────────

func TestDesiredWants(t *testing.T) {
	cases := []struct {
		mode          string
		wantWifi, eth bool
	}{
		{"wifi", true, false},
		{"ethernet", false, true},
		{"both", true, true},
		{"unknown", false, false},
	}
	for _, c := range cases {
		w, e := desiredWants(c.mode)
		if w != c.wantWifi || e != c.eth {
			t.Errorf("desiredWants(%q) = (%v,%v), want (%v,%v)", c.mode, w, e, c.wantWifi, c.eth)
		}
	}
}

func TestLastDesiredMode_DefaultsEmpty(t *testing.T) {
	resetNetworkOverrideState(t)
	if got := getLastDesiredMode(); got != "" {
		t.Errorf("fresh state should report \"\", got %q", got)
	}
	setLastDesiredMode("wifi")
	if got := getLastDesiredMode(); got != "wifi" {
		t.Errorf("got %q, want wifi", got)
	}
}
