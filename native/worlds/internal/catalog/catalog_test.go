package catalog_test

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"worlds/internal/catalog"
	"worlds/internal/testutil"
)

func TestResolveAndRefresh(t *testing.T) {
	cache := t.TempDir()
	_, m1, c1 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/t3code", map[string]string{"f.txt": "v1\n"})
	_, m2, c2 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/org-a/shared", map[string]string{"f.txt": "a\n"})
	_, m3, c3 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/org-b/shared", map[string]string{"f.txt": "b\n"})

	catPath := testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{
		{Name: "git.schnau.dev/schnau/t3code", Branch: "main", Commit: c1, Mirror: m1},
		{Name: "git.schnau.dev/org-a/shared", Branch: "main", Commit: c2, Mirror: m2},
		{Name: "git.schnau.dev/org-b/shared", Branch: "main", Commit: c3, Mirror: m3},
		{Name: "../bad/repo", Branch: "main", Commit: c1, Mirror: m1},
	})

	store := catalog.NewStore(cache)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	// Exact, unique suffix, and disambiguated suffix resolution.
	if r, err := store.Resolve("schnau", "t3code"); err != nil || r.Name != "git.schnau.dev/schnau/t3code" {
		t.Fatalf("resolve t3code: %v, %v", r, err)
	}
	if r, err := store.Resolve("schnau", "org-a/shared"); err != nil || r.Name != "git.schnau.dev/org-a/shared" {
		t.Fatalf("resolve org-a/shared: %v, %v", r, err)
	}
	if _, err := store.Resolve("schnau", "shared"); err == nil || !strings.Contains(err.Error(), "ambiguous") {
		t.Fatalf("expected ambiguity error for 'shared', got %v", err)
	}
	if store.Repo("schnau", "../bad/repo") != nil {
		t.Fatalf("malformed repo name should have been filtered")
	}

	// Verify blob reading and live catalog refresh when mirror path and commit update.
	r := store.Repo("schnau", "git.schnau.dev/schnau/t3code")
	tr, err := r.Tree()
	if err != nil {
		t.Fatalf("tree: %v", err)
	}
	b, err := r.Blob(tr.Root.Kids["f.txt"].OID)
	if err != nil || string(b) != "v1\n" {
		t.Fatalf("blob = %q, %v", string(b), err)
	}

	_, m1v2, c1New := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/t3code-v2", map[string]string{"f.txt": "v2\n"})
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{
		{Name: "git.schnau.dev/schnau/t3code", Branch: "main", Commit: c1New, Mirror: m1v2},
	})
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(catPath, future, future)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh 2: %v", err)
	}
	r2 := store.Repo("schnau", "git.schnau.dev/schnau/t3code")
	if r2 == nil {
		t.Fatalf("repo missing after refresh")
	}
	if _, commit := r2.Head(); commit != c1New {
		t.Fatalf("repo commit = %q, want %q", commit, c1New)
	}
	tr2, err := r2.Tree()
	if err != nil {
		t.Fatalf("tree 2: %v", err)
	}
	b2, err := r2.Blob(tr2.Root.Kids["f.txt"].OID)
	if err != nil || string(b2) != "v2\n" {
		t.Fatalf("blob 2 = %q, %v", string(b2), err)
	}
}

func TestConcurrentSameMirrorRefreshAndTree(t *testing.T) {
	cache := t.TempDir()
	src, mirror, tip1 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/race", map[string]string{"f.txt": "v1\n"})
	if err := os.WriteFile(filepath.Join(src, "f.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, src, "add", "f.txt")
	testutil.Git(t, src, "commit", "-q", "-m", "v2")
	tip2 := testutil.Git(t, src, "rev-parse", "HEAD")
	testutil.Git(t, src, "push", "--quiet", mirror, "main:refs/heads/main")

	catPath := testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{
		{Name: "git.schnau.dev/schnau/race", Branch: "main", Commit: tip1, Mirror: mirror},
	})

	store := catalog.NewStore(cache)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	var wg sync.WaitGroup
	errs := make(chan error, 16)
	wg.Add(2)
	go func() {
		defer wg.Done()
		base := time.Now().Add(time.Second)
		for i := 0; i < 20; i++ {
			commit := tip1
			if i%2 == 1 {
				commit = tip2
			}
			testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{
				{Name: "git.schnau.dev/schnau/race", Branch: "main", Commit: commit, Mirror: mirror},
			})
			ts := base.Add(time.Duration(i+1) * time.Second)
			_ = os.Chtimes(catPath, ts, ts)
			if err := store.Refresh(); err != nil {
				errs <- err
				return
			}
		}
	}()
	go func() {
		defer wg.Done()
		for i := 0; i < 40; i++ {
			r := store.Repo("schnau", "git.schnau.dev/schnau/race")
			if r == nil {
				continue
			}
			tr, err := r.Tree()
			if err != nil {
				errs <- err
				return
			}
			if tr.Commit != tip1 && tr.Commit != tip2 {
				t.Errorf("unexpected commit %q", tr.Commit)
				return
			}
		}
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent refresh/tree error: %v", err)
	}
}
