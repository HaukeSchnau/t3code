package taskworld

import (
	"io"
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

// How a file of pnpm's metadata starts. A person's notes beside them don't.
var registryAnswer = regexp.MustCompile(`^(pnpm-meta-v\d+ |\{"(etag|modified)":)`)

// What package managers write directly in node_modules, beside the packages.
var installRecord = regexp.MustCompile(`^(\.modules\.yaml|\.package-lock\.json|\.yarn-integrity|\.pnpm-workspace-state.*\.json)$`)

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
	case path.Base(parent) == "node_modules":
		return installed(p, d)
	case !d.IsDir():
		return false, nil
	case cacheFolder.MatchString(slashRel):
		return onlyCacheFiles(p, slashRel)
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
		if err != nil {
			return err
		}
		only = e.Type().IsRegular() && cacheFile.MatchString(path.Join(slashDir, filepath.ToSlash(rel)))
		if only && path.Base(slashDir) != "go-build" {
			only, err = startsLike(q, registryAnswer)
		}
		if !only && err == nil {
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

func startsLike(p string, form *regexp.Regexp) (bool, error) {
	f, err := os.Open(p)
	if err != nil {
		return false, err
	}
	defer f.Close()
	head := make([]byte, 64)
	n, err := io.ReadFull(f, head)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return false, err
	}
	return form.Match(head[:n]), nil
}

// installed reports an entry of node_modules that installing brings back: a package or a scope or
// store of them, a link to one, or the package manager's record.
func installed(p string, d fs.DirEntry) (bool, error) {
	if d.IsDir() {
		return onlyInstalledPackages(p)
	}
	if d.Type()&os.ModeSymlink != 0 {
		return relativeLink(p)
	}
	return d.Type().IsRegular() && installRecord.MatchString(d.Name()), nil
}

// relativeLink reports a link as package managers make them. A person's points anywhere.
func relativeLink(p string) (bool, error) {
	target, err := os.Readlink(p)
	return err == nil && !filepath.IsAbs(target), err
}

// onlyInstalledPackages reports a folder where every file belongs to a package, with no secrets
// file or checkout in it.
func onlyInstalledPackages(dir string) (bool, error) {
	only := true
	packages := map[string]bool{}
	err := filepath.WalkDir(dir, func(q string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name, inPackage := e.Name(), packages[filepath.Dir(q)]
		switch {
		case name == ".git" || name == ".jj" || (!e.IsDir() && (name == ".env" || strings.HasPrefix(name, ".env."))):
			only = false
		case e.IsDir():
			_, err := os.Lstat(filepath.Join(q, "package.json"))
			packages[q] = inPackage || err == nil
		case e.Type()&os.ModeSymlink != 0:
			if only, err = relativeLink(q); err != nil {
				return err
			}
		default:
			only = inPackage || q == filepath.Join(dir, "lock.yaml") && filepath.Base(dir) == ".pnpm"
		}
		if !only {
			return filepath.SkipAll
		}
		return nil
	})
	return only, err
}
