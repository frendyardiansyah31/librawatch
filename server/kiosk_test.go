package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	testAPIToken = "api-secret"
	testPCToken  = "pc-secret"
)

func kioskTestRouter(t *testing.T, apiToken, pcToken string) (*gin.Engine, *DB) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	db := openTestDB(t)
	if err := db.SetSetting(kioskAllowedHostsKey, `["checkin.example.org"]`); err != nil {
		t.Fatal(err)
	}
	r := gin.New()
	RegisterKioskRoutes(r, db, apiToken, pcToken, func(c *gin.Context) { c.Next() })
	return r, db
}

func kioskCall(r *gin.Engine, method, path, token, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func heartbeat(t *testing.T, r *gin.Engine, body string) kioskHeartbeatReply {
	t.Helper()
	w := kioskCall(r, http.MethodPost, "/api/v1/kiosk-heartbeat", testPCToken, body)
	if w.Code != http.StatusOK {
		t.Fatalf("heartbeat: %d %s", w.Code, w.Body)
	}
	var reply kioskHeartbeatReply
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	return reply
}

func listKiosks(t *testing.T, r *gin.Engine) []kioskView {
	t.Helper()
	w := kioskCall(r, http.MethodGet, "/api/v1/kiosks", testAPIToken, "")
	if w.Code != http.StatusOK {
		t.Fatalf("list: %d %s", w.Code, w.Body)
	}
	var views []kioskView
	if err := json.Unmarshal(w.Body.Bytes(), &views); err != nil {
		t.Fatal(err)
	}
	return views
}

func sendCommand(r *gin.Engine, pc, name string) *httptest.ResponseRecorder {
	return kioskCall(r, http.MethodPost, "/api/v1/kiosks/"+pc+"/command", testAPIToken,
		`{"name":"`+name+`","requestedBy":"staff"}`)
}

func TestKioskTokens(t *testing.T) {
	r, _ := kioskTestRouter(t, testAPIToken, testPCToken)
	cases := []struct{ name, method, path, token string }{
		{"heartbeat without token", http.MethodPost, "/api/v1/kiosk-heartbeat", ""},
		{"heartbeat with api token", http.MethodPost, "/api/v1/kiosk-heartbeat", testAPIToken},
		{"list with pc token", http.MethodGet, "/api/v1/kiosks", testPCToken},
		{"command with pc token", http.MethodPost, "/api/v1/kiosks/PC-1/command", testPCToken},
		{"config with wrong token", http.MethodPut, "/api/v1/kiosks/PC-1/config", "nope"},
	}
	for _, tc := range cases {
		if w := kioskCall(r, tc.method, tc.path, tc.token, `{"pcName":"PC-1"}`); w.Code != http.StatusUnauthorized {
			t.Errorf("%s: got %d, want 401", tc.name, w.Code)
		}
	}
}

func TestKioskEmptyOrSharedTokenIsRejected(t *testing.T) {
	empty, _ := kioskTestRouter(t, "", "")
	for _, path := range []string{"/api/v1/kiosks", "/api/v1/kiosk-heartbeat"} {
		method := http.MethodGet
		if strings.HasSuffix(path, "heartbeat") {
			method = http.MethodPost
		}
		req := httptest.NewRequest(method, path, strings.NewReader(`{}`))
		req.Header.Set("Authorization", "Bearer ")
		w := httptest.NewRecorder()
		empty.ServeHTTP(w, req)
		if w.Code != http.StatusUnauthorized {
			t.Errorf("%s with empty configured token: got %d, want 401", path, w.Code)
		}
	}

	shared, _ := kioskTestRouter(t, "same", "same")
	if w := kioskCall(shared, http.MethodGet, "/api/v1/kiosks", "same", ""); w.Code != http.StatusUnauthorized {
		t.Errorf("shared token on management API: got %d, want 401", w.Code)
	}
}

func TestKioskConfigRoundTrip(t *testing.T) {
	r, db := kioskTestRouter(t, testAPIToken, testPCToken)

	first := heartbeat(t, r, `{"pcName":"pc-1","url":"https://checkin.example.org/#k=SECRET"}`)
	if first.Config != nil || first.Command != nil {
		t.Fatalf("unmanaged PC got %+v", first)
	}
	views := listKiosks(t, r)
	if len(views) != 1 || views[0].Name != "PC-1" || !views[0].Online || views[0].Config != nil {
		t.Fatalf("unexpected list %+v", views)
	}
	if views[0].URL != "https://checkin.example.org/" {
		t.Errorf("fragment must not be stored, got %q", views[0].URL)
	}

	w := kioskCall(r, http.MethodPut, "/api/v1/kiosks/PC-1/config", testAPIToken,
		`{"enabled":false,"url":"https://checkin.example.org/lobby","idleSeconds":120,"requestedBy":"staff"}`)
	if w.Code != http.StatusOK {
		t.Fatalf("set config: %d %s", w.Code, w.Body)
	}

	reply := heartbeat(t, r, `{"pcName":"PC-1"}`)
	want := kioskConfig{Version: 1, Enabled: false, URL: "https://checkin.example.org/lobby", IdleSeconds: 120}
	if reply.Config == nil || *reply.Config != want {
		t.Fatalf("config = %+v, want %+v", reply.Config, want)
	}

	logs, err := db.GetAuditLogs(10)
	if err != nil || len(logs) != 1 || logs[0].Action != "kiosk_config" || logs[0].Target != "PC-1" {
		t.Errorf("audit log = %+v, err %v", logs, err)
	}
}

func TestKioskConfigValidation(t *testing.T) {
	r, _ := kioskTestRouter(t, testAPIToken, testPCToken)
	heartbeat(t, r, `{"pcName":"PC-1"}`)

	const ok = "https://checkin.example.org/"
	bad := map[string]string{
		"http":          `{"enabled":true,"url":"http://checkin.example.org/","idleSeconds":60}`,
		"other host":    `{"enabled":true,"url":"https://evil.example.org/","idleSeconds":60}`,
		"fragment":      `{"enabled":true,"url":"` + ok + `#k=x","idleSeconds":60}`,
		"user info":     `{"enabled":true,"url":"https://a:b@checkin.example.org/","idleSeconds":60}`,
		"space":         `{"enabled":true,"url":"` + ok + ` --private","idleSeconds":60}`,
		"idle too low":  `{"enabled":true,"url":"` + ok + `","idleSeconds":9}`,
		"idle too high": `{"enabled":true,"url":"` + ok + `","idleSeconds":86401}`,
		"no enabled":    `{"url":"` + ok + `","idleSeconds":60}`,
		"not json":      `nope`,
	}
	for name, body := range bad {
		if w := kioskCall(r, http.MethodPut, "/api/v1/kiosks/PC-1/config", testAPIToken, body); w.Code != http.StatusBadRequest {
			t.Errorf("%s: got %d, want 400", name, w.Code)
		}
	}

	w := kioskCall(r, http.MethodPut, "/api/v1/kiosks/PC-9/config", testAPIToken,
		`{"enabled":true,"url":"`+ok+`","idleSeconds":60}`)
	if w.Code != http.StatusNotFound {
		t.Errorf("unknown PC: got %d, want 404", w.Code)
	}
}

func TestValidateKioskURL(t *testing.T) {
	allowed := []string{"checkin.example.org", "http://10.0.0.5:3002"}
	cases := map[string]bool{
		"https://checkin.example.org/lobby": true,
		"http://10.0.0.5:3002":              true,
		"http://10.0.0.5:3002/visitor":      true,
		"http://checkin.example.org/":       false, // host entries are https only
		"https://10.0.0.5:3002/":            false, // http entries are http only
		"http://10.0.0.5/":                  false, // other port
		"http://10.0.0.5:8080/":             false,
		"http://10.0.0.50:3002/":            false,
		"ftp://10.0.0.5:3002/":              false,
		"http://10.0.0.5:3002/#k=x":         false,
	}
	for raw, want := range cases {
		if got := validateKioskURL(raw, allowed) == nil; got != want {
			t.Errorf("%s: allowed = %v, want %v", raw, got, want)
		}
	}
}

func TestKioskCommandDeliveredOnce(t *testing.T) {
	r, _ := kioskTestRouter(t, testAPIToken, testPCToken)
	heartbeat(t, r, `{"pcName":"PC-1"}`)
	heartbeat(t, r, `{"pcName":"PC-2"}`)

	if w := sendCommand(r, "PC-1", "format_disk"); w.Code != http.StatusBadRequest {
		t.Fatalf("unknown command: got %d, want 400", w.Code)
	}
	if w := sendCommand(r, "PC-9", "reopen_browser"); w.Code != http.StatusNotFound {
		t.Fatalf("unknown PC: got %d, want 404", w.Code)
	}
	if w := sendCommand(r, "PC-1", "reopen_browser"); w.Code != http.StatusOK {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	if w := sendCommand(r, "PC-1", "restart_app"); w.Code != http.StatusConflict {
		t.Fatalf("second command while pending: got %d, want 409", w.Code)
	}

	if other := heartbeat(t, r, `{"pcName":"PC-2"}`); other.Command != nil {
		t.Fatalf("PC-2 received PC-1's command")
	}
	reply := heartbeat(t, r, `{"pcName":"PC-1"}`)
	if reply.Command == nil || reply.Command.Name != "reopen_browser" {
		t.Fatalf("command = %+v", reply.Command)
	}
	// The reply may have been lost; the command must still not be sent again.
	if again := heartbeat(t, r, `{"pcName":"PC-1"}`); again.Command != nil {
		t.Fatalf("command delivered twice")
	}

	heartbeat(t, r, `{"pcName":"PC-1","commandResult":{"id":"wrong-id","ok":true}}`)
	if got := listKiosks(t, r)[0].Command.Status; got != "delivered" {
		t.Fatalf("result with a wrong id changed status to %q", got)
	}
	heartbeat(t, r, `{"pcName":"PC-1","commandResult":{"id":"`+reply.Command.ID+`","ok":false,"error":"firefox not found"}}`)
	cmd := listKiosks(t, r)[0].Command
	if cmd.Status != "error" || cmd.Error != "firefox not found" {
		t.Fatalf("command = %+v", cmd)
	}
}

func TestKioskCommandExpires(t *testing.T) {
	r, db := kioskTestRouter(t, testAPIToken, testPCToken)
	heartbeat(t, r, `{"pcName":"PC-1"}`)
	if w := sendCommand(r, "PC-1", "reopen_browser"); w.Code != http.StatusOK {
		t.Fatalf("create: %d %s", w.Code, w.Body)
	}
	old := fmtTime(nowWIB().Add(-2 * kioskCommandTTL))
	if _, err := db.Exec(`UPDATE kiosk_pcs SET command_at = ?, last_seen_at = ?`, old, old); err != nil {
		t.Fatal(err)
	}

	view := listKiosks(t, r)[0]
	if view.Command.Status != "expired" || view.Online {
		t.Fatalf("view = %+v, command = %+v", view, view.Command)
	}
	if reply := heartbeat(t, r, `{"pcName":"PC-1"}`); reply.Command != nil {
		t.Fatalf("expired command was delivered")
	}
	if w := sendCommand(r, "PC-1", "restart_app"); w.Code != http.StatusOK {
		t.Fatalf("new command after expiry: %d %s", w.Code, w.Body)
	}
	if time.Since(*listKiosks(t, r)[0].LastSeen) > time.Minute {
		t.Errorf("heartbeat did not refresh lastSeen")
	}
}
