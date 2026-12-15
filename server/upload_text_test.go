package main

import "testing"

func TestNormalizeBatchLineEndings(t *testing.T) {
	cases := map[string]string{
		"a\nb\n":     "a\r\nb\r\n",
		"a\r\nb\r\n": "a\r\nb\r\n",
		"a\rb":       "a\r\nb",
		"a\n\r\nb":   "a\r\n\r\nb",
		"":           "",
		"no newline": "no newline",
	}
	for in, want := range cases {
		if got := string(normalizeBatchLineEndings([]byte(in))); got != want {
			t.Errorf("normalize(%q) = %q, want %q", in, got, want)
		}
	}
}
