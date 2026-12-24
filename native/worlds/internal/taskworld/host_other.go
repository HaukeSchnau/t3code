//go:build !linux

package taskworld

import (
	"errors"
	"os"
)

var errShelfHost = errors.New("only a Linux host can tell that nothing uses the world")

func freeBytes(string) (uint64, error) { return 0, errShelfHost }

func noWriter(*os.File) error { return errShelfHost }

func userAttributes(string) (string, error) { return "", errShelfHost }

func LowerPriority() error { return nil }
