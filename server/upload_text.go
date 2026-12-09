package main

import (
	"bytes"
	"io"
	"mime/multipart"
	"os"
)

// normalizeBatchLineEndings rewrites every line ending to CRLF.
//
// cmd.exe finds labels (call :x / goto :x) by byte offset, and with LF-only
// line endings those offsets drift: lines run out of order, repeat, or get
// cut mid-word ("'tlocal' is not recognized"). A .bat saved by an editor or
// tool that writes LF therefore misbehaves on the agent. Idempotent: existing
// CRLF stays CRLF.
func normalizeBatchLineEndings(b []byte) []byte {
	b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
	b = bytes.ReplaceAll(b, []byte("\r"), []byte("\n"))
	return bytes.ReplaceAll(b, []byte("\n"), []byte("\r\n"))
}

// readUpload returns the uploaded file's bytes, with .bat line endings fixed.
// ext is the lower-cased extension, dot included.
func readUpload(file *multipart.FileHeader, ext string) ([]byte, error) {
	f, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	if ext == ".bat" {
		data = normalizeBatchLineEndings(data)
	}
	return data, nil
}

func writeUpload(dest string, data []byte) error {
	return os.WriteFile(dest, data, 0o644)
}
