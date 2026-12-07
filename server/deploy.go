package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"library-monitor/shared"
)

// leaseSweepInterval is how often the lease sweep looks for overdue/expired
// deploy_results rows — same ticker idiom as alert.go's offlineCheckInterval.
const leaseSweepInterval = 30 * time.Second

type Deployer struct {
	db          *DB
	hub         *Hub
	uploadsPath string
}

func NewDeployer(db *DB, hub *Hub, uploadsPath string) *Deployer {
	return &Deployer{db: db, hub: hub, uploadsPath: uploadsPath}
}

// CreateJob creates a deploy job, inserts pending result rows for each target,
// and immediately pumps each target's queue. Offline (or already-busy) agents
// receive it once their queue reaches it — on reconnect, on lease-sweep
// requeue, or the moment their current command finishes.
func (d *Deployer) CreateJob(jobType, payload, args string, targets []string,
	priority int, expireAt *time.Time, maxRetry int, createdBy string) (*DeployJob, error) {
	agentIDs, err := d.resolveTargets(targets)
	if err != nil {
		return nil, err
	}
	if len(agentIDs) == 0 {
		return nil, fmt.Errorf("no target agents found")
	}

	targetsJSON, _ := json.Marshal(targets)
	job := &DeployJob{
		ID:        generateJobID(),
		Type:      jobType,
		Payload:   payload,
		Args:      args,
		Targets:   string(targetsJSON),
		Status:    "pending",
		Priority:  priority,
		ExpireAt:  expireAt,
		CreatedBy: createdBy,
		CreatedAt: nowWIB(),
	}
	if err := d.db.InsertDeployJob(job); err != nil {
		return nil, fmt.Errorf("insert job: %w", err)
	}

	for _, agentID := range agentIDs {
		if err := d.db.InsertDeployResult(&DeployResult{
			JobID:    job.ID,
			AgentID:  agentID,
			Status:   "pending",
			MaxRetry: maxRetry,
		}); err != nil {
			slog.Error("insert deploy result", "agent_id", agentID, "error", err)
		}
	}

	for _, agentID := range agentIDs {
		d.PumpAgent(agentID)
	}

	// Mirror the original "dispatched once every target has moved off pending"
	// semantics — a target may still be pending here if it's offline, or if
	// PumpAgent claimed a different, higher-priority job for it instead.
	if results, err := d.db.GetDeployResultsByJobID(job.ID); err == nil {
		allDispatched := true
		for _, r := range results {
			if r.Status == "pending" {
				allDispatched = false
				break
			}
		}
		if allDispatched {
			if err := d.db.UpdateDeployJobStatus(job.ID, "dispatched"); err == nil {
				job.Status = "dispatched"
			}
		}
	}

	return job, nil
}

// PumpAgent claims and dispatches the next queued job for agentID, if the
// agent has no job already running. Safe to call from multiple goroutines
// concurrently (reconnect, job completion, lease sweep) — see
// AcquireNextJob's comment for why no additional locking is needed.
func (d *Deployer) PumpAgent(agentID string) bool {
	job, attempt, err := d.db.AcquireNextJob(agentID, nowWIB().Add(d.leaseMinutes()))
	if err != nil {
		slog.Error("acquire next job failed", "agent_id", agentID, "error", err)
		return false
	}
	if job == nil {
		return false
	}
	if !d.dispatch(agentID, job, attempt) {
		// Agent went offline between claim and send — release the claim with
		// no retry charged, since it never actually received anything.
		if _, err := d.db.UpdateDeployResult(job.ID, agentID, "pending", "", nil, nil, nil); err != nil {
			slog.Error("release claim failed", "job_id", job.ID, "agent_id", agentID, "error", err)
		}
		return false
	}
	return true
}

// leaseMinutes reads the admin-tunable lease duration from the settings
// table, same pattern as alert.go's offline_after_minutes.
func (d *Deployer) leaseMinutes() time.Duration {
	settings, err := d.db.GetAllSettings()
	if err != nil {
		return 10 * time.Minute
	}
	return time.Duration(parseIntSetting(settings["lease_minutes"], 10)) * time.Minute
}

// DefaultMaxRetry reads the admin-tunable default retry budget from the
// settings table — used by CreateJob callers (the /api/deploy handler, MCP
// tools) that don't specify their own max_retry.
func (d *Deployer) DefaultMaxRetry() int {
	settings, err := d.db.GetAllSettings()
	if err != nil {
		return 3
	}
	return parseIntSetting(settings["default_max_retry"], 3)
}

// CancelJob cancels a job and starts the next queued command on every PC that
// was running it; otherwise that queue waits for the PC to reconnect.
func (d *Deployer) CancelJob(jobID string) error {
	results, err := d.db.GetDeployResultsByJobID(jobID)
	if err != nil {
		return err
	}
	if err := d.db.CancelDeployJob(jobID); err != nil {
		return err
	}
	for _, r := range results {
		if r.Status == "running" {
			d.PumpAgent(r.AgentID)
		}
	}
	return nil
}

// StartLeaseSweeper runs indefinitely, requeuing or failing commands whose
// lease has expired and expiring commands that were never dispatched in
// time. Same template as alert.go's StartOfflineChecker.
func (d *Deployer) StartLeaseSweeper() {
	ticker := time.NewTicker(leaseSweepInterval)
	defer ticker.Stop()
	for range ticker.C {
		d.sweepExpiredLeases()
		d.sweepExpiredPending()
	}
}

// sweepExpiredLeases requeues (with a retry charged) or permanently fails
// running commands whose agent hasn't replied before the lease deadline —
// this is what recovers a command after a PC crash, power loss, or agent
// crash mid-execution.
func (d *Deployer) sweepExpiredLeases() {
	expired, err := d.db.GetExpiredLeaseResults(nowWIB())
	if err != nil {
		slog.Error("lease sweep query failed", "error", err)
		return
	}
	for _, r := range expired {
		// Destructive commands (shutdown / restart) whose result never came
		// back get FAILED as "unconfirmed" and are NEVER retried: the PC may
		// well have powered down/rebooted before it could ack, so a blind
		// re-dispatch would risk a duplicate shutdown/restart (prompt-03
		// §11/§12). A genuinely-executed one still gets reported — the agent
		// replays its persisted result on reconnect (agent/ack.go).
		if job, jerr := d.db.GetDeployJobByID(r.JobID); jerr == nil && job != nil &&
			shared.IsDestructivePayload(job.Type, job.Payload) {
			if _, err := d.db.UpdateDeployResult(r.JobID, r.AgentID, "failed",
				"execution unconfirmed after agent disconnect — NOT retried", nil, nil, nil); err != nil {
				slog.Error("fail unconfirmed destructive lease failed", "job_id", r.JobID, "agent_id", r.AgentID, "error", err)
			}
			slog.Warn("command lease expired",
				"command_id", r.JobID, "agent_id", r.AgentID, "command", job.Payload,
				"state", "FAILED", "attempt", r.RetryCount, "reason", "destructive, not retried")
			if err := d.db.UpdateJobStatus(r.JobID); err != nil {
				slog.Error("update job status failed", "job_id", r.JobID, "error", err)
			}
			d.PumpAgent(r.AgentID)
			continue
		}

		if r.RetryCount+1 > r.MaxRetry {
			if _, err := d.db.UpdateDeployResult(r.JobID, r.AgentID, "failed",
				"Lease timeout: retry limit exceeded", nil, nil, nil); err != nil {
				slog.Error("fail expired lease failed", "job_id", r.JobID, "agent_id", r.AgentID, "error", err)
			}
			d.PumpAgent(r.AgentID)
		} else {
			newRetryCount := r.RetryCount + 1
			if _, err := d.db.UpdateDeployResult(r.JobID, r.AgentID, "pending",
				"Lease timeout: retrying", nil, nil, &newRetryCount); err != nil {
				slog.Error("requeue expired lease failed", "job_id", r.JobID, "agent_id", r.AgentID, "error", err)
			}
			// The agent may still be connected (hung command, dropped WS
			// frame) — retry immediately instead of waiting for a reconnect
			// that may never come.
			d.PumpAgent(r.AgentID)
		}
		if err := d.db.UpdateJobStatus(r.JobID); err != nil {
			slog.Error("update job status failed", "job_id", r.JobID, "error", err)
		}
	}
}

// sweepExpiredPending expires commands that were never dispatched before
// their job's expire_at passed (e.g. a "shutdown" queued for an offline PC
// that never came back online in time).
func (d *Deployer) sweepExpiredPending() {
	rows, err := d.db.GetExpiredPendingResults(nowWIB())
	if err != nil {
		slog.Error("expire sweep query failed", "error", err)
		return
	}
	for _, r := range rows {
		if _, err := d.db.UpdateDeployResult(r.JobID, r.AgentID, "expired",
			"Expired before execution", nil, nil, nil); err != nil {
			slog.Error("expire pending result failed", "job_id", r.JobID, "agent_id", r.AgentID, "error", err)
		}
		if err := d.db.UpdateJobStatus(r.JobID); err != nil {
			slog.Error("update job status failed", "job_id", r.JobID, "error", err)
		}
	}
}

// dispatch sends a job to a single agent via WebSocket. Returns true if the agent was online.
// attempt is the retry_count current at claim time, echoed back by the agent
// on its result so the server can fence a late ack against a since-superseded
// attempt (see UpdateDeployResult) — set on every job type, since any of them
// (not just adapter-toggle commands) can disrupt the agent's own connectivity
// (e.g. Deep Freeze freeze/thaw reboots the PC).
func (d *Deployer) dispatch(agentID string, job *DeployJob, attempt int) bool {
	msg := &OutgoingMessage{
		Type:     job.Type,
		JobID:    job.ID,
		Attempt:  &attempt,
		Payload:  job.Payload,
		Args:     job.Args,
		ExpireAt: job.ExpireAt,
	}
	switch job.Type {
	case "file_deploy":
		msg.Filename = job.Payload // payload is the filename
		if sum, err := d.fileChecksum(job.Payload); err != nil {
			slog.Warn("file checksum failed, dispatching without verification",
				"job_id", job.ID, "filename", job.Payload, "error", err)
		} else {
			msg.Checksum = sum
		}
	case "agent_update":
		sum, err := d.fileChecksum(job.Payload)
		if err != nil {
			// Never replace an agent with something that cannot be verified.
			slog.Warn("agent update not dispatched: checksum failed", "job_id", job.ID, "error", err)
			return false
		}
		msg.Filename = job.Payload
		msg.Checksum = sum
	case "deepfreeze":
		msg.Action = job.Payload // thaw / freeze / query_df
		msg.Password = job.Args  // optional DF password
	case "install_ssh":
		msg.Action = "install_ssh"
		msg.Args = job.Args // admin_ip passed via args
		// "msiexec_uninstall" and "quiet_uninstall" (Software Inventory
		// feature's uninstall tiers, server/software.go's classifyUninstall)
		// intentionally have no case here — they need nothing beyond the
		// default Payload/Args passthrough already set above.
	}
	sent := d.hub.SendToAgent(agentID, msg)
	if sent {
		slog.Info("deploy dispatched", "job_id", job.ID, "agent_id", agentID, "type", job.Type)
	}
	return sent
}

// fileChecksum computes the sha256 hex digest of an uploaded file, so the
// agent can verify what it downloaded before executing it.
func (d *Deployer) fileChecksum(filename string) (string, error) {
	f, err := os.Open(filepath.Join(d.uploadsPath, filepath.Base(filename)))
	if err != nil {
		return "", err
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// DispatchPending delivers the next queued job to an agent that just came
// online — one at a time, not every pending job at once (see PumpAgent).
func (d *Deployer) DispatchPending(agentID string) {
	d.PumpAgent(agentID)
}

func (d *Deployer) resolveTargets(targets []string) ([]string, error) {
	for _, t := range targets {
		if t == "*" {
			return d.db.GetAllAgentIDs()
		}
	}
	return targets, nil
}

func generateJobID() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
