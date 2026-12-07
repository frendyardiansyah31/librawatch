package main

import "testing"

func TestGetAllDeployJobs_Summary(t *testing.T) {
	db := openTestDB(t)
	deployer := NewDeployer(db, NewHub(db), t.TempDir())
	now := nowWIB()
	for id, status := range map[string]string{"on": "online", "off": "offline"} {
		if err := db.UpsertAgent(&Agent{ID: id, Hostname: id, Status: status, LastSeen: now, CreatedAt: now}); err != nil {
			t.Fatal(err)
		}
		if err := db.UpdateAgentStatus(id, status); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := deployer.CreateJob("exec", "hostname", "", []string{"on", "off"}, 0, nil, 0, "test"); err != nil {
		t.Fatal(err)
	}

	jobs, err := db.GetAllDeployJobs()
	if err != nil {
		t.Fatal(err)
	}
	got := jobs[0].Summary
	if got["pending"] != 1 || got["offline"] != 1 {
		t.Errorf("summary = %v, want 1 pending and 1 offline", got)
	}
}
