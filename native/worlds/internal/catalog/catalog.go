package catalog

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultCacheRoot is where fleet's worlds-sync keeps read-only blobless mirrors and catalog.json.
const DefaultCacheRoot = "/var/lib/worlds"

// Overridden via -ldflags in nix/worlds.nix so catalogfs and world always invoke the pinned Nix git.
var pinnedGit = "git"

var noLazyFetch = []string{"GIT_NO_LAZY_FETCH=1", "GIT_TERMINAL_PROMPT=0"}

var (
	commitRe   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	areaNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]*$`)
)

// ErrMissingObject is returned when a blob is absent from the read-only mirror.
var ErrMissingObject = errors.New("object missing from the catalog cache")

// File is the JSON schema written by fleet's worlds-sync to <cache>/<area>/catalog.json.
type File struct {
	World string      `json:"world"`
	Repos []RepoEntry `json:"repos"`
}

// RepoEntry describes one repository in a catalog area.
type RepoEntry struct {
	Name   string `json:"name"`
	Branch string `json:"branch"`
	Commit string `json:"commit"`
	Mirror string `json:"mirror"`
}

// Entry is one path node in an immutable Git commit tree.
type Entry struct {
	Name    string
	Mode    uint32 // git mode: 040000, 100644, 100755, 120000, 160000
	OID     string
	Size    uint64
	Ino     uint64 // commit-scoped inode (used by Linux FUSE)
	PathIno uint64 // commit-independent path inode (used by stateless NFSv3 fileids/handles)
	Kids    map[string]*Entry
}

func (e *Entry) IsDir() bool { return e.Mode == 0o40000 || e.Mode == 0o160000 }

// Tree is a commit's full directory tree, loaded once and never mutated.
type Tree struct {
	Commit    string
	Mtime     uint64
	Root      *Entry
	byPathIno map[uint64]string
}

// PathByPathIno returns the relative path within the repo for a commit-independent path hash.
func (t *Tree) PathByPathIno(pathIno uint64) (string, bool) {
	if t == nil {
		return "", false
	}
	rel, ok := t.byPathIno[pathIno]
	return rel, ok
}

// Repo holds the current catalog entry, cached immutable commit tree, and idle-reaped cat-file pool.
type Repo struct {
	ID     uint64
	Area   string
	Name   string
	Mirror string

	cats *catPool

	loadMu sync.Mutex // serializes git ls-tree without blocking Head()/Refresh()
	mu     sync.Mutex
	branch string
	latest string
	tree   *Tree
}

// Head returns the current default branch and commit SHA of this repo safely.
func (r *Repo) Head() (branch, commit string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.branch, r.latest
}

// Area holds all repositories of one catalog (e.g. "schnau", "buildlinx").
type Area struct {
	Name   string
	Mtime  time.Time
	stat   os.FileInfo
	Repos  map[string]*Repo
	Sorted []string
}

// Store holds all loaded catalog areas on a host. Strictly read-only, zero thread state.
type Store struct {
	cache string

	mu            sync.RWMutex
	areas         map[string]*Area
	byRepoID      map[uint64]*Repo
	byDirPrefixID map[uint64][]string
}

// NewStore creates a Store backed by cacheRoot (defaulting to DefaultCacheRoot).
func NewStore(cacheRoot string) *Store {
	if cacheRoot == "" {
		cacheRoot = DefaultCacheRoot
	}
	return &Store{
		cache:         cacheRoot,
		areas:         map[string]*Area{},
		byRepoID:      map[uint64]*Repo{},
		byDirPrefixID: map[uint64][]string{},
	}
}

// RepoByID resolves a repository by its deterministic Repo.ID (used by stateless NFSv3 handles).
func (s *Store) RepoByID(id uint64) *Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.byRepoID[id]
}

// DirPrefixByID resolves a catalog directory prefix (area or forge/org prefix) by its
// deterministic InoFor("longdir", joined) hash so >63-byte NFSv3 directory handles survive restarts.
func (s *Store) DirPrefixByID(id uint64) ([]string, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	parts, ok := s.byDirPrefixID[id]
	if !ok {
		return nil, false
	}
	out := make([]string, len(parts))
	copy(out, parts)
	return out, true
}

// ValidRepoName checks that name is a clean relative forge path with no dot segments.
func ValidRepoName(name string) bool {
	if strings.ContainsAny(name, "@\x00\\") {
		return false
	}
	for _, seg := range strings.Split(name, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// ValidAreaName checks an area slug (e.g. "schnau", "buildlinx").
func ValidAreaName(name string) bool { return areaNameRe.MatchString(name) }

// Refresh reloads any <cache>/<area>/catalog.json that changed, and drops removed areas.
// Disk reads and retired catPool shutdowns happen outside s.mu.Lock() so lookups never stall.
func (s *Store) Refresh() error {
	paths, err := catalogPaths(s.cache)
	if err != nil {
		return err
	}

	// Snapshot existing area stats under RLock so we can read changed files without holding s.mu.
	s.mu.RLock()
	prevStats := make(map[string]os.FileInfo, len(s.areas))
	for name, a := range s.areas {
		prevStats[name] = a.stat
	}
	s.mu.RUnlock()

	type parsedArea struct {
		file *File
		stat os.FileInfo
	}
	loaded := map[string]parsedArea{}
	for name, p := range paths {
		f, st, changed, err := readCatalogFileIfChanged(p, prevStats[name])
		if err != nil || !changed {
			continue
		}
		loaded[name] = parsedArea{file: f, stat: st}
	}

	var retired []*catPool
	s.mu.Lock()
	for name, a := range s.areas {
		if _, ok := paths[name]; !ok {
			for _, r := range a.Repos {
				retired = append(retired, r.cats)
			}
			delete(s.areas, name)
		}
	}

	for name, pa := range loaded {
		existing := s.areas[name]
		next := &Area{
			Name:  name,
			Mtime: pa.stat.ModTime(),
			stat:  pa.stat,
			Repos: make(map[string]*Repo, len(pa.file.Repos)),
		}
		for _, e := range pa.file.Repos {
			if dup, exists := next.Repos[e.Name]; exists && (existing == nil || existing.Repos[e.Name] != dup) {
				retired = append(retired, dup.cats)
			}
			var prev *Repo
			if existing != nil {
				prev = existing.Repos[e.Name]
			}
			if prev != nil && prev.Mirror == e.Mirror {
				prev.mu.Lock()
				prev.branch = e.Branch
				if prev.latest != e.Commit {
					prev.latest = e.Commit
					prev.tree = nil
				}
				prev.mu.Unlock()
				next.Repos[e.Name] = prev
			} else {
				next.Repos[e.Name] = &Repo{
					ID:     InoFor("repo", name, e.Name),
					Area:   name,
					Name:   e.Name,
					Mirror: e.Mirror,
					branch: e.Branch,
					latest: e.Commit,
					cats:   &catPool{mirror: e.Mirror},
				}
			}
		}
		next.Sorted = make([]string, 0, len(next.Repos))
		for rname := range next.Repos {
			next.Sorted = append(next.Sorted, rname)
		}
		sort.Strings(next.Sorted)
		if existing != nil {
			for oldName, oldRepo := range existing.Repos {
				if next.Repos[oldName] != oldRepo {
					retired = append(retired, oldRepo.cats)
				}
			}
		}
		s.areas[name] = next
	}
	byRepoID := make(map[uint64]*Repo)
	byDirPrefixID := make(map[uint64][]string)
	for _, a := range s.areas {
		byDirPrefixID[InoFor("longdir", a.Name)] = []string{a.Name}
		for _, rname := range a.Sorted {
			r := a.Repos[rname]
			byRepoID[r.ID] = r
			segs := strings.Split(rname, "/")
			for i := 1; i < len(segs); i++ {
				parts := append([]string{a.Name}, segs[:i]...)
				joined := strings.Join(parts, "/")
				byDirPrefixID[InoFor("longdir", joined)] = parts
			}
		}
	}
	s.byRepoID = byRepoID
	s.byDirPrefixID = byDirPrefixID
	s.mu.Unlock()

	for _, pool := range retired {
		pool.close()
	}
	return nil
}

// ReapIdle stops idle `git cat-file --batch` helpers across all repos.
func (s *Store) ReapIdle(d time.Duration) {
	s.mu.RLock()
	var pools []*catPool
	for _, a := range s.areas {
		for _, r := range a.Repos {
			pools = append(pools, r.cats)
		}
	}
	s.mu.RUnlock()
	for _, p := range pools {
		p.reapIdle(d)
	}
}

// Close permanently stops all background git cat-file helpers.
func (s *Store) Close() {
	s.mu.Lock()
	var pools []*catPool
	for _, a := range s.areas {
		for _, r := range a.Repos {
			pools = append(pools, r.cats)
		}
	}
	s.mu.Unlock()
	for _, p := range pools {
		p.close()
	}
}

// AreaNames returns sorted loaded area names.
func (s *Store) AreaNames() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]string, 0, len(s.areas))
	for name := range s.areas {
		out = append(out, name)
	}
	sort.Strings(out)
	return out
}

// Area returns the named area or nil.
func (s *Store) Area(name string) *Area {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.areas[name]
}

// Repo returns an exact repo in an area or nil.
func (s *Store) Repo(area, name string) *Repo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	a := s.areas[area]
	if a == nil {
		return nil
	}
	return a.Repos[name]
}

// Resolve finds a single repository in area matching spec by exact forge path
// or unique trailing path segment(s) (for example "t3code" or "schnau/t3code").
func (s *Store) Resolve(area, spec string) (*Repo, error) {
	spec = strings.Trim(strings.TrimSpace(spec), "/")
	if spec == "" {
		return nil, fmt.Errorf("empty repository specifier")
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	a := s.areas[area]
	if a == nil {
		return nil, fmt.Errorf("unknown catalog area %q in %s", area, s.cache)
	}
	if r := a.Repos[spec]; r != nil {
		return r, nil
	}
	suffix := "/" + spec
	var matches []*Repo
	for _, name := range a.Sorted {
		if strings.HasSuffix(name, suffix) || strings.EqualFold(name, spec) {
			matches = append(matches, a.Repos[name])
		}
	}
	if len(matches) == 0 {
		// Case-insensitive suffix fallback.
		lowerSuffix := strings.ToLower(suffix)
		for _, name := range a.Sorted {
			if strings.HasSuffix(strings.ToLower(name), lowerSuffix) {
				matches = append(matches, a.Repos[name])
			}
		}
	}
	switch len(matches) {
	case 0:
		return nil, fmt.Errorf("repository %q not found in catalog %q", spec, area)
	case 1:
		return matches[0], nil
	default:
		names := make([]string, len(matches))
		for i, m := range matches {
			names[i] = m.Name
		}
		return nil, fmt.Errorf("repository %q is ambiguous in catalog %q: matches %s", spec, area, strings.Join(names, ", "))
	}
}

// OriginURL reads the configured origin remote URL from the read-only mirror.
func (r *Repo) OriginURL() (string, error) {
	cmd := gitCmd(r.Mirror, "config", "--get", "remote.origin.url")
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("read origin URL of %s: %w", r.Name, err)
	}
	return strings.TrimSpace(string(out)), nil
}

// Tree returns the cached immutable Tree for the repo's current catalog commit, loading it on first access.
func (r *Repo) Tree() (*Tree, error) {
	r.mu.Lock()
	if r.tree != nil && r.tree.Commit == r.latest {
		t := r.tree
		r.mu.Unlock()
		return t, nil
	}
	r.mu.Unlock()

	r.loadMu.Lock()
	defer r.loadMu.Unlock()

	r.mu.Lock()
	if r.tree != nil && r.tree.Commit == r.latest {
		t := r.tree
		r.mu.Unlock()
		return t, nil
	}
	commit := r.latest
	r.mu.Unlock()

	t, err := loadTree(r.Area, r.Name, r.Mirror, commit)
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	if r.latest == commit {
		r.tree = t
	}
	r.mu.Unlock()
	return t, nil
}

// Blob reads a Git blob object from the mirror via the idle-reaped cat-file process.
func (r *Repo) Blob(oid string) ([]byte, error) {
	return r.cats.blob(oid)
}

// InoFor returns a deterministic non-root inode number below go-fuse's automatic range (1<<63).
func InoFor(parts ...string) uint64 {
	h := fnv.New64a()
	for _, p := range parts {
		_, _ = h.Write([]byte(p))
		_, _ = h.Write([]byte{0})
	}
	ino := h.Sum64() &^ (1 << 63)
	if ino < 2 {
		ino += 2
	}
	return ino
}

func catalogPaths(cache string) (map[string]string, error) {
	ents, err := os.ReadDir(cache)
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, e := range ents {
		if !e.IsDir() || !areaNameRe.MatchString(e.Name()) {
			continue
		}
		p := filepath.Join(cache, e.Name(), "catalog.json")
		if _, err := os.Stat(p); err == nil {
			out[e.Name()] = p
		}
	}
	return out, nil
}

func readCatalogFileIfChanged(path string, prevStat os.FileInfo) (*File, os.FileInfo, bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, false, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, nil, false, err
	}
	if prevStat != nil && os.SameFile(prevStat, st) && prevStat.Size() == st.Size() && prevStat.ModTime().Equal(st.ModTime()) {
		return nil, st, false, nil
	}
	b, err := io.ReadAll(f)
	if err != nil {
		return nil, nil, false, err
	}
	var c File
	if err := json.Unmarshal(b, &c); err != nil {
		return nil, nil, false, fmt.Errorf("%s: %w", path, err)
	}
	kept := c.Repos[:0]
	for _, r := range c.Repos {
		if ValidRepoName(r.Name) && commitRe.MatchString(r.Commit) && filepath.IsAbs(r.Mirror) {
			kept = append(kept, r)
		}
	}
	c.Repos = kept
	return &c, st, true, nil
}

func gitCmd(dir string, args ...string) *exec.Cmd {
	bin := pinnedGit
	if bin == "" {
		bin = "git"
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), noLazyFetch...)
	return cmd
}

func loadTree(area, name, mirror, commit string) (*Tree, error) {
	ctOut, err := gitCmd(mirror, "log", "-1", "--format=%ct", commit).Output()
	if err != nil {
		return nil, fmt.Errorf("log %s@%s: %w", name, commit, err)
	}
	t := &Tree{Commit: commit}
	t.Mtime, _ = strconv.ParseUint(strings.TrimSpace(string(ctOut)), 10, 64)
	out, err := gitCmd(mirror, "ls-tree", "-r", "-t", "-l", "-z", "--full-tree", commit).Output()
	if err != nil {
		return nil, fmt.Errorf("ls-tree %s@%s: %w", name, commit, err)
	}
	t.Root = &Entry{
		Mode:    0o40000,
		Kids:    map[string]*Entry{},
		Ino:     InoFor(area, name, commit),
		PathIno: InoFor("repo", area, name),
	}
	t.byPathIno = map[uint64]string{0: ""}
	dirs := map[string]*Entry{"": t.Root}
	for _, rec := range bytes.Split(out, []byte{0}) {
		if len(rec) == 0 {
			continue
		}
		tab := bytes.IndexByte(rec, '\t')
		if tab < 0 {
			return nil, fmt.Errorf("ls-tree %s: bad record %q", name, rec)
		}
		meta := strings.Fields(string(rec[:tab]))
		if len(meta) != 4 {
			return nil, fmt.Errorf("ls-tree %s: bad record %q", name, rec)
		}
		rel := string(rec[tab+1:])
		mode, err := strconv.ParseUint(meta[0], 8, 32)
		if err != nil {
			return nil, fmt.Errorf("ls-tree %s: bad mode %q for %q: %w", name, meta[0], rel, err)
		}
		var size uint64
		if meta[3] != "-" {
			size, err = strconv.ParseUint(meta[3], 10, 64)
			if err != nil {
				return nil, fmt.Errorf("ls-tree %s: bad size %q for %q: %w", name, meta[3], rel, err)
			}
		} else if mode != 0o40000 && mode != 0o160000 {
			return nil, fmt.Errorf("ls-tree %s: missing blob size for %q", name, rel)
		}
		parent, base := "", rel
		if i := strings.LastIndexByte(rel, '/'); i >= 0 {
			parent, base = rel[:i], rel[i+1:]
		}
		pathIno := InoFor("path", area, name, rel)
		e := &Entry{
			Name:    base,
			Mode:    uint32(mode),
			OID:     meta[2],
			Size:    size,
			Ino:     InoFor(area, name, commit, rel),
			PathIno: pathIno,
		}
		t.byPathIno[pathIno] = rel
		if e.IsDir() {
			e.Kids = map[string]*Entry{}
			if e.Mode == 0o40000 {
				dirs[rel] = e
			}
		}
		p := dirs[parent]
		if p == nil {
			return nil, fmt.Errorf("ls-tree %s: %q before its directory", name, rel)
		}
		p.Kids[base] = e
	}
	return t, nil
}

type catPool struct {
	mirror    string
	mu        sync.Mutex
	closed    bool
	cmd       *exec.Cmd
	in        io.WriteCloser
	outCloser io.Closer
	out       *bufio.Reader
	last      time.Time
}

func (p *catPool) start() error {
	cmd := gitCmd(p.mirror, "cat-file", "--batch")
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	outp, err := cmd.StdoutPipe()
	if err != nil {
		_ = in.Close()
		return err
	}
	if err := cmd.Start(); err != nil {
		_ = in.Close()
		_ = outp.Close()
		return err
	}
	p.cmd, p.in, p.outCloser, p.out = cmd, in, outp, bufio.NewReaderSize(outp, 1<<16)
	return nil
}

func (p *catPool) close() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.closed = true
	p.stopLocked(false)
}

func (p *catPool) stopLocked(kill bool) {
	if p.cmd != nil {
		_ = p.in.Close()
		_ = p.outCloser.Close()
		if kill && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
		_ = p.cmd.Wait()
		p.cmd = nil
		p.in = nil
		p.outCloser = nil
		p.out = nil
	}
}

func (p *catPool) reapIdle(d time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cmd != nil && time.Since(p.last) >= d {
		p.stopLocked(false)
	}
}

func (p *catPool) blob(oid string) ([]byte, error) {
	p.mu.Lock()
	if p.closed {
		mirror := p.mirror
		p.mu.Unlock()
		// A retired repo stays readable for open FUSE handles without spawning an untracked helper.
		out, err := gitCmd(mirror, "cat-file", "blob", oid).Output()
		if err != nil {
			return nil, ErrMissingObject
		}
		return out, nil
	}
	defer p.mu.Unlock()
	p.last = time.Now()
	if p.cmd == nil {
		if err := p.start(); err != nil {
			return nil, err
		}
	}
	broken := func(err error) ([]byte, error) {
		p.stopLocked(true)
		return nil, err
	}
	if _, err := io.WriteString(p.in, oid+"\n"); err != nil {
		return broken(err)
	}
	hdr, err := p.out.ReadString('\n')
	if err != nil {
		return broken(err)
	}
	f := strings.Fields(hdr)
	if len(f) == 2 && f[1] == "missing" {
		return nil, ErrMissingObject
	}
	if len(f) != 3 {
		return broken(fmt.Errorf("cat-file: %q", hdr))
	}
	n, err := strconv.Atoi(f[2])
	if err != nil || n < 0 {
		return broken(fmt.Errorf("cat-file: %q", hdr))
	}
	data := make([]byte, n+1)
	if _, err := io.ReadFull(p.out, data); err != nil {
		return broken(err)
	}
	return data[:n], nil
}
