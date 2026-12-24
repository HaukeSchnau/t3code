package taskworld

import (
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

// What the two big caches in a world's XDG cache hold, by the path below .env/cache: the registry's
// answers pnpm keeps, and what Go compiled, named by its hash. A file of another form is carried.
var (
	cacheFolder = regexp.MustCompile(`^\.env/cache/(pnpm/v\d+/metadata[a-z-]*|go-build)$`)
	cacheFile   = regexp.MustCompile(`^\.env/cache/(pnpm/v\d+/metadata[a-z-]*/.+\.jsonl?|go-build/(README|trim\.txt|[0-9a-f]{2}/[0-9a-f]{64}-(a|d|d/[^/]+)))$`)
)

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

// reproducible reports a path that a tool makes again, or that holds nothing: the world's empty lock,
// a login Unpack links again, a socket, a known cache, installed packages and compiled Python. When
// in doubt it says no, and the capsule carries the path.
func reproducible(p, slashRel string, d fs.DirEntry) (bool, error) {
	parent, name := filepath.ToSlash(filepath.Dir(slashRel)), d.Name()
	switch {
	case isRuntimeFile(d):
		return true, nil
	case slashRel == lockFileName:
		info, err := d.Info()
		return err == nil && info.Mode().IsRegular() && info.Size() == 0, err
	case parent == ".env/claude":
		return slices.Contains(claudeHostAuthNames, name) && isLogin(name, d), nil
	case parent == ".env/codex":
		return slices.Contains(codexHostAuthNames, name) && isLogin(name, d), nil
	case !d.IsDir():
		return false, nil
	case cacheFolder.MatchString(slashRel):
		return onlyCacheFiles(p, slashRel)
	case name == "node_modules":
		return onlyInstalledPackages(p)
	case name == "__pycache__":
		return onlyCompiledPython(p)
	}
	return false, nil
}

// isLogin reports a link to the host's login, or the login itself where a token refresh wrote it.
func isLogin(name string, d fs.DirEntry) bool {
	return d.Type()&os.ModeSymlink != 0 || (d.Type().IsRegular() && (name == ".credentials.json" || name == "auth.json"))
}

func onlyCacheFiles(dir, slashDir string) (bool, error) {
	only := true
	err := filepath.WalkDir(dir, func(q string, e fs.DirEntry, err error) error {
		if err != nil || e.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, q)
		if err == nil && !(e.Type().IsRegular() && cacheFile.MatchString(path.Join(slashDir, filepath.ToSlash(rel)))) {
			only = false
			return filepath.SkipAll
		}
		return err
	})
	return only, err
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
