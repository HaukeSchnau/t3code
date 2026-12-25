//go:build !linux

package taskworld

import (
	"errors"
	"io/fs"
	"math"
	"os"
	"syscall"
)

var errShelfHost = errors.New("only a Linux host can tell that nothing uses the world")

func freeBytes(string) (uint64, error) { return 0, errShelfHost }

func changeTime(fs.FileInfo) int64 { return math.MaxInt64 }

func syncTree(string) error {
	syscall.Sync()
	return nil
}

func noWriter(*os.File) error { return errShelfHost }

func userAttributes(string) (string, error) { return "", errShelfHost }

func LowerPriority() error { return nil }
