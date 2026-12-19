package main

import (
	"archive/tar"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// capsuleWork is what makeWork leaves in a jj checkout, and what an import
// has to bring back.
type capsuleWork struct {
	firstTry  string // an operation whose @ only that operation still shows
	changeA   string // change id of the commit feat/x names
	branchTip string
	wcChange  string // change id of @, which holds the uncommitted edits
	status    string // git status --porcelain
}

const capsuleIgnores = ".env\ndist/\nnode_modules/\n"

// makeWork leaves work no remote has in a jj checkout of a repo whose
// .gitignore is capsuleIgnores: a described commit with a branch, a commit
// only an old operation shows, uncommitted and untracked files, a
// deletion, ignored files, and rebuildable folders.
func makeWork(t *testing.T, dir string) capsuleWork {
	t.Helper()
	jj := func(args ...string) string { return jjOut(t, dir, args...) }
	var w capsuleWork
	write(t, filepath.Join(dir, "README.md"), "two\n")
	jj("describe", "-m", "first try")
	w.firstTry = jj("op", "log", "-n1", "--no-graph", "-T", "id")
	jj("describe", "-m", "feat: change a")
	jj("bookmark", "create", "feat/x", "-r", "@")
	w.changeA = jj("log", "-r", "feat/x", "--no-graph", "-T", "change_id")
	w.branchTip = jj("log", "-r", "feat/x", "--no-graph", "-T", "commit_id")
	jj("new")
	write(t, filepath.Join(dir, "README.md"), "three, uncommitted\n")
	write(t, filepath.Join(dir, "new.txt"), "untracked\n")
	if err := os.Remove(filepath.Join(dir, "NOTES.md")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dir, ".env"), "SECRET=1\n")
	write(t, filepath.Join(dir, "dist", "out.js"), "built\n")
	write(t, filepath.Join(dir, "node_modules", "big", "index.js"), strings.Repeat("x", 100_000))
	write(t, filepath.Join(dir, "dist", ".cache", "c"), "rebuildable below an ignored folder\n")
	w.wcChange = jj("log", "-r", "@", "--no-graph", "-T", "change_id")
	w.status = run(t, dir, "git", "status", "--porcelain")
	return w
}

// checkWork checks an imported checkout against makeWork's, then that
// jj's operation log works: undo, and a restore of an operation whose @
// no ref reaches any more.
func checkWork(t *testing.T, dir string, want capsuleWork) {
	t.Helper()
	jj := func(args ...string) string { return jjOut(t, dir, args...) }
	if got := jj("log", "-r", "feat/x", "--no-graph", "-T", "change_id ++ commit_id"); got != want.changeA+want.branchTip {
		t.Errorf("feat/x is %s, want change %s at %s", got, want.changeA, want.branchTip)
	}
	if got := jj("log", "-r", "@", "--no-graph", "-T", "change_id"); got != want.wcChange {
		t.Errorf("@ is change %s, want %s", got, want.wcChange)
	}
	if got := run(t, dir, "git", "status", "--porcelain"); got != want.status {
		t.Errorf("git status:\n%s\nwant:\n%s", got, want.status)
	}
	for f, content := range map[string]string{"README.md": "three, uncommitted\n", "new.txt": "untracked\n", ".env": "SECRET=1\n", "dist/out.js": "built\n"} {
		if b, err := os.ReadFile(filepath.Join(dir, f)); err != nil || string(b) != content {
			t.Errorf("%s: %q %v", f, b, err)
		}
	}
	for _, f := range []string{"NOTES.md", "node_modules", "dist/.cache"} {
		if _, err := os.Lstat(filepath.Join(dir, f)); !os.IsNotExist(err) {
			t.Errorf("%s exists: %v", f, err)
		}
	}
	jj("undo")
	jj("op", "restore", want.firstTry)
	if got := jj("log", "-r", "@", "--no-graph", "-T", "description"); got != "first try" {
		t.Errorf("after restoring the first try, @ is %q", got)
	}
}

// jjOut runs jj and returns its output without its warnings: two machines
// in one test share the host's jj config, so jj says the repo was copied.
func jjOut(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := jjText(dir, args...)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func readIndex(t *testing.T, dir string) []capsuleRepo {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "index.json"))
	if err != nil {
		t.Fatal(err)
	}
	var idx capsuleIndex
	if err := json.Unmarshal(b, &idx); err != nil {
		t.Fatal(err)
	}
	return idx.Repos
}

func tarNames(t *testing.T, path string) []string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var names []string
	tr := tar.NewReader(f)
	for {
		h, err := tr.Next()
		if err == io.EOF {
			return names
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, h.Name)
	}
}

func TestHold(t *testing.T) {
	a, b := "example.com/x/a", "example.com/x/b"
	w := newTestWorld(t, a, b)
	p := defaultPolicy
	p.Idle = 0 // a clean checkout closes on the next sweep
	m, _ := newTestMachine(t, w, p)
	th := registerThread(t, m, "t1", 11)
	checkedOut(t, m, th, a)
	if _, err := m.ensureAdmin(th, m.repo("w", b)); err != nil { // b follows the catalog
		t.Fatal(err)
	}
	if err := m.hold(th, true); err != nil {
		t.Fatal(err)
	}
	if m.status(th)["held"] != true {
		t.Fatal("status does not report the hold")
	}
	m2 := newMachine(m.cache, m.state, m.socket, p, &fakeNS{})
	if err := m2.load(); err != nil || !m2.threads["t1"].Held {
		t.Fatalf("a restart forgets the hold: %v", err)
	}

	err := m.checkout(th, m.repo("w", b), "test[1]", "write", false)
	if code(err) != "held" || err.Error() != "example.com/x/b: this thread is moving to another host" {
		t.Fatalf("checkout while held: %v", err)
	}
	m.closeIdle()
	if th.Repos[a].Phase != phaseOut {
		t.Fatal("an idle close ran on a held thread")
	}
	v2 := w.commit(t, b, "README.md", "v2\n")
	w.writeCatalog(t)
	m.worlds["w"].mtime = time.Time{}
	m.advance("w", m.refreshCatalogs()["w"])
	if th.Repos[b].Version == v2 {
		t.Fatal("a catalog move advanced a held thread")
	}

	if err := m.hold(th, false); err != nil {
		t.Fatal(err)
	}
	if tr := th.Repos[b]; tr.Version != v2 || !follows(tr.Admin, v2) {
		t.Fatalf("releasing the hold did not catch up: at %s", short(tr.Version))
	}
	m.closeIdle()
	if th.Repos[a].Phase != phaseView {
		t.Fatal("idle close stays off after the hold is released")
	}
	if m.status(th)["held"] != false {
		t.Fatal("status still reports the hold")
	}
}

func TestExportRefusals(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, ns := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	checkedOut(t, m, th, a)
	dir := th.hostDir(a)
	out := t.TempDir()
	if _, err := m.export(th, out); code(err) != "not-held" {
		t.Fatalf("export without a hold: %v", err)
	}
	if err := m.hold(th, true); err != nil {
		t.Fatal(err)
	}
	ns.alive = true
	if _, err := m.export(th, out); code(err) != "live" {
		t.Fatalf("export of a live thread: %v", err)
	}
	ns.alive = false

	write(t, filepath.Join(dir, ".gitignore"), "dist/\n.t3/\nnode_modules/\n")
	write(t, filepath.Join(dir, "dist", "big"), strings.Repeat("d", 2<<20))
	write(t, filepath.Join(dir, ".t3", "state"), strings.Repeat("s", 1<<20))
	write(t, filepath.Join(dir, "node_modules", "huge"), strings.Repeat("n", 8<<20))
	defer func(c int64) { filesCap = c }(filesCap)
	filesCap = 1 << 20
	_, err := m.export(th, out)
	if code(err) != "too-big" || !strings.Contains(err.Error(), "the biggest are dist (2 MB), .t3 (1 MB), .jj (") || strings.Contains(err.Error(), "node_modules") {
		t.Fatalf("export over the cap: %v", err)
	}
}

func TestCapsuleRoundTrip(t *testing.T) {
	a, b, c, d := "example.com/x/a", "example.com/x/b", "example.com/x/c", "example.com/x/d"
	w := newTestWorld(t, a, b, c, d)
	w.commit(t, a, ".gitignore", capsuleIgnores)
	w.writeCatalog(t)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)

	// a: a jj checkout. jj once saw a remote branch whose blob the blobless
	// mirror never fetched; an old operation still shows it.
	checkedOut(t, m1, th, a)
	dirA := th.hostDir(a)
	src := w.src[a]
	run(t, src, "git", "switch", "-q", "-c", "pr")
	write(t, filepath.Join(src, "pr.txt"), "only on the pr branch\n")
	run(t, src, "git", "add", "-A")
	run(t, src, "git", "commit", "-q", "-m", "pr")
	prTip := run(t, src, "git", "rev-parse", "HEAD")
	run(t, src, "git", "switch", "-q", "main")
	w.fetch(t, a)
	run(t, dirA, "jj", "st")
	run(t, src, "git", "branch", "-q", "-D", "pr")
	w.fetch(t, a)
	run(t, dirA, "jj", "st")
	if _, err := gitCmd(w.mirror(a), nil, "cat-file", "-e", prTip+":pr.txt").Output(); err == nil {
		t.Fatal("the mirror has the pr branch's blob; the test needs it missing")
	}
	work := makeWork(t, dirA)
	versionA := th.Repos[a].Version

	// b: a checkout without jj, with a git commit, a staged and an
	// unstaged edit, and an untracked file.
	checkedOut(t, m1, th, b)
	dirB := th.hostDir(b)
	if err := os.RemoveAll(filepath.Join(dirB, ".jj")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(dirB, "src", "main.go"), "package main // changed\n")
	run(t, dirB, "git", "commit", "-q", "-am", "git work")
	write(t, filepath.Join(dirB, "NOTES.md"), "staged\n")
	run(t, dirB, "git", "add", "NOTES.md")
	write(t, filepath.Join(dirB, "README.md"), "unstaged\n")
	write(t, filepath.Join(dirB, "u.txt"), "untracked\n")
	statusB := run(t, dirB, "git", "status", "--porcelain")
	headB := run(t, dirB, "git", "rev-parse", "HEAD")

	// c: a view with a commit on it. d: a view that follows the catalog.
	trC, err := m1.ensureAdmin(th, m1.repo("w", c))
	if err != nil {
		t.Fatal(err)
	}
	run(t, "", "git", "--git-dir="+trC.Admin, "commit", "-q", "--allow-empty", "-m", "on the view")
	headC := run(t, "", "git", "--git-dir="+trC.Admin, "rev-parse", "HEAD")
	if _, err := m1.ensureAdmin(th, m1.repo("w", d)); err != nil {
		t.Fatal(err)
	}

	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	state, _ := os.ReadFile(m1.statePath())
	capsule := t.TempDir()
	res, err := m1.export(th, capsule)
	if err != nil {
		t.Fatalf("export: %v", err)
	}
	t.Logf("exported %+v", res)
	if after, _ := os.ReadFile(m1.statePath()); string(after) != string(state) {
		t.Error("export changed state.json")
	}
	if got := run(t, dirA, "git", "status", "--porcelain"); got != work.status {
		t.Errorf("export changed a's checkout:\n%s", got)
	}
	if got := run(t, dirB, "git", "status", "--porcelain"); got != statusB {
		t.Errorf("export changed b's checkout:\n%s", got)
	}
	idx := readIndex(t, capsule)
	if len(idx) != 3 || idx[0].Repo != a || idx[1].Repo != b || idx[2].Repo != c {
		t.Fatalf("index: %+v", idx)
	}
	ia, ib, ic := idx[0], idx[1], idx[2]
	if ia.Phase != "out" || !ia.JJ || !ia.Pinned || ia.Version != versionA || ia.Dir != a ||
		len(ia.Branches) != 1 || ia.Branches[0] != (capsuleBranch{"feat/x", work.branchTip}) ||
		ia.Bundle == nil || *ia.Bundle != "0.bundle" || ia.Files == nil || *ia.Files != "0.tar" {
		t.Errorf("a: %+v", ia)
	}
	names := tarNames(t, filepath.Join(capsule, "0.tar"))
	for _, n := range []string{".jj/", ".env", "dist/out.js"} {
		if !slices.Contains(names, n) {
			t.Errorf("a's tar lacks %s", n)
		}
	}
	for _, n := range names {
		if strings.Contains(n, "node_modules") || strings.Contains(n, ".cache") || n == "README.md" {
			t.Errorf("a's tar carries %s", n)
		}
	}
	if ib.JJ || ib.WorkingCopy == nil || ib.Head != headB || ib.Bundle == nil || ib.Files == nil {
		t.Errorf("b: %+v", ib)
	}
	if ic.Phase != "view" || ic.Head != headC || ic.Files != nil || ic.Bundle == nil {
		t.Errorf("c: %+v", ic)
	}

	// The target's cache comes from the same forge after upstream moved on,
	// so it lacks blobs of the version the thread checked out.
	w.commit(t, a, "src/main.go", "package main // upstream moved on\n")
	w2 := w.twin(t)
	m2, _ := newTestMachine(t, w2, defaultPolicy)
	m2.jj = false // keeps b without jj, as it was exported
	other := registerThread(t, m2, "other", 21)
	checkedOut(t, m2, other, a) // takes the admin name a
	th2 := registerThread(t, m2, "t1", 22)
	if _, err := m2.importCapsule(th2, capsule); err != nil {
		t.Fatalf("import: %v", err)
	}
	waitSettled(m2, th2, a)
	trA := th2.Repos[a]
	if trA.Phase != phaseOut || !trA.Pinned || trA.Version != versionA || filepath.Base(trA.Admin) != "a1" {
		t.Errorf("a on the target: phase %s, pinned %v, version %s, admin %s", trA.Phase, trA.Pinned, short(trA.Version), trA.Admin)
	}
	if got := run(t, w2.mirror(a), "git", "rev-parse", "refs/heads/feat/x"); got != work.branchTip {
		t.Errorf("feat/x on the target is %s", got)
	}
	if got := run(t, w2.mirror(a), "git", "for-each-ref", "--format=%(refname)", "refs/worldfs-capsule/t1/"); got == "" {
		t.Error("the capsule's heads are not kept")
	}
	run(t, w2.mirror(a), "git", "cat-file", "-e", prTip) // came along without its blob
	checkWork(t, th2.hostDir(a), work)
	dirB2 := th2.hostDir(b)
	if got := run(t, dirB2, "git", "status", "--porcelain"); got != statusB {
		t.Errorf("b's git status on the target:\n%s\nwant:\n%s", got, statusB)
	}
	if got := run(t, dirB2, "git", "rev-parse", "HEAD"); got != headB {
		t.Errorf("b's HEAD on the target is %s", got)
	}
	if trB := th2.Repos[b]; trB.Phase != phaseOut || !trB.Pinned {
		t.Errorf("b on the target: %s, pinned %v", trB.Phase, trB.Pinned)
	}
	trC2 := th2.Repos[c]
	if trC2 == nil || trC2.Phase != phaseView || !trC2.Pinned {
		t.Fatalf("c on the target: %+v", trC2)
	}
	if got := run(t, "", "git", "--git-dir="+trC2.Admin, "rev-parse", "HEAD"); got != headC {
		t.Errorf("c's HEAD on the target is %s", got)
	}
	if got := run(t, "", "git", "--git-dir="+trC2.Admin, "diff-index", "--cached", "--name-only", trC2.Version); got != "" {
		t.Errorf("c's index on the target differs from its view's: %s", got)
	}
	if th2.Repos[d] != nil {
		t.Error("d, which only followed the catalog, came along")
	}
	m2.mu.Lock()
	bound := m2.want(th2, []string{a})["/home/u/W/"+a]
	m2.mu.Unlock()
	if bound != "" {
		t.Errorf("the view %s is bound over the imported checkout", bound)
	}
}

// A source mirror's local main, which jj tracks as a bookmark, is missing on the target. jj's first
// command there must not abandon the commit it pointed at: that is the base of the thread's work,
// and abandoning it rebases the thread's commits into conflicts.
func TestImportKeepsTheThreadsBase(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	checkedOut(t, m1, th, a)
	waitSettled(m1, th, a)
	dir := th.hostDir(a)
	// jj tracks main@origin with a local main, which it exports to the shared mirror.
	run(t, dir, "jj", "bookmark", "track", "main@origin")
	write(t, filepath.Join(dir, "CAPSULE.md"), "made here\n")
	run(t, dir, "jj", "commit", "-m", "thread work")
	write(t, filepath.Join(dir, "README.md"), "uncommitted edit\n")
	run(t, dir, "jj", "status")
	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}

	m2, _ := newTestMachine(t, w.twin(t), defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	if _, err := m2.importCapsule(th2, capsule); err != nil {
		t.Fatalf("import: %v", err)
	}
	waitSettled(m2, th2, a)
	dir2 := th2.hostDir(a)
	head := run(t, dir2, "git", "rev-parse", "HEAD")
	if got := jjOut(t, dir2, "log", "-r", "@-", "--no-graph", "-T", "commit_id ++ description"); got != head+"thread work" {
		t.Errorf("jj rewrote the thread's commit on the target: %q, git HEAD %s", got, head)
	}
	if got := jjOut(t, dir2, "log", "-r", "conflicts()", "--no-graph", "-T", "change_id"); got != "" {
		t.Errorf("conflicted commits on the target: %s", got)
	}
}

// hostRequest sends one request as the host's T3 would, without the socket.
func hostRequest(t *testing.T, m *machine, body string) (okResult, error) {
	t.Helper()
	var req request
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatal(err)
	}
	return m.call(req, os.Getpid())
}

// asJSON writes v as JSON with sorted keys, so values of any type compare.
func asJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err == nil {
		var generic any
		if err = json.Unmarshal(b, &generic); err == nil {
			b, err = json.Marshal(generic)
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestImportRefusals(t *testing.T) {
	a, b := "example.com/x/a", "example.com/x/b"
	w := newTestWorld(t, a, b)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	checkedOut(t, m1, th, a)
	dir := th.hostDir(a)
	write(t, filepath.Join(dir, "README.md"), "work\n")
	run(t, dir, "jj", "describe", "-m", "work")
	run(t, dir, "jj", "bookmark", "create", "feat/x", "-r", "@")
	tipA := jjOut(t, dir, "log", "-r", "feat/x", "--no-graph", "-T", "commit_id")
	// b: a checkout without jj whose HEAD has a branch, in a mirror that also
	// holds another thread's branch, which the capsule leaves behind.
	checkedOut(t, m1, th, b)
	dirB := th.hostDir(b)
	if err := os.RemoveAll(filepath.Join(dirB, ".jj")); err != nil {
		t.Fatal(err)
	}
	run(t, dirB, "git", "commit", "-q", "--allow-empty", "-m", "git work")
	run(t, dirB, "git", "branch", "feat/y")
	tipB := run(t, dirB, "git", "rev-parse", "HEAD")
	versionB := m1.repo("w", b).latest
	other := run(t, w.mirror(b), "git", "commit-tree", "-p", versionB, "-m", "another thread's", versionB+"^{tree}")
	run(t, w.mirror(b), "git", "update-ref", "refs/heads/other", other)

	w2 := w.twin(t)
	m2, _ := newTestMachine(t, w2, defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	// Another thread on the target made a branch of the same name.
	version := m2.repo("w", a).latest
	run(t, w2.mirror(a), "git", "update-ref", "refs/heads/feat/x", version)

	// T3 offers the move before anything stops: the source lists the branches
	// the capsule would carry, and the target answers which its import refuses.
	state, _ := os.ReadFile(m1.statePath())
	op := jjOut(t, dir, "op", "log", "--ignore-working-copy", "-n1", "--no-graph", "-T", "id")
	carried, err := hostRequest(t, m1, `{"method": "carries", "thread": "t1"}`)
	if err != nil {
		t.Fatalf("carries: %v", err)
	}
	repos := asJSON(t, carried["repos"])
	if want := asJSON(t, []any{
		map[string]any{"repo": a, "branches": []capsuleBranch{{Name: "feat/x", Commit: tipA}}},
		map[string]any{"repo": b, "branches": []capsuleBranch{{Name: "feat/y", Commit: tipB}}},
	}); repos != want {
		t.Errorf("carries: %s, want %s", repos, want)
	}
	if after, _ := os.ReadFile(m1.statePath()); string(after) != string(state) || th.Held {
		t.Error("carries changed the thread")
	}
	if got := jjOut(t, dir, "op", "log", "--ignore-working-copy", "-n1", "--no-graph", "-T", "id"); got != op {
		t.Error("carries wrote a jj operation")
	}
	clashes, err := hostRequest(t, m2, `{"method": "clashes", "world": "w", "repos": `+repos+`}`)
	if err != nil {
		t.Fatalf("clashes: %v", err)
	}
	if got, want := asJSON(t, clashes["clashes"]), asJSON(t, []map[string]string{
		{"repo": a, "branch": "feat/x", "thread": tipA, "hereBranch": "feat/x", "here": version},
	}); got != want {
		t.Errorf("clashes: %s, want %s", got, want)
	}
	if _, err := hostRequest(t, m2, `{"method": "clashes", "world": "w", "repos": [{"repo": "example.com/x/gone", "branches": []}]}`); code(err) != "unknown-repo" {
		t.Errorf("clashes of an unknown repo: %v", err)
	}

	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}
	var exported []any
	for _, c := range readIndex(t, capsule) {
		exported = append(exported, map[string]any{"repo": c.Repo, "branches": c.Branches})
	}
	if got := asJSON(t, exported); got != repos {
		t.Errorf("the capsule carries %s, and carries said %s", got, repos)
	}

	unknown := t.TempDir()
	index, _ := os.ReadFile(filepath.Join(capsule, "index.json"))
	write(t, filepath.Join(unknown, "index.json"), strings.ReplaceAll(string(index), a, "example.com/x/gone"))
	if _, err := m2.importCapsule(th2, unknown); code(err) != "unknown-repo" {
		t.Fatalf("import of an unknown repo: %v", err)
	}

	_, err = m2.importCapsule(th2, capsule)
	if code(err) != "branch-clash" || !strings.Contains(err.Error(), "branch feat/x is at "+short(version)) {
		t.Fatalf("import over a clashing branch: %v", err)
	}
	if wts, _ := os.ReadDir(filepath.Join(w2.mirror(a), "worktrees")); len(wts) != 0 {
		t.Error("the refused import registered a worktree")
	}
	if got := run(t, w2.mirror(a), "git", "for-each-ref", "refs/worldfs-capsule/"); got != "" {
		t.Errorf("the refused import kept refs: %s", got)
	}
	if len(th2.Repos) != 0 {
		t.Error("the refused import recorded a repo")
	}

	run(t, w2.mirror(a), "git", "update-ref", "-d", "refs/heads/feat/x")
	if clashes, err := hostRequest(t, m2, `{"method": "clashes", "world": "w", "repos": `+repos+`}`); err != nil || asJSON(t, clashes["clashes"]) != "[]" {
		t.Errorf("clashes without the clash: %v %v", clashes, err)
	}
	if _, err := m2.importCapsule(th2, capsule); err != nil {
		t.Fatalf("import: %v", err)
	}
	waitSettled(m2, th2, a)
	waitSettled(m2, th2, b)
	if _, err := m2.importCapsule(th2, capsule); code(err) != "invalid" {
		t.Fatalf("a second import: %v", err)
	}
}

// A clean jj checkout carries a branch another thread made in the shared
// mirror: export's jj snapshot imports it. carries must name it, so the
// offer refuses what import would.
func TestCarriesWhatJJImports(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	checkedOut(t, m1, th, a)
	other := registerThread(t, m1, "t2", 12)
	checkedOut(t, m1, other, a)
	dirB := other.hostDir(a)
	write(t, filepath.Join(dirB, "b.txt"), "b's work\n")
	jjOut(t, dirB, "describe", "-m", "b's work")
	jjOut(t, dirB, "bookmark", "create", "feat/other", "-r", "@")
	tip := run(t, w.mirror(a), "git", "rev-parse", "refs/heads/feat/other")

	w2 := w.twin(t)
	m2, _ := newTestMachine(t, w2, defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	version := m2.repo("w", a).latest
	run(t, w2.mirror(a), "git", "update-ref", "refs/heads/feat/other", version)

	carried, err := hostRequest(t, m1, `{"method": "carries", "thread": "t1"}`)
	if err != nil {
		t.Fatalf("carries: %v", err)
	}
	repos := asJSON(t, carried["repos"])
	clashes, err := hostRequest(t, m2, `{"method": "clashes", "world": "w", "repos": `+repos+`}`)
	if err != nil {
		t.Fatalf("clashes: %v", err)
	}
	if got, want := asJSON(t, clashes["clashes"]), asJSON(t, []map[string]string{
		{"repo": a, "branch": "feat/other", "thread": tip, "hereBranch": "feat/other", "here": version},
	}); got != want {
		t.Errorf("clashes: %s, want %s (carries said %s)", got, want, repos)
	}

	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}
	if _, err := m2.importCapsule(th2, capsule); code(err) != "branch-clash" {
		t.Fatalf("import over another thread's branch: %v", err)
	}
}

// git takes a branch named HEAD, and jj's import skips it, so export's
// snapshot never carries a commit only refs/heads/HEAD reaches. carries
// must leave it out, or a HEAD on the target refuses the move falsely.
func TestCarriesLeavesOutWhatJJSkips(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	checkedOut(t, m, th, a)
	version := m.repo("w", a).latest
	stray := run(t, w.mirror(a), "git", "commit-tree", "-p", version, "-m", "stray", version+"^{tree}")
	run(t, w.mirror(a), "git", "update-ref", "refs/heads/HEAD", stray)

	answer, err := hostRequest(t, m, `{"method": "carries", "thread": "t1"}`)
	if err != nil {
		t.Fatalf("carries: %v", err)
	}
	if got, want := asJSON(t, answer["repos"]), asJSON(t, []carried{{Repo: a, Branches: []capsuleBranch{}}}); got != want {
		t.Errorf("carries: %s, want %s", got, want)
	}
	if err := m.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m.export(th, capsule); err != nil {
		t.Fatal(err)
	}
	if idx := readIndex(t, capsule); len(idx) != 1 || len(idx[0].Branches) != 0 {
		t.Errorf("export carries %+v", idx)
	}
}

// jjState is what a jj checkout's operation log and its mirror's refs hold.
func jjState(t *testing.T, dir, mirror string) string {
	t.Helper()
	var s strings.Builder
	for _, d := range []string{"op_heads/heads", "op_store/operations"} {
		ents, err := os.ReadDir(filepath.Join(dir, ".jj", "repo", d))
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range ents {
			s.WriteString(d + "/" + e.Name() + "\n")
		}
	}
	s.WriteString(run(t, mirror, "git", "for-each-ref"))
	return s.String()
}

// A refused offer must leave the source as it was, even where any jj
// command would merge divergent operations into a new one.
func TestCarriesWritesNothing(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	checkedOut(t, m, th, a)
	dir := th.hostDir(a)
	base := jjOut(t, dir, "op", "log", "-n1", "--no-graph", "-T", "id")
	jjOut(t, dir, "describe", "-m", "one")
	jjOut(t, dir, "--at-op", base, "describe", "-m", "two")
	before := jjState(t, dir, w.mirror(a))
	if heads, _ := os.ReadDir(filepath.Join(dir, ".jj", "repo", "op_heads", "heads")); len(heads) != 2 {
		t.Fatalf("%d operation heads, want 2 divergent ones", len(heads))
	}
	if _, err := hostRequest(t, m, `{"method": "carries", "thread": "t1"}`); err != nil {
		t.Fatalf("carries: %v", err)
	}
	if after := jjState(t, dir, w.mirror(a)); after != before {
		t.Errorf("carries changed the checkout:\n%s\nwas:\n%s", after, before)
	}
}

// A git that hangs while T3 offers a move holds neither the request nor an
// upgrade's drain past offerReadTimeout: the daemon kills it with every
// process it started, and stops waiting on a pipe that one which left its
// process group still holds.
func TestOfferReadsStopAtTheirDeadline(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	checkedOut(t, m, th, a)
	defer func(d time.Duration) { offerReadTimeout = d }(offerReadTimeout)
	offerReadTimeout = 200 * time.Millisecond
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	group, escaped := filepath.Join(bin, "group"), filepath.Join(bin, "escaped")
	write(t, filepath.Join(bin, "git"), "#!/bin/sh\ncase \"$*\" in *refs/heads)\n"+
		"  echo $$ >> "+shq(group)+"\n"+
		"  sleep 20 & echo $! >> "+shq(group)+"\n"+
		"  "+shq(setsid)+" sleep 20 & echo $! >> "+shq(escaped)+"\n"+
		"  wait;;\nesac\nexec "+shq(git)+" \"$@\"\n")
	if err := os.Chmod(filepath.Join(bin, "git"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Cleanup(func() {
		b, _ := os.ReadFile(escaped)
		for _, pid := range strings.Fields(string(b)) {
			if n, err := strconv.Atoi(pid); err == nil {
				_ = syscall.Kill(n, syscall.SIGKILL)
			}
		}
	})
	for _, body := range []string{
		`{"method": "carries", "thread": "t1"}`,
		`{"method": "clashes", "world": "w", "repos": [{"repo": "` + a + `", "branches": []}]}`,
	} {
		start := time.Now()
		_, err := hostRequest(t, m, body)
		if took := time.Since(start); err == nil || !strings.Contains(err.Error(), "deadline exceeded") || took > 5*time.Second {
			t.Errorf("%s: %v after %s", body, err, took)
		}
	}
	b, _ := os.ReadFile(group)
	if hung := strings.Fields(string(b)); len(hung) != 4 {
		t.Errorf("%d processes of hung reads, want 4", len(hung))
	} else {
		for _, pid := range hung {
			if !exited(pid, 2*time.Second) {
				t.Errorf("%s of a hung git still runs", pid)
			}
		}
	}
}

// exited waits up to d for pid to end. A killed grandchild stays a zombie
// until its new parent reaps it, which counts as ended.
func exited(pid string, d time.Duration) bool {
	for end := time.Now().Add(d); time.Now().Before(end); time.Sleep(100 * time.Millisecond) {
		b, err := os.ReadFile("/proc/" + pid + "/stat")
		if err != nil {
			return true
		}
		// The state follows the command name, which may hold spaces.
		if s := string(b); strings.HasPrefix(s[strings.LastIndexByte(s, ')')+1:], " Z") {
			return true
		}
	}
	return false
}

// A git that ends, in success or failure, while a process it started in its
// group still holds its stdout leaves the read to WaitDelay, which closes the
// pipe. That process goes with the group.
func TestOfferReadsKillWhatGitLeftRunning(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	registerThread(t, m, "t1", 11)
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	for _, end := range []struct{ name, then string }{
		{"succeeds", "exec " + shq(git) + " \"$@\""},
		{"fails", "exit 1"},
	} {
		t.Run(end.name, func(t *testing.T) {
			bin := t.TempDir()
			left := filepath.Join(bin, "left")
			write(t, filepath.Join(bin, "git"), "#!/bin/sh\ncase \"$*\" in *refs/heads) sleep 20 & echo $! >> "+shq(left)+"; "+end.then+";; esac\nexec "+shq(git)+" \"$@\"\n")
			if err := os.Chmod(filepath.Join(bin, "git"), 0o755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			t.Cleanup(func() {
				b, _ := os.ReadFile(left)
				for _, pid := range strings.Fields(string(b)) {
					if n, err := strconv.Atoi(pid); err == nil {
						_ = syscall.Kill(n, syscall.SIGKILL)
					}
				}
			})
			start := time.Now()
			_, err := hostRequest(t, m, `{"method": "clashes", "world": "w", "repos": [{"repo": "`+a+`", "branches": []}]}`)
			if took := time.Since(start); took > 5*time.Second {
				t.Errorf("clashes: %v after %s", err, took)
			}
			b, _ := os.ReadFile(left)
			pids := strings.Fields(string(b))
			if len(pids) != 1 {
				t.Fatalf("%d processes left running, want 1", len(pids))
			}
			if !exited(pids[0], 2*time.Second) {
				t.Errorf("%s, which git left running, still runs", pids[0])
			}
		})
	}
}

// An offer read's group kill names git's group itself, not its number. A
// git that fails while a helper in a session of its own holds its stdout is
// reaped a WaitDelay before the kill, and meanwhile another process can take
// its number. The test hands the number to one, in a PID namespace of its own
// where it may set ns_last_pid.
func TestOfferReadsSpareAReusedProcessGroup(t *testing.T) {
	if os.Getenv("WORLDFS_TEST_PIDNS") == "" {
		ns := []string{"--user", "--map-root-user", "--pid", "--fork", "--mount-proc"}
		if err := exec.Command("unshare", append(ns, "true")...).Run(); err != nil {
			t.Skipf("no unprivileged PID namespace here: %v", err)
		}
		inner := exec.Command("unshare", append(ns, os.Args[0], "-test.run=^TestOfferReadsSpareAReusedProcessGroup$", "-test.v")...)
		inner.Env = append(os.Environ(), "WORLDFS_TEST_PIDNS=1")
		out, err := inner.CombinedOutput()
		if err != nil || !strings.Contains(string(out), "--- PASS") {
			t.Fatalf("in a PID namespace: %v\n%s", err, out)
		}
		return
	}
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	setsid, err := exec.LookPath("setsid")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	gitPid := filepath.Join(bin, "git.pid")
	write(t, filepath.Join(bin, "git"), "#!/bin/sh\ncase \"$*\" in *refs/heads)\n"+
		"  echo $$ > "+shq(gitPid+".tmp")+"; mv "+shq(gitPid+".tmp")+" "+shq(gitPid)+"\n"+
		"  "+shq(setsid)+" sleep 20 & exit 1;;\nesac\nexec "+shq(git)+" \"$@\"\n")
	if err := os.Chmod(filepath.Join(bin, "git"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))

	// Once git is reaped, a new session takes its number.
	took := make(chan *exec.Cmd, 1)
	go func() {
		var pid int
		for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(2 * time.Millisecond) {
			b, _ := os.ReadFile(gitPid)
			if pid, _ = strconv.Atoi(strings.TrimSpace(string(b))); pid > 0 {
				if _, err := os.Stat("/proc/" + strconv.Itoa(pid)); os.IsNotExist(err) {
					break
				}
			}
		}
		for range 50 {
			if err := os.WriteFile("/proc/sys/kernel/ns_last_pid", []byte(strconv.Itoa(pid-1)), 0); err != nil {
				break
			}
			v := exec.Command("sleep", "30")
			v.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
			if v.Start() != nil {
				break
			}
			if v.Process.Pid == pid {
				took <- v
				return
			}
			_ = v.Process.Kill()
			_ = v.Wait()
		}
		took <- nil
	}()
	_, _ = hostRequest(t, m, `{"method": "clashes", "world": "w", "repos": [{"repo": "`+a+`", "branches": []}]}`)
	var v *exec.Cmd
	select {
	case v = <-took:
	default:
		t.Fatal("no process took git's number before the read ended")
	}
	if v == nil {
		t.Fatal("no process took git's number")
	}
	defer func() { _ = v.Process.Kill(); _ = v.Wait() }()
	if exited(strconv.Itoa(v.Process.Pid), 300*time.Millisecond) {
		t.Errorf("the read killed %d, an unrelated session that took git's number", v.Process.Pid)
	}
}

// git keeps no branch beside one whose name is a directory of it, so an
// import of topic fails where topic/x exists, and of feat/y where feat
// does. The offer names those too.
func TestClashesNameBranchesGitCantKeepBeside(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	version := m.repo("w", a).latest
	run(t, w.mirror(a), "git", "update-ref", "refs/heads/topic/x", version)
	run(t, w.mirror(a), "git", "update-ref", "refs/heads/feat", version)
	repos := asJSON(t, []carried{{Repo: a, Branches: []capsuleBranch{{Name: "feat/y", Commit: version}, {Name: "topic", Commit: version}}}})
	clashes, err := hostRequest(t, m, `{"method": "clashes", "world": "w", "repos": `+repos+`}`)
	if err != nil {
		t.Fatalf("clashes: %v", err)
	}
	if got, want := asJSON(t, clashes["clashes"]), asJSON(t, []map[string]string{
		{"repo": a, "branch": "feat/y", "thread": version, "hereBranch": "feat", "here": version},
		{"repo": a, "branch": "topic", "thread": version, "hereBranch": "topic/x", "here": version},
	}); got != want {
		t.Errorf("clashes: %s, want %s", got, want)
	}
}

// A clash one mirror confirms refuses the offer even when another mirror
// can't be read: T3 takes an error for no answer, and the move would go
// ahead until import refuses it.
func TestClashesKeepWhatOneMirrorConfirms(t *testing.T) {
	a, b := "example.com/x/a", "example.com/x/b"
	w := newTestWorld(t, a, b)
	m, _ := newTestMachine(t, w, defaultPolicy)
	version := m.repo("w", a).latest
	run(t, w.mirror(a), "git", "update-ref", "refs/heads/feat/x", version)
	thread := run(t, w.mirror(a), "git", "commit-tree", "-p", version, "-m", "thread's", version+"^{tree}")
	git, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	write(t, filepath.Join(bin, "git"), "#!/bin/sh\ncase \"$(pwd)\" in */x/b.git) exit 1;; esac\nexec "+shq(git)+" \"$@\"\n")
	if err := os.Chmod(filepath.Join(bin, "git"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	repos := asJSON(t, []carried{
		{Repo: a, Branches: []capsuleBranch{{Name: "feat/x", Commit: thread}}},
		{Repo: b, Branches: []capsuleBranch{}},
	})
	clashes, err := hostRequest(t, m, `{"method": "clashes", "world": "w", "repos": `+repos+`}`)
	if err != nil {
		t.Fatalf("clashes: %v", err)
	}
	if got, want := asJSON(t, clashes["clashes"]), asJSON(t, []map[string]string{
		{"repo": a, "branch": "feat/x", "thread": thread, "hereBranch": "feat/x", "here": version},
	}); got != want {
		t.Errorf("clashes: %s, want %s", got, want)
	}
}

// A user's core.fsmonitor hook would run under a view's diff-index, though
// it reads only the index: one that hangs held carries past its deadline,
// and outlived it.
func TestOfferReadsSkipFSMonitor(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	if _, err := m.ensureAdmin(th, m.repo("w", a)); err != nil {
		t.Fatal(err)
	}
	defer func(d time.Duration) { offerReadTimeout = d }(offerReadTimeout)
	offerReadTimeout = 2 * time.Second
	hook := filepath.Join(t.TempDir(), "fsmonitor")
	pids := hook + ".pids"
	write(t, hook, "#!/bin/sh\necho $$ >> "+shq(pids)+"\nexec sleep 13\n")
	if err := os.Chmod(hook, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GIT_CONFIG_COUNT", "3")
	t.Setenv("GIT_CONFIG_KEY_2", "core.fsmonitor")
	t.Setenv("GIT_CONFIG_VALUE_2", hook)
	start := time.Now()
	_, err := hostRequest(t, m, `{"method": "carries", "thread": "t1"}`)
	if took := time.Since(start); err != nil || took > offerReadTimeout+time.Second {
		t.Errorf("carries: %v after %s", err, took)
	}
	b, _ := os.ReadFile(pids)
	for _, pid := range strings.Fields(string(b)) {
		if !exited(pid, 2*time.Second) {
			t.Errorf("the fsmonitor hook %s still runs", pid)
		}
	}
}

// A reference-transaction hook may leave a process running that holds
// git's stderr. Import waits for it: git has already made the branch, and
// an import that gave up then would leave the branch without its undo.
func TestImportWaitsForWhatAHookLeftRunning(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	checkedOut(t, m1, th, a)
	dir := th.hostDir(a)
	write(t, filepath.Join(dir, "x.txt"), "work\n")
	jjOut(t, dir, "describe", "-m", "work")
	jjOut(t, dir, "bookmark", "create", "feat/x", "-r", "@")
	tip := run(t, w.mirror(a), "git", "rev-parse", "refs/heads/feat/x")
	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}

	w2 := w.twin(t)
	m2, _ := newTestMachine(t, w2, defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	hooks := t.TempDir()
	write(t, filepath.Join(hooks, "reference-transaction"),
		"#!/bin/sh\nif [ \"$1\" = committed ] && grep -q ' refs/heads/'; then sleep 2 & fi\n")
	if err := os.Chmod(filepath.Join(hooks, "reference-transaction"), 0o755); err != nil {
		t.Fatal(err)
	}
	run(t, w2.mirror(a), "git", "config", "core.hooksPath", hooks)
	if _, err := m2.importCapsule(th2, capsule); err != nil {
		t.Fatalf("import: %v", err)
	}
	if got := run(t, w2.mirror(a), "git", "rev-parse", "refs/heads/feat/x"); got != tip {
		t.Errorf("feat/x is at %s, want %s", got, tip)
	}
}

// An interrupt to the daemon's process group, as a terminal sends one,
// reaches the git it runs. A git left in a group of its own would finish
// an import's branch after the daemon has gone: the hook holds the
// transaction until the test releases it, after the interrupt.
func TestInterruptReachesTheDaemonsGit(t *testing.T) {
	if repo := os.Getenv("WORLDFS_TEST_UPDATE_REF"); repo != "" {
		_, err := runGit(repo, nil, "update-ref", "refs/heads/topic", os.Getenv("WORLDFS_TEST_COMMIT"), "")
		fmt.Fprintln(os.Stderr, "update-ref:", err)
		os.Exit(0)
	}
	repo := filepath.Join(t.TempDir(), "r.git")
	run(t, "", "git", "init", "-q", "--bare", repo)
	commit := run(t, repo, "git", "commit-tree", "-m", "x", run(t, repo, "git", "hash-object", "-w", "-t", "tree", "/dev/null"))
	hooks := t.TempDir()
	held, release := filepath.Join(hooks, "held"), filepath.Join(hooks, "release")
	write(t, filepath.Join(hooks, "reference-transaction"), "#!/bin/sh\nif [ \"$1\" = prepared ]; then\n"+
		"  echo $$ $PPID > "+shq(held+".tmp")+"; mv "+shq(held+".tmp")+" "+shq(held)+"\n"+
		"  while [ ! -e "+shq(release)+" ]; do sleep 0.05; done\nfi\n")
	if err := os.Chmod(filepath.Join(hooks, "reference-transaction"), 0o755); err != nil {
		t.Fatal(err)
	}
	run(t, repo, "git", "config", "core.hooksPath", hooks)

	daemon := exec.Command(os.Args[0], "-test.run=^TestInterruptReachesTheDaemonsGit$")
	daemon.Env = append(os.Environ(), "WORLDFS_TEST_UPDATE_REF="+repo, "WORLDFS_TEST_COMMIT="+commit)
	daemon.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := daemon.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	t.Cleanup(func() {
		write(t, release, "")
		if !waited {
			_ = syscall.Kill(-daemon.Process.Pid, syscall.SIGKILL)
			_ = daemon.Wait()
		}
	})
	var pids []string
	for end := time.Now().Add(10 * time.Second); len(pids) == 0 && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		b, _ := os.ReadFile(held)
		pids = strings.Fields(string(b))
	}
	if len(pids) == 0 {
		t.Fatal("the hook never held the transaction")
	}
	if err := syscall.Kill(-daemon.Process.Pid, syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	_ = daemon.Wait()
	waited = true
	write(t, release, "")
	for _, pid := range pids {
		if !exited(pid, 5*time.Second) {
			t.Errorf("%s of the interrupted git still runs", pid)
		}
	}
	if out, err := gitCmd(repo, nil, "rev-parse", "--verify", "-q", "refs/heads/topic").Output(); err == nil {
		t.Errorf("the interrupted git made topic at %s", out)
	}
}

// A repo that fails to import takes back what it made; those before it stay.
func TestImportFailureCleansUp(t *testing.T) {
	a, b := "example.com/x/a", "example.com/x/b"
	w := newTestWorld(t, a, b)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	for _, n := range []string{a, b} {
		checkedOut(t, m1, th, n)
		dir := th.hostDir(n)
		write(t, filepath.Join(dir, "work.txt"), "work\n")
		run(t, dir, "jj", "describe", "-m", "work")
		run(t, dir, "jj", "bookmark", "create", "feat/"+filepath.Base(n), "-r", "@")
	}
	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(capsule, "1.tar"), "not a tar")

	w2 := w.twin(t)
	m2, _ := newTestMachine(t, w2, defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	_, err := m2.importCapsule(th2, capsule)
	if code(err) != "failed" || !strings.Contains(err.Error(), "importing example.com/x/b failed: unpacking 1.tar") ||
		!strings.HasSuffix(err.Error(), "(imported before it: example.com/x/a)") {
		t.Fatalf("import with a broken tar: %v", err)
	}
	waitSettled(m2, th2, a)
	if th2.Repos[a] == nil || th2.Repos[b] != nil {
		t.Fatalf("repos after the failure: a %v, b %v", th2.Repos[a] != nil, th2.Repos[b] != nil)
	}
	mb := w2.mirror(b)
	if wts, _ := os.ReadDir(filepath.Join(mb, "worktrees")); len(wts) != 0 {
		t.Error("b's worktree stayed")
	}
	if got := run(t, mb, "git", "for-each-ref", "refs/worldfs-capsule/", "refs/heads/"); got != "" {
		t.Errorf("b's refs stayed: %s", got)
	}
	if ents, _ := os.ReadDir(th2.hostDir(b)); len(ents) != 0 {
		t.Errorf("b's directory keeps %d entries", len(ents))
	}
}

// The target's mirror may be behind: it lacks the version the thread
// checked out, which the bundle names as a prerequisite.
func TestImportFetchesWhatTheMirrorLacks(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	w2 := w.twin(t)
	v2 := w.commit(t, a, "README.md", "v2\n")
	w.writeCatalog(t)
	m1, _ := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m1, "t1", 11)
	checkedOut(t, m1, th, a)
	dir := th.hostDir(a)
	write(t, filepath.Join(dir, "work.txt"), "work\n")
	run(t, dir, "jj", "describe", "-m", "work")
	if err := m1.hold(th, true); err != nil {
		t.Fatal(err)
	}
	capsule := t.TempDir()
	if _, err := m1.export(th, capsule); err != nil {
		t.Fatal(err)
	}
	if _, err := gitCmd(w2.mirror(a), nil, "cat-file", "-e", v2).Output(); err == nil {
		t.Fatal("the target already has v2")
	}

	m2, _ := newTestMachine(t, w2, defaultPolicy)
	th2 := registerThread(t, m2, "t1", 21)
	if _, err := m2.importCapsule(th2, capsule); err != nil {
		t.Fatalf("import: %v", err)
	}
	waitSettled(m2, th2, a)
	dir2 := th2.hostDir(a)
	if th2.Repos[a].Version != v2 || run(t, dir2, "git", "rev-parse", "HEAD") != v2 {
		t.Errorf("not at v2: version %s", short(th2.Repos[a].Version))
	}
	for f, want := range map[string]string{"README.md": "v2\n", "work.txt": "work\n"} {
		if b, err := os.ReadFile(filepath.Join(dir2, f)); err != nil || string(b) != want {
			t.Errorf("%s: %q %v", f, b, err)
		}
	}
	if got := jjOut(t, dir2, "log", "-r", "@", "--no-graph", "-T", "description"); got != "work" {
		t.Errorf("@ is %q", got)
	}
}

func TestTeardownMoved(t *testing.T) {
	a := "example.com/x/a"
	w := newTestWorld(t, a)
	m, ns := newTestMachine(t, w, defaultPolicy)
	th := registerThread(t, m, "t1", 11)
	clean := registerThread(t, m, "t2", 12)
	checkedOut(t, m, th, a)
	checkedOut(t, m, clean, a)
	write(t, filepath.Join(th.hostDir(a), "dirty.txt"), "x")
	mirror := w.mirror(a)
	version := m.repo("w", a).latest
	for _, ref := range []string{"refs/worldfs-capsule/t1/0", "refs/worldfs-capsule/t10/0", "refs/worldfs-capsule/t2/0"} {
		run(t, mirror, "git", "update-ref", ref, version)
	}

	ns.alive = true
	if err := m.teardown(th, true); code(err) != "live" {
		t.Fatalf("moved teardown of a live thread: %v", err)
	}
	ns.alive = false
	if err := m.teardown(th, false); code(err) != "work" {
		t.Fatalf("teardown with work: %v", err)
	}
	if err := m.teardown(th, true); err != nil {
		t.Fatalf("moved teardown: %v", err)
	}
	if err := m.teardown(clean, false); err != nil {
		t.Fatalf("teardown: %v", err)
	}
	if got := run(t, mirror, "git", "for-each-ref", "--format=%(refname)", "refs/worldfs-capsule/"); got != "refs/worldfs-capsule/t10/0" {
		t.Errorf("capsule refs after both teardowns: %q", got)
	}
	if wts, _ := os.ReadDir(filepath.Join(mirror, "worktrees")); len(wts) != 0 {
		t.Errorf("%d worktrees left", len(wts))
	}
}

// TestIntegrationCapsule moves a thread's checkout from one daemon to
// another, each over its own machine cache made from the same forge as on
// two hosts, and runs the thread on the target. It needs what
// TestIntegration needs.
func TestIntegrationCapsule(t *testing.T) {
	if os.Getenv("WORLDFS_INTEGRATION") == "" {
		t.Skip("needs FUSE and user namespaces; set WORLDFS_INTEGRATION=1")
	}
	tmp := t.TempDir()
	bin := filepath.Join(tmp, "bin", "worldfs")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if b, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, b)
	}
	a, b := "example.com/x/a", "example.com/x/b"
	w := newTestWorld(t, a, b)
	w.commit(t, a, ".gitignore", capsuleIgnores)
	w.writeCatalog(t)
	daemon := func(host, cache string) *integ {
		if err := os.MkdirAll(filepath.Join(tmp, host), 0o755); err != nil {
			t.Fatal(err)
		}
		it := &integ{t: t, bin: bin, cache: cache, state: filepath.Join(tmp, host, "state"), sock: filepath.Join(tmp, host, "run", "ctl.sock")}
		it.start()
		return it
	}
	src := daemon("src", w.cache)
	defer src.stop()
	root := filepath.Join(tmp, "src", "t1")
	src.register("t1", src.holder(), root)
	src.ctl(map[string]any{"method": "checkout", "thread": "t1", "repo": a})
	work := makeWork(t, filepath.Join(root, a))

	src.step("Held, the thread's repos stay as they are, and export writes the capsule")
	src.ctl(map[string]any{"method": "hold", "thread": "t1", "held": true})
	expect(t, compact(src.ctl(map[string]any{"method": "status", "thread": "t1"})), `"held":true`)
	expect(t, src.ctlFail(map[string]any{"method": "checkout", "thread": "t1", "repo": b}), `"code":"held"`)
	capsule := filepath.Join(tmp, "capsule")
	t.Logf("export: %s", compact(src.ctl(map[string]any{"method": "export", "thread": "t1", "dir": capsule})["repos"]))

	src.step("The target's cache comes from the forge after upstream moved on, and another thread there holds the admin name")
	w.commit(t, a, "src/main.go", "package main // upstream moved on\n")
	w2 := w.twin(t)
	dst := daemon("dst", w2.cache)
	defer dst.stop()
	dst.register("other", dst.holder(), filepath.Join(tmp, "dst", "other"))
	dst.ctl(map[string]any{"method": "checkout", "thread": "other", "repo": a})
	root2 := filepath.Join(tmp, "dst", "t1")
	t1 := dst.register("t1", dst.holder(), root2)
	t.Logf("import: %s", compact(dst.ctl(map[string]any{"method": "import", "thread": "t1", "dir": capsule})["repos"]))
	gitdir, _ := os.ReadFile(filepath.Join(root2, a, ".git"))
	expect(t, string(gitdir), "/worktrees/a1\n")

	dst.step("A launch in the thread lands in the checkout with its work, not in a view")
	out := t1.launch(`cd /world/example.com/x/a && stat -f -c %T . && cat README.md .env && jj --color=never log -r feat/x --no-graph -T change_id && echo && stat -f -c %T /world/example.com/x/b`)
	expect(t, out, "three, uncommitted\nSECRET=1\n", work.changeA)
	if strings.Count(out, "fuse") != 1 {
		t.Fatalf("a is a view, or b is not:\n%s", out)
	}
	checkWork(t, filepath.Join(root2, a), work)
	expect(t, compact(dst.ctl(map[string]any{"method": "status", "thread": "t1"})), `"lostOnTeardown":true`)

	src.step("The source lets go of the thread only as moved")
	expect(t, src.ctlFail(map[string]any{"method": "teardown", "thread": "t1"}), `"code":"work"`)
	src.ctl(map[string]any{"method": "teardown", "thread": "t1", "moved": true})
	locks, _ := filepath.Glob(filepath.Join(w.mirror(a), "worktrees", "*", "locked"))
	for _, l := range locks {
		if reason, _ := os.ReadFile(l); strings.Contains(string(reason), "thread t1") {
			t.Errorf("the source keeps t1's worktree %s", filepath.Dir(l))
		}
	}
}
