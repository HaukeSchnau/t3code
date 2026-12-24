package taskworld

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"worlds/internal/catalog"
)

const (
	jjNoSigning   = "signing.behavior=drop"
	jjNoAutoTrack = `remotes.origin.auto-track-bookmarks="~*"`
)

// Overridden via -ldflags in nix/worlds.nix so internal safety checks always invoke the pinned Nix
// binaries while `world enter` preserves the caller's PATH.
var (
	pinnedGit = "git"
	pinnedJJ  = "jj"
)

func gitBin() string {
	if pinnedGit != "" {
		return pinnedGit
	}
	return "git"
}

func jjBin() string {
	if pinnedJJ != "" {
		return pinnedJJ
	}
	return "jj"
}

var (
	claudeHostAuthNames = []string{".credentials.json", "settings.json", "settings.local.json", "skills", "plugins"}
	codexHostAuthNames  = []string{"auth.json", "config.toml", "skills", "plugins"}
)

// CreateOptions configures a new Collaborative Task World.
type CreateOptions struct {
	WorldsRoot string // defaults to ~/worlds
	Slug       string
	Area       string
	NotesRepo  string // optional world repo URL cloned to agent-notes/
}

// Create creates a new Task World directory with scoped .env layout and zero daemons.
func Create(opts CreateOptions) (string, *Manifest, error) {
	if !ValidSlug(opts.Slug) {
		return "", nil, fmt.Errorf("invalid world slug %q: use letters, digits, dot, dash or underscore", opts.Slug)
	}
	if !catalog.ValidAreaName(opts.Area) {
		return "", nil, fmt.Errorf("invalid area name %q", opts.Area)
	}
	root := opts.WorldsRoot
	if root == "" {
		var err error
		root, err = DefaultWorldsRoot()
		if err != nil {
			return "", nil, err
		}
	}
	worldDir := filepath.Join(root, opts.Slug)
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", nil, err
	}
	if err := os.Mkdir(worldDir, 0o755); err != nil {
		if os.IsExist(err) {
			return "", nil, fmt.Errorf("world %q already exists at %s", opts.Slug, worldDir)
		}
		return "", nil, err
	}
	if err := SetupEnvDirs(worldDir); err != nil {
		_ = os.RemoveAll(worldDir)
		return "", nil, err
	}
	if opts.NotesRepo != "" {
		notesDir := filepath.Join(worldDir, "agent-notes")
		if err := cloneNotesRepo(opts.NotesRepo, notesDir); err != nil {
			_ = os.RemoveAll(worldDir)
			return "", nil, fmt.Errorf("clone notes repo %s: %w", opts.NotesRepo, err)
		}
	}
	m := &Manifest{
		Version:   1,
		Slug:      opts.Slug,
		Area:      opts.Area,
		CreatedAt: time.Now().UTC(),
		NotesRepo: opts.NotesRepo,
		OriginDir: worldDir,
	}
	if err := SaveManifest(worldDir, m); err != nil {
		_ = os.RemoveAll(worldDir)
		return "", nil, err
	}
	return worldDir, m, nil
}

// SetupEnvDirs ensures .env/{tmp,claude,codex} exist and refreshes symlinks to host auth/config.
// Uses os.OpenRoot so crafted symlinks at .env or .env/claude cannot redirect writes outside worldDir.
func SetupEnvDirs(worldDir string) error {
	root, err := os.OpenRoot(worldDir)
	if err != nil {
		return err
	}
	defer root.Close()

	for _, sub := range []string{"tmp", "claude", "codex"} {
		if err := root.MkdirAll(filepath.Join(".env", sub), 0o700); err != nil {
			return err
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil
	}
	linkIfPresent := func(src, relDst string) {
		if _, err := os.Lstat(src); err != nil {
			return
		}
		if fi, err := root.Lstat(relDst); err == nil {
			if fi.Mode()&os.ModeSymlink == 0 {
				return
			}
			_ = root.Remove(relDst)
		}
		_ = root.Symlink(src, relDst)
	}
	for _, name := range claudeHostAuthNames {
		linkIfPresent(filepath.Join(home, ".claude", name), filepath.Join(".env", "claude", name))
	}
	for _, name := range codexHostAuthNames {
		linkIfPresent(filepath.Join(home, ".codex", name), filepath.Join(".env", "codex", name))
	}
	return nil
}

// Env returns the portable Env/XDG overrides for running agents or shells inside worldDir.
func Env(worldDir string, m *Manifest, sharedPnpmStore string) []string {
	envDir := filepath.Join(worldDir, ".env")
	out := []string{
		"WORLD_DIR=" + worldDir,
		"WORLD_SLUG=" + m.Slug,
		"WORLD_AREA=" + m.Area,
		"TMPDIR=" + filepath.Join(envDir, "tmp"),
		"CLAUDE_CONFIG_DIR=" + filepath.Join(envDir, "claude"),
		"CODEX_HOME=" + filepath.Join(envDir, "codex"),
	}
	if sharedPnpmStore != "" {
		out = append(out,
			"pnpm_config_store_dir="+sharedPnpmStore,
			"npm_config_store_dir="+sharedPnpmStore,
			"pnpm_config_package_import_method=clone-or-copy",
			"npm_config_package_import_method=clone-or-copy",
		)
	}
	return out
}

var reservedTopDirs = map[string]bool{
	".env":        true,
	".worktrees":  true,
	"agent-notes": true,
	"world.toml":  true,
	".world.lock": true,
	".git":        true,
	".jj":         true,
}

func isReservedRepoDir(dir string) bool {
	top := strings.SplitN(dir, "/", 2)[0]
	return reservedTopDirs[top]
}

func dirsOverlap(a, b string) bool {
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

func workspaceName(worker, repoDir string) string {
	return worker + ":" + repoDir
}

// Add materializes a repository from the read-only catalog mirror into worldDir via
// `git init` + `objects/info/alternates` plus colocated jj. Never mutates the mirror.
func Add(worldDir string, store *catalog.Store, repoSpec, dirOverride string) (*RepoEntry, error) {
	var result *RepoEntry
	err := withWorldLock(worldDir, func() error {
		m, err := LoadManifest(worldDir)
		if err != nil {
			return err
		}
		r, err := store.Resolve(m.Area, repoSpec)
		if err != nil {
			return err
		}
		for i := range m.Repos {
			if m.Repos[i].Name == r.Name {
				entry := m.Repos[i]
				result = &entry
				return nil
			}
		}
		dir := dirOverride
		if dir == "" {
			dir = pickRepoDir(worldDir, m, r.Name)
		}
		if !catalog.ValidRepoName(dir) || isReservedRepoDir(dir) {
			return fmt.Errorf("invalid or reserved target directory %q", dir)
		}
		for _, existing := range m.Repos {
			if dirsOverlap(dir, existing.Dir) {
				return fmt.Errorf("target directory %q overlaps existing repo %q", dir, existing.Dir)
			}
		}
		dest := filepath.Join(worldDir, filepath.FromSlash(dir))
		if _, err := os.Stat(dest); err == nil {
			return fmt.Errorf("destination %s already exists", dest)
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}

		branch, latest := r.Head()

		// Initialize a private git repo borrowing objects from the read-only mirror (0 bytes copied),
		// copying only forge refs/remotes/origin/* (no mirror tags or legacy local heads).
		if _, err := runCmd("", gitNoPromptEnv(), gitBin(), "init", "--quiet", dest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("init %s: %w", r.Name, err)
		}
		altPath := filepath.Join(dest, ".git", "objects", "info", "alternates")
		if err := os.MkdirAll(filepath.Dir(altPath), 0o755); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("mkdir alternates for %s: %w", r.Name, err)
		}
		if err := os.WriteFile(altPath, []byte(filepath.Join(r.Mirror, "objects")+"\n"), 0o644); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("write alternates for %s: %w", r.Name, err)
		}

		// Point origin at the real forge URL and enable promisor lazy fetches so pushes and
		// cross-host blob fetches never target the mirror.
		originURL, err := r.OriginURL()
		if err != nil || originURL == "" {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("resolve forge origin URL for %s: %w", r.Name, err)
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), gitBin(), "remote", "add", "origin", originURL); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set origin URL for %s: %w", r.Name, err)
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), gitBin(), "config", "remote.origin.promisor", "true"); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set promisor for %s: %w", r.Name, err)
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), gitBin(), "config", "remote.origin.partialclonefilter", "blob:none"); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set partialclonefilter for %s: %w", r.Name, err)
		}

		if err := importMirrorOriginRefs(r.Mirror, dest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("import origin refs for %s: %w", r.Name, err)
		}

		// Pin origin/<branch> (or catalog-base) to the exact catalog commit.
		remoteRef := "refs/remotes/origin/catalog-base"
		if branch != "" {
			remoteRef = "refs/remotes/origin/" + branch
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), gitBin(), "update-ref", remoteRef, latest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set %s for %s: %w", remoteRef, r.Name, err)
		}
		_, _ = runCmd(dest, gitNoPromptEnv(), gitBin(), "symbolic-ref", "refs/remotes/origin/HEAD", remoteRef)

		// Colocate jj inside this Task World's private git repo and materialize the working copy
		// through jj so .gitattributes eol=crlf conversions never dirty @ on checkout, and disable
		// auto-tracking so remote bookmarks never spawn hundreds of local refs/heads/*.
		if _, err := runCmd(dest, gitNoPromptEnv(), jjBin(), "--no-pager", "--config", jjNoSigning, "--config", jjNoAutoTrack, "git", "init", "--colocate"); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("jj init %s: %w", r.Name, err)
		}
		if _, err := runCmd(dest, append(gitNoPromptEnv(), "GIT_NO_LAZY_FETCH=1"), jjBin(), "--no-pager", "--config", jjNoSigning, "new", latest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("jj checkout %s@%s: %w", r.Name, latest[:min(12, len(latest))], err)
		}

		entry := RepoEntry{
			Name:       r.Name,
			Dir:        dir,
			Branch:     branch,
			BaseCommit: latest,
			AddedAt:    time.Now().UTC(),
		}
		m.Repos = append(m.Repos, entry)
		if err := SaveManifest(worldDir, m); err != nil {
			_ = os.RemoveAll(dest)
			return err
		}
		result = &entry
		return nil
	})
	return result, err
}

func pickRepoDir(worldDir string, m *Manifest, repoName string) string {
	base := path.Base(repoName)
	if isReservedRepoDir(base) {
		return repoName
	}
	for _, r := range m.Repos {
		if r.Dir == base {
			return repoName
		}
	}
	if _, err := os.Stat(filepath.Join(worldDir, base)); os.IsNotExist(err) {
		return base
	}
	return repoName
}

// WorktreeAdd creates a native jj workspace for worker inside <worldDir>/.worktrees/<worker>/<dir>
// starting from rev (default "@", the parent's live working copy).
func WorktreeAdd(worldDir, worker, repoSpec, rev string) (string, error) {
	if !ValidSlug(worker) {
		return "", fmt.Errorf("invalid worker name %q", worker)
	}
	var wtDir string
	err := withWorldLock(worldDir, func() error {
		m, err := LoadManifest(worldDir)
		if err != nil {
			return err
		}
		re, err := findManifestRepo(m, repoSpec)
		if err != nil {
			return err
		}
		if rev == "" {
			rev = "@"
		}
		repoDir := filepath.Join(worldDir, filepath.FromSlash(re.Dir))
		wtDir = filepath.Join(worldDir, ".worktrees", worker, filepath.FromSlash(re.Dir))
		if _, err := os.Stat(wtDir); err == nil {
			return fmt.Errorf("worktree %s already exists", wtDir)
		}
		if err := os.MkdirAll(filepath.Dir(wtDir), 0o755); err != nil {
			return err
		}
		wsName := workspaceName(worker, re.Dir)
		if _, err := runCmd(repoDir, gitNoPromptEnv(), jjBin(), "--no-pager", "--config", jjNoSigning, "workspace", "add", "--name", wsName, "-r", rev, wtDir); err != nil {
			_ = os.RemoveAll(wtDir)
			return fmt.Errorf("jj workspace add %s: %w", wsName, err)
		}
		return nil
	})
	return wtDir, err
}

// WorktreeRemove snapshots any pending edits in the worker workspace into private jj history,
// refuses removal if unsnapshotted/untracked files remain (e.g. >1 MiB), forgets the jj workspace,
// and deletes its directory.
func WorktreeRemove(worldDir, worker, repoSpec string) error {
	if !ValidSlug(worker) {
		return fmt.Errorf("invalid worker name %q", worker)
	}
	return withWorldLock(worldDir, func() error {
		m, err := LoadManifest(worldDir)
		if err != nil {
			return err
		}
		re, err := findManifestRepo(m, repoSpec)
		if err != nil {
			return err
		}
		repoDir := filepath.Join(worldDir, filepath.FromSlash(re.Dir))
		wtDir := filepath.Join(worldDir, ".worktrees", worker, filepath.FromSlash(re.Dir))
		if _, err := os.Stat(wtDir); err != nil {
			return fmt.Errorf("worktree %s: %w", wtDir, err)
		}
		// Snapshot uncommitted worker files into private jj history and refuse if jj left unsnapshotted files behind.
		untracked, refused, err := snapshotJJWorkspace(wtDir)
		if err != nil {
			return fmt.Errorf("snapshot worker %s before removal: %w", worker, err)
		}
		if untracked > 0 || refused {
			return fmt.Errorf("%w: worker %s has %d unsnapshotted/untracked file(s) in %s", ErrUnpushedWork, worker, max(untracked, 1), wtDir)
		}
		wsName := workspaceName(worker, re.Dir)
		if _, err := runCmd(repoDir, gitNoPromptEnv(), jjBin(), "--no-pager", "--config", jjNoSigning, "workspace", "forget", wsName); err != nil {
			return fmt.Errorf("jj workspace forget %s: %w", wsName, err)
		}
		return os.RemoveAll(wtDir)
	})
}

func findManifestRepo(m *Manifest, spec string) (*RepoEntry, error) {
	spec = strings.Trim(strings.TrimSpace(spec), "/")
	var matches []*RepoEntry
	for i := range m.Repos {
		r := &m.Repos[i]
		if r.Dir == spec || r.Name == spec {
			return r, nil
		}
		if strings.HasSuffix(r.Name, "/"+spec) {
			matches = append(matches, r)
		}
	}
	switch len(matches) {
	case 0:
		return nil, fmt.Errorf("repository %q is not checked out in world %q", spec, m.Slug)
	case 1:
		return matches[0], nil
	default:
		return nil, fmt.Errorf("repository %q is ambiguous in world %q", spec, m.Slug)
	}
}

// RepoStatus summarizes local/unpushed work in one private Task World repo.
type RepoStatus struct {
	Name        string `json:"name"`
	Dir         string `json:"dir"`
	Dirty       int    `json:"dirty"`
	UnpushedGit int    `json:"unpushedGit"`
	UnpushedJJ  int    `json:"unpushedJj"`
	// UnpushedEmpty counts those of UnpushedJJ that change no file.
	UnpushedEmpty  int      `json:"unpushedEmpty"`
	Worktrees      []string `json:"worktrees,omitempty"`
	Error          string   `json:"error,omitempty"`
	LostOnTeardown bool     `json:"lostOnTeardown"`
}

// WorldStatus summarizes a Task World's state across its repos, notes, and loose files.
type WorldStatus struct {
	Slug           string       `json:"slug"`
	Area           string       `json:"area"`
	Path           string       `json:"path"`
	Repos          []RepoStatus `json:"repos"`
	NotesDirty     int          `json:"notesDirty"`
	NotesAhead     int          `json:"notesAhead"`
	NotesError     string       `json:"notesError,omitempty"`
	LooseFiles     []string     `json:"looseFiles,omitempty"`
	LostOnTeardown bool         `json:"lostOnTeardown"`
}

const jjUnpushedRevset = `((::visible_heads() ~ ::remote_bookmarks()) ~ ::remote_tags()) ~ (working_copies() & empty() & description(exact:""))`

// Status inspects only this Task World's private repos and agent-notes (fast, zero shared-mirror scans).
func Status(worldDir string) (*WorldStatus, error) {
	m, err := LoadManifest(worldDir)
	if err != nil {
		return nil, err
	}
	ws := &WorldStatus{
		Slug: m.Slug,
		Area: m.Area,
		Path: worldDir,
	}
	for _, re := range m.Repos {
		dir := filepath.Join(worldDir, filepath.FromSlash(re.Dir))
		rs := inspectPrivateRepo(re, dir, worldDir)
		if rs.LostOnTeardown {
			ws.LostOnTeardown = true
		}
		ws.Repos = append(ws.Repos, rs)
	}
	notesDir := filepath.Join(worldDir, "agent-notes")
	_, notesStatErr := os.Stat(notesDir)
	if m.NotesRepo != "" || notesStatErr == nil || !os.IsNotExist(notesStatErr) {
		if notesStatErr != nil {
			ws.NotesError = fmt.Sprintf("stat agent-notes: %v", notesStatErr)
			ws.LostOnTeardown = true
		} else {
			dirty, ahead, nerr := inspectNotes(notesDir)
			ws.NotesDirty = dirty
			ws.NotesAhead = ahead
			if nerr != nil {
				ws.NotesError = nerr.Error()
			}
			if dirty > 0 || ahead > 0 || nerr != nil {
				ws.LostOnTeardown = true
			}
		}
	}
	loose, lerr := findLooseFiles(worldDir, m)
	if lerr != nil {
		return nil, lerr
	}
	if len(loose) > 0 {
		ws.LooseFiles = loose
		ws.LostOnTeardown = true
	}
	return ws, nil
}

func inspectPrivateRepo(re RepoEntry, dir, worldDir string) RepoStatus {
	rs := RepoStatus{Name: re.Name, Dir: re.Dir}
	var errs []string

	// List active worker worktrees for this repo (os.ReadDir returns sorted entries).
	var wtDirs []string
	wtBase := filepath.Join(worldDir, ".worktrees")
	if ents, err := os.ReadDir(wtBase); err == nil {
		for _, e := range ents {
			if !e.IsDir() {
				continue
			}
			cand := filepath.Join(wtBase, e.Name(), filepath.FromSlash(re.Dir))
			if _, statErr := os.Stat(cand); statErr == nil {
				rs.Worktrees = append(rs.Worktrees, e.Name())
				wtDirs = append(wtDirs, cand)
			} else if !os.IsNotExist(statErr) {
				errs = append(errs, fmt.Sprintf("stat worktree %s: %v", cand, statErr))
			}
		}
	} else if !os.IsNotExist(err) {
		errs = append(errs, fmt.Sprintf("read worktrees dir %s: %v", wtBase, err))
	}

	// Snapshot colocated jj workspaces first so jj and the colocated git index are synchronized
	// before git status / rev-list and jj log run.
	var syncedRemoteTags map[string]bool
	tags, tagErr := listTags(dir)
	if tagErr != nil {
		errs = append(errs, tagErr.Error())
	}
	savedTags := tagsSavedElsewhere(dir, tags)
	if _, jjErr := os.Stat(filepath.Join(dir, ".jj", "repo")); jjErr == nil {
		for _, wsDir := range append([]string{dir}, wtDirs...) {
			untracked, refused, err := snapshotJJWorkspace(wsDir)
			if err != nil {
				errs = append(errs, err.Error())
				continue
			}
			// Worker worktrees aren't scanned by primary `git status`; count any unsnapshotted/untracked files.
			if wsDir != dir {
				rs.Dirty += untracked
			}
			if refused && rs.Dirty == 0 {
				rs.Dirty++
			}
		}
		if localJJTags, syncedTags, tagErr := inspectJJTags(dir); tagErr != nil {
			errs = append(errs, tagErr.Error())
		} else {
			syncedRemoteTags = syncedTags
			for name := range localJJTags {
				if !syncedRemoteTags[name] && !savedTags[name] {
					rs.UnpushedJJ++
				}
			}
		}
		unpushed := jjUnpushedRevset
		var fromClone []string
		for _, tag := range tags {
			if savedTags[tag.name] && !syncedRemoteTags[tag.name] {
				fromClone = append(fromClone, "tags(exact:"+strconv.Quote(tag.name)+")")
			}
		}
		if len(fromClone) > 0 {
			unpushed = fmt.Sprintf("(%s) ~ ::(%s)", unpushed, strings.Join(fromClone, " | "))
		}
		if out, err := runCmd(dir, gitNoPromptEnv(), jjBin(), "--no-pager", "log", "--ignore-working-copy", "--no-graph", "--color=never", "-r", unpushed, "-T", `if(empty, "empty", "changes") ++ "\n"`); err != nil {
			errs = append(errs, err.Error())
		} else {
			for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
				if line = strings.TrimSpace(line); line != "" {
					rs.UnpushedJJ++
					if line == "empty" {
						rs.UnpushedEmpty++
					}
				}
			}
		}
	} else if !os.IsNotExist(jjErr) {
		errs = append(errs, fmt.Sprintf("stat .jj/repo: %v", jjErr))
	} else if len(wtDirs) > 0 {
		errs = append(errs, "worker worktrees exist without colocated .jj/repo")
	}

	if out, err := runCmd(dir, append(gitNoPromptEnv(), "GIT_OPTIONAL_LOCKS=0"), gitBin(), "status", "--porcelain=v1", "-z"); err != nil {
		errs = append(errs, err.Error())
	} else {
		recs := bytes.Split([]byte(out), []byte{0})
		for i := 0; i < len(recs); i++ {
			rec := recs[i]
			if len(rec) < 4 {
				continue
			}
			// Porcelain v1 -z emits a second NUL record with the source path for renames/copies.
			if rec[0] == 'R' || rec[0] == 'C' || rec[1] == 'R' || rec[1] == 'C' {
				i++
			}
			p := string(rec[3:])
			if strings.HasPrefix(p, ".jj/") {
				continue
			}
			rs.Dirty++
		}
	}
	// A tag the mirror holds came with the clone, along with the commits only it reaches.
	revs := []string{"HEAD", "--branches", "--glob=refs/stas[h]"}
	saved := []string{"--not", "--remotes"}
	for _, tag := range tags {
		if savedTags[tag.name] {
			saved = append(saved, "refs/tags/"+tag.name)
		} else {
			revs = append(revs, "refs/tags/"+tag.name)
		}
	}
	if out, err := runCmd(dir, gitNoPromptEnv(), gitBin(), append(append([]string{"rev-list", "--count"}, revs...), saved...)...); err != nil {
		errs = append(errs, err.Error())
	} else {
		n, perr := strconv.Atoi(strings.TrimSpace(out))
		if perr != nil {
			errs = append(errs, fmt.Sprintf("parse git rev-list count %q: %v", out, perr))
		} else {
			rs.UnpushedGit = n
		}
	}
	for _, tag := range tags {
		// jj compares a lightweight tag's commit itself; an annotated one's object it doesn't see.
		if !savedTags[tag.name] && !(syncedRemoteTags[tag.name] && tag.objectType != "tag") {
			rs.UnpushedGit++
		}
	}

	if len(errs) > 0 {
		rs.Error = strings.Join(errs, "; ")
	}
	rs.LostOnTeardown = rs.Dirty > 0 || rs.UnpushedGit > 0 || rs.UnpushedJJ > 0 || rs.Error != ""
	return rs
}

func snapshotJJWorkspace(wsDir string) (untracked int, refused bool, err error) {
	stdout, stderr, err := runCmdBoth(wsDir, gitNoPromptEnv(), jjBin(), "--no-pager", "--config", jjNoSigning, "status", "--color=never")
	if err != nil {
		return 0, false, err
	}
	for _, line := range strings.Split(stdout, "\n") {
		if strings.HasPrefix(line, "? ") {
			untracked++
		}
	}
	refused = strings.Contains(stderr, "Refused to snapshot")
	return untracked, refused, nil
}

// inspectJJTags returns tag names present locally in jj and tag names synced with
// at least one non-git remote so local-only or repointed tags on already-pushed
// commits still block safe teardown.
func inspectJJTags(dir string) (localPresent, syncedRemote map[string]bool, err error) {
	out, err := runCmd(
		dir,
		gitNoPromptEnv(),
		jjBin(),
		"--no-pager",
		"tag",
		"list",
		"--ignore-working-copy",
		"--all-remotes",
		"--color=never",
		"-T",
		`name ++ "\t" ++ coalesce(remote, "") ++ "\t" ++ present ++ "\t" ++ synced ++ "\n"`,
	)
	if err != nil {
		return nil, nil, err
	}
	localPresent = make(map[string]bool)
	syncedRemote = make(map[string]bool)
	for _, line := range strings.Split(out, "\n") {
		if line == "" {
			continue
		}
		fields := strings.Split(line, "\t")
		if len(fields) != 4 {
			continue
		}
		name, remote, present, synced := fields[0], fields[1], fields[2] == "true", fields[3] == "true"
		if remote == "" {
			if present {
				localPresent[name] = true
			}
		} else if remote != "git" && present && synced {
			syncedRemote[name] = true
		}
	}
	return localPresent, syncedRemote, nil
}

type gitTag struct{ name, objectType, oid string }

// listTags lists the tags of a git dir or of a checkout's repository.
func listTags(dir string, gitArgs ...string) ([]gitTag, error) {
	out, err := runCmd(dir, gitNoPromptEnv(), gitBin(), append(gitArgs, "for-each-ref", "--format=%(refname:strip=2)\t%(objecttype)\t%(objectname)", "refs/tags")...)
	if err != nil {
		return nil, err
	}
	var tags []gitTag
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		if fields := strings.Split(line, "\t"); len(fields) == 3 {
			tags = append(tags, gitTag{fields[0], fields[1], fields[2]})
		}
	}
	return tags, nil
}

// tagsSavedElsewhere names the tags that the mirror or a local remote holds at the same object.
func tagsSavedElsewhere(dir string, tags []gitTag) map[string]bool {
	saved := make(map[string]bool)
	if len(tags) == 0 {
		return saved
	}
	elsewhere := lookupLocalRemoteTagOIDs(dir)
	for _, tag := range tags {
		saved[tag.name] = elsewhere[tag.name][tag.oid]
	}
	return saved
}

// lookupLocalRemoteTagOIDs inspects locally reachable upstream git dirs (object alternates
// and local filesystem remote URLs) to collect the object each tag points at, without network I/O.
func lookupLocalRemoteTagOIDs(dir string) map[string]map[string]bool {
	candidates := make([]string, 0, 4)
	seen := make(map[string]bool)
	addCandidate := func(p string) {
		p = filepath.Clean(p)
		if p == "" || seen[p] {
			return
		}
		fi, err := os.Stat(p)
		if err != nil || !fi.IsDir() {
			return
		}
		seen[p] = true
		candidates = append(candidates, p)
	}

	objectsDir := filepath.Join(dir, ".git", "objects")
	if raw, err := os.ReadFile(filepath.Join(objectsDir, "info", "alternates")); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			alt := strings.TrimSpace(line)
			if alt == "" || strings.HasPrefix(alt, "#") {
				continue
			}
			if !filepath.IsAbs(alt) {
				alt = filepath.Join(objectsDir, alt)
			}
			alt = filepath.Clean(alt)
			if filepath.Base(alt) == "objects" {
				addCandidate(filepath.Dir(alt))
			}
		}
	}
	if out, err := runCmd(dir, gitNoPromptEnv(), gitBin(), "config", "--get-regexp", `^remote\..*\.url$`); err == nil {
		for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
			fields := strings.SplitN(strings.TrimSpace(line), " ", 2)
			if len(fields) != 2 {
				continue
			}
			u := strings.TrimSpace(fields[1])
			if strings.HasPrefix(u, "file://") {
				u = strings.TrimPrefix(u, "file://")
			} else if strings.Contains(u, "://") {
				continue
			}
			if !filepath.IsAbs(u) {
				continue
			}
			if fi, err := os.Stat(filepath.Join(u, ".git")); err == nil && fi.IsDir() {
				addCandidate(filepath.Join(u, ".git"))
			} else {
				addCandidate(u)
			}
		}
	}

	verified := make(map[string]map[string]bool)
	for _, cand := range candidates {
		tags, err := listTags("", "--git-dir="+cand)
		if err != nil {
			continue
		}
		for _, tag := range tags {
			if verified[tag.name] == nil {
				verified[tag.name] = make(map[string]bool)
			}
			verified[tag.name][tag.oid] = true
		}
	}
	return verified
}

func inspectNotes(notesDir string) (dirty, ahead int, err error) {
	out, err := runCmd(notesDir, gitNoPromptEnv(), gitBin(), "status", "--porcelain")
	if err != nil {
		return 0, 0, err
	}
	if trimmed := strings.TrimSpace(out); trimmed != "" {
		dirty = len(strings.Split(trimmed, "\n"))
	}
	aheadOut, err := runCmd(notesDir, gitNoPromptEnv(), gitBin(), "rev-list", "--count", "HEAD", "--branches", "--tags", "--glob=refs/stas[h]", "--not", "--remotes=origin")
	if err != nil {
		return dirty, 0, err
	}
	ahead, err = strconv.Atoi(strings.TrimSpace(aheadOut))
	if err != nil {
		return dirty, 0, fmt.Errorf("parse notes rev-list count %q: %w", aheadOut, err)
	}
	return dirty, ahead, nil
}

// ErrUnpushedWork is returned by Remove when local work would be lost without force.
var ErrUnpushedWork = errors.New("world holds unpushed or dirty work")

// Remove deletes worldDir once no repo or notes holds unpushed/dirty work (unless force is true).
// Always verifies world.toml first so --force cannot delete an arbitrary non-world directory.
func Remove(worldDir string, force bool) error {
	if _, err := LoadManifest(worldDir); err != nil {
		return fmt.Errorf("refusing to remove %s: %w", worldDir, err)
	}
	if !force {
		st, err := Status(worldDir)
		if err != nil {
			return err
		}
		if st.LostOnTeardown {
			var reasons []string
			for _, r := range st.Repos {
				if r.LostOnTeardown {
					if r.Error != "" {
						reasons = append(reasons, fmt.Sprintf("%s (error=%s)", r.Dir, r.Error))
					} else {
						reasons = append(reasons, fmt.Sprintf("%s (dirty=%d git=%d jj=%d)", r.Dir, r.Dirty, r.UnpushedGit, r.UnpushedJJ))
					}
				}
			}
			if st.NotesDirty > 0 || st.NotesAhead > 0 || st.NotesError != "" {
				if st.NotesError != "" {
					reasons = append(reasons, fmt.Sprintf("agent-notes (error=%s)", st.NotesError))
				} else {
					reasons = append(reasons, fmt.Sprintf("agent-notes (dirty=%d ahead=%d)", st.NotesDirty, st.NotesAhead))
				}
			}
			if len(st.LooseFiles) > 0 {
				reasons = append(reasons, fmt.Sprintf("loose files (%s)", strings.Join(st.LooseFiles, ", ")))
			}
			return fmt.Errorf("%w: %s", ErrUnpushedWork, strings.Join(reasons, ", "))
		}
	}
	return os.RemoveAll(worldDir)
}

// List returns manifests of all Task Worlds found under worldsRoot.
func List(worldsRoot string) ([]*Manifest, error) {
	if worldsRoot == "" {
		var err error
		worldsRoot, err = DefaultWorldsRoot()
		if err != nil {
			return nil, err
		}
	}
	ents, err := os.ReadDir(worldsRoot)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []*Manifest
	for _, e := range ents {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		if m, err := LoadManifest(filepath.Join(worldsRoot, e.Name())); err == nil {
			out = append(out, m)
		}
	}
	slices.SortFunc(out, func(a, b *Manifest) int { return strings.Compare(a.Slug, b.Slug) })
	return out, nil
}

func importMirrorOriginRefs(mirror, dest string) error {
	out, err := runCmd("", gitNoPromptEnv(), gitBin(), "--git-dir="+mirror, "for-each-ref", "--format=create %(refname) %(objectname)", "refs/remotes/origin/")
	if err != nil {
		return err
	}
	if strings.TrimSpace(out) == "" {
		// Bare test mirrors without a fetch refspec store their branches under refs/heads/*.
		out, err = runCmd("", gitNoPromptEnv(), gitBin(), "--git-dir="+mirror, "for-each-ref", "--format=create refs/remotes/origin/%(refname:lstrip=2) %(objectname)", "refs/heads/")
		if err != nil {
			return err
		}
	}
	var lines []string
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "create refs/remotes/origin/HEAD ") {
			continue
		}
		lines = append(lines, line)
	}
	if len(lines) == 0 {
		return nil
	}
	return runCmdInput(dest, gitNoPromptEnv(), strings.Join(lines, "\n")+"\n", gitBin(), "update-ref", "--stdin")
}

func findLooseFiles(worldDir string, m *Manifest) ([]string, error) {
	exactRepos := make(map[string]bool, len(m.Repos))
	repoAncestors := make(map[string]bool)
	for _, r := range m.Repos {
		exactRepos[r.Dir] = true
		parts := strings.Split(r.Dir, "/")
		for i := 1; i < len(parts); i++ {
			repoAncestors[strings.Join(parts[:i], "/")] = true
		}
	}
	var loose []string
	var scan func(baseDir, relPrefix string, isTop bool) error
	scan = func(baseDir, relPrefix string, isTop bool) error {
		ents, err := os.ReadDir(baseDir)
		if err != nil {
			return err
		}
		for _, e := range ents {
			name := e.Name()
			if name == ".DS_Store" {
				continue
			}
			rel := name
			if relPrefix != "" {
				rel = relPrefix + "/" + name
			}
			if isTop && relPrefix == "" {
				switch name {
				case ManifestFile, lockFileName, ".env", "agent-notes", ".worktrees":
					continue
				}
			}
			if exactRepos[rel] {
				continue
			}
			if repoAncestors[rel] && e.IsDir() {
				if err := scan(filepath.Join(baseDir, name), rel, isTop); err != nil {
					return err
				}
				continue
			}
			loose = append(loose, rel)
		}
		return nil
	}
	if err := scan(worldDir, "", true); err != nil {
		return nil, fmt.Errorf("scan loose files: %w", err)
	}
	wtBase := filepath.Join(worldDir, ".worktrees")
	if wtEnts, err := os.ReadDir(wtBase); err == nil {
		for _, we := range wtEnts {
			if !we.IsDir() {
				loose = append(loose, ".worktrees/"+we.Name())
				continue
			}
			workerDir := filepath.Join(wtBase, we.Name())
			var scanWorker func(dir, relPrefix string) error
			scanWorker = func(dir, relPrefix string) error {
				ents, err := os.ReadDir(dir)
				if err != nil {
					return err
				}
				for _, e := range ents {
					name := e.Name()
					rel := name
					if relPrefix != "" {
						rel = relPrefix + "/" + name
					}
					if exactRepos[rel] {
						continue
					}
					if repoAncestors[rel] && e.IsDir() {
						if err := scanWorker(filepath.Join(dir, name), rel); err != nil {
							return err
						}
						continue
					}
					loose = append(loose, ".worktrees/"+we.Name()+"/"+rel)
				}
				return nil
			}
			if err := scanWorker(workerDir, ""); err != nil {
				return nil, fmt.Errorf("scan worker %s loose files: %w", we.Name(), err)
			}
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("read .worktrees for loose files: %w", err)
	}
	slices.Sort(loose)
	return loose, nil
}

func cloneNotesRepo(url, dest string) error {
	if _, err := runCmd("", gitNoPromptEnv(), gitBin(), "clone", "--quiet", url, dest); err != nil {
		return err
	}
	_, _ = runCmd(dest, gitNoPromptEnv(), gitBin(), "config", "commit.gpgsign", "false")
	host, _ := os.Hostname()
	if host == "" {
		host = "localhost"
	}
	_, _ = runCmd(dest, gitNoPromptEnv(), gitBin(), "config", "user.name", "T3 on "+host)
	_, _ = runCmd(dest, gitNoPromptEnv(), gitBin(), "config", "user.email", "t3@"+host)
	return nil
}

func gitNoPromptEnv() []string {
	return append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_SSH_COMMAND=ssh -o BatchMode=yes")
}

func runCmd(dir string, env []string, name string, args ...string) (string, error) {
	stdout, _, err := runCmdBoth(dir, env, name, args...)
	return stdout, err
}

func runCmdInput(dir string, env []string, stdin string, name string, args ...string) error {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdin = strings.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func runCmdBoth(dir string, env []string, name string, args ...string) (string, string, error) {
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = env
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return string(out), stderr.String(), fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return string(out), stderr.String(), nil
}
