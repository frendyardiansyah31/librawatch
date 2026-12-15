package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// runUpdateScript runs update.ps1 against a temp folder and a service name that
// does not exist, so only the file swap and rollback logic is exercised.
func runUpdateScript(t *testing.T, connects bool) string {
	t.Helper()
	dir := t.TempDir()
	write := func(name, body string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("agent.exe", "old")
	write("agent.new.exe", "new")

	stop := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		for connects {
			select {
			case <-stop:
				return
			case <-time.After(500 * time.Millisecond):
				// Only "connect" once the new binary is in place.
				if data, _ := os.ReadFile(filepath.Join(dir, "agent.exe")); string(data) == "new" {
					_ = os.WriteFile(filepath.Join(dir, "connected.ok"), nil, 0644)
				}
			}
		}
	}()
	out, err := exec.Command("powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "update.ps1",
		"-Dir", dir, "-Name", "LibraryAgentNoSuchService", "-WaitSeconds", "5").CombinedOutput()
	close(stop)
	<-finished
	if err != nil {
		t.Fatalf("script failed: %v: %s", err, out)
	}
	data, err := os.ReadFile(filepath.Join(dir, "agent.exe"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestUpdateScript(t *testing.T) {
	if got := runUpdateScript(t, true); got != "new" {
		t.Errorf("connected build: agent.exe = %q, want new", got)
	}
	if got := runUpdateScript(t, false); got != "old" {
		t.Errorf("unreachable build: agent.exe = %q, want old (rolled back)", got)
	}
}

func TestReportPendingUpdate(t *testing.T) {
	dir := t.TempDir()
	oldCP, oldAcks, oldDone := agentUpdateFile, pendingAcksFile, completedJobsFile
	agentUpdateFile = filepath.Join(dir, "cp.json")
	pendingAcksFile = filepath.Join(dir, "acks.json")
	completedJobsFile = filepath.Join(dir, "done.json")
	t.Cleanup(func() { agentUpdateFile, pendingAcksFile, completedJobsFile = oldCP, oldAcks, oldDone })

	for job, c := range map[string]struct{ running, want string }{
		"job-ok":         {"abc", `"status":"success"`},
		"job-rolledback": {"zzz", `"status":"error"`},
	} {
		if err := os.WriteFile(agentUpdateFile,
			[]byte(`{"job_id":"`+job+`","agent_id":"a","expected_sha":"abc"}`), 0644); err != nil {
			t.Fatal(err)
		}
		reportPendingUpdate(c.running)
		if _, err := os.Stat(agentUpdateFile); !os.IsNotExist(err) {
			t.Errorf("%s: pending update not removed", job)
		}
		data, ok := completedJobResult(job)
		if !ok || !strings.Contains(string(data), c.want) {
			t.Errorf("%s: result = %s, want %s", job, data, c.want)
		}
	}
}
