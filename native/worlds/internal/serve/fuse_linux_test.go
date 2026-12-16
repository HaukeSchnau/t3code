//go:build linux

package serve_test

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"worlds/internal/catalog"
	"worlds/internal/serve"
	"worlds/internal/testutil"
)

func TestMountAndServeLinuxFUSE(t *testing.T) {
	if _, err := os.OpenFile("/dev/fuse", os.O_RDWR, 0); err != nil {
		t.Skipf("/dev/fuse unavailable (%v); skipping live FUSE mount test", err)
	}
	if _, err := exec.LookPath("fusermount3"); err != nil {
		t.Skipf("fusermount3 not in PATH (%v); skipping live FUSE mount test", err)
	}

	cache := t.TempDir()
	_, mirror, tip1 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/demo", map[string]string{
		"hello.txt": "v1\n",
	})
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/demo",
		Branch: "main",
		Commit: tip1,
		Mirror: mirror,
	}})

	store := catalog.NewStore(cache)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	mnt := filepath.Join(t.TempDir(), "catalog")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- serve.MountAndServe(ctx, store, mnt)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	})

	target := filepath.Join(mnt, "schnau", "git.schnau.dev", "schnau", "demo", "hello.txt")
	var got []byte
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(target)
		if err == nil {
			got = b
			break
		}
		select {
		case err := <-done:
			if err != nil {
				t.Skipf("FUSE mount not permitted in this environment: %v", err)
			}
			t.Fatalf("MountAndServe exited early without error")
		default:
		}
		time.Sleep(50 * time.Millisecond)
	}
	if string(got) != "v1\n" {
		t.Fatalf("mounted hello.txt = %q, want %q", string(got), "v1\n")
	}

	// Writes inside the mounted catalog must fail with EROFS.
	err := os.WriteFile(filepath.Join(mnt, "schnau", "git.schnau.dev", "schnau", "demo", "bad.txt"), []byte("x"), 0o644)
	if !errors.Is(err, syscall.EROFS) {
		t.Fatalf("write into FUSE catalog err = %v, want EROFS", err)
	}

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("MountAndServe shutdown error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("MountAndServe did not exit on ctx cancel")
	}
}
