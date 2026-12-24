package taskworld

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Folders package managers, compilers and agents keep in a world's XDG cache.
var agentCaches = map[string]bool{
	"bun":               true,
	"claude-cli-nodejs": true,
	"codex":             true,
	"electron":          true,
	"fontconfig":        true,
	"go-build":          true,
	"goimports":         true,
	"golangci-lint":     true,
	"nix":               true,
	"node":              true,
	"node-gyp":          true,
	"pip":               true,
	"pnpm":              true,
	"uv":                true,
}

// Entries of node_modules that belong to no package.
var packageManagerEntries = map[string]bool{
	".bin":               true,
	".cache":             true,
	".modules.yaml":      true,
	".package-lock.json": true,
	".pnpm":              true,
	".vite":              true,
	".vite-temp":         true,
	".vitest-cache":      true,
	".yarn-integrity":    true,
}

// reproducible reports a path that a tool makes again, or that holds nothing: the world's lock, a
// login Unpack links again, a socket, a known cache, installed packages and compiled Python. When in
// doubt it says no, and the capsule carries the path.
func reproducible(p, slashRel string, d fs.DirEntry) (bool, error) {
	parent, name := filepath.ToSlash(filepath.Dir(slashRel)), d.Name()
	switch {
	case slashRel == lockFileName || isRuntimeFile(d):
		return true, nil
	case parent == ".env/claude":
		return slices.Contains(claudeHostAuthNames, name) && isLogin(name, d), nil
	case parent == ".env/codex":
		return slices.Contains(codexHostAuthNames, name) && isLogin(name, d), nil
	case !d.IsDir():
		return false, nil
	case parent == ".env/cache":
		return agentCaches[name], nil
	case name == "node_modules":
		return onlyInstalledPackages(p)
	case name == "__pycache__":
		return onlyCompiledPython(p)
	}
	return false, nil
}

// isLogin reports a link to the host's login, or the login itself where a token refresh wrote it.
func isLogin(name string, d fs.DirEntry) bool {
	return d.Type()&os.ModeSymlink != 0 || name == ".credentials.json" || name == "auth.json"
}

func onlyCompiledPython(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	return err == nil && !slices.ContainsFunc(entries, func(e fs.DirEntry) bool {
		return !e.Type().IsRegular() || !strings.HasSuffix(e.Name(), ".pyc")
	}), err
}

// onlyInstalledPackages reports a node_modules where every file belongs to a package or to the
// package manager, with no secrets file or checkout in it.
func onlyInstalledPackages(dir string) (bool, error) {
	only := true
	packages := map[string]bool{}
	err := filepath.WalkDir(dir, func(q string, e fs.DirEntry, err error) error {
		if err != nil || q == dir {
			return err
		}
		name, parent := e.Name(), filepath.Dir(q)
		if name == ".git" || name == ".jj" || (!e.IsDir() && (name == ".env" || strings.HasPrefix(name, ".env."))) {
			only = false
			return filepath.SkipAll
		}
		rel, _ := filepath.Rel(dir, q)
		top := strings.SplitN(filepath.ToSlash(rel), "/", 2)[0]
		managed := packageManagerEntries[top] || strings.HasPrefix(top, ".pnpm-workspace-state")
		if e.IsDir() {
			if _, err := os.Lstat(filepath.Join(q, "package.json")); packages[parent] || err == nil {
				packages[q] = true
			}
			return nil
		}
		if e.Type()&os.ModeSymlink == 0 && !managed && !packages[parent] {
			only = false
			return filepath.SkipAll
		}
		return nil
	})
	return only, err
}
