package main

import (
	"encoding/json"
	"testing"
	"time"
)

// 2026-12-07 is a Monday.
func wibTime(day, hour, minute int) time.Time {
	return time.Date(2026, 12, day, hour, minute, 0, 0, wibLoc)
}

func TestOutsideHours(t *testing.T) {
	days, err := parseSchedule(defaultAutoShutdownSchedule)
	if err != nil {
		t.Fatal(err)
	}
	const grace = 30 * time.Minute
	cases := []struct {
		name string
		now  time.Time
		want bool
	}{
		{"monday before allowance", wibTime(7, 8, 29), true},
		{"monday allowance starts", wibTime(7, 8, 30), false},
		{"monday midday", wibTime(7, 13, 0), false},
		{"monday 20:54", wibTime(7, 20, 54), false},
		{"monday 20:55", wibTime(7, 20, 55), true},
		{"saturday 15:54", wibTime(12, 15, 54), false},
		{"saturday 15:55", wibTime(12, 15, 55), true},
		{"sunday midday", wibTime(13, 12, 0), true},
		{"UTC input is read as WIB", wibTime(7, 20, 55).UTC(), true},
		{"UTC input during opening", wibTime(7, 13, 0).UTC(), false},
	}
	for _, c := range cases {
		if got := outsideHours(c.now, days, grace); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
	if !outsideHours(wibTime(7, 8, 59), days, 0) {
		t.Error("zero allowance: 08:59 should be outside hours")
	}
	if outsideHours(wibTime(13, 12, 0), nil, grace) {
		t.Error("empty schedule must never shut down")
	}
}

func TestClosedSince(t *testing.T) {
	days, _ := parseSchedule(defaultAutoShutdownSchedule)
	if got, want := closedSince(wibTime(13, 12, 0), days), wibTime(12, 15, 55); !got.Equal(want) {
		t.Errorf("sunday: got %v, want %v", got, want)
	}
	if got, want := closedSince(wibTime(8, 2, 0), days), wibTime(7, 20, 55); !got.Equal(want) {
		t.Errorf("tuesday night: got %v, want %v", got, want)
	}
}

func TestValidateAutoShutdownSettings(t *testing.T) {
	bad := []map[string]interface{}{
		{settingAutoShutdownSchedule: `[{"day":7,"open":"09:00","close":"10:00"}]`},
		{settingAutoShutdownSchedule: `[{"day":1,"open":"10:00","close":"09:00"}]`},
		{settingAutoShutdownSchedule: `[{"day":1,"open":"9am","close":"10:00"}]`},
		{settingAutoShutdownSchedule: `[{"day":1,"open":"09:00","close":"10:00"},{"day":1,"open":"11:00","close":"12:00"}]`},
		{settingAutoShutdownGrace: "-1"},
		{settingAutoShutdownGrace: "181"},
	}
	for _, req := range bad {
		if validateAutoShutdownSettings(req) == nil {
			t.Errorf("accepted %v", req)
		}
	}
	good := map[string]interface{}{
		settingAutoShutdownSchedule: []interface{}{map[string]interface{}{"day": 1, "open": "09:00", "close": "21:00"}},
		settingAutoShutdownGrace:    "0",
	}
	if err := validateAutoShutdownSettings(good); err != nil {
		t.Errorf("rejected valid settings: %v", err)
	}
}

func TestIsExempt(t *testing.T) {
	now := wibTime(7, 21, 0)
	for _, c := range []struct {
		exempt bool
		until  string
		want   bool
	}{
		{false, "", false},
		{true, "", true},
		{true, "2026-12-07", true},
		{true, "2026-12-06", false},
	} {
		a := AgentWithMetrics{Agent: Agent{AutoShutdownExempt: c.exempt, AutoShutdownExemptUntil: c.until}}
		if got := isExempt(a, now); got != c.want {
			t.Errorf("exempt=%v until=%q: got %v", c.exempt, c.until, got)
		}
	}
}

// autoShutdownFixture has the feature enabled with a schedule that leaves today
// closed, plus one online, one offline and one exempt PC.
func autoShutdownFixture(t *testing.T) (*DB, *Hub, *Deployer, *Client, time.Time) {
	t.Helper()
	db := openTestDB(t)
	hub := NewHub(db)
	deployer := NewDeployer(db, hub, t.TempDir())
	now := nowWIB().Truncate(time.Second)

	otherDay := (int(now.Weekday()) + 1) % 7
	schedule, _ := json.Marshal([]openDay{{Day: otherDay, Open: "09:00", Close: "21:00"}})
	for k, v := range map[string]string{
		settingAutoShutdownEnabled:  "true",
		settingAutoShutdownSchedule: string(schedule),
	} {
		if err := db.SetSetting(k, v); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"online", "offline", "exempt"} {
		if err := db.UpsertAgent(&Agent{ID: id, Hostname: id, Status: "online", LastSeen: now, CreatedAt: now}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.SetAgentAutoShutdownExempt("exempt", true, "server", ""); err != nil {
		t.Fatal(err)
	}
	client := &Client{agentID: "online", send: make(chan []byte, 8)}
	hub.addClient(client)
	hub.addClient(&Client{agentID: "exempt", send: make(chan []byte, 8)})
	return db, hub, deployer, client, now
}

func autoShutdownStatuses(t *testing.T, db *DB) (jobs int, statuses map[string]string) {
	t.Helper()
	all, err := db.GetAllDeployJobs()
	if err != nil {
		t.Fatal(err)
	}
	statuses = map[string]string{}
	for _, j := range all {
		results, err := db.GetDeployResultsByJobID(j.ID)
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range results {
			statuses[r.AgentID] = r.Status
		}
	}
	return len(all), statuses
}

func TestRunAutoShutdown_SelectsAndDoesNotRepeat(t *testing.T) {
	db, hub, deployer, client, now := autoShutdownFixture(t)

	if err := runAutoShutdown(db, hub, deployer, now); err != nil {
		t.Fatal(err)
	}
	jobs, got := autoShutdownStatuses(t, db)
	want := map[string]string{"online": "running", "offline": "skipped_offline", "exempt": "skipped_exempt"}
	if jobs != 1 {
		t.Fatalf("jobs = %d, want 1", jobs)
	}
	for id, status := range want {
		if got[id] != status {
			t.Errorf("%s = %q, want %q", id, got[id], status)
		}
	}

	var msg OutgoingMessage
	if len(client.send) != 1 {
		t.Fatalf("sent %d messages, want 1", len(client.send))
	}
	if err := json.Unmarshal(<-client.send, &msg); err != nil {
		t.Fatal(err)
	}
	if msg.Type != "exec" || msg.Payload != psAutoShutdown || msg.ExpireAt == nil {
		t.Errorf("unexpected message: %+v", msg)
	}

	// A second pass (also what a restarted server would do) sends nothing.
	if err := runAutoShutdown(db, hub, NewDeployer(db, hub, t.TempDir()), now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if jobs, _ := autoShutdownStatuses(t, db); jobs != 1 || len(client.send) != 0 {
		t.Errorf("repeated: jobs=%d sends=%d", jobs, len(client.send))
	}
}

func TestRunAutoShutdown_Disabled(t *testing.T) {
	db, hub, deployer, client, now := autoShutdownFixture(t)
	if err := db.SetSetting(settingAutoShutdownEnabled, "false"); err != nil {
		t.Fatal(err)
	}
	if err := runAutoShutdown(db, hub, deployer, now); err != nil {
		t.Fatal(err)
	}
	if jobs, _ := autoShutdownStatuses(t, db); jobs != 0 || len(client.send) != 0 {
		t.Errorf("disabled still ran: jobs=%d sends=%d", jobs, len(client.send))
	}
}

func TestCancelPendingAutoShutdown(t *testing.T) {
	db, hub, deployer, client, now := autoShutdownFixture(t)
	// An unrelated running job keeps the shutdown pending.
	if _, err := deployer.CreateJob("exec", "hostname", "", []string{"online"}, 0, nil, 0, "test"); err != nil {
		t.Fatal(err)
	}
	<-client.send
	if err := runAutoShutdown(db, hub, deployer, now); err != nil {
		t.Fatal(err)
	}
	if err := db.CancelPendingAutoShutdown("online"); err != nil {
		t.Fatal(err)
	}
	if job, _, err := db.AcquireNextJob("online", now.Add(time.Minute)); err != nil || job != nil {
		t.Errorf("job=%v err=%v", job, err)
	}
	var status string
	if err := db.QueryRow(`SELECT r.status FROM deploy_results r JOIN deploy_jobs j ON j.id = r.job_id
		WHERE j.created_by = ? AND r.agent_id = 'online'`, autoShutdownCreatedBy).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "cancelled" {
		t.Errorf("status = %q, want cancelled", status)
	}
}

func TestAutoShutdownAlerts(t *testing.T) {
	db, hub, deployer, _, now := autoShutdownFixture(t)
	alerter := NewAlerter(db, hub)
	if err := runAutoShutdown(db, hub, deployer, now); err != nil {
		t.Fatal(err)
	}

	if !db.WasAutoShutdown("online", now.Add(6*time.Minute)) {
		t.Error("offline 6 minutes after the command should count as auto shutdown")
	}
	if db.WasAutoShutdown("online", now.Add(time.Hour)) {
		t.Error("offline an hour later is not auto shutdown")
	}
	if db.WasAutoShutdown("exempt", now.Add(6*time.Minute)) {
		t.Error("exempt PC must still raise offline alerts")
	}

	// Still connected 8 minutes later: one alert, and not repeated.
	for _, at := range []time.Duration{8 * time.Minute, 9 * time.Minute} {
		if err := alertStillOnline(db, hub, alerter, now.Add(at)); err != nil {
			t.Fatal(err)
		}
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM alerts WHERE type = ?`, autoShutdownAlertType).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("alerts = %d, want 1", n)
	}
}

func TestAutoShutdownCommand_ExpiresAndIsNeverRetried(t *testing.T) {
	db, hub, deployer, client, now := autoShutdownFixture(t)

	// Created 5 minutes ago, so already past its 2 minute expiry.
	if _, err := deployer.CreateJob("exec", "hostname", "", []string{"online"}, 0, nil, 0, "test"); err != nil {
		t.Fatal(err)
	}
	<-client.send
	if err := runAutoShutdown(db, hub, deployer, now.Add(-5*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE deploy_results SET status = 'success' WHERE status = 'running'`); err != nil {
		t.Fatal(err)
	}
	if deployer.PumpAgent("online") || len(client.send) != 0 {
		t.Fatal("expired shutdown was dispatched")
	}
	deployer.sweepExpiredPending()

	// A fresh one whose result never comes back is failed, not re-sent.
	if err := runAutoShutdown(db, hub, deployer, now.Add(15*time.Minute)); err != nil {
		t.Fatal(err)
	}
	<-client.send
	if _, err := db.Exec(`UPDATE deploy_results SET lease_until = ? WHERE status = 'running'`,
		fmtTime(now.Add(-time.Minute))); err != nil {
		t.Fatal(err)
	}
	deployer.sweepExpiredLeases()
	var failed int
	if err := db.QueryRow(`SELECT COUNT(*) FROM deploy_results WHERE status = 'failed'`).Scan(&failed); err != nil {
		t.Fatal(err)
	}
	if failed != 1 || len(client.send) != 0 {
		t.Errorf("failed=%d resends=%d, want 1 and 0", failed, len(client.send))
	}
}

func TestReportAfterHours(t *testing.T) {
	db, hub, _, _, now := autoShutdownFixture(t)
	alerter := NewAlerter(db, hub)
	for k, v := range map[string]string{settingAfterHoursReport: "true", settingAutoShutdownEnabled: "false"} {
		if err := db.SetSetting(k, v); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 2; i++ {
		if err := reportAfterHours(db, hub, alerter, now); err != nil {
			t.Fatal(err)
		}
	}
	// Only the online, non-exempt PC, and only once.
	ids, err := db.queryStrings(`SELECT agent_id FROM alerts WHERE type = ?`, afterHoursAlertType)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 1 || ids[0] != "online" {
		t.Errorf("reported %v, want [online]", ids)
	}
}

func TestMutedNow(t *testing.T) {
	settings := map[string]string{
		settingMuteOpenHours:        "true",
		settingAutoShutdownSchedule: defaultAutoShutdownSchedule,
	}
	for _, c := range []struct {
		alertType string
		now       time.Time
		want      bool
	}{
		{"cpu_high", wibTime(7, 13, 0), true},
		{"offline", wibTime(7, 13, 0), true},
		{"offline", wibTime(7, 23, 0), false},
		{"blacklisted_app", wibTime(7, 13, 0), false},
	} {
		if got := mutedNow(c.alertType, settings, c.now); got != c.want {
			t.Errorf("%s at %v: got %v", c.alertType, c.now, got)
		}
	}
}
