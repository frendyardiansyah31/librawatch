package main

import (
	"context"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"syscall"
)

// defaultWifiTargetSSIDs and defaultWifiAllowedSSIDs are the fallback values
// used before the server's first wifi_config push arrives (e.g. very first
// boot before a WS connection has ever succeeded) — kept identical to the
// server's own defaults (server/db.go's InitDefaultSettings) so behavior is
// correct even offline.
var (
	defaultWifiTargetSSIDs  = []string{"UIII Library"}
	defaultWifiAllowedSSIDs = []string{"UIII CampusNet", "UIII CampusNet 2", "UIII Library", "UIII Library 2"}
)

// wifiConfig is the agent's in-memory copy of the server-configured SSID
// allowlist for the UIII Library auto-connect feature. TargetSSIDs are tried
// (in order — currently just one) when the adapter is connected to nothing;
// AllowedSSIDs are the SSIDs that are fine to stay connected to (not
// forgotten). No disk persistence — unlike PolicyCache, losing this on
// restart just means runWifiSSIDCheckOnce falls back to the hardcoded
// defaults above until the next server push, which is an acceptable gap for
// a one-shot, low-frequency check.
type wifiConfig struct {
	TargetSSIDs  []string
	AllowedSSIDs []string
}

var wifiConfigCache atomic.Pointer[wifiConfig]

// currentWifiConfig returns the active config, never nil.
func currentWifiConfig() *wifiConfig {
	if c := wifiConfigCache.Load(); c != nil {
		return c
	}
	return &wifiConfig{TargetSSIDs: defaultWifiTargetSSIDs, AllowedSSIDs: defaultWifiAllowedSSIDs}
}

// handleWifiConfig applies a server-pushed wifi_config message
// (server/hub.go's sendWifiConfigTo/BroadcastWifiConfig). Missing or empty
// fields are ignored rather than clearing the cache — Go's encoding/json
// omitempty drops a nil/empty slice from the wire message entirely (e.g. if
// the server-side settings JSON failed to parse), so treating an absent key
// as "no change" avoids wiping a previously-good config on a transient
// server-side hiccup.
func handleWifiConfig(msg map[string]interface{}) {
	cur := currentWifiConfig()
	next := wifiConfig{TargetSSIDs: cur.TargetSSIDs, AllowedSSIDs: cur.AllowedSSIDs}

	if raw, ok := msg["wifi_target_ssids"]; ok {
		if ssids := toStringSlice(raw); len(ssids) > 0 {
			next.TargetSSIDs = ssids
		}
	}
	if raw, ok := msg["wifi_allowed_ssids"]; ok {
		if ssids := toStringSlice(raw); len(ssids) > 0 {
			next.AllowedSSIDs = ssids
		}
	}

	wifiConfigCache.Store(&next)
	logMsg("INFO", "WifiSSID: config updated target=%v allowed=%v", next.TargetSSIDs, next.AllowedSSIDs)
}

func toStringSlice(v interface{}) []string {
	arr, ok := v.([]interface{})
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok && s != "" {
			out = append(out, s)
		}
	}
	return out
}

// runWifiSSIDCheckOnce is the whole feature: a single, one-shot reconcile
// pass, deliberately NOT run on a ticker (see agent/main.go's startup call
// and agent/network.go's post-enable-wifi hook for its two trigger points).
// Every branch logs its outcome (success and failure) so fleet behavior is
// visible in agent.log without needing a durable ack.
func runWifiSSIDCheckOnce(agentID, reason string) {
	_, found, enabled, err := getAdapterStatus(wifiAdapterName())
	if err != nil {
		logMsg("ERROR", "WifiSSID[%s]: adapter status check failed: %v", reason, err)
		return
	}
	if !found || !enabled {
		logMsg("INFO", "WifiSSID[%s]: wifi adapter not active, skip", reason)
		return
	}

	cfg := currentWifiConfig()
	ssid, err := getCurrentSSID()
	if err != nil {
		logMsg("ERROR", "WifiSSID[%s]: read current SSID failed: %v", reason, err)
		return
	}

	if ssid == "" {
		if len(cfg.TargetSSIDs) == 0 {
			logMsg("INFO", "WifiSSID[%s]: disconnected, no target SSID configured, skip", reason)
			return
		}
		target := cfg.TargetSSIDs[0]
		if err := connectSSID(target); err != nil {
			logMsg("ERROR", "WifiSSID[%s]: connect to %q failed: %v", reason, target, err)
			sendEvent(agentID, "wifi_ssid_action", map[string]interface{}{
				"action": "connect", "ssid": target, "status": "error", "detail": err.Error(),
			})
		} else {
			logMsg("INFO", "WifiSSID[%s]: connected to %q", reason, target)
			sendEvent(agentID, "wifi_ssid_action", map[string]interface{}{
				"action": "connect", "ssid": target, "status": "ok",
			})
		}
		return
	}

	if isAllowedSSID(ssid, cfg.AllowedSSIDs) {
		logMsg("INFO", "WifiSSID[%s]: already on allowed SSID %q, no-op", reason, ssid)
		return
	}

	if err := forgetSSID(ssid); err != nil {
		logMsg("ERROR", "WifiSSID[%s]: forget %q failed: %v", reason, ssid, err)
		sendEvent(agentID, "wifi_ssid_action", map[string]interface{}{
			"action": "forget", "ssid": ssid, "status": "error", "detail": err.Error(),
		})
	} else {
		logMsg("INFO", "WifiSSID[%s]: forgot disallowed SSID %q", reason, ssid)
		sendEvent(agentID, "wifi_ssid_action", map[string]interface{}{
			"action": "forget", "ssid": ssid, "status": "ok",
		})
	}
}

func isAllowedSSID(ssid string, allowed []string) bool {
	for _, a := range allowed {
		if strings.EqualFold(a, ssid) {
			return true
		}
	}
	return false
}

// runNetsh runs `netsh <args>` with a short timeout — same idiom as
// network.go's runNetPS, just invoking netsh directly instead of going
// through powershell.exe (netsh is a plain console command, no need for the
// PowerShell wrapper).
func runNetsh(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), networkPSTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "netsh", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}

	out, err := cmd.CombinedOutput()
	output := strings.TrimSpace(string(out))
	if ctx.Err() == context.DeadlineExceeded {
		return output, fmt.Errorf("timeout running: netsh %s", strings.Join(args, " "))
	}
	if err != nil {
		return output, fmt.Errorf("%v: %s", err, output)
	}
	return output, nil
}

// getCurrentSSID returns the SSID of the currently-connected WiFi network,
// or "" if the adapter is present but not connected to anything. Parses
// `netsh wlan show interfaces` English-locale output (see plan's noted risk:
// a non-English Windows install would need locale-aware parsing, unverified
// on this fleet as of writing).
func getCurrentSSID() (string, error) {
	out, err := runNetsh("wlan", "show", "interfaces")
	if err != nil {
		return "", err
	}

	var state, ssid string
	for _, line := range strings.Split(out, "\n") {
		parts := strings.SplitN(line, ":", 2)
		if len(parts) != 2 {
			continue
		}
		// Exact key match (not Contains) so "BSSID" never matches "SSID".
		key := strings.TrimSpace(parts[0])
		val := strings.TrimSpace(parts[1])
		switch key {
		case "State":
			state = val
		case "SSID":
			ssid = val
		}
	}

	if !strings.EqualFold(state, "connected") {
		return "", nil
	}
	return ssid, nil
}

// connectSSID joins ssid via an existing Windows WLAN profile of the same
// name. If the profile is missing (e.g. previously forgotten — see
// forgetSSID), it provisions ssid as an open network (provisionOpenProfile)
// and retries exactly once. This is the only retry anywhere in this feature
// and it is bounded: one extra attempt, never a loop, and only taken when the
// failure specifically looks like "no such profile" (isProfileNotFoundError)
// — any other connect failure (out of range, wrong auth, adapter busy, ...)
// is returned as-is, since provisioning again would never fix those.
func connectSSID(ssid string) error {
	out, err := tryConnectSSID(ssid)
	if err == nil {
		return nil
	}
	if !isProfileNotFoundError(out) {
		return err
	}

	logMsg("INFO", "WifiSSID: profile %q not found, auto-provisioning as open network", ssid)
	if provErr := provisionOpenProfile(ssid); provErr != nil {
		return fmt.Errorf("connect failed (%v); auto-provision also failed: %w", err, provErr)
	}
	logMsg("INFO", "WifiSSID: provisioned open profile %q, retrying connect", ssid)

	if _, retryErr := tryConnectSSID(ssid); retryErr != nil {
		return fmt.Errorf("connect failed even after auto-provisioning: %w", retryErr)
	}
	return nil
}

func tryConnectSSID(ssid string) (out string, err error) {
	out, err = runNetsh("wlan", "connect", "name="+ssid, "ssid="+ssid)
	if err != nil {
		return out, err
	}
	if !strings.Contains(strings.ToLower(out), "completed successfully") {
		return out, fmt.Errorf("unexpected netsh output: %s", out)
	}
	return out, nil
}

// isProfileNotFoundError reports whether a failed connectSSID's netsh output
// matches its "no such profile" wording — the one failure mode
// auto-provisioning can actually fix. English-locale netsh output only, same
// caveat as getCurrentSSID's parsing (unverified against a localized Windows
// install as of writing).
func isProfileNotFoundError(out string) bool {
	lower := strings.ToLower(out)
	return strings.Contains(lower, "no profile") || strings.Contains(lower, "not found")
}

// wlanOpenProfileXML is the minimal WLAN profile Windows accepts for an
// open (no password, no 802.1x) network — the only kind this agent ever
// provisions, since it never handles credentials.
const wlanOpenProfileXML = `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
    <name>%[1]s</name>
    <SSIDConfig><SSID><name>%[1]s</name></SSID></SSIDConfig>
    <connectionType>ESS</connectionType>
    <connectionMode>auto</connectionMode>
    <MSM><security>
        <authEncryption>
            <authentication>open</authentication>
            <encryption>none</encryption>
            <useOneX>false</useOneX>
        </authEncryption>
    </security></MSM>
</WLANProfile>`

// provisionOpenProfile creates a Windows WLAN profile for ssid as an open
// network via `netsh wlan add profile`, so a subsequent connectSSID retry
// has something to join. Safe to call even if ssid turns out to actually be
// secured (e.g. misconfigured wifi_target_ssids): the profile gets created,
// but the real network simply rejects the connection attempt for lacking
// proper auth — no credentials are ever generated, stored, or transmitted,
// so there's no security exposure, just a harmless failed retry.
func provisionOpenProfile(ssid string) error {
	xmlContent := fmt.Sprintf(wlanOpenProfileXML, xmlEscape(ssid))

	f, err := os.CreateTemp(agentBaseDir, "wifi_profile_*.xml")
	if err != nil {
		return fmt.Errorf("create profile file: %w", err)
	}
	path := f.Name()
	defer os.Remove(path)

	if _, err := f.WriteString(xmlContent); err != nil {
		f.Close()
		return fmt.Errorf("write profile file: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("close profile file: %w", err)
	}

	if _, err := runNetsh("wlan", "add", "profile", "filename="+path, "interface="+wifiAdapterName()); err != nil {
		return fmt.Errorf("netsh add profile failed: %w", err)
	}
	return nil
}

func xmlEscape(s string) string {
	var buf strings.Builder
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}

// forgetSSID disconnects from the current network and deletes its saved
// WLAN profile, so Windows can't silently rejoin it later using the same
// stored credentials/config.
func forgetSSID(ssid string) error {
	if _, err := runNetsh("wlan", "disconnect"); err != nil {
		return fmt.Errorf("disconnect failed: %w", err)
	}
	if _, err := runNetsh("wlan", "delete", "profile", "name="+ssid); err != nil {
		return fmt.Errorf("delete profile failed: %w", err)
	}
	return nil
}
