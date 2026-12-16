package serve_test

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"syscall"
	"testing"

	"github.com/go-git/go-billy/v5"
	nfsfile "github.com/willscott/go-nfs/file"

	"worlds/internal/catalog"
	"worlds/internal/serve"
	"worlds/internal/testutil"
)

func TestCatalogFSReadOnlyAndNFSServer(t *testing.T) {
	cache := t.TempDir()
	_, mirror, tip := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/demo", map[string]string{
		"README.md":      "hello catalog\n",
		"sub/nested.txt": "nested\n",
	})
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/demo",
		Branch: "main",
		Commit: tip,
		Mirror: mirror,
	}})

	store := catalog.NewStore(cache)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	cfs := serve.NewCatalogFS(store)

	// Verify read-only capability advertisement so go-nfs returns NFSStatusROFS.
	if billy.CapabilityCheck(cfs, billy.WriteCapability) {
		t.Fatalf("CatalogFS must not advertise WriteCapability")
	}
	if !billy.CapabilityCheck(cfs, billy.ReadCapability) {
		t.Fatalf("CatalogFS must advertise ReadCapability")
	}

	// Verify directory Sys() metadata and EISDIR on Open(dir).
	dirInfo, err := cfs.Stat("/schnau")
	if err != nil {
		t.Fatalf("stat /schnau: %v", err)
	}
	nfi := nfsfile.GetInfo(dirInfo)
	if nfi == nil || nfi.Nlink != 2 || nfi.Fileid == 0 {
		t.Fatalf("unexpected nfs file info: %+v", nfi)
	}
	if _, err := cfs.Open("/schnau"); !errors.Is(err, syscall.EISDIR) {
		t.Fatalf("Open(dir) err = %v, want EISDIR", err)
	}

	// Directory traversal from root -> area -> forge -> owner -> repo -> file.
	rootEnts, err := cfs.ReadDir("/")
	if err != nil || len(rootEnts) != 1 || rootEnts[0].Name() != "schnau" {
		t.Fatalf("root ReadDir = %v, %v", rootEnts, err)
	}
	f, err := cfs.Open("/schnau/git.schnau.dev/schnau/demo/sub/nested.txt")
	if err != nil {
		t.Fatalf("open nested: %v", err)
	}
	content, err := io.ReadAll(f)
	_ = f.Close()
	if err != nil || string(content) != "nested\n" {
		t.Fatalf("nested content = %q, %v", string(content), err)
	}

	// All write operations must fail with EROFS.
	if _, err := cfs.Create("/schnau/git.schnau.dev/schnau/demo/new.txt"); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("Create err = %v, want EROFS", err)
	}
	if _, err := cfs.OpenFile("/schnau/git.schnau.dev/schnau/demo/README.md", os.O_RDWR, 0); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("OpenFile O_RDWR err = %v, want EROFS", err)
	}

	// Verify loopback NFSv3 listener starts and shuts down cleanly on ctx cancel.
	ctx, cancel := context.WithCancel(context.Background())
	addr, err := serve.StartNFS(ctx, store, "127.0.0.1:0")
	if err != nil {
		t.Fatalf("StartNFS: %v", err)
	}
	if !strings.HasPrefix(addr, "127.0.0.1:") {
		t.Fatalf("unexpected NFS addr %q", addr)
	}
	cancel()
}
