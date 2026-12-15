package main

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

type uploadedFile struct {
	Name     string    `json:"name"`
	Size     int64     `json:"size"`
	Modified time.Time `json:"modified"`
}

// listUploads returns the files that can be deployed again, newest first.
// agent.exe is left out: it is the agent's own build, installed through the
// agent_update job, and running it as an installer would be a mistake.
func listUploads(dir string) ([]uploadedFile, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	files := []uploadedFile{}
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() || strings.EqualFold(name, agentBuildFile) || !allowedUploadExts[strings.ToLower(filepath.Ext(name))] {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue // removed since the directory was read
		}
		files = append(files, uploadedFile{Name: name, Size: info.Size(), Modified: info.ModTime()})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Modified.After(files[j].Modified) })
	return files, nil
}
