package main

import (
	"path/filepath"
	"strings"
	"testing"

	"worlds/internal/catalog"
	"worlds/internal/testutil"
)

func TestWorldCLIInterspersedFlagsAndFlow(t *testing.T) {
	cache := t.TempDir()
	_, mirror, tip := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/demo", map[string]string{
		"a.txt": "hi\n",
	})
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/demo",
		Branch: "main",
		Commit: tip,
		Mirror: mirror,
	}})

	root := filepath.Join(t.TempDir(), "worlds")
	// Flags after positional arguments must work.
	if err := run([]string{"create", "demo-world", "--area", "schnau", "--root", root, "--json"}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := run([]string{"add", "demo", "--world", "demo-world", "--root", root, "--cache", cache}); err != nil {
		t.Fatalf("add: %v", err)
	}
	if err := run([]string{"worktree", "add", "w1", "demo", "--world", "demo-world", "--root", root}); err != nil {
		t.Fatalf("worktree add: %v", err)
	}
	if err := run([]string{"status", "demo-world", "--root", root, "--json"}); err != nil {
		t.Fatalf("status: %v", err)
	}
	if err := run([]string{"worktree", "rm", "w1", "demo", "--world", "demo-world", "--root", root}); err != nil {
		t.Fatalf("worktree rm: %v", err)
	}
	if err := run([]string{"ls", "--root", root, "--json"}); err != nil {
		t.Fatalf("ls: %v", err)
	}
	if err := run([]string{"rm", "demo-world", "--root", root}); err != nil {
		t.Fatalf("rm: %v", err)
	}
}

func TestMergeEnvOverrides(t *testing.T) {
	got := mergeEnv([]string{"A=1", "B=2"}, []string{"B=9", "C=3"})
	want := "A=1,B=9,C=3"
	if strings.Join(got, ",") != want {
		t.Fatalf("mergeEnv = %q, want %q", strings.Join(got, ","), want)
	}
}
