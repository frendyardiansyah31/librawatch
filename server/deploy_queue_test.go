package main

import (
	"testing"
	"time"
)

// queueFixture has one connected PC with job A running and job B queued.
func queueFixture(t *testing.T, maxRetry int) (*DB, *Deployer, *Client, *DeployJob) {
	t.Helper()
	db := openTestDB(t)
	hub := NewHub(db)
	deployer := NewDeployer(db, hub, t.TempDir())
	now := nowWIB()
	if err := db.UpsertAgent(&Agent{ID: "pc", Hostname: "pc", Status: "online", LastSeen: now, CreatedAt: now}); err != nil {
		t.Fatal(err)
	}
	client := &Client{agentID: "pc", send: make(chan []byte, 8)}
	hub.addClient(client)
	jobA, err := deployer.CreateJob("exec", "hostname", "", []string{"pc"}, 0, nil, maxRetry, "test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := deployer.CreateJob("exec", "whoami", "", []string{"pc"}, 0, nil, maxRetry, "test"); err != nil {
		t.Fatal(err)
	}
	<-client.send // job A
	return db, deployer, client, jobA
}

func TestCancelJob_SendsNextQueuedCommand(t *testing.T) {
	_, deployer, client, jobA := queueFixture(t, 0)
	if err := deployer.CancelJob(jobA.ID); err != nil {
		t.Fatal(err)
	}
	if len(client.send) != 1 {
		t.Fatalf("sent %d messages after cancel, want 1", len(client.send))
	}
}

func TestExpiredLease_FailureSendsNextAndLateSuccessWins(t *testing.T) {
	db, deployer, client, jobA := queueFixture(t, 0)
	if _, err := db.Exec(`UPDATE deploy_results SET lease_until = ? WHERE status = 'running'`,
		fmtTime(nowWIB().Add(-time.Minute))); err != nil {
		t.Fatal(err)
	}
	deployer.sweepExpiredLeases()
	if len(client.send) != 1 {
		t.Fatalf("sent %d messages after failure, want 1", len(client.send))
	}

	status := func() string {
		results, err := db.GetDeployResultsByJobID(jobA.ID)
		if err != nil {
			t.Fatal(err)
		}
		return results[0].Status
	}
	if got := status(); got != "failed" {
		t.Fatalf("status = %q, want failed", got)
	}
	// The PC reports afterwards, then an older error must not undo the success.
	for _, report := range []string{"success", "error"} {
		if _, err := db.UpdateDeployResult(jobA.ID, "pc", report, "", nil, nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	if got := status(); got != "success" {
		t.Errorf("status = %q, want success", got)
	}
}
