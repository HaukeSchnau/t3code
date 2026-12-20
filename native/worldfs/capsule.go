package main

import (
	"archive/tar"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// A capsule carries a thread to another host between turns, or packs it on
// this one until it wakes (schnau/t3code#301). worldfs's part is the
// checkouts: hold freezes them, export writes what no remote has into a
// directory, import recreates them in a thread on the target, and teardown
// with moved lets the source's copy go.

// filesCap bounds one repo's tar.
var filesCap int64 = 1 << 30

// rebuildable folders stay behind at any depth; the thread reinstalls them.
var rebuildable = map[string]bool{"node_modules": true, ".turbo": true, ".direnv": true, ".devenv": true,
	".gradle": true, "target": true, "__pycache__": true, ".venv": true, ".cache": true}

// capsuleRepo is one repo in a capsule's index.json.
type capsuleRepo struct {
	Repo        string          `json:"repo"`
	Dir         string          `json:"dir"`   // relative to the thread world
	Phase       string          `json:"phase"` // out or view
	Version     string          `json:"version"`
	Pinned      bool            `json:"pinned"`
	Head        string          `json:"head"`
	WorkingCopy *string         `json:"workingCopy"` // jj's @, or a git stash commit
	JJ          bool            `json:"jj"`
	Branches    []capsuleBranch `json:"branches"`
	Bundle      *string         `json:"bundle"`
	Files       *string         `json:"files"`
}

type capsuleBranch struct {
	Name   string `json:"name"`
	Commit string `json:"commit"`
}

type capsuleIndex struct {
	Repos []capsuleRepo `json:"repos"`
}

// capsuleResult is what export and import answer per repo.
type capsuleResult struct {
	Repo        string `json:"repo"`
	Dir         string `json:"dir"`
	Phase       string `json:"phase"`
	Version     string `json:"version"`
	BundleBytes int64  `json:"bundleBytes"`
	FilesBytes  int64  `json:"filesBytes"`
}

// capsuleRefs is where a mirror keeps the heads a capsule brought for a
// thread, so gc never drops the commits jj's operation log still names.
func capsuleRefs(thread string) string { return "refs/worldfs-capsule/" + thread }

// mirrorOf is the mirror of a worktree admin dir, <mirror>/worktrees/<id>.
func mirrorOf(admin string) string { return filepath.Dir(filepath.Dir(admin)) }

// exclusive holds the thread against every other operation on it.
func (m *machine) exclusive(t *thread) (func(), error) {
	t.ops.Lock()
	m.mu.Lock()
	gone := t.gone
	m.mu.Unlock()
	if gone {
		t.ops.Unlock()
		return nil, apiErr("unknown-thread", "thread %s was torn down", t.ID)
	}
	return t.ops.Unlock, nil
}

// hold freezes or releases a thread's checkouts. Holding the thread
// exclusively first waits for checkouts, closes and refreshes in flight.
func (m *machine) hold(t *thread, held bool) error {
	leave, err := m.exclusive(t)
	if err != nil {
		return err
	}
	m.mu.Lock()
	was := t.Held
	t.Held = held
	if err = m.save(); err != nil {
		t.Held = was
	}
	var names []string
	if w := m.worlds[t.World]; w != nil {
		names = append(names, w.names...)
	}
	m.mu.Unlock()
	leave()
	if err == nil && was && !held {
		m.advanceThread(t, names) // catalog moves it skipped while held
	}
	return err
}

// export writes dir/index.json and, per repo with work, a bundle of what
// no remote has and a tar of .jj and ignored files. It changes nothing but
// jj's snapshot of each working copy.
func (m *machine) export(t *thread, dir string) ([]capsuleResult, error) {
	leave, err := m.exclusive(t)
	if err != nil {
		return nil, err
	}
	defer leave()
	m.mu.Lock()
	held, key := t.Held, t.Key
	names := make([]string, 0, len(t.Repos))
	for n := range t.Repos {
		names = append(names, n)
	}
	m.mu.Unlock()
	if !held {
		return nil, apiErr("not-held", "thread %s is not held; hold it before exporting", t.ID)
	}
	if key != 0 && m.ns.live(key) {
		return nil, apiErr("live", "processes still run in thread %s; stop them first", t.ID)
	}
	sort.Strings(names)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	index := capsuleIndex{Repos: []capsuleRepo{}}
	results := []capsuleResult{}
	for _, n := range names {
		m.mu.Lock()
		tr := t.Repos[n]
		c := capsuleRepo{Repo: n, Dir: dirFor(t.Layout, n), Version: tr.Version, Pinned: tr.Pinned, Branches: []capsuleBranch{}}
		ph, admin := tr.Phase, tr.Admin
		m.mu.Unlock()
		res, err := exportRepo(&c, t.hostDir(n), admin, ph == phaseOut, dir, strconv.Itoa(len(index.Repos)))
		if err != nil {
			var ae *apiError
			if errors.As(err, &ae) {
				return nil, err
			}
			return nil, apiErr("failed", "exporting %s: %v", n, err)
		}
		if res != nil {
			index.Repos = append(index.Repos, c)
			results = append(results, *res)
		}
	}
	b, _ := json.MarshalIndent(index, "", " ")
	if err := os.WriteFile(filepath.Join(dir, "index.json"), b, 0o644); err != nil {
		return nil, err
	}
	return results, nil
}

// carried is a repo a capsule would carry, with the mirror's branches among
// its commits.
type carried struct {
	Repo     string          `json:"repo"`
	Branches []capsuleBranch `json:"branches"`
}

// offerReadTimeout bounds carries and clashes, which T3 asks while it offers
// a move. An upgrade waits for every request in flight, and T3's own timeout
// only stops waiting, so the daemon kills a slow git itself.
var offerReadTimeout = 10 * time.Second

// carries answers, per repo export would carry, at least the branches it
// would bring, so T3 can ask the target's clashes before it stops the
// thread. It holds nothing and writes nothing, so it reads git alone: a
// bookmark git doesn't show as jj holds it, such as one jj's snapshot moves
// with an edit, is left to import's check.
func (m *machine) carries(t *thread) ([]carried, error) {
	ctx, cancel := context.WithTimeout(context.Background(), offerReadTimeout)
	defer cancel()
	m.mu.Lock()
	type item struct {
		name, admin string
		out         bool
	}
	items := make([]item, 0, len(t.Repos))
	for n, tr := range t.Repos {
		items = append(items, item{n, tr.Admin, tr.Phase == phaseOut})
	}
	m.mu.Unlock()
	sort.Slice(items, func(i, j int) bool { return items[i].name < items[j].name })
	repos := []carried{}
	for _, it := range items {
		var c capsuleRepo
		mirror := mirrorOf(it.admin)
		heads, err := repoHeads(ctx, &c, t.hostDir(it.name), it.admin, it.out, false)
		var branches []capsuleBranch
		if err == nil && heads != nil {
			var commits map[string]bool
			if commits, _, err = bundleCommits(ctx, mirror, heads); err == nil {
				branches, err = carriedBranches(ctx, mirror, commits)
			}
		}
		if err != nil {
			return nil, apiErr("failed", "reading %s: %v", it.name, err)
		}
		if heads != nil {
			repos = append(repos, carried{Repo: it.name, Branches: branches})
		}
	}
	return repos, nil
}

// repoHeads fills c's phase, head and working copy, and lists the commits
// whose history a capsule carries: for a checkout, jj's heads or git's
// stash and reflog; for a view, its reflog. It returns nil for a view with
// nothing to carry. Without snapshot it writes nothing and runs no jj,
// which merges divergent operations into a new one even when it only
// reads. It leaves out git's stash then, and for a jj checkout lists every
// branch tip of the mirror instead: jj's snapshot imports the mirror's
// branches, which every thread on the host shares.
func repoHeads(ctx context.Context, c *capsuleRepo, hostDir, admin string, out, snapshot bool) ([]string, error) {
	var heads []string
	if out {
		c.Phase = "out"
		st, err := os.Stat(filepath.Join(hostDir, ".jj", "repo"))
		c.JJ = err == nil && st.IsDir()
		switch {
		case c.JJ && snapshot:
			if heads, err = jjHeads(c, hostDir); err != nil {
				return nil, err
			}
		case c.JJ:
			tips, err := branchTips(ctx, mirrorOf(admin))
			if err != nil {
				return nil, err
			}
			for name, tip := range tips {
				// jj's import skips this one name (parse_git_ref in jj's git.rs).
				if name != "HEAD" {
					heads = append(heads, tip)
				}
			}
		default:
			if snapshot {
				stash, err := runGit(hostDir, []string{"GIT_OPTIONAL_LOCKS=0"}, "stash", "create")
				if err != nil {
					return nil, err
				}
				if stash != "" {
					c.WorkingCopy = &stash
					heads = append(heads, stash)
				}
			}
			log, _ := runGitContext(ctx, hostDir, nil, "reflog", "show", "--format=%H", "HEAD")
			heads = append(heads, strings.Fields(log)...)
		}
		if c.Head, err = runGitContext(ctx, hostDir, nil, "rev-parse", "--verify", "HEAD"); err != nil {
			return nil, err
		}
	} else {
		c.Phase = "view"
		w, err := inspectAdmin(ctx, admin)
		if err != nil {
			return nil, err
		}
		if w.HeadOnRemote && !w.lost() {
			return nil, nil
		}
		c.Head = w.Head
		log, _ := runGitContext(ctx, "", adminEnv(admin), "reflog", "show", "--format=%H", "HEAD")
		heads = strings.Fields(log)
	}
	return append(heads, c.Head), nil
}

// exportRepo fills c and writes <n>.bundle and <n>.tar for a checkout, or
// for a view whose HEAD or reflog holds work. It returns nil for a repo
// with nothing to carry.
func exportRepo(c *capsuleRepo, hostDir, admin string, out bool, dir, n string) (*capsuleResult, error) {
	mirror := mirrorOf(admin)
	heads, err := repoHeads(context.Background(), c, hostDir, admin, out, true)
	if err != nil || heads == nil {
		return nil, err
	}
	var files []string
	if out {
		var sizes map[string]int64
		var total int64
		if files, sizes, total, err = filesToCarry(hostDir); err != nil {
			return nil, err
		}
		if total > filesCap {
			return nil, tooBig(c.Repo, sizes, total)
		}
	}
	res := &capsuleResult{Repo: c.Repo, Dir: c.Dir, Phase: c.Phase, Version: c.Version}
	name := n + ".bundle"
	commits, size, err := writeBundle(mirror, filepath.Join(dir, name), heads)
	if err != nil {
		return nil, err
	}
	if size > 0 {
		c.Bundle, res.BundleBytes = &name, size
	}
	if c.Branches, err = carriedBranches(context.Background(), mirror, commits); err != nil {
		return nil, err
	}
	if len(files) > 0 {
		name := n + ".tar"
		if res.FilesBytes, err = writeTar(hostDir, files, filepath.Join(dir, name)); err != nil {
			return nil, err
		}
		c.Files = &name
	}
	return res, nil
}

// jjHeads snapshots the working copy and lists what the bundle needs so
// that jj's last 50 operations, and so jj undo, work on the target: the
// visible heads and @ at each, and git commits only HEAD's reflog keeps.
func jjHeads(c *capsuleRepo, dir string) ([]string, error) {
	wc, err := jjText(dir, "log", "-r", "@", "--no-graph", "-T", "commit_id") // snapshots first
	if err != nil {
		return nil, err
	}
	c.WorkingCopy = &wc
	ops, err := jjText(dir, "op", "log", "--ignore-working-copy", "--no-graph", "-n", "50", "-T", `id ++ "\n"`)
	if err != nil {
		return nil, err
	}
	var at []string
	for _, op := range strings.Fields(ops) {
		at = append(at, "at_operation("+op+", visible_heads() | present(@))")
	}
	out, err := jjText(dir, "log", "--ignore-working-copy", "--no-graph", "-r", "("+strings.Join(at, " | ")+") ~ root()", "-T", `commit_id ++ "\n"`)
	if err != nil {
		return nil, err
	}
	only, err := gitOnlyReflogCommits(dir)
	if err != nil {
		return nil, err
	}
	return append(append(strings.Fields(out), only...), wc), nil
}

func jjText(dir string, args ...string) (string, error) {
	cmd := exec.Command("jj", append([]string{"--color=never", "--config", jjNoSigning, "-R", dir}, args...)...)
	cmd.Env = append(os.Environ(), noLazyFetch...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("jj %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(stderr.String()))
	}
	return strings.TrimSpace(string(out)), nil
}

// writeBundle bundles what heads reach and no remote or tag does, and
// returns those commits and the bundle's size. Without any it writes no
// file. It is git bundle
// create, except that it leaves out blobs the blobless mirror never
// fetched, which jj's old heads reach through deleted remote branches and
// on which git bundle create dies. Its filter capability tells the
// importing mirror to take the pack as a promisor pack, so it accepts them
// missing too.
func writeBundle(mirror, path string, heads []string) (map[string]bool, int64, error) {
	commits, prereqs, err := bundleCommits(context.Background(), mirror, heads)
	if err != nil {
		return nil, 0, err
	}
	var hdr, revs strings.Builder
	hdr.WriteString("# v3 git bundle\n@filter=blob:none\n")
	for _, p := range prereqs {
		hdr.WriteString("-" + p + "\n")
		revs.WriteString("^" + p + "\n")
	}
	refs := map[string]bool{}
	for _, h := range heads {
		if commits[h] && !refs[h] {
			fmt.Fprintf(&hdr, "%s refs/worldfs-capsule/%d\n", h, len(refs))
			revs.WriteString(h + "\n")
			refs[h] = true
		}
	}
	if len(refs) == 0 {
		return commits, 0, nil
	}
	hdr.WriteString("\n")
	f, err := os.Create(path)
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	if _, err := f.WriteString(hdr.String()); err != nil {
		return nil, 0, err
	}
	cmd := gitCmd(mirror, nil, "pack-objects", "--stdout", "--delta-base-offset", "--revs", "--missing=allow-promisor", "-q")
	cmd.Stdin = strings.NewReader(revs.String())
	cmd.Stdout = f
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, 0, fmt.Errorf("git pack-objects: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	st, err := f.Stat()
	if err != nil {
		return nil, 0, err
	}
	return commits, st.Size(), f.Close()
}

// bundleCommits lists the commits heads reach and no remote or tag does,
// and the commits a bundle of them names as prerequisites.
func bundleCommits(ctx context.Context, mirror string, heads []string) (map[string]bool, []string, error) {
	out, err := runGitContext(ctx, mirror, nil, append(append([]string{"rev-list", "--boundary"}, heads...), "--not", "--remotes", "--tags")...)
	if err != nil {
		return nil, nil, err
	}
	commits := map[string]bool{}
	var prereqs []string
	for _, l := range strings.Fields(out) {
		if p, ok := strings.CutPrefix(l, "-"); ok {
			prereqs = append(prereqs, p)
		} else {
			commits[l] = true
		}
	}
	return commits, prereqs, nil
}

// carriedBranches lists the mirror's branches whose tip is among commits.
func carriedBranches(ctx context.Context, mirror string, commits map[string]bool) ([]capsuleBranch, error) {
	tips, err := branchTips(ctx, mirror)
	if err != nil {
		return nil, err
	}
	branches := []capsuleBranch{}
	for name, tip := range tips {
		if commits[tip] {
			branches = append(branches, capsuleBranch{Name: name, Commit: tip})
		}
	}
	sort.Slice(branches, func(i, j int) bool { return branches[i].Name < branches[j].Name })
	return branches, nil
}

// branchClash is a capsule's branch that a mirror's branch keeps out: the
// same name at another commit, or a name git can't keep beside it.
type branchClash struct {
	Repo       string `json:"repo"`
	Branch     string `json:"branch"`
	Thread     string `json:"thread"`
	HereBranch string `json:"hereBranch"`
	Here       string `json:"here"`
}

// branchClashes lists the capsule's branches that the mirror whose tips are
// given keeps out. refs/heads is shared by every thread on a host, so an
// import can't bring its own. git keeps no topic beside topic/x.
func branchClashes(repo string, tips map[string]string, branches []capsuleBranch) []branchClash {
	names := slices.Sorted(maps.Keys(tips))
	var clashes []branchClash
	keptOut := func(br capsuleBranch, name string) {
		clashes = append(clashes, branchClash{Repo: repo, Branch: br.Name, Thread: br.Commit, HereBranch: name, Here: tips[name]})
	}
	for _, br := range branches {
		for i := range len(br.Name) {
			if br.Name[i] != '/' {
				continue
			}
			if _, ok := tips[br.Name[:i]]; ok {
				keptOut(br, br.Name[:i])
			}
		}
		if tip, ok := tips[br.Name]; ok && tip != br.Commit {
			keptOut(br, br.Name)
		}
		dir := br.Name + "/"
		for i := sort.SearchStrings(names, dir); i < len(names) && strings.HasPrefix(names[i], dir); i++ {
			keptOut(br, names[i])
		}
	}
	return clashes
}

// clashes answers which branches an import of these repos into world would
// refuse, without a thread or a capsule: T3 asks while it offers a move,
// before the source stops the thread.
func (m *machine) clashes(world string, repos []carried) ([]branchClash, error) {
	ctx, cancel := context.WithTimeout(context.Background(), offerReadTimeout)
	defer cancel()
	clashes := []branchClash{}
	var unread error
	for _, c := range repos {
		r := m.repo(world, c.Repo)
		if r == nil {
			return nil, apiErr("unknown-repo", "no repo %s in world %s", c.Repo, world)
		}
		tips, err := branchTips(ctx, r.mirror)
		if err != nil {
			unread = cmp.Or(unread, err)
			continue
		}
		clashes = append(clashes, branchClashes(c.Repo, tips, c.Branches)...)
	}
	// One clash refuses the move, whatever another mirror would have said.
	if len(clashes) == 0 && unread != nil {
		return nil, unread
	}
	return clashes, nil
}

func branchTips(ctx context.Context, mirror string) (map[string]string, error) {
	out, err := runGitContext(ctx, mirror, nil, "for-each-ref", "--format=%(objectname) %(refname:strip=2)", "refs/heads")
	if err != nil {
		return nil, err
	}
	tips := map[string]string{}
	for _, l := range strings.Split(out, "\n") {
		if oid, name, ok := strings.Cut(l, " "); ok {
			tips[name] = oid
		}
	}
	return tips, nil
}

// filesToCarry walks .jj and the untracked and ignored paths git lists,
// without rebuildable folders. sizes holds each listed path's bytes.
func filesToCarry(dir string) ([]string, map[string]int64, int64, error) {
	out, err := gitCmd(dir, []string{"GIT_OPTIONAL_LOCKS=0"}, "status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal").Output()
	if err != nil {
		return nil, nil, 0, fmt.Errorf("git status: %w", err)
	}
	var tops []string
	if _, err := os.Lstat(filepath.Join(dir, ".jj")); err == nil {
		tops = append(tops, ".jj")
	}
	recs := bytes.Split(out, []byte{0})
	for i := 0; i < len(recs); i++ {
		r := recs[i]
		if len(r) < 4 {
			continue
		}
		code, p := string(r[:2]), strings.TrimSuffix(string(r[3:]), "/")
		if code[0] == 'R' || code[0] == 'C' {
			i++ // the rename source follows
		}
		if (code == "!!" || code == "??") && p != ".jj" && !strings.HasPrefix(p, ".jj/") && !inRebuildable(p) {
			tops = append(tops, p)
		}
	}
	var files []string
	sizes := map[string]int64{}
	var total int64
	for _, top := range tops {
		err := filepath.WalkDir(filepath.Join(dir, top), func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			switch {
			case d.IsDir() && rebuildable[d.Name()]:
				return filepath.SkipDir
			case d.Type().IsRegular():
				info, err := d.Info()
				if err != nil {
					return err
				}
				sizes[top] += info.Size()
				total += info.Size()
			case !d.IsDir() && d.Type()&fs.ModeSymlink == 0:
				return nil // sockets and the like
			}
			rel, _ := filepath.Rel(dir, p)
			files = append(files, rel)
			return nil
		})
		if err != nil {
			return nil, nil, 0, err
		}
	}
	return files, sizes, total, nil
}

// inRebuildable reports whether a path lies inside a rebuildable folder.
func inRebuildable(p string) bool {
	parts := strings.Split(p, "/")
	for _, s := range parts[:len(parts)-1] {
		if rebuildable[s] {
			return true
		}
	}
	return false
}

func tooBig(repo string, sizes map[string]int64, total int64) error {
	tops := make([]string, 0, len(sizes))
	for p := range sizes {
		tops = append(tops, p)
	}
	sort.Slice(tops, func(i, j int) bool { return sizes[tops[i]] > sizes[tops[j]] })
	var big []string
	for _, p := range tops[:min(3, len(tops))] {
		big = append(big, fmt.Sprintf("%s (%s)", p, human(uint64(sizes[p]))))
	}
	return apiErr("too-big", "%s: its .jj, ignored and untracked files come to %s, more than the %s a capsule carries per repo; the biggest are %s",
		repo, human(uint64(total)), human(uint64(filesCap)), strings.Join(big, ", "))
}

func writeTar(dir string, files []string, path string) (int64, error) {
	f, err := os.Create(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	tw := tar.NewWriter(f)
	for _, rel := range files {
		p := filepath.Join(dir, rel)
		fi, err := os.Lstat(p)
		if err != nil {
			return 0, err
		}
		link := ""
		if fi.Mode()&fs.ModeSymlink != 0 {
			if link, err = os.Readlink(p); err != nil {
				return 0, err
			}
		}
		h, err := tar.FileInfoHeader(fi, link)
		if err != nil {
			return 0, err
		}
		h.Name = filepath.ToSlash(rel)
		if fi.IsDir() {
			h.Name += "/"
		}
		if err := tw.WriteHeader(h); err != nil {
			return 0, err
		}
		if fi.Mode().IsRegular() {
			src, err := os.Open(p)
			if err != nil {
				return 0, err
			}
			_, err = io.CopyN(tw, src, h.Size)
			src.Close()
			if err != nil {
				return 0, fmt.Errorf("%s: %w", rel, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		return 0, err
	}
	st, err := f.Stat()
	if err != nil {
		return 0, err
	}
	return st.Size(), f.Close()
}

// untar unpacks a capsule's tar into dir. os.Root keeps every entry, also
// one below a symlink the tar made, inside dir.
func untar(path, dir string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	tr := tar.NewReader(f)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		name := filepath.FromSlash(strings.TrimSuffix(h.Name, "/"))
		perm := h.FileInfo().Mode().Perm()
		if parent := filepath.Dir(name); parent != "." {
			if err := root.MkdirAll(parent, 0o755); err != nil {
				return err
			}
		}
		switch h.Typeflag {
		case tar.TypeDir:
			err = root.MkdirAll(name, perm|0o700)
		case tar.TypeReg:
			var w *os.File
			if w, err = root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm); err != nil {
				return err
			}
			_, err = io.Copy(w, tr)
			if cerr := w.Close(); err == nil {
				err = cerr
			}
			if err == nil {
				err = root.Chmod(name, perm)
			}
			if err == nil {
				err = root.Chtimes(name, h.ModTime, h.ModTime)
			}
		case tar.TypeSymlink:
			_ = root.Remove(name)
			err = root.Symlink(h.Linkname, name)
		}
		if err != nil {
			return fmt.Errorf("%s: %w", h.Name, err)
		}
	}
}

// importCapsule recreates a capsule's repos in a registered thread that
// holds none of them yet. A repo that fails leaves nothing of its own
// behind, and the error names the repos imported before it.
func (m *machine) importCapsule(t *thread, dir string) ([]capsuleResult, error) {
	b, err := os.ReadFile(filepath.Join(dir, "index.json"))
	if err != nil {
		return nil, apiErr("invalid", "%v", err)
	}
	var index capsuleIndex
	if err := json.Unmarshal(b, &index); err != nil {
		return nil, apiErr("invalid", "%s: %v", filepath.Join(dir, "index.json"), err)
	}
	leave, err := m.exclusive(t)
	if err != nil {
		return nil, err
	}
	defer leave()
	repos := make([]*repo, len(index.Repos))
	tips := make([]map[string]string, len(index.Repos))
	for i, c := range index.Repos {
		if repos[i] = m.repo(t.World, c.Repo); repos[i] == nil {
			return nil, apiErr("unknown-repo", "no repo %s in world %s", c.Repo, t.World)
		}
		m.mu.Lock()
		_, has := t.Repos[c.Repo]
		m.mu.Unlock()
		if has {
			return nil, apiErr("invalid", "thread %s already holds %s", t.ID, c.Repo)
		}
		if c.Phase != "out" && c.Phase != "view" {
			return nil, apiErr("invalid", "%s: unknown phase %q", c.Repo, c.Phase)
		}
		if tips[i], err = branchTips(context.Background(), repos[i].mirror); err != nil {
			return nil, err
		}
		if clash := branchClashes(c.Repo, tips[i], c.Branches); len(clash) > 0 {
			return nil, apiErr("branch-clash", "%s: branch %s is at %s on this host, and the thread's %s is at %s",
				c.Repo, clash[0].HereBranch, short(clash[0].Here), clash[0].Branch, short(clash[0].Thread))
		}
	}
	results := []capsuleResult{}
	made := "none"
	for i, c := range index.Repos {
		if err := m.importRepo(t, repos[i], c, dir, tips[i]); err != nil {
			var ae *apiError
			if !errors.As(err, &ae) {
				ae = &apiError{Code: "failed", Message: err.Error()}
			}
			return nil, apiErr(ae.Code, "importing %s failed: %s (imported before it: %s)", c.Repo, ae.Message, made)
		}
		if i == 0 {
			made = c.Repo
		} else {
			made += ", " + c.Repo
		}
		res := capsuleResult{Repo: c.Repo, Dir: c.Dir, Phase: c.Phase, Version: c.Version}
		if c.Bundle != nil {
			res.BundleBytes = fileSize(filepath.Join(dir, *c.Bundle))
		}
		if c.Files != nil {
			res.FilesBytes = fileSize(filepath.Join(dir, *c.Files))
		}
		results = append(results, res)
	}
	return results, nil
}

func fileSize(p string) int64 {
	st, err := os.Stat(p)
	if err != nil {
		return 0
	}
	return st.Size()
}

func (m *machine) importRepo(t *thread, r *repo, c capsuleRepo, dir string, tips map[string]string) (err error) {
	var undo []func()
	defer func() {
		if err != nil {
			for i := len(undo) - 1; i >= 0; i-- {
				undo[i]()
			}
		}
	}()
	fetched := false
	// present runs check, and when it fails fetches origin once and runs it
	// again: the target's mirror may be behind the source's.
	present := func(check func() error) error {
		if check() == nil {
			return nil
		}
		if !fetched {
			fetched = true
			if _, err := runGit(r.mirror, originFetchEnv(m.cache, r.world, r.mirror), "fetch", "-q", "--no-write-fetch-head", "origin"); err != nil {
				return apiErr("missing-objects", "fetching origin: %v", err)
			}
		}
		if err := check(); err != nil {
			return apiErr("missing-objects", "%v", err)
		}
		return nil
	}
	if c.Bundle != nil {
		bundle := filepath.Join(dir, *c.Bundle)
		if err := present(func() error {
			_, err := runGit(r.mirror, nil, "bundle", "verify", "-q", bundle)
			return err
		}); err != nil {
			return err
		}
		undo = append(undo, func() { _ = deleteRefs(r.mirror, capsuleRefs(t.ID)) })
		if _, err := runGit(r.mirror, nil, "fetch", "-q", "--no-write-fetch-head", bundle,
			"+refs/worldfs-capsule/*:"+capsuleRefs(t.ID)+"/*"); err != nil {
			return err
		}
	}
	files := []string{c.Head} // the commits whose trees the checkout needs
	if c.WorkingCopy != nil {
		files = append(files, *c.WorkingCopy)
	}
	if err := present(func() error {
		for _, x := range append([]string{c.Version}, files...) {
			if _, err := runGit(r.mirror, nil, "cat-file", "-e", x+"^{commit}"); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return err
	}
	for _, br := range c.Branches {
		if tips[br.Name] == br.Commit {
			continue
		}
		ref := "refs/heads/" + br.Name
		if _, err := runGit(r.mirror, nil, "update-ref", ref, br.Commit, ""); err != nil {
			return err
		}
		undo = append(undo, func() { _, _ = runGit(r.mirror, nil, "update-ref", "-d", ref, br.Commit) })
	}
	tv, err := r.tree(c.Version)
	if err != nil {
		return apiErr("missing-objects", "%s: %v", short(c.Version), err)
	}
	if c.Phase == "out" {
		if err := fetchBlobs(r.mirror, originFetchEnv(m.cache, r.world, r.mirror), files...); err != nil {
			return apiErr("missing-objects", "%v", err)
		}
	}
	hostDir := t.hostDir(r.name)
	if err := os.MkdirAll(hostDir, 0o755); err != nil {
		return err
	}
	undo = append(undo, func() { _ = clearDir(hostDir) })
	r.wtMu.Lock()
	_, err = runGit(r.mirror, nil, "worktree", "add", "-f", "-q", "--no-checkout", "--detach",
		"--lock", "--reason", "worldfs thread "+t.ID, hostDir, c.Head)
	r.wtMu.Unlock()
	if err != nil {
		return err
	}
	admin, err := runGit(hostDir, nil, "rev-parse", "--absolute-git-dir")
	if err != nil {
		return err
	}
	undo = append(undo, func() { _ = os.RemoveAll(admin) })
	tr := &threadRepo{Version: c.Version, Phase: phaseView, Admin: admin, Pinned: true, jjReady: make(chan struct{})}
	if c.Phase == "view" {
		if err := tv.writeIndex(filepath.Join(admin, "index")); err != nil {
			return err
		}
	} else {
		tree := c.Head
		if c.WorkingCopy != nil {
			tree = *c.WorkingCopy
		}
		if _, err := runGit(hostDir, []string{"GIT_DIR=" + admin, "GIT_WORK_TREE=" + hostDir},
			"-c", "checkout.workers=0", "read-tree", "--reset", "-u", tree); err != nil {
			return err
		}
		// jj keeps git's index at @-, with the files @ adds intent-to-add,
		// and git stash keeps it in its second parent.
		staged := c.Head
		if !c.JJ && c.WorkingCopy != nil {
			staged = *c.WorkingCopy + "^2"
		}
		if _, err := runGit("", adminEnv(admin), "read-tree", staged); err != nil {
			return err
		}
		if c.JJ {
			added, err := runGit("", adminEnv(admin), "diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=A", c.Head, tree)
			if err != nil {
				return err
			}
			if added != "" {
				cmd := gitCmd(hostDir, []string{"GIT_DIR=" + admin, "GIT_WORK_TREE=" + hostDir},
					"add", "--intent-to-add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul")
				cmd.Stdin = strings.NewReader(added)
				if b, err := cmd.CombinedOutput(); err != nil {
					return fmt.Errorf("git add --intent-to-add: %w: %s", err, b)
				}
			}
		}
		if c.Files != nil {
			if err := untar(filepath.Join(dir, *c.Files), hostDir); err != nil {
				return fmt.Errorf("unpacking %s: %w", *c.Files, err)
			}
		}
		// This mirror's branches differ from the source's: a local branch jj exported there, such
		// as main, is missing here. jj's next import would abandon the commit it pointed at, which
		// can be the base of the thread's own work, and rebase that work into conflicts. One import
		// that abandons nothing brings jj's view in line with this mirror.
		if c.JJ {
			if _, err := jjText(hostDir, "--ignore-working-copy",
				"--config", "git.abandon-unreachable-commits=false", "git", "import"); err != nil {
				return err
			}
		}
		tr.Phase, tr.CheckedOutAt, tr.Bytes = phaseOut, time.Now(), tv.bytes
	}
	m.mu.Lock()
	t.Repos[r.name] = tr
	if err = m.save(); err != nil {
		delete(t.Repos, r.name)
	}
	m.mu.Unlock()
	if err != nil {
		return err
	}
	if tr.Phase == phaseOut {
		if st, err := os.Stat(filepath.Join(hostDir, ".jj", "repo")); err == nil && st.IsDir() {
			close(tr.jjReady)
		} else {
			m.bg.Add(1)
			go m.initJJ(t, r, hostDir, tr.jjReady)
		}
	}
	return nil
}

// fetchBlobs fetches the blobs of the commits' trees that the blobless
// mirror lacks, in one request, as infra's sync does for a catalog commit.
func fetchBlobs(mirror string, env []string, commits ...string) error {
	out, err := runGit(mirror, nil, append([]string{"rev-list", "--objects", "--no-walk", "--missing=print"}, commits...)...)
	if err != nil {
		return err
	}
	var missing []string
	for _, l := range strings.Split(out, "\n") {
		if oid, ok := strings.CutPrefix(l, "?"); ok {
			missing = append(missing, oid)
		}
	}
	if len(missing) == 0 {
		return nil
	}
	cmd := gitCmd(mirror, env, "-c", "fetch.negotiationAlgorithm=noop", "fetch", "-q", "--no-tags",
		"--no-write-fetch-head", "--recurse-submodules=no", "--filter=blob:none", "--stdin", "origin")
	cmd.Stdin = strings.NewReader(strings.Join(missing, "\n") + "\n")
	if b, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("fetching %d blobs from origin: %w: %s", len(missing), err, strings.TrimSpace(string(b)))
	}
	return nil
}

// deleteRefs deletes the refs below prefix in a mirror, if it still exists.
func deleteRefs(mirror, prefix string) error {
	if _, err := os.Stat(mirror); os.IsNotExist(err) {
		return nil
	}
	out, err := runGit(mirror, nil, "for-each-ref", "--format=delete %(refname)", prefix+"/")
	if err != nil || out == "" {
		return err
	}
	cmd := gitCmd(mirror, nil, "update-ref", "--stdin")
	cmd.Stdin = strings.NewReader(out + "\n")
	if b, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("deleting %s in %s: %w: %s", prefix, mirror, err, strings.TrimSpace(string(b)))
	}
	return nil
}
