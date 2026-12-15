package main

// Remote management of the reception check-in PCs. The C# kiosk app polls
// POST /api/v1/kiosk-heartbeat; Next.js manages the PCs through /api/v1/kiosks.
// It is independent of the agents table, the WebSocket hub and the deploy
// queue. Design: docs/RECEPTION-PC-MANAGEMENT-ARCHITECTURE.md.

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

const (
	kioskOnlineWindow = 20 * time.Second // the PC polls every 5 s
	kioskCommandTTL   = 60 * time.Second // an unclaimed command older than this is never sent

	// Same limits as KioskSettings in the C# app.
	kioskMinIdleSeconds = 10
	kioskMaxIdleSeconds = 86400

	kioskMaxBody = 16 << 10
	kioskMaxURL  = 500

	kioskAllowedHostsKey = "kiosk_allowed_hosts" // settings table, JSON array
)

// kioskCommands is the whole command surface. Nothing else is accepted, and no
// command carries a path or arguments.
var kioskCommands = map[string]bool{"reopen_browser": true, "restart_app": true}

var kioskNamePattern = regexp.MustCompile(`^[A-Z0-9_.-]{1,63}$`)

// RegisterKioskRoutes mounts the kiosk endpoints. Each side has its own static
// bearer token, and an empty token rejects every request. The heartbeat is not
// behind adminMiddleware because kiosk PCs are not admin machines.
func RegisterKioskRoutes(r *gin.Engine, db *DB, apiToken, pcToken string, adminMiddleware gin.HandlerFunc) {
	if apiToken != "" && apiToken == pcToken {
		slog.Error("kiosk_api_token and kiosk_pc_token must differ; kiosk management API disabled")
		apiToken = ""
	}

	r.POST("/api/v1/kiosk-heartbeat", bearerToken(pcToken), handleKioskHeartbeat(db))

	admin := r.Group("/api/v1/kiosks", adminMiddleware, bearerToken(apiToken))
	admin.GET("", handleListKiosks(db))
	admin.PUT("/:name/config", handleSetKioskConfig(db))
	admin.POST("/:name/command", handleCreateKioskCommand(db))
}

func bearerToken(want string) gin.HandlerFunc {
	return func(c *gin.Context) {
		got, ok := strings.CutPrefix(c.GetHeader("Authorization"), "Bearer ")
		if want == "" || !ok || subtle.ConstantTimeCompare([]byte(got), []byte(want)) != 1 {
			c.AbortWithStatusJSON(http.StatusUnauthorized, gin.H{"error": "unauthorized"})
			return
		}
		c.Next()
	}
}

// ── Heartbeat (kiosk PC) ───────────────────────────────────────────────────

type kioskHeartbeat struct {
	PCName         string              `json:"pcName"`
	AppVersion     string              `json:"appVersion"`
	AppliedVersion int                 `json:"appliedVersion"`
	URL            string              `json:"url"`
	BrowserRunning bool                `json:"browserRunning"`
	ConfigError    string              `json:"configError"`
	CommandResult  *kioskCommandResult `json:"commandResult"`
}

type kioskCommandResult struct {
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Error string `json:"error"`
}

type kioskConfig struct {
	Version     int    `json:"version"`
	Enabled     bool   `json:"enabled"`
	URL         string `json:"url"`
	IdleSeconds int    `json:"idleSeconds"`
}

type kioskCommandRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type kioskHeartbeatReply struct {
	Config  *kioskConfig     `json:"config"`  // null until an admin saves a config
	Command *kioskCommandRef `json:"command"` // null when there is nothing to do
}

func handleKioskHeartbeat(db *DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		var hb kioskHeartbeat
		if !bindKioskJSON(c, &hb) {
			return
		}
		name, ok := normalizeKioskName(hb.PCName)
		if !ok {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid pcName"})
			return
		}
		hb.PCName = name
		// The check-in token lives in the URL fragment; never store it.
		hb.URL, _, _ = strings.Cut(hb.URL, "#")
		hb.URL = truncate(hb.URL, kioskMaxURL)
		hb.AppVersion = truncate(hb.AppVersion, 20)
		hb.ConfigError = truncate(hb.ConfigError, 255)
		if hb.CommandResult != nil {
			hb.CommandResult.Error = truncate(hb.CommandResult.Error, 255)
		}

		now := nowWIB()
		pc, claimed, err := db.RecordKioskHeartbeat(hb, now, now.Add(-kioskCommandTTL))
		if err != nil {
			kioskServerError(c, "kiosk heartbeat", err)
			return
		}

		var reply kioskHeartbeatReply
		if pc.ConfigVersion > 0 {
			reply.Config = &kioskConfig{pc.ConfigVersion, pc.Enabled, pc.TargetURL, pc.IdleSeconds}
		}
		if claimed {
			reply.Command = &kioskCommandRef{pc.CommandID, pc.Command}
		}
		c.JSON(http.StatusOK, reply)
	}
}

// ── Management (Next.js) ───────────────────────────────────────────────────

type kioskView struct {
	Name           string            `json:"name"`
	Online         bool              `json:"online"`
	LastSeen       *time.Time        `json:"lastSeen"`
	AppVersion     string            `json:"appVersion"`
	BrowserRunning bool              `json:"browserRunning"`
	URL            string            `json:"url"`
	Config         *kioskConfig      `json:"config"`
	AppliedVersion int               `json:"appliedVersion"`
	ConfigError    string            `json:"configError"`
	UpdatedBy      string            `json:"updatedBy"`
	Command        *kioskCommandView `json:"command"`
}

type kioskCommandView struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	Status    string     `json:"status"` // pending | delivered | ok | error | expired
	Error     string     `json:"error"`
	CreatedAt *time.Time `json:"createdAt"`
}

func newKioskView(pc KioskPC, now time.Time) kioskView {
	v := kioskView{
		Name:           pc.Name,
		Online:         !pc.LastSeen.IsZero() && now.Sub(pc.LastSeen) < kioskOnlineWindow,
		LastSeen:       timeOrNil(pc.LastSeen),
		AppVersion:     pc.AppVersion,
		BrowserRunning: pc.BrowserRunning,
		URL:            pc.ReportedURL,
		AppliedVersion: pc.AppliedVersion,
		ConfigError:    pc.ConfigError,
		UpdatedBy:      pc.UpdatedBy,
	}
	if pc.ConfigVersion > 0 {
		v.Config = &kioskConfig{pc.ConfigVersion, pc.Enabled, pc.TargetURL, pc.IdleSeconds}
	}
	if pc.CommandID != "" {
		status := pc.CommandStatus
		if status == "pending" && now.Sub(pc.CommandAt) > kioskCommandTTL {
			status = "expired"
		}
		v.Command = &kioskCommandView{pc.CommandID, pc.Command, status, pc.CommandError, timeOrNil(pc.CommandAt)}
	}
	return v
}

func handleListKiosks(db *DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		pcs, err := db.ListKioskPCs()
		if err != nil {
			kioskServerError(c, "list kiosks", err)
			return
		}
		now := nowWIB()
		views := make([]kioskView, 0, len(pcs))
		for _, pc := range pcs {
			views = append(views, newKioskView(pc, now))
		}
		c.JSON(http.StatusOK, views)
	}
}

func handleSetKioskConfig(db *DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		var req struct {
			Enabled     *bool  `json:"enabled"` // pointer: a missing field must not mean "disable"
			URL         string `json:"url"`
			IdleSeconds int    `json:"idleSeconds"`
			RequestedBy string `json:"requestedBy"`
		}
		if !bindKioskJSON(c, &req) {
			return
		}
		name, ok := existingKiosk(c, db)
		if !ok {
			return
		}
		if req.Enabled == nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "enabled is required"})
			return
		}
		if req.IdleSeconds < kioskMinIdleSeconds || req.IdleSeconds > kioskMaxIdleSeconds {
			c.JSON(http.StatusBadRequest, gin.H{"error": "idleSeconds must be between 10 and 86400"})
			return
		}
		allowed, err := kioskAllowedHosts(db)
		if err != nil {
			kioskServerError(c, "read kiosk allowed hosts", err)
			return
		}
		if err := validateKioskURL(req.URL, allowed); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		by := truncate(req.RequestedBy, 100)
		version, err := db.SetKioskConfig(name, *req.Enabled, req.URL, req.IdleSeconds, by, nowWIB())
		if err != nil {
			kioskServerError(c, "set kiosk config", err)
			return
		}
		detail, _ := json.Marshal(gin.H{"by": by, "enabled": *req.Enabled, "url": req.URL, "idleSeconds": req.IdleSeconds, "version": version})
		db.InsertAuditLog("kiosk_config", name, string(detail), c.ClientIP())
		c.JSON(http.StatusOK, gin.H{"configVersion": version})
	}
}

func handleCreateKioskCommand(db *DB) gin.HandlerFunc {
	return func(c *gin.Context) {
		var req struct {
			Name        string `json:"name"`
			RequestedBy string `json:"requestedBy"`
		}
		if !bindKioskJSON(c, &req) {
			return
		}
		pcName, ok := existingKiosk(c, db)
		if !ok {
			return
		}
		if !kioskCommands[req.Name] {
			c.JSON(http.StatusBadRequest, gin.H{"error": "unknown command"})
			return
		}

		now := nowWIB()
		id := generateJobID()
		created, err := db.SetKioskCommand(pcName, req.Name, id, now, now.Add(-kioskCommandTTL))
		if err != nil {
			kioskServerError(c, "create kiosk command", err)
			return
		}
		if !created {
			c.JSON(http.StatusConflict, gin.H{"error": "a command is still waiting for this PC"})
			return
		}
		detail, _ := json.Marshal(gin.H{"by": truncate(req.RequestedBy, 100), "command": req.Name, "commandId": id})
		db.InsertAuditLog("kiosk_command", pcName, string(detail), c.ClientIP())
		c.JSON(http.StatusOK, gin.H{"commandId": id, "status": "pending", "expiresAt": now.Add(kioskCommandTTL)})
	}
}

// ── Helpers ────────────────────────────────────────────────────────────────

// existingKiosk resolves the :name path parameter, writing the error response
// itself when the PC has never sent a heartbeat.
func existingKiosk(c *gin.Context, db *DB) (string, bool) {
	name, ok := normalizeKioskName(c.Param("name"))
	if ok {
		exists, err := db.KioskPCExists(name)
		if err != nil {
			kioskServerError(c, "look up kiosk", err)
			return "", false
		}
		ok = exists
	}
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "kiosk not found"})
	}
	return name, ok
}

// normalizeKioskName upper-cases the name: Windows computer names are
// case-insensitive, so "Pc-1" and "PC-1" must be the same row.
func normalizeKioskName(name string) (string, bool) {
	name = strings.ToUpper(strings.TrimSpace(name))
	return name, kioskNamePattern.MatchString(name)
}

func kioskAllowedHosts(db *DB) ([]string, error) {
	raw, err := db.GetSetting(kioskAllowedHostsKey)
	if err != nil || raw == "" {
		return nil, err
	}
	var hosts []string
	if err := json.Unmarshal([]byte(raw), &hosts); err != nil {
		return nil, err
	}
	return hosts, nil
}

// validateKioskURL accepts only a page listed in kiosk_allowed_hosts. An entry
// is either a host name, which allows https on that host, or "http://host:port",
// which allows plain http for exactly that address (a LAN server without TLS).
// A fragment is rejected because the kiosk app appends its own check-in token there.
func validateKioskURL(raw string, allowed []string) error {
	if len(raw) == 0 || len(raw) > kioskMaxURL || strings.ContainsAny(raw, " \t\r\n\"") {
		return errors.New("invalid url")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Hostname() == "" {
		return errors.New("url must be an absolute http or https url")
	}
	if u.User != nil || strings.Contains(raw, "#") {
		return errors.New("url must not contain user info or a fragment")
	}
	for _, entry := range allowed {
		if address, plain := strings.CutPrefix(entry, "http://"); plain {
			if u.Scheme == "http" && strings.EqualFold(u.Host, strings.TrimSuffix(address, "/")) {
				return nil
			}
		} else if u.Scheme == "https" && strings.EqualFold(u.Hostname(), entry) {
			return nil
		}
	}
	return errors.New("url is not allowed: add it to kiosk_allowed_hosts (plain http needs an \"http://host:port\" entry)")
}

func bindKioskJSON(c *gin.Context, into any) bool {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, kioskMaxBody)
	if err := c.ShouldBindJSON(into); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "invalid request body"})
		return false
	}
	return true
}

func kioskServerError(c *gin.Context, action string, err error) {
	slog.Error(action+" failed", "error", err)
	c.JSON(http.StatusInternalServerError, gin.H{"error": "internal error"})
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	return strings.ToValidUTF8(s[:max], "")
}

func timeOrNil(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}
