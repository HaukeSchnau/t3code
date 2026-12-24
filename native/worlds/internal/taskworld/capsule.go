package taskworld

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"

	"worlds/internal/catalog"
)

// ExcludedDirs are disposable build/dependency caches omitted from Slim Capsule archives.
var ExcludedDirs = map[string]bool{
	"node_modules": true,
	".turbo":       true,
	".direnv":      true,
	".devenv":      true,
	".gradle":      true,
	"target":       true,
	"__pycache__":  true,
	".venv":        true,
	".cache":       true,
}

// PackResult describes a produced Slim Capsule directory.
type PackResult struct {
	Slug         string `json:"slug"`
	Area         string `json:"area"`
	ArchiveBytes int64  `json:"archiveBytes"`
	RepoCount    int    `json:"repoCount"`
}

type capsuleMeta struct {
	Version   int    `json:"version"`
	SourceDir string `json:"sourceDir"`
	Slug      string `json:"slug"`
	Area      string `json:"area"`
	// LeftOut names every path a shelf capsule doesn't carry, for Verify to judge.
	LeftOut []string `json:"leftOut,omitempty"`
	// RootMode is the world folder's own mode, which the archive has no entry for.
	RootMode fs.FileMode `json:"rootMode,omitempty"`
}

// PackOptions tells a capsule for this host's shelf, whose world is removed, from one that moves.
type PackOptions struct {
	// Shelf leaves out only what a tool can make again, and lists it. A moving capsule leaves out
	// every folder in ExcludedDirs, since the source keeps its world until the target runs.
	Shelf bool
	// ReserveBytes must stay free beside the world's size, which bounds the archive's.
	ReserveBytes uint64
}

// Pack archives a Task World into outDir (Slim Capsule format):
// world.toml, agent-notes/, each repo's private .git delta + .jj + working files (minus caches),
// .worktrees/, and .env/{claude,codex,tmp} (excluding host auth symlinks and .env/cache).
func Pack(worldDir, outDir string, opts PackOptions) (*PackResult, error) {
	m, err := LoadManifest(worldDir)
	if err != nil {
		return nil, err
	}
	absWorld, err := resolveRealPath(worldDir)
	if err != nil {
		return nil, err
	}
	absOut, err := resolveRealPath(outDir)
	if err != nil {
		return nil, err
	}
	if absOut == absWorld || strings.HasPrefix(absOut, absWorld+string(os.PathSeparator)) {
		return nil, fmt.Errorf("capsule output dir %s must not be inside world dir %s", absOut, absWorld)
	}
	if err := os.MkdirAll(absOut, 0o755); err != nil {
		return nil, err
	}
	protectedDirs, err := collectProtectedDirs(absWorld, m)
	if err != nil {
		return nil, fmt.Errorf("inspect tracked files before pack: %w", err)
	}

	tmpTar, err := os.CreateTemp(absOut, "world.tar.gz.*.tmp")
	if err != nil {
		return nil, err
	}
	tmpTarPath := tmpTar.Name()
	cleanupTar := true
	defer func() {
		if cleanupTar {
			_ = os.Remove(tmpTarPath)
		}
	}()
	gz := gzip.NewWriter(tmpTar)
	tw := tar.NewWriter(gz)

	leaves := movingCapsuleLeaves(absWorld, m, protectedDirs)
	if opts.Shelf {
		leaves = shelfCapsuleLeaves(absWorld, m, protectedDirs)
	}
	if opts.ReserveBytes > 0 {
		if err := checkRoom(absWorld, absOut, leaves, opts.ReserveBytes); err != nil {
			return nil, err
		}
	}
	var leftOut []string
	walkErr := walkCapsuleFiles(absWorld, leaves, func(slashRel string) { leftOut = append(leftOut, slashRel) }, func(p, slashRel string, info fs.FileInfo) error {
		var err error
		var link string
		if info.Mode()&os.ModeSymlink != 0 {
			link, err = os.Readlink(p)
			if err != nil {
				return err
			}
		}
		hdr, err := tar.FileInfoHeader(info, link)
		if err != nil {
			return err
		}
		hdr.Name = slashRel
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		if info.Mode().IsRegular() {
			src, err := os.Open(p)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(tw, src)
			_ = src.Close()
			if copyErr != nil {
				return copyErr
			}
		}
		return nil
	})

	// The world is removed once its capsule stands, so the capsule must outlive a power cut.
	if err := cmp.Or(walkErr, tw.Close(), gz.Close(), tmpTar.Sync(), tmpTar.Close()); err != nil {
		return nil, err
	}
	tarPath := filepath.Join(absOut, "world.tar.gz")
	if err := os.Rename(tmpTarPath, tarPath); err != nil {
		return nil, err
	}
	cleanupTar = false
	meta := capsuleMeta{Version: 1, SourceDir: absWorld, Slug: m.Slug, Area: m.Area}
	if opts.Shelf {
		info, err := os.Stat(absWorld)
		if err != nil {
			return nil, err
		}
		meta.LeftOut, meta.RootMode = leftOut, info.Mode().Perm()
	}
	metaBytes, _ := json.MarshalIndent(meta, "", "  ")
	metaTmp, err := os.CreateTemp(absOut, "capsule.json.*.tmp")
	if err != nil {
		return nil, err
	}
	metaTmpPath := metaTmp.Name()
	if _, err := metaTmp.Write(append(metaBytes, '\n')); err != nil {
		_ = metaTmp.Close()
		_ = os.Remove(metaTmpPath)
		return nil, err
	}
	if err := cmp.Or(metaTmp.Chmod(0o644), metaTmp.Sync(), metaTmp.Close(), os.Rename(metaTmpPath, filepath.Join(absOut, "capsule.json")), syncDir(absOut), syncDir(filepath.Dir(absOut))); err != nil {
		_ = os.Remove(metaTmpPath)
		return nil, err
	}
	st, err := os.Stat(tarPath)
	if err != nil {
		return nil, err
	}
	return &PackResult{
		Slug:         m.Slug,
		Area:         m.Area,
		ArchiveBytes: st.Size(),
		RepoCount:    len(m.Repos),
	}, nil
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	return cmp.Or(f.Sync(), f.Close())
}

// leavesOut says whether a capsule leaves a path out.
type leavesOut func(p, slashRel string, d fs.DirEntry) (bool, error)

// movingCapsuleLeaves leaves out disposable build and dependency directories no repo tracks, the
// agents' cache, and host logins, which Unpack links again on the target host.
func movingCapsuleLeaves(absWorld string, m *Manifest, protectedDirs map[string]bool) leavesOut {
	return func(p, slashRel string, d fs.DirEntry) (bool, error) {
		return slashRel == lockFileName || slashRel == ".env/cache" ||
			(d.IsDir() && ExcludedDirs[d.Name()] && !isVCSPath(slashRel) && !protectedDirs[slashRel] &&
				shouldExcludeCacheDir(absWorld, m, slashRel)) ||
			isHostEnvAuthEntry(slashRel, d.Type()&os.ModeSymlink != 0) || isRuntimeFile(d), nil
	}
}

// shelfCapsuleLeaves leaves out only what `reproducible` recognizes. A folder that merely has a
// cache's name is carried, since a person may keep something in it.
func shelfCapsuleLeaves(absWorld string, m *Manifest, protectedDirs map[string]bool) leavesOut {
	installs := map[string]bool{}
	return func(p, slashRel string, d fs.DirEntry) (bool, error) {
		if d.IsDir() && (isVCSPath(slashRel) || protectedDirs[slashRel]) {
			return false, nil
		}
		for _, dir := range []string{path.Dir(slashRel), slashRel} {
			if name := path.Base(dir); name != "node_modules" && name != "__pycache__" {
				continue
			}
			if _, asked := installs[dir]; !asked {
				installs[dir] = ignoredByItsRepo(absWorld, m, dir)
			}
			if !installs[dir] {
				return false, nil
			}
		}
		return reproducible(p, slashRel, d)
	}
}

// isRuntimeFile reports a socket or named pipe, which hold nothing once no process uses them.
func isRuntimeFile(d fs.DirEntry) bool {
	return d.Type()&(os.ModeSocket|os.ModeNamedPipe) != 0
}

// walkCapsuleFiles visits what a capsule carries, and names what it leaves out.
func walkCapsuleFiles(
	absWorld string,
	leaves leavesOut,
	leftOut func(slashRel string),
	visit func(p, slashRel string, info fs.FileInfo) error,
) error {
	return filepath.WalkDir(absWorld, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if p == absWorld {
			return nil
		}
		rel, err := filepath.Rel(absWorld, p)
		if err != nil {
			return err
		}
		slashRel := filepath.ToSlash(rel)
		skip, err := leaves(p, slashRel, d)
		if err != nil {
			return err
		}
		if skip {
			leftOut(slashRel)
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		if info.Mode()&(os.ModeDevice|os.ModeIrregular) != 0 {
			return fmt.Errorf("%s is a device file, which a capsule can't carry", slashRel)
		}
		return visit(p, slashRel, info)
	})
}

// checkRoom fails when the archive could take the host below the reserve.
func checkRoom(absWorld, outDir string, leaves leavesOut, reserve uint64) error {
	var size uint64
	err := walkCapsuleFiles(absWorld, leaves, func(string) {}, func(_, _ string, info fs.FileInfo) error {
		if info.Mode().IsRegular() {
			size += uint64(info.Size())
		}
		return nil
	})
	if err != nil {
		return err
	}
	free, err := freeBytes(outDir)
	if err != nil {
		return err
	}
	if free < size+reserve {
		return fmt.Errorf("the disk is short of room for its capsule: %d MiB free, up to %d MiB needed", free>>20, (size+reserve)>>20)
	}
	return nil
}

func resolveRealPath(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return resolved, nil
	}
	// If the leaf does not exist yet (e.g. outDir), resolve the deepest existing ancestor.
	var tail []string
	cur := abs
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, nil
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			return filepath.Join(append([]string{resolved}, tail...)...), nil
		}
	}
}

func isVCSPath(slashRel string) bool {
	for _, seg := range strings.Split(slashRel, "/") {
		if seg == ".git" || seg == ".jj" {
			return true
		}
	}
	return false
}

// collectProtectedDirs returns slash-normalized relative paths under absWorld that must not be
// excluded as disposable caches: every repo/worktree/notes root, their ancestors, and every
// directory containing tracked files in git or jj.
func collectProtectedDirs(absWorld string, m *Manifest) (map[string]bool, error) {
	protected := map[string]bool{}
	markAncestors := func(rel string) {
		for cur := strings.Trim(rel, "/"); cur != "" && cur != "."; cur = path.Dir(cur) {
			protected[cur] = true
		}
	}
	markTrackedFiles := func(relRoot, absDir string) error {
		markAncestors(relRoot)
		sawVCS := false
		if _, err := os.Stat(filepath.Join(absDir, ".git")); err == nil {
			sawVCS = true
			out, err := runCmd(absDir, append(gitNoPromptEnv(), "GIT_OPTIONAL_LOCKS=0"), gitBin(), "ls-files", "-z")
			if err != nil {
				return fmt.Errorf("git ls-files in %s: %w", relRoot, err)
			}
			for _, rec := range bytes.Split([]byte(out), []byte{0}) {
				if len(rec) == 0 {
					continue
				}
				markAncestors(path.Dir(path.Join(relRoot, string(rec))))
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		if _, err := os.Stat(filepath.Join(absDir, ".jj")); err == nil {
			sawVCS = true
			out, err := runCmd(absDir, gitNoPromptEnv(), jjBin(), "--ignore-working-copy", "file", "list", "--color=never")
			if err != nil {
				return fmt.Errorf("jj file list in %s: %w", relRoot, err)
			}
			for _, line := range strings.Split(out, "\n") {
				if line = strings.TrimSpace(line); line != "" {
					markAncestors(path.Dir(path.Join(relRoot, line)))
				}
			}
		} else if !os.IsNotExist(err) {
			return err
		}
		if !sawVCS {
			return fmt.Errorf("no .git or .jj metadata found in %s", relRoot)
		}
		return nil
	}
	for _, re := range m.Repos {
		if err := markTrackedFiles(re.Dir, filepath.Join(absWorld, filepath.FromSlash(re.Dir))); err != nil {
			return nil, err
		}
		wtBase := filepath.Join(absWorld, ".worktrees")
		ents, err := os.ReadDir(wtBase)
		if err != nil && !os.IsNotExist(err) {
			return nil, err
		}
		for _, e := range ents {
			if !e.IsDir() {
				continue
			}
			wtRel := path.Join(".worktrees", e.Name(), re.Dir)
			wtAbs := filepath.Join(absWorld, filepath.FromSlash(wtRel))
			if _, statErr := os.Stat(wtAbs); statErr == nil {
				if err := markTrackedFiles(wtRel, wtAbs); err != nil {
					return nil, err
				}
			} else if !os.IsNotExist(statErr) {
				return nil, statErr
			}
		}
	}
	notesAbs := filepath.Join(absWorld, "agent-notes")
	if _, err := os.Stat(notesAbs); err == nil {
		if err := markTrackedFiles("agent-notes", notesAbs); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	return protected, nil
}

func isHostEnvAuthEntry(slashRel string, isSymlink bool) bool {
	if isSymlink && (strings.HasPrefix(slashRel, ".env/claude/") || strings.HasPrefix(slashRel, ".env/codex/")) {
		return true
	}
	return slashRel == ".env/claude/.credentials.json" || slashRel == ".env/codex/auth.json"
}

func owningRepoForPath(absWorld string, m *Manifest, slashRel string) (gitDir, workTree, relInRepo string, ok bool) {
	for _, re := range m.Repos {
		if strings.HasPrefix(slashRel, re.Dir+"/") {
			primary := filepath.Join(absWorld, filepath.FromSlash(re.Dir))
			return filepath.Join(primary, ".git"), primary, strings.TrimPrefix(slashRel, re.Dir+"/"), true
		}
	}
	if strings.HasPrefix(slashRel, ".worktrees/") {
		rest := strings.TrimPrefix(slashRel, ".worktrees/")
		if slash := strings.IndexByte(rest, '/'); slash > 0 {
			worker := rest[:slash]
			afterWorker := rest[slash+1:]
			for _, re := range m.Repos {
				if strings.HasPrefix(afterWorker, re.Dir+"/") {
					// Secondary jj worker workspaces have no .git of their own; evaluate ignore
					// rules using the primary repo's .git paired with the worker's work tree.
					primaryGit := filepath.Join(absWorld, filepath.FromSlash(re.Dir), ".git")
					workerTree := filepath.Join(absWorld, ".worktrees", worker, filepath.FromSlash(re.Dir))
					return primaryGit, workerTree, strings.TrimPrefix(afterWorker, re.Dir+"/"), true
				}
			}
		}
	}
	if strings.HasPrefix(slashRel, "agent-notes/") {
		notes := filepath.Join(absWorld, "agent-notes")
		return filepath.Join(notes, ".git"), notes, strings.TrimPrefix(slashRel, "agent-notes/"), true
	}
	return "", "", "", false
}

func shouldExcludeCacheDir(absWorld string, m *Manifest, slashRel string) bool {
	gitDir, workTree, relInRepo, inRepo := owningRepoForPath(absWorld, m, slashRel)
	if !inRepo {
		return true
	}
	return isGitIgnored(gitDir, workTree, relInRepo)
}

// ignoredByItsRepo reports a folder that a repository of the world ignores. One in a loose folder, or
// in a checkout someone made inside a repository, may be the only copy of what it holds.
func ignoredByItsRepo(absWorld string, m *Manifest, slashRel string) bool {
	gitDir, workTree, relInRepo, inRepo := owningRepoForPath(absWorld, m, slashRel)
	if !inRepo {
		return false
	}
	for dir := path.Dir(relInRepo); dir != "."; dir = path.Dir(dir) {
		for _, vcs := range []string{".git", ".jj"} {
			if _, err := os.Lstat(filepath.Join(workTree, filepath.FromSlash(dir), vcs)); err == nil {
				return false
			}
		}
	}
	return isGitIgnored(gitDir, workTree, relInRepo)
}

func isGitIgnored(gitDir, workTree, relInRepo string) bool {
	if _, err := os.Stat(gitDir); err != nil {
		return false
	}
	cmd := exec.Command(gitBin(), "--git-dir="+gitDir, "--work-tree="+workTree, "check-ignore", "-q", "--", relInRepo)
	cmd.Dir = workTree
	cmd.Env = append(gitNoPromptEnv(), "GIT_OPTIONAL_LOCKS=0")
	return cmd.Run() == nil
}

// Unpack restores a Slim Capsule into targetDir, rebinding each repo's objects/info/alternates
// to cacheRoot's read-only mirrors, translating cross-host absolute paths (e.g. Linux -> macOS),
// and refreshing target-host auth symlinks.
func Unpack(archiveDir, targetDir, cacheRoot string) (*Manifest, error) {
	return UnpackWithFinalDir(archiveDir, targetDir, "", cacheRoot)
}

// UnpackWithFinalDir restores a Slim Capsule into targetDir while rewriting cross-host paths and
// recording OriginDir for finalDir (defaulting to targetDir when finalDir is empty). Callers can
// unpack into a move-owned staging directory and rename it atomically into finalDir.
func UnpackWithFinalDir(archiveDir, targetDir, finalDir, cacheRoot string) (*Manifest, error) {
	metaBytes, err := os.ReadFile(filepath.Join(archiveDir, "capsule.json"))
	if err != nil {
		return nil, fmt.Errorf("read capsule.json: %w", err)
	}
	var meta capsuleMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return nil, fmt.Errorf("parse capsule.json: %w", err)
	}
	absTarget, err := filepath.Abs(targetDir)
	if err != nil {
		return nil, err
	}
	absFinal, err := resolveRealPath(absTarget)
	if err != nil {
		return nil, err
	}
	if finalDir != "" {
		// Pack recorded the real path, so one through a link is still the same place.
		absFinal, err = resolveRealPath(finalDir)
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(filepath.Dir(absTarget), 0o755); err != nil {
		return nil, err
	}
	if err := os.Mkdir(absTarget, 0o755); err != nil {
		if os.IsExist(err) {
			return nil, fmt.Errorf("target world directory %s already exists", targetDir)
		}
		return nil, err
	}
	if err := extractTarGz(filepath.Join(archiveDir, "world.tar.gz"), absTarget); err != nil {
		_ = os.RemoveAll(absTarget)
		return nil, err
	}
	targetRoot, err := os.OpenRoot(absTarget)
	if err != nil {
		_ = os.RemoveAll(absTarget)
		return nil, err
	}
	defer targetRoot.Close()

	if fi, err := targetRoot.Lstat(ManifestFile); err != nil || !fi.Mode().IsRegular() {
		_ = os.RemoveAll(absTarget)
		return nil, fmt.Errorf("capsule %s must be a regular file", ManifestFile)
	}
	m, err := LoadManifest(absTarget)
	if err != nil {
		_ = os.RemoveAll(absTarget)
		return nil, err
	}
	if cacheRoot == "" {
		cacheRoot = catalog.DefaultCacheRoot
	}
	store := catalog.NewStore(cacheRoot)
	_ = store.Refresh()
	defer store.Close()

	// Rebind alternates for every repo to the target host's read-only mirror via targetRoot
	// so crafted symlinks in the archive can never redirect writes outside absTarget.
	for _, re := range m.Repos {
		mirrorObjects := mirrorObjectsDir(store, cacheRoot, m, re)
		if _, err := os.Stat(mirrorObjects); err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, fmt.Errorf("target host lacks mirror objects at %s: %w", mirrorObjects, err)
		}
		altRel := filepath.Join(filepath.FromSlash(re.Dir), ".git", "objects", "info", "alternates")
		if err := targetRoot.MkdirAll(filepath.Dir(altRel), 0o755); err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, err
		}
		if now, err := targetRoot.ReadFile(altRel); err == nil && string(now) == mirrorObjects+"\n" {
			continue
		}
		_ = targetRoot.Remove(altRel)
		af, err := targetRoot.OpenFile(altRel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, err
		}
		_, werr := af.Write([]byte(mirrorObjects + "\n"))
		if err := cmp.Or(werr, af.Close()); err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, err
		}
	}
	if meta.SourceDir != "" && meta.SourceDir != absFinal {
		// Translate worktree gitdir/jj paths when moving across different home prefixes (e.g. Linux <-> m1).
		dirs := []string{".worktrees"}
		for _, re := range m.Repos {
			dirs = append(dirs, filepath.FromSlash(re.Dir))
		}
		for _, dir := range dirs {
			if err := rewritePathFiles(absTarget, filepath.Join(absTarget, dir), meta.SourceDir, absFinal); err != nil {
				_ = os.RemoveAll(absTarget)
				return nil, err
			}
		}
	}

	if err := SetupEnvDirs(absTarget); err != nil {
		_ = os.RemoveAll(absTarget)
		return nil, err
	}
	// A world that comes back to its place keeps world.toml as a person may have edited it.
	if origin, err := resolveRealPath(m.OriginDir); err != nil || origin != absFinal {
		m.OriginDir = absFinal
		if err := SaveManifest(absTarget, m); err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, err
		}
	}
	if meta.RootMode != 0 {
		if err := os.Chmod(absTarget, meta.RootMode.Perm()); err != nil {
			_ = os.RemoveAll(absTarget)
			return nil, err
		}
	}
	// The caller deletes the capsule next.
	if err := syncTree(absTarget); err != nil {
		_ = os.RemoveAll(absTarget)
		return nil, err
	}
	return m, nil
}

func mirrorObjectsDir(store *catalog.Store, cacheRoot string, m *Manifest, re RepoEntry) string {
	mirror := filepath.Join(cacheRoot, m.Area, "mirrors", filepath.FromSlash(re.Name)+".git")
	if r := store.Repo(m.Area, re.Name); r != nil {
		mirror = r.Mirror
	}
	return filepath.Join(mirror, "objects")
}

// rewritePathFiles updates stored absolute paths in regular VCS pointer files (.git pointers,
// .git/worktrees/*/gitdir files, and .jj/repo pointers) when unpacking at a new host path.
func rewritePathFiles(worldRoot, subRoot, oldPrefix, newPrefix string) error {
	if _, err := os.Stat(subRoot); os.IsNotExist(err) {
		return nil
	}
	return filepath.WalkDir(subRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(worldRoot, p)
		if err != nil {
			return nil
		}
		slashRel := filepath.ToSlash(rel)
		base := d.Name()
		parent := filepath.Base(filepath.Dir(p))
		isGitWorktreeDir := base == "gitdir" && strings.Contains(slashRel, "/.git/worktrees/")
		isPointer := base == ".git" || isGitWorktreeDir || (base == "repo" && parent == ".jj")
		if !isPointer {
			return nil
		}
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		updated, changed := replacePathPrefix(string(b), oldPrefix, newPrefix)
		if !changed {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		return os.WriteFile(p, []byte(updated), info.Mode().Perm())
	})
}

func replacePathPrefix(text, oldPrefix, newPrefix string) (string, bool) {
	if oldPrefix == "" || !strings.Contains(text, oldPrefix) {
		return text, false
	}
	var b strings.Builder
	changed := false
	for len(text) > 0 {
		idx := strings.Index(text, oldPrefix)
		if idx < 0 {
			b.WriteString(text)
			break
		}
		b.WriteString(text[:idx])
		end := idx + len(oldPrefix)
		atBoundary := end == len(text) || text[end] == '/' || text[end] == '\\' || text[end] == '\n' || text[end] == '\r'
		if atBoundary {
			b.WriteString(newPrefix)
			changed = true
		} else {
			b.WriteString(oldPrefix)
		}
		text = text[end:]
	}
	return b.String(), changed
}

func extractTarGz(tarPath, targetDir string) error {
	f, err := os.Open(tarPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	// os.OpenRoot confines all path traversal to targetDir at the OS level, blocking symlink tar-slip.
	root, err := os.OpenRoot(targetDir)
	if err != nil {
		return err
	}
	defer root.Close()

	tr := tar.NewReader(gz)
	type dirMode struct {
		rel  string
		mode os.FileMode
	}
	var deferredDirModes []dirMode

	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		rel := filepath.Clean(filepath.FromSlash(hdr.Name))
		if rel == "." || !filepath.IsLocal(rel) {
			return fmt.Errorf("invalid archive path %q", hdr.Name)
		}
		mode := os.FileMode(hdr.Mode) & 0o777
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(rel, mode|0o700); err != nil {
				return err
			}
			deferredDirModes = append(deferredDirModes, dirMode{rel: rel, mode: mode})
		case tar.TypeReg:
			if dir := filepath.Dir(rel); dir != "." {
				if err := root.MkdirAll(dir, 0o755); err != nil {
					return err
				}
			}
			_ = root.Remove(rel)
			out, err := root.OpenFile(rel, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			_, copyErr := io.Copy(out, tr)
			// The umask narrowed the mode OpenFile was given.
			if err := cmp.Or(copyErr, out.Chmod(mode), out.Close()); err != nil {
				return err
			}
		case tar.TypeSymlink:
			if dir := filepath.Dir(rel); dir != "." {
				if err := root.MkdirAll(dir, 0o755); err != nil {
					return err
				}
			}
			_ = root.Remove(rel)
			if err := root.Symlink(hdr.Linkname, rel); err != nil {
				return err
			}
		case tar.TypeXHeader, tar.TypeXGlobalHeader:
			continue
		default:
			return fmt.Errorf("unsupported tar entry type %q for %q", hdr.Typeflag, hdr.Name)
		}
	}
	for i := len(deferredDirModes) - 1; i >= 0; i-- {
		dm := deferredDirModes[i]
		if err := root.Chmod(dm.rel, dm.mode); err != nil {
			return err
		}
	}
	return nil
}
