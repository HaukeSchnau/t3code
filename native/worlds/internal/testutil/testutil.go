package testutil

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"worlds/internal/catalog"
)

// Git runs a git command with deterministic test author/committer identity.
func Git(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com",
		"GIT_TERMINAL_PROMPT=0",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %s in %s: %v\n%s", strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

// WriteCatalog writes <cache>/<area>/catalog.json for repos.
func WriteCatalog(t *testing.T, cache, area string, repos []catalog.RepoEntry) string {
	t.Helper()
	b, err := json.MarshalIndent(catalog.File{World: area, Repos: repos}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(cache, area, "catalog.json")
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

// CreateDemoMirror creates a bare mirror in cache from files and returns (src, mirror, tip).
func CreateDemoMirror(t *testing.T, cache, area, repoName string, files map[string]string) (src, mirror, tip string) {
	t.Helper()
	src = filepath.Join(t.TempDir(), "src")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	Git(t, src, "init", "-q", "-b", "main")
	for rel, content := range files {
		p := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	Git(t, src, "add", ".")
	Git(t, src, "commit", "-q", "-m", "initial")
	tip = Git(t, src, "rev-parse", "HEAD")

	mirror = filepath.Join(cache, area, "mirrors", filepath.FromSlash(repoName)+".git")
	if err := os.MkdirAll(filepath.Dir(mirror), 0o755); err != nil {
		t.Fatal(err)
	}
	Git(t, "", "clone", "--bare", "--quiet", src, mirror)
	return src, mirror, tip
}
