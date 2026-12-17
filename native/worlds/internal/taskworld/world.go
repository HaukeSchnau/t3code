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

const jjNoSigning = "signing.behavior=drop"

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

// SetupEnvDirs ensures .env/{tmp,claude,codex,cache} exist and refreshes symlinks to host auth/config.
// Uses os.OpenRoot so crafted symlinks at .env or .env/claude cannot redirect writes outside worldDir.
func SetupEnvDirs(worldDir string) error {
	root, err := os.OpenRoot(worldDir)
	if err != nil {
		return err
	}
	defer root.Close()

	for _, sub := range []string{"tmp", "claude", "codex", "cache"} {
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
	for _, name := range []string{".credentials.json", "settings.json", "settings.local.json", "skills", "plugins"} {
		linkIfPresent(filepath.Join(home, ".claude", name), filepath.Join(".env", "claude", name))
	}
	for _, name := range []string{"auth.json", "config.toml", "skills", "plugins"} {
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
		"XDG_CACHE_HOME=" + filepath.Join(envDir, "cache"),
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

// Add checks out a repository from the read-only catalog mirror into worldDir using
// `git clone --shared` (objects/info/alternates) plus colocated jj. Never mutates the mirror.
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

		// Clone using --shared so objects/info/alternates points at the read-only mirror (0 bytes copied).
		if _, err := runCmd("", append(gitNoPromptEnv(), "GIT_NO_LAZY_FETCH=1"), "git", "clone", "--shared", "--no-checkout", "--quiet", "--", r.Mirror, dest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("clone %s from mirror: %w", r.Name, err)
		}

		// Point origin at the real forge URL so pushes and lazy blob fetches never target the mirror.
		originURL, err := r.OriginURL()
		if err != nil || originURL == "" {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("resolve forge origin URL for %s: %w", r.Name, err)
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), "git", "remote", "set-url", "origin", originURL); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set origin URL for %s: %w", r.Name, err)
		}

		// Pin origin/<branch> (or catalog-base) to the exact catalog commit and detach HEAD before clearing
		// any local refs/heads/* created by git clone (which may point at a newer mirror HEAD).
		remoteRef := "refs/remotes/origin/catalog-base"
		if branch != "" {
			remoteRef = "refs/remotes/origin/" + branch
		}
		if _, err := runCmd(dest, gitNoPromptEnv(), "git", "update-ref", remoteRef, latest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("set %s for %s: %w", remoteRef, r.Name, err)
		}
		_, _ = runCmd(dest, gitNoPromptEnv(), "git", "symbolic-ref", "refs/remotes/origin/HEAD", remoteRef)
		if _, err := runCmd(dest, append(gitNoPromptEnv(), "GIT_NO_LAZY_FETCH=1"), "git", "checkout", "--quiet", "--detach", latest); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("checkout %s@%s: %w", r.Name, latest[:min(12, len(latest))], err)
		}
		if heads, err := runCmd(dest, gitNoPromptEnv(), "git", "for-each-ref", "--format=%(refname)", "refs/heads"); err == nil {
			for _, ref := range strings.Split(strings.TrimSpace(heads), "\n") {
				if ref = strings.TrimSpace(ref); ref != "" {
					_, _ = runCmd(dest, gitNoPromptEnv(), "git", "update-ref", "-d", ref)
				}
			}
		}

		// Colocate jj inside this Task World's private git repo (zero mirror mutation).
		if _, err := runCmd(dest, gitNoPromptEnv(), "jj", "--no-pager", "--config", jjNoSigning, "git", "init", "--colocate"); err != nil {
			_ = os.RemoveAll(dest)
			return fmt.Errorf("jj init %s: %w", r.Name, err)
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
		if _, err := runCmd(repoDir, gitNoPromptEnv(), "jj", "--no-pager", "--config", jjNoSigning, "workspace", "add", "--name", wsName, "-r", rev, wtDir); err != nil {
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
		if _, err := runCmd(repoDir, gitNoPromptEnv(), "jj", "--no-pager", "--config", jjNoSigning, "workspace", "forget", wsName); err != nil {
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
	Name           string   `json:"name"`
	Dir            string   `json:"dir"`
	Dirty          int      `json:"dirty"`
	UnpushedGit    int      `json:"unpushedGit"`
	UnpushedJJ     int      `json:"unpushedJj"`
	Worktrees      []string `json:"worktrees,omitempty"`
	Error          string   `json:"error,omitempty"`
	LostOnTeardown bool     `json:"lostOnTeardown"`
}

// WorldStatus summarizes a Task World's state across its repos and notes.
type WorldStatus struct {
	Slug           string       `json:"slug"`
	Area           string       `json:"area"`
	Path           string       `json:"path"`
	Repos          []RepoStatus `json:"repos"`
	NotesDirty     int          `json:"notesDirty"`
	NotesAhead     int          `json:"notesAhead"`
	NotesError     string       `json:"notesError,omitempty"`
	LostOnTeardown bool         `json:"lostOnTeardown"`
}

const jjUnpushedRevset = `(::visible_heads() ~ ::remote_bookmarks()) ~ (working_copies() & empty() & description(exact:""))`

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
	return ws, nil
}

func inspectPrivateRepo(re RepoEntry, dir, worldDir string) RepoStatus {
	rs := RepoStatus{Name: re.Name, Dir: re.Dir}
	var errs []string

	if out, err := runCmd(dir, append(gitNoPromptEnv(), "GIT_OPTIONAL_LOCKS=0"), "git", "status", "--porcelain=v1", "-z"); err != nil {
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
	if out, err := runCmd(dir, gitNoPromptEnv(), "git", "rev-list", "--count", "HEAD", "--branches", "--tags", "--glob=refs/stas[h]", "--not", "--remotes"); err != nil {
		errs = append(errs, err.Error())
	} else {
		n, perr := strconv.Atoi(strings.TrimSpace(out))
		if perr != nil {
			errs = append(errs, fmt.Sprintf("parse git rev-list count %q: %v", out, perr))
		} else {
			rs.UnpushedGit = n
		}
	}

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

	if _, jjErr := os.Stat(filepath.Join(dir, ".jj", "repo")); jjErr == nil {
		// Snapshot uncommitted edits in the primary repo and every worker workspace before evaluating revsets.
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
		if out, err := runCmd(dir, gitNoPromptEnv(), "jj", "--no-pager", "log", "--ignore-working-copy", "--no-graph", "--color=never", "-r", jjUnpushedRevset, "-T", `commit_id ++ "\n"`); err != nil {
			errs = append(errs, err.Error())
		} else {
			for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
				if strings.TrimSpace(line) != "" {
					rs.UnpushedJJ++
				}
			}
		}
	} else if !os.IsNotExist(jjErr) {
		errs = append(errs, fmt.Sprintf("stat .jj/repo: %v", jjErr))
	} else if len(wtDirs) > 0 {
		errs = append(errs, "worker worktrees exist without colocated .jj/repo")
	}

	if len(errs) > 0 {
		rs.Error = strings.Join(errs, "; ")
	}
	rs.LostOnTeardown = rs.Dirty > 0 || rs.UnpushedGit > 0 || rs.UnpushedJJ > 0 || rs.Error != ""
	return rs
}

func snapshotJJWorkspace(wsDir string) (untracked int, refused bool, err error) {
	stdout, stderr, err := runCmdBoth(wsDir, gitNoPromptEnv(), "jj", "--no-pager", "--config", jjNoSigning, "status", "--color=never")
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

func inspectNotes(notesDir string) (dirty, ahead int, err error) {
	out, err := runCmd(notesDir, gitNoPromptEnv(), "git", "status", "--porcelain")
	if err != nil {
		return 0, 0, err
	}
	if trimmed := strings.TrimSpace(out); trimmed != "" {
		dirty = len(strings.Split(trimmed, "\n"))
	}
	aheadOut, err := runCmd(notesDir, gitNoPromptEnv(), "git", "rev-list", "--count", "HEAD", "--branches", "--tags", "--glob=refs/stas[h]", "--not", "--remotes=origin")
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

func cloneNotesRepo(url, dest string) error {
	if _, err := runCmd("", gitNoPromptEnv(), "git", "clone", "--quiet", url, dest); err != nil {
		return err
	}
	_, _ = runCmd(dest, gitNoPromptEnv(), "git", "config", "commit.gpgsign", "false")
	host, _ := os.Hostname()
	if host == "" {
		host = "localhost"
	}
	_, _ = runCmd(dest, gitNoPromptEnv(), "git", "config", "user.name", "T3 on "+host)
	_, _ = runCmd(dest, gitNoPromptEnv(), "git", "config", "user.email", "t3@"+host)
	return nil
}

func gitNoPromptEnv() []string {
	return append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_SSH_COMMAND=ssh -o BatchMode=yes")
}

func runCmd(dir string, env []string, name string, args ...string) (string, error) {
	stdout, _, err := runCmdBoth(dir, env, name, args...)
	return stdout, err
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
