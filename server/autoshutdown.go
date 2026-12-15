package main

// Auto shutdown: outside operating hours the server sends an ordinary "exec"
// deploy job to every connected, non-exempt PC. The agent needs nothing new.
// Design notes: docs/AUTO-SHUTDOWN-PLAN.md.

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"time"
)

const (
	autoShutdownCreatedBy = "auto-shutdown"
	autoShutdownAlertType = "auto_shutdown_failed"

	// The countdown is also how long before closing the command goes out.
	autoShutdownCountdown = 5 * time.Minute
	psAutoShutdown        = "shutdown.exe /s /f /t 300 /c 'The library is closing. This PC will shut down in 5 minutes. Save your work.'"

	autoShutdownTick         = time.Minute
	autoShutdownStartupGrace = 3 * time.Minute  // let agents reconnect after a server restart
	autoShutdownResendGap    = 15 * time.Minute // must exceed the countdown
	autoShutdownExpiry       = 2 * time.Minute  // an undelivered command dies quickly
	autoShutdownVerifyAfter  = 7 * time.Minute  // countdown + heartbeat timeout
	autoShutdownAlertGap     = time.Hour

	maxOpenGraceMinutes = 180
	maxExemptReasonLen  = 200
)

const (
	settingAutoShutdownEnabled  = "auto_shutdown_enabled"
	settingAutoShutdownSchedule = "auto_shutdown_schedule"
	settingAutoShutdownGrace    = "auto_shutdown_open_grace_minutes"

	defaultAutoShutdownSchedule = `[{"day":1,"open":"09:00","close":"21:00"},{"day":2,"open":"09:00","close":"21:00"},{"day":3,"open":"09:00","close":"21:00"},{"day":4,"open":"09:00","close":"21:00"},{"day":5,"open":"09:00","close":"21:00"},{"day":6,"open":"09:00","close":"16:00"}]`
)

// openDay is one open weekday. Day follows time.Weekday (0 = Sunday); a day
// with no entry is closed.
type openDay struct {
	Day   int    `json:"day"`
	Open  string `json:"open"`
	Close string `json:"close"`
}

// clockOn places an "HH:MM" string on the date of day.
func clockOn(day time.Time, hhmm string) (time.Time, error) {
	t, err := time.Parse("15:04", hhmm)
	if err != nil {
		return time.Time{}, fmt.Errorf("invalid time %q, want HH:MM", hhmm)
	}
	return time.Date(day.Year(), day.Month(), day.Day(), t.Hour(), t.Minute(), 0, 0, day.Location()), nil
}

func parseSchedule(raw string) ([]openDay, error) {
	var days []openDay
	if err := json.Unmarshal([]byte(raw), &days); err != nil {
		return nil, fmt.Errorf("invalid schedule: %w", err)
	}
	seen := map[int]bool{}
	for _, d := range days {
		if d.Day < 0 || d.Day > 6 || seen[d.Day] {
			return nil, fmt.Errorf("invalid or repeated day %d (0=Sunday .. 6=Saturday)", d.Day)
		}
		seen[d.Day] = true
		open, err := clockOn(time.Time{}, d.Open)
		if err != nil {
			return nil, err
		}
		closing, err := clockOn(time.Time{}, d.Close)
		if err != nil {
			return nil, err
		}
		if !open.Before(closing) {
			return nil, fmt.Errorf("day %d: open must be before close", d.Day)
		}
	}
	return days, nil
}

func scheduleFor(days []openDay, weekday time.Weekday) (openDay, bool) {
	for _, d := range days {
		if d.Day == int(weekday) {
			return d, true
		}
	}
	return openDay{}, false
}

// outsideHours reports whether PCs should be off at now. The open period runs
// from (open - grace) to (close - countdown). An empty schedule never shuts
// anything down, so unticking every day can't turn into a 24/7 sweep.
func outsideHours(now time.Time, days []openDay, grace time.Duration) bool {
	if len(days) == 0 {
		return false
	}
	now = now.In(wibLoc)
	d, ok := scheduleFor(days, now.Weekday())
	if !ok {
		return true
	}
	open, err1 := clockOn(now, d.Open)
	closing, err2 := clockOn(now, d.Close)
	if err1 != nil || err2 != nil {
		return false
	}
	return now.Before(open.Add(-grace)) || !now.Before(closing.Add(-autoShutdownCountdown))
}

// closedSince returns when the current closed period started: the latest
// (close - countdown) at or before now.
func closedSince(now time.Time, days []openDay) time.Time {
	now = now.In(wibLoc)
	for back := 0; back <= 7; back++ {
		date := now.AddDate(0, 0, -back)
		d, ok := scheduleFor(days, date.Weekday())
		if !ok {
			continue
		}
		closing, err := clockOn(date, d.Close)
		if err != nil {
			continue
		}
		if start := closing.Add(-autoShutdownCountdown); !start.After(now) {
			return start
		}
	}
	return now.AddDate(0, 0, -7)
}

// isExempt reports whether an exception is in force today. An empty until date
// means permanent; otherwise the exception covers that date too.
func isExempt(a AgentWithMetrics, now time.Time) bool {
	return a.AutoShutdownExempt &&
		(a.AutoShutdownExemptUntil == "" || a.AutoShutdownExemptUntil >= now.In(wibLoc).Format("2006-01-02"))
}

// validateAutoShutdownSettings checks whichever auto shutdown keys a
// POST /api/settings request carries.
func validateAutoShutdownSettings(req map[string]interface{}) error {
	if v, ok := req[settingAutoShutdownSchedule]; ok {
		raw, isString := v.(string)
		if !isString {
			b, err := json.Marshal(v)
			if err != nil {
				return err
			}
			raw = string(b)
		}
		if _, err := parseSchedule(raw); err != nil {
			return err
		}
	}
	if v, ok := req[settingAutoShutdownGrace]; ok {
		// Not parseIntSetting: it treats 0 as unset, and 0 is valid here.
		minutes, err := strconv.Atoi(fmt.Sprintf("%v", v))
		if err != nil || minutes < 0 || minutes > maxOpenGraceMinutes {
			return fmt.Errorf("%s must be 0-%d", settingAutoShutdownGrace, maxOpenGraceMinutes)
		}
	}
	return nil
}

// openGrace is how long before opening a PC may already be on.
func openGrace(settings map[string]string) time.Duration {
	minutes, err := strconv.Atoi(settings[settingAutoShutdownGrace])
	if err != nil {
		minutes = 30
	}
	return time.Duration(minutes) * time.Minute
}

// runAutoShutdown does one scheduler pass. It sends nothing unless the feature
// is enabled and now is outside operating hours.
func runAutoShutdown(db *DB, hub *Hub, deployer *Deployer, now time.Time) error {
	settings, err := db.GetAllSettings()
	if err != nil {
		return err
	}
	if !parseBoolSetting(settings[settingAutoShutdownEnabled]) {
		return nil
	}
	days, err := parseSchedule(settings[settingAutoShutdownSchedule])
	if err != nil {
		return err
	}
	if !outsideHours(now, days, openGrace(settings)) {
		return nil
	}

	agents, err := db.GetAllAgents()
	if err != nil {
		return err
	}
	recent, err := db.RecentAutoShutdownAgents(now.Add(-autoShutdownResendGap))
	if err != nil {
		return err
	}
	// Skipped PCs are recorded only on the first run of a closed period,
	// otherwise the history fills up with the same offline PCs all night.
	ran, err := db.HasAutoShutdownJobSince(closedSince(now, days))
	if err != nil {
		return err
	}
	firstRun := !ran

	var rows []DeployResult
	var targets, pending []string
	add := func(agentID, status, output string) {
		rows = append(rows, DeployResult{AgentID: agentID, Status: status, Output: output})
		targets = append(targets, agentID)
	}
	for _, a := range agents {
		switch {
		case isExempt(a, now):
			if firstRun {
				add(a.ID, "skipped_exempt", a.AutoShutdownExemptReason)
			}
		case !hub.IsOnline(a.ID):
			if firstRun {
				add(a.ID, "skipped_offline", "PC offline")
			}
		case !recent[a.ID]:
			add(a.ID, "pending", "")
			pending = append(pending, a.ID)
		}
	}
	if len(rows) == 0 || (!firstRun && len(pending) == 0) {
		return nil
	}

	targetsJSON, _ := json.Marshal(targets)
	expireAt := now.Add(autoShutdownExpiry)
	job := &DeployJob{
		ID:        generateJobID(),
		Type:      "exec",
		Payload:   psAutoShutdown,
		Targets:   string(targetsJSON),
		Status:    "pending",
		ExpireAt:  &expireAt,
		CreatedBy: autoShutdownCreatedBy,
		CreatedAt: now,
	}
	if err := db.InsertDeployJob(job); err != nil {
		return fmt.Errorf("insert job: %w", err)
	}
	// All rows go in before anything is sent, so a fast reply can't mark the
	// job done while rows are still missing.
	for _, r := range rows {
		insertDeployResultRow(db, job.ID, r.AgentID, r.Status, r.Output)
	}
	for _, id := range pending {
		if !deployer.PumpAgent(id) && !hub.IsOnline(id) {
			if err := db.SkipOfflinePendingResult(job.ID, id); err != nil {
				slog.Error("auto shutdown: mark offline failed", "agent_id", id, "error", err)
			}
		}
	}
	if len(pending) > 0 {
		if err := db.UpdateDeployJobStatus(job.ID, "dispatched"); err != nil {
			slog.Error("auto shutdown: update job status failed", "job_id", job.ID, "error", err)
		}
	}
	if err := db.UpdateJobStatus(job.ID); err != nil {
		slog.Error("auto shutdown: update job status failed", "job_id", job.ID, "error", err)
	}

	db.InsertAuditLog("auto_shutdown_run", job.ID,
		fmt.Sprintf("targeted=%d skipped=%d", len(pending), len(rows)-len(pending)), "system")
	slog.Info("auto shutdown run", "job_id", job.ID, "targeted", len(pending), "skipped", len(rows)-len(pending))
	return nil
}

// alertStillOnline raises an alert for PCs that were sent a shutdown a while
// ago and are still connected.
func alertStillOnline(db *DB, hub *Hub, alerter *Alerter, now time.Time) error {
	ids, err := db.AutoShutdownSentBetween(now.Add(-autoShutdownResendGap), now.Add(-autoShutdownVerifyAfter))
	if err != nil {
		return err
	}
	settings, err := db.GetAllSettings()
	if err != nil {
		return err
	}
	for _, id := range ids {
		if !hub.IsOnline(id) {
			continue
		}
		if last, _ := db.GetLastAlert(id, autoShutdownAlertType); last != nil && now.Sub(last.SentAt) < autoShutdownAlertGap {
			continue
		}
		hostname := id
		if a, err := db.GetAgentByID(id); err == nil && a != nil {
			hostname = a.Hostname
		}
		alerter.fire(id, autoShutdownAlertType,
			fmt.Sprintf("⚠️ Auto shutdown: %s masih online — %s", hostname, now.In(wibLoc).Format("15:04 WIB")),
			settings)
	}
	return nil
}

// StartAutoShutdown runs indefinitely, same shape as Alerter.StartOfflineChecker.
func StartAutoShutdown(db *DB, hub *Hub, deployer *Deployer, alerter *Alerter) {
	time.Sleep(autoShutdownStartupGrace)
	ticker := time.NewTicker(autoShutdownTick)
	defer ticker.Stop()
	for range ticker.C {
		if err := runAutoShutdown(db, hub, deployer, nowWIB()); err != nil {
			slog.Error("auto shutdown run failed", "error", err)
		}
		if err := alertStillOnline(db, hub, alerter, nowWIB()); err != nil {
			slog.Error("auto shutdown verify failed", "error", err)
		}
		if err := reportAfterHours(db, hub, alerter, nowWIB()); err != nil {
			slog.Error("after hours report failed", "error", err)
		}
	}
}

// ─── Queries ───────────────────────────────────────────────────────────────

func (db *DB) SetAgentAutoShutdownExempt(id string, exempt bool, reason, until string) error {
	_, err := db.Exec(`UPDATE agents SET auto_shutdown_exempt = ?, auto_shutdown_exempt_reason = ?,
		auto_shutdown_exempt_until = ? WHERE id = ?`, boolToInt(exempt), reason, until, id)
	return err
}

func (db *DB) queryStrings(query string, args ...any) ([]string, error) {
	rows, err := db.Query(query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// RecentAutoShutdownAgents returns PCs that already have a command from a job
// created after since. Skipped and cancelled rows don't count.
func (db *DB) RecentAutoShutdownAgents(since time.Time) (map[string]bool, error) {
	ids, err := db.queryStrings(`SELECT DISTINCT r.agent_id FROM deploy_results r
		JOIN deploy_jobs j ON j.id = r.job_id
		WHERE j.created_by = ? AND j.created_at > ?
		  AND r.status NOT IN ('skipped_offline', 'skipped_exempt', 'cancelled')`,
		autoShutdownCreatedBy, fmtTime(since))
	set := make(map[string]bool, len(ids))
	for _, id := range ids {
		set[id] = true
	}
	return set, err
}

// AutoShutdownSentBetween returns PCs a command was actually sent to by a job
// created in (from, to]. "error" is left out: it already raises deploy_failed.
func (db *DB) AutoShutdownSentBetween(from, to time.Time) ([]string, error) {
	return db.queryStrings(`SELECT DISTINCT r.agent_id FROM deploy_results r
		JOIN deploy_jobs j ON j.id = r.job_id
		WHERE j.created_by = ? AND j.created_at > ? AND j.created_at <= ?
		  AND r.status IN ('success', 'running', 'failed')`,
		autoShutdownCreatedBy, fmtTime(from), fmtTime(to))
}

func (db *DB) HasAutoShutdownJobSince(since time.Time) (bool, error) {
	var n int
	err := db.QueryRow(`SELECT COUNT(*) FROM deploy_jobs WHERE created_by = ? AND created_at >= ?`,
		autoShutdownCreatedBy, fmtTime(since)).Scan(&n)
	return n > 0, err
}

// WasAutoShutdown reports whether a PC that went offline at lastSeen did so
// because of auto shutdown, so the offline and recovery alerts can stay quiet.
func (db *DB) WasAutoShutdown(agentID string, lastSeen time.Time) bool {
	var n int
	err := db.QueryRow(`SELECT COUNT(*) FROM deploy_results r JOIN deploy_jobs j ON j.id = r.job_id
		WHERE r.agent_id = ? AND j.created_by = ? AND j.created_at >= ? AND j.created_at <= ?
		  AND r.status IN ('success', 'running', 'failed')`,
		agentID, autoShutdownCreatedBy, fmtTime(lastSeen.Add(-autoShutdownResendGap)), fmtTime(lastSeen)).Scan(&n)
	if err != nil {
		slog.Error("auto shutdown lookup failed", "agent_id", agentID, "error", err)
	}
	return n > 0
}

// SkipOfflinePendingResult takes a not-yet-sent row out of the queue so it
// can't run when the PC reconnects.
func (db *DB) SkipOfflinePendingResult(jobID, agentID string) error {
	_, err := db.Exec(`UPDATE deploy_results SET status = 'skipped_offline', output = 'PC offline'
		WHERE job_id = ? AND agent_id = ? AND status = 'pending'`, jobID, agentID)
	return err
}

// CancelPendingAutoShutdown cancels unsent auto shutdown commands for one PC,
// or for every PC when agentID is empty.
func (db *DB) CancelPendingAutoShutdown(agentID string) error {
	_, err := db.Exec(`UPDATE deploy_results SET status = 'cancelled', output = 'Auto shutdown dibatalkan'
		WHERE status = 'pending' AND (? = '' OR agent_id = ?)
		  AND job_id IN (SELECT id FROM deploy_jobs WHERE created_by = ?)`,
		agentID, agentID, autoShutdownCreatedBy)
	return err
}
