package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestListUploadsFiltersAndSortsNewestFirst(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	for name, age := range map[string]time.Duration{
		"old.msi": time.Hour, "new.PS1": time.Minute, "agent.exe": 0, "notes.txt": 0,
	} {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "folder.exe"), 0o755); err != nil {
		t.Fatal(err)
	}

	files, err := listUploads(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 || files[0].Name != "new.PS1" || files[1].Name != "old.msi" {
		t.Fatalf("got %+v", files)
	}
}
