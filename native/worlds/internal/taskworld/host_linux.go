package taskworld

import (
	"cmp"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

func freeBytes(dir string) (uint64, error) {
	var st unix.Statfs_t
	if err := unix.Statfs(dir, &st); err != nil {
		return 0, err
	}
	return st.Bavail * uint64(st.Bsize), nil
}

// changeTime is when the file's content, mode or place last changed. No program can set it.
func changeTime(info fs.FileInfo) int64 {
	return info.Sys().(*syscall.Stat_t).Ctim.Nano()
}

// syncTree waits until everything written so far to the folder's file system is on the disk.
func syncTree(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	return cmp.Or(unix.Syncfs(int(f.Fd())), f.Close())
}

// noWriter fails while any process, whoever runs it, can still write to the file: by an open
// descriptor or a mapping that outlived it. The kernel grants a read lease only without one.
func noWriter(f *os.File) error {
	if _, err := unix.FcntlInt(f.Fd(), unix.F_SETLEASE, unix.F_RDLCK); err != nil {
		if errors.Is(err, unix.EAGAIN) {
			return errors.New("a process has it open for writing")
		}
		return fmt.Errorf("can't tell whether a process writes to it: %w", err)
	}
	_, err := unix.FcntlInt(f.Fd(), unix.F_SETLEASE, unix.F_UNLCK)
	return err
}

// userAttributes names the extended attributes a person or tool set, which a capsule doesn't carry.
func userAttributes(path string) (string, error) {
	size, err := unix.Llistxattr(path, nil)
	if errors.Is(err, unix.ENOTSUP) || size == 0 {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	buf := make([]byte, size)
	if size, err = unix.Llistxattr(path, buf); err != nil {
		return "", err
	}
	var names []string
	for _, name := range strings.Split(strings.TrimRight(string(buf[:size]), "\x00"), "\x00") {
		if strings.HasPrefix(name, "user.") {
			names = append(names, name)
		}
	}
	return strings.Join(names, ", "), nil
}

// LowerPriority gives this process and the git and jj it starts only the CPU and disk time nothing
// else wants. Linux keeps both per thread, and a new thread takes its creator's.
func LowerPriority() error {
	const idleClass, processWho = 3 << 13, 1
	tasks, err := os.ReadDir("/proc/self/task")
	if err != nil {
		return err
	}
	for _, task := range tasks {
		tid, err := strconv.Atoi(task.Name())
		if err != nil {
			continue
		}
		if err := unix.Setpriority(unix.PRIO_PROCESS, tid, 19); err != nil {
			return err
		}
		if _, _, errno := syscall.Syscall(unix.SYS_IOPRIO_SET, processWho, uintptr(tid), idleClass); errno != 0 {
			return errno
		}
	}
	return nil
}
