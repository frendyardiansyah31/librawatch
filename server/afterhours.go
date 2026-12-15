package main

// After-hours report: one Telegram/email message listing PCs that are on
// outside operating hours. Uses the auto shutdown schedule and exceptions, but
// works with auto shutdown switched off too.

import (
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"time"
)

const (
	settingAfterHoursReport = "after_hours_report_enabled"
	afterHoursAlertType     = "after_hours_online"
)

// reportAfterHours reports each online, non-exempt PC once per closed period.
func reportAfterHours(db *DB, hub *Hub, alerter *Alerter, now time.Time) error {
	settings, err := db.GetAllSettings()
	if err != nil {
		return err
	}
	if !parseBoolSetting(settings[settingAfterHoursReport]) {
		return nil
	}
	days, err := parseSchedule(settings[settingAutoShutdownSchedule])
	if err != nil {
		return err
	}
	if !outsideHours(now, days, openGrace(settings)) {
		return nil
	}
	// Wait until shortly after closing, so PCs still counting down to their
	// shutdown at closing time are not reported.
	since := closedSince(now, days)
	if now.Sub(since) < autoShutdownVerifyAfter {
		return nil
	}

	agents, err := db.GetAllAgents()
	if err != nil {
		return err
	}
	var hostnames []string
	for _, a := range agents {
		if !hub.IsOnline(a.ID) || isExempt(a, now) {
			continue
		}
		last, err := db.GetLastAlert(a.ID, afterHoursAlertType)
		if err != nil {
			return err
		}
		if last != nil && !last.SentAt.Before(since) {
			continue
		}
		if err := db.InsertAlert(a.ID, afterHoursAlertType,
			fmt.Sprintf("PC menyala di luar jam operasional: %s", a.Hostname)); err != nil {
			return err
		}
		hostnames = append(hostnames, a.Hostname)
	}
	if len(hostnames) == 0 {
		return nil
	}

	sort.Strings(hostnames)
	slog.Info("after hours report", "count", len(hostnames))
	alerter.NotifyEvent(fmt.Sprintf("🌙 %d PC menyala di luar jam operasional — %s\n- %s",
		len(hostnames), now.In(wibLoc).Format("02/01 15:04 WIB"), strings.Join(hostnames, "\n- ")))
	return nil
}
