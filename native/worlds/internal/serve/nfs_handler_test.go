package serve

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	nfs "github.com/willscott/go-nfs"
	nfsfile "github.com/willscott/go-nfs/file"

	"worlds/internal/catalog"
	"worlds/internal/testutil"
)

func TestStatelessNFSHandlesSurviveRestartAndCommitRefresh(t *testing.T) {
	cache := t.TempDir()
	longRepo := "git.schnau.dev/very-long-organization-name/very-long-subgroup-prefix/demo"
	work, mirror, tip1 := testutil.CreateDemoMirror(t, cache, "schnau", longRepo, map[string]string{
		"README.md":      "v1\n",
		"sub/nested.txt": "nested v1\n",
	})
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   longRepo,
		Branch: "main",
		Commit: tip1,
		Mirror: mirror,
	}})

	store1 := catalog.NewStore(cache)
	if err := store1.Refresh(); err != nil {
		t.Fatalf("refresh1: %v", err)
	}
	defer store1.Close()

	h1 := newStatelessNFSHandler(store1)
	rootFH := h1.ToHandle(h1.fs, nil)
	areaFH := h1.ToHandle(h1.fs, []string{"schnau"})
	longPrefixParts := []string{"schnau", "git.schnau.dev", "very-long-organization-name", "very-long-subgroup-prefix"}
	longPrefixFH := h1.ToHandle(h1.fs, longPrefixParts)
	repoParts := append(append([]string{}, longPrefixParts...), "demo")
	fileParts := append(append([]string{}, repoParts...), "sub", "nested.txt")
	repoFH := h1.ToHandle(h1.fs, repoParts)
	fileFH := h1.ToHandle(h1.fs, fileParts)

	fiBefore, err := h1.fs.Stat("/" + filepath.ToSlash(filepath.Join(fileParts...)))
	if err != nil {
		t.Fatalf("stat before commit advance: %v", err)
	}
	fileIDBefore := nfsfile.GetInfo(fiBefore).Fileid

	// Simulate a full catalogfs restart with a brand new Store and statelessNFSHandler.
	store2 := catalog.NewStore(cache)
	if err := store2.Refresh(); err != nil {
		t.Fatalf("refresh2: %v", err)
	}
	defer store2.Close()
	h2 := newStatelessNFSHandler(store2)

	for _, tc := range []struct {
		name string
		fh   []byte
		want []string
	}{
		{"root", rootFH, []string{}},
		{"area", areaFH, []string{"schnau"}},
		{"longPrefix", longPrefixFH, longPrefixParts},
		{"repo", repoFH, repoParts},
		{"file", fileFH, fileParts},
	} {
		_, got, err := h2.FromHandle(tc.fh)
		if err != nil {
			t.Fatalf("FromHandle(%s) after restart: %v", tc.name, err)
		}
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("FromHandle(%s) = %v, want %v", tc.name, got, tc.want)
		}
	}

	// Advance the repo commit and verify repo root + unchanged file handles AND fileid stay identical.
	if err := os.WriteFile(filepath.Join(work, "README.md"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, work, "add", "README.md")
	testutil.Git(t, work, "commit", "-q", "-m", "v2")
	testutil.Git(t, work, "push", "-q", mirror, "main")
	tip2 := testutil.Git(t, work, "rev-parse", "HEAD")
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   longRepo,
		Branch: "main",
		Commit: tip2,
		Mirror: mirror,
	}})
	if err := store2.Refresh(); err != nil {
		t.Fatalf("refresh after commit: %v", err)
	}
	if _, got, err := h2.FromHandle(fileFH); err != nil || !reflect.DeepEqual(got, fileParts) {
		t.Fatalf("FromHandle(file) after commit advance = (%v, %v)", got, err)
	}
	fiAfter, err := h2.fs.Stat("/" + filepath.ToSlash(filepath.Join(fileParts...)))
	if err != nil {
		t.Fatalf("stat after commit advance: %v", err)
	}
	if fileIDAfter := nfsfile.GetInfo(fiAfter).Fileid; fileIDAfter != fileIDBefore {
		t.Fatalf("unchanged file NFS fileid changed across unrelated commit: %d -> %d", fileIDBefore, fileIDAfter)
	}

	// Invalid handles must return NFSStatusStale.
	var statusErr *nfs.NFSStatusError
	if _, _, err := h2.FromHandle([]byte{0x99}); !errors.As(err, &statusErr) || statusErr.NFSStatus != nfs.NFSStatusStale {
		t.Fatalf("invalid handle err = %v, want NFSStatusStale", err)
	}
}
