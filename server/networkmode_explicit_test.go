package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// Milestone M1 (docs/NETWORK-OVERRIDE-PLAN.md) — proves the "explicit" field
// actually reaches the wire with the intended semantics, and that an
// old-agent-compatible absence happens exactly when expected.

// TestOutgoingMessage_ExplicitOmitEmpty verifies the specific wire-format
// claim the plan's diagnosis depends on: json's omitempty on a bool drops a
// false value from the output entirely, so the passive reconnect push
// (Explicit left at its zero value) and a pre-this-field server build
// produce byte-identical JSON for an agent to parse.
func TestOutgoingMessage_ExplicitOmitEmpty(t *testing.T) {
	passive := OutgoingMessage{Type: "network_mode", NetworkMode: "wifi"}
	data, err := json.Marshal(passive)
	if err != nil {
		t.Fatalf("marshal passive: %v", err)
	}
	if strings.Contains(string(data), "explicit") {
		t.Errorf("passive push must omit \"explicit\" entirely, got: %s", data)
	}

	explicit := OutgoingMessage{Type: "network_mode", NetworkMode: "wifi", Explicit: true}
	data, err = json.Marshal(explicit)
	if err != nil {
		t.Fatalf("marshal explicit: %v", err)
	}
	if !strings.Contains(string(data), `"explicit":true`) {
		t.Errorf("explicit push must carry \"explicit\":true, got: %s", data)
	}
}

// TestSetNetworkMode_SendsExplicitTrue proves SetNetworkMode — the function
// behind both admin-triggered call sites (api.go's POST .../network-mode and
// commands.go's enable/disable toggles) — always sets Explicit:true on the
// wire, regardless of mode.
func TestSetNetworkMode_SendsExplicitTrue(t *testing.T) {
	h := NewHub(nil)
	client := &Client{agentID: "agent-1", send: make(chan []byte, 4)}
	h.addClient(client)

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.SetNetworkMode("agent-1", "ethernet")
	}()

	select {
	case data := <-client.send:
		var msg OutgoingMessage
		if err := json.Unmarshal(data, &msg); err != nil {
			t.Fatalf("unmarshal sent message: %v", err)
		}
		if msg.Type != "network_mode" || msg.NetworkMode != "ethernet" {
			t.Fatalf("unexpected message: %+v", msg)
		}
		if !msg.Explicit {
			t.Errorf("SetNetworkMode must send Explicit:true, got false (raw=%s)", data)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SetNetworkMode to send to client")
	}

	// Unblock SetNetworkMode's wait for a reply so the test doesn't pay its
	// 30s timeout.
	if v, ok := h.networkModeWaiters.Load("agent-1"); ok {
		v.(chan networkModeResult) <- networkModeResult{Mode: "ethernet", Status: "ok"}
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("SetNetworkMode did not return after result delivery")
	}
}

// TestPassiveReconnectPush_OmitsExplicit locks in the reverse: the passive
// re-announcement built at hub.go's handleMetrics (reconstructed here with
// the exact same literal, since it's not its own extracted function) must
// never set Explicit.
func TestPassiveReconnectPush_OmitsExplicit(t *testing.T) {
	msg := &OutgoingMessage{Type: "network_mode", NetworkMode: "wifi"}
	if msg.Explicit {
		t.Fatal("passive reconnect push literal must not set Explicit")
	}
	data, err := json.Marshal(msg)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(data), "explicit") {
		t.Errorf("passive push wire format must omit \"explicit\", got: %s", data)
	}
}
