package main

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
)

// Agent self-update (docs/AGENT-UPDATE-PLAN.md). The outcome is only reported
// once an agent is connected again, so a new build that cannot reach the
// server gets rolled back by update.ps1 and is never reported as a success.

//go:embed update.ps1
var updateScript []byte

const updateTaskName = "LibraryAgentUpdate"

// pendingUpdate is kept apart from selfupdate.go's checkpoint on purpose: a
// build without this feature must not read it at startup and report success
// moments before update.ps1 rolls that build back.
type pendingUpdate struct {
	JobID       string      `json:"job_id"`
	AgentID     string      `json:"agent_id"`
	Attempt     interface{} `json:"attempt"`
	ExpectedSHA string      `json:"expected_sha"`
}

// updateStarted is set while this process waits to be replaced, so that a
// reconnect in those few seconds does not report the update it just started.
var updateStarted atomic.Bool

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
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

// ownSHA is the hash of the running binary, "" if it cannot be read.
var ownSHA = sync.OnceValue(func() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	sum, err := fileSHA256(exe)
	if err != nil {
		logMsg("WARN", "hash own exe failed: %v", err)
		return ""
	}
	return sum
})

// reportedVersion is agentVersion plus a short hash of the binary, which is
// how the dashboard tells which PCs run a different build.
func reportedVersion() string {
	if sum := ownSHA(); sum != "" {
		return agentVersion + "+" + sum[:8]
	}
	return agentVersion
}

func updateAgent(agentID string, msg map[string]interface{}) {
	jobID, _ := msg["job_id"].(string)
	filename, _ := msg["filename"].(string)
	checksum, _ := msg["checksum"].(string)
	attempt := msg["attempt"]

	report := func(status, output string) {
		code := 0
		if status != "success" {
			code = -1
		}
		logMsg("INFO", "agent update job=%s: %s: %s", jobID, status, output)
		sendExecResult(agentID, jobID, attempt, psResult{Status: status, Output: output, ExitCode: code})
	}

	if checksum == "" {
		report("error", "server sent no checksum, not updating")
		return
	}
	if checksum == ownSHA() {
		report("success", "already running this build")
		return
	}
	if err := startUpdate(agentID, jobID, filename, checksum, attempt); err != nil {
		updateStarted.Store(false)
		removePendingUpdate()
		report("error", err.Error())
	}
}

func startUpdate(agentID, jobID, filename, checksum string, attempt interface{}) error {
	downloaded, err := downloadFile(filename, checksum)
	if err != nil {
		return fmt.Errorf("download failed: %w", err)
	}
	defer os.Remove(downloaded)

	if err := copyFile(downloaded, filepath.Join(agentBaseDir, "agent.new.exe")); err != nil {
		return fmt.Errorf("stage new binary: %w", err)
	}
	script := filepath.Join(agentBaseDir, "update.ps1")
	if err := os.WriteFile(script, updateScript, 0644); err != nil {
		return fmt.Errorf("write update script: %w", err)
	}

	data, err := json.Marshal(pendingUpdate{
		JobID:       jobID,
		AgentID:     agentID,
		Attempt:     attempt,
		ExpectedSHA: checksum,
	})
	if err != nil {
		return err
	}
	updateStarted.Store(true)
	if err := os.WriteFile(agentUpdateFile, data, 0644); err != nil {
		return fmt.Errorf("write checkpoint: %w", err)
	}

	run := "powershell.exe -NoProfile -ExecutionPolicy Bypass -File " + script
	if err := schtasks("/Create", "/TN", updateTaskName, "/TR", run,
		"/SC", "ONCE", "/ST", "00:00", "/RU", "SYSTEM", "/RL", "HIGHEST", "/F"); err != nil {
		return err
	}
	if err := schtasks("/Run", "/TN", updateTaskName); err != nil {
		return err
	}
	logMsg("INFO", "agent update job=%s: update script started", jobID)
	return nil
}

func schtasks(args ...string) error {
	cmd := exec.Command("schtasks.exe", args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("schtasks %s: %v: %s", args[0], err, strings.TrimSpace(string(out)))
	}
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

// onServerConnected runs on every new session. It tells update.ps1 that this
// build can reach the server, then reports a pending update's outcome.
func onServerConnected() {
	if updateStarted.Load() {
		return
	}
	if err := os.WriteFile(connectedMarkerFile, []byte(reportedVersion()), 0644); err != nil {
		logMsg("WARN", "write connected marker failed: %v", err)
	}
	reportPendingUpdate(ownSHA())
}

func removePendingUpdate() {
	if err := os.Remove(agentUpdateFile); err != nil && !os.IsNotExist(err) {
		logMsg("WARN", "remove pending update failed: %v", err)
	}
}

func reportPendingUpdate(runningSHA string) {
	data, err := os.ReadFile(agentUpdateFile)
	if err != nil {
		return // no update pending
	}
	var p pendingUpdate
	if err := json.Unmarshal(data, &p); err != nil {
		logMsg("WARN", "pending update file corrupt, discarding: %v", err)
		removePendingUpdate()
		return
	}
	result := psResult{Status: "success", Output: "agent updated to " + reportedVersion()}
	if runningSHA != p.ExpectedSHA {
		result = psResult{
			Status:   "error",
			Output:   "update failed, still running the old agent (see update.log in the agent folder)",
			ExitCode: -1,
		}
	}
	logPSResult("Agent update", p.JobID, result)
	sendExecResult(p.AgentID, p.JobID, p.Attempt, result)
	removePendingUpdate()
}
