//go:build darwin

package serve

import (
	"context"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"

	"worlds/internal/catalog"
)

// MountAndServe serves store over loopback NFSv3 on macOS (zero macFUSE kext)
// and mounts it read-only at mountPoint until ctx is cancelled.
func MountAndServe(ctx context.Context, store *catalog.Store, mountPoint string) error {
	if err := os.MkdirAll(mountPoint, 0o755); err != nil {
		return fmt.Errorf("mkdir %s: %w", mountPoint, err)
	}
	// Keep the NFSv3 server alive until /sbin/umount finishes its UMNT RPC.
	nfsCtx, cancelNFS := context.WithCancel(context.Background())
	defer cancelNFS()

	addr, err := StartNFS(nfsCtx, store, "127.0.0.1:0")
	if err != nil {
		return fmt.Errorf("start loopback NFSv3: %w", err)
	}
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return err
	}
	opts := fmt.Sprintf("ro,vers=3,tcp,nolocks,port=%s,mountport=%s", port, port)
	cmd := exec.CommandContext(ctx, "/sbin/mount_nfs", "-o", opts, "127.0.0.1:/", mountPoint)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("mount_nfs %s: %w: %s", mountPoint, err, string(out))
	}
	log.Printf("catalogfs mounted loopback NFSv3 (%s) at %s", addr, mountPoint)
	<-ctx.Done()
	if out, err := exec.Command("/sbin/umount", mountPoint).CombinedOutput(); err != nil {
		log.Printf("catalogfs umount %s: %v: %s (retrying -f)", mountPoint, err, string(out))
		if out2, err2 := exec.Command("/sbin/umount", "-f", mountPoint).CombinedOutput(); err2 != nil {
			log.Printf("catalogfs umount -f %s: %v: %s", mountPoint, err2, string(out2))
		}
	}
	cancelNFS()
	return nil
}
