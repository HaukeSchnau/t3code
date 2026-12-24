//go:build linux

package taskworld_test

import (
	"cmp"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"worlds/internal/catalog"
	"worlds/internal/taskworld"
)

// A world with every kind of work a removal could lose: a pushed base, an unpushed commit, a stash,
// a staged, an uncommitted, an untracked and an ignored file, notes and a worker checkout.
func workedWorld(t *testing.T) (worldDir, repoDir, cacheRoot string) {
	t.Helper()
	const name = "git.schnau.dev/schnau/app"
	cacheRoot = makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{
		name: {"a.txt": "base\n", ".gitignore": ".env\nnode_modules/\ntarget/\n"},
	})
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{WorldsRoot: t.TempDir(), Slug: "worked", Area: "schnau"})
	if err != nil {
		t.Fatal(err)
	}
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	re, err := taskworld.Add(worldDir, store, "app", "")
	if err != nil {
		t.Fatal(err)
	}
	repoDir = filepath.Join(worldDir, re.Dir)
	write(t, filepath.Join(repoDir, "a.txt"), "stashed\n")
	run(t, repoDir, "git", "stash")
	write(t, filepath.Join(repoDir, "committed.txt"), "committed\n")
	run(t, repoDir, "jj", "commit", "-m", "unpushed work")
	run(t, repoDir, "jj", "bookmark", "create", "topic", "-r", "@-")
	if _, err := taskworld.WorktreeAdd(worldDir, "w1", "app", "@-"); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(worldDir, ".worktrees", "w1", re.Dir, "worker.txt"), "worker\n")
	write(t, filepath.Join(repoDir, "a.txt"), "uncommitted\n")
	write(t, filepath.Join(repoDir, "staged.txt"), "staged\n")
	run(t, repoDir, "git", "add", "staged.txt")
	write(t, filepath.Join(repoDir, "untracked.txt"), "untracked\n")
	write(t, filepath.Join(repoDir, ".env"), "SECRET=1\n")
	write(t, filepath.Join(repoDir, "node_modules", "left-pad", "package.json"), "{}\n")
	write(t, filepath.Join(repoDir, "node_modules", "left-pad", "index.js"), "module\n")
	write(t, filepath.Join(repoDir, "node_modules", ".modules.yaml"), "pnpm\n")
	cache := filepath.Join(worldDir, ".env", "cache")
	write(t, filepath.Join(cache, "pnpm", "v12", "metadata", "registry", "left-pad.jsonl"), `{"etag":"1"}`+"\n")
	write(t, filepath.Join(cache, "go-build", "0a", "0a"+strings.Repeat("b", 62)+"-d"), "compiled\n")
	// What a person or tool put where only a cache, a lock or a login is expected.
	write(t, filepath.Join(cache, "pnpm", "v11", "metadata", "registry", "notes.jsonl"), "in pnpm\n")
	write(t, filepath.Join(repoDir, "node_modules", ".cache", "notes.md"), "in a cache\n")
	run(t, worldDir, "git", "init", "-q", filepath.Join(cache, "uv", "git-v0", "checkouts", "fork"))
	write(t, filepath.Join(cache, "uv", "git-v0", "checkouts", "fork", "patch.py"), "patched\n")
	write(t, filepath.Join(worldDir, ".world.lock"), "why it is locked\n")
	login := filepath.Join(worldDir, ".env", "claude", ".credentials.json")
	if err := os.RemoveAll(login); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(login, "mine.txt"), "a folder\n")
	// Folders a cache's name gives away, but not what a person put in them.
	write(t, filepath.Join(repoDir, "target", "notes", "plan.md"), "in target\n")
	write(t, filepath.Join(repoDir, "target", ".notes"), "hidden\n")
	write(t, filepath.Join(repoDir, ".direnv", "secrets.sh"), "export KEY=1\n")
	write(t, filepath.Join(repoDir, "sub", "node_modules", "fork", ".env"), "KEY=1\n")
	write(t, filepath.Join(worldDir, ".env", "cache", "mine", "draft.txt"), "draft\n")
	write(t, filepath.Join(repoDir, "..draft"), "two dots\n")
	// Only the repository's own node_modules is known to come back.
	nested := filepath.Join(repoDir, "target", "clone")
	write(t, filepath.Join(nested, "node_modules", "fixture", "package.json"), "{}\n")
	write(t, filepath.Join(nested, "node_modules", "fixture", "index.js"), "tracked there\n")
	run(t, repoDir, "git", "init", "-q", nested)
	run(t, repoDir, "git", "init", "-q", filepath.Join(repoDir, "own", "node_modules"))
	write(t, filepath.Join(repoDir, "own", "node_modules", "fixture", "package.json"), "own\n")
	if err := syscall.Mkfifo(filepath.Join(repoDir, "own", "node_modules", "pipe"), 0o600); err != nil {
		t.Fatal(err)
	}
	worker := filepath.Join(worldDir, ".worktrees", "w1", re.Dir)
	write(t, filepath.Join(worker, "node_modules", ".modules.yaml"), "tracked\n")
	run(t, worker, "jj", "file", "track", "--include-ignored", "node_modules/.modules.yaml")
	run(t, worker, "jj", "status")
	write(t, filepath.Join(worldDir, "scratch", "node_modules", "fixture", "package.json"), "mine\n")
	write(t, filepath.Join(repoDir, "node_modules", "linked", "package.json"), "{}\n")
	if err := os.Symlink("/etc/hosts", filepath.Join(repoDir, "node_modules", "linked", "mine")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(repoDir, "..draft"), 0o666); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(worldDir, "agent-notes", "plan.md"), "plan\n")
	run(t, filepath.Join(worldDir, "agent-notes"), "git", "init", "-q")
	return worldDir, repoDir, cacheRoot
}

func nestedPackage(repoDir string) string {
	return filepath.Join(repoDir, "target", "clone", "node_modules", "fixture")
}

func cleanWorld(t *testing.T) (worldDir, repoDir string) {
	t.Helper()
	const name = "git.schnau.dev/schnau/app"
	cacheRoot := makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{name: {"a.txt": "base\n"}})
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{WorldsRoot: t.TempDir(), Slug: "clean", Area: "schnau"})
	if err != nil {
		t.Fatal(err)
	}
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	re, err := taskworld.Add(worldDir, store, "app", "")
	if err != nil {
		t.Fatal(err)
	}
	return worldDir, filepath.Join(worldDir, re.Dir)
}

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

// shelve packs a world as the sweep does and moves it aside for the check.
func shelve(t *testing.T, worldDir string) (aside, capsule string) {
	t.Helper()
	capsule = filepath.Join(t.TempDir(), "capsule")
	if _, err := taskworld.Pack(worldDir, capsule, taskworld.PackOptions{Shelf: true, ReserveBytes: 1}); err != nil {
		t.Fatal(err)
	}
	aside = filepath.Join(filepath.Dir(worldDir), ".aside")
	if err := os.Rename(worldDir, aside); err != nil {
		t.Fatal(err)
	}
	return aside, capsule
}

func TestVerifiedCapsuleBringsAllWorkBack(t *testing.T) {
	worldDir, repoDir, cacheRoot := workedWorld(t)
	state := func() string {
		return strings.Join([]string{
			run(t, repoDir, "git", "for-each-ref"),
			run(t, repoDir, "git", "log", "--all", "--format=%H %s"),
			run(t, repoDir, "git", "diff", "--cached", "--name-only"),
			run(t, repoDir, "git", "status", "--porcelain"),
			run(t, repoDir, "jj", "--ignore-working-copy", "log", "--no-graph", "-r", "all()", "-T", `commit_id ++ " " ++ bookmarks ++ "\n"`),
		}, "\n--\n")
	}
	manifest := filepath.Join(worldDir, "world.toml")
	text, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	edited := "# why this world exists\n" + string(text)
	if err := cmp.Or(os.WriteFile(manifest, []byte(edited), 0o600), os.Chmod(manifest, 0o600), os.Chmod(worldDir, 0o700)); err != nil {
		t.Fatal(err)
	}
	// The first status makes jj record the files; reading the state refreshes git's index.
	if _, err := taskworld.Status(worldDir); err != nil {
		t.Fatal(err)
	}
	before := state()
	st, err := taskworld.AsOfStatus(worldDir)
	if err != nil || st.Repos[0].Error != "" {
		t.Fatal(st, err)
	}
	aside, capsule := shelve(t, worldDir)
	res, err := taskworld.Verify(aside, worldDir, capsule, cacheRoot, st.AsOf)
	if err != nil {
		t.Fatal(err)
	}
	// Of node_modules a package, the installer's record and a pipe. Links to logins depend on the host.
	for name, want := range map[string]int{"node_modules": 3, "metadata": 1, "go-build": 1, "uv": 0, ".world.lock": 0, ".credentials.json": 0} {
		if res.LeftOut[name] != want {
			t.Fatalf("left out %d of %s, want %d: %v", res.LeftOut[name], name, want, res.LeftOut)
		}
	}
	if err := os.RemoveAll(aside); err != nil {
		t.Fatal(err)
	}
	// Its worlds folder may be named through a link.
	linked := filepath.Join(t.TempDir(), "worlds")
	if err := os.Symlink(filepath.Dir(worldDir), linked); err != nil {
		t.Fatal(err)
	}
	if _, err := taskworld.Unpack(capsule, filepath.Join(linked, filepath.Base(worldDir)), cacheRoot); err != nil {
		t.Fatal(err)
	}
	if after := state(); after != before {
		t.Fatalf("restored state differs\nbefore:\n%s\nafter:\n%s", before, after)
	}
	run(t, repoDir, "git", "fsck", "--connectivity-only")
	for path, want := range map[string]string{
		filepath.Join(repoDir, "a.txt"):                                                                      "uncommitted\n",
		filepath.Join(repoDir, "untracked.txt"):                                                              "untracked\n",
		filepath.Join(repoDir, ".env"):                                                                       "SECRET=1\n",
		filepath.Join(repoDir, "target", "notes", "plan.md"):                                                 "in target\n",
		filepath.Join(repoDir, "target", ".notes"):                                                           "hidden\n",
		filepath.Join(repoDir, ".direnv", "secrets.sh"):                                                      "export KEY=1\n",
		filepath.Join(repoDir, "sub", "node_modules", "fork", ".env"):                                        "KEY=1\n",
		filepath.Join(nestedPackage(repoDir), "index.js"):                                                    "tracked there\n",
		filepath.Join(worldDir, "scratch", "node_modules", "fixture", "package.json"):                        "mine\n",
		filepath.Join(repoDir, "own", "node_modules", "fixture", "package.json"):                             "own\n",
		filepath.Join(worldDir, ".worktrees", "w1", filepath.Base(repoDir), "node_modules", ".modules.yaml"): "tracked\n",
		filepath.Join(repoDir, "..draft"):                                                                    "two dots\n",
		filepath.Join(worldDir, ".env", "cache", "mine", "draft.txt"):                                        "draft\n",
		filepath.Join(worldDir, ".env", "cache", "pnpm", "v11", "metadata", "registry", "notes.jsonl"):       "in pnpm\n",
		filepath.Join(worldDir, ".env", "cache", "uv", "git-v0", "checkouts", "fork", "patch.py"):            "patched\n",
		filepath.Join(worldDir, ".world.lock"):                                                               "why it is locked\n",
		filepath.Join(worldDir, ".env", "claude", ".credentials.json", "mine.txt"):                           "a folder\n",
		filepath.Join(repoDir, "node_modules", ".cache", "notes.md"):                                         "in a cache\n",
		manifest: edited,
		filepath.Join(worldDir, "agent-notes", "plan.md"):                                 "plan\n",
		filepath.Join(worldDir, ".worktrees", "w1", filepath.Base(repoDir), "worker.txt"): "worker\n",
	} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Fatalf("%s = %q, %v; want %q", path, got, err, want)
		}
	}
	if target, err := os.Readlink(filepath.Join(repoDir, "node_modules", "linked", "mine")); target != "/etc/hosts" {
		t.Fatalf("a link someone made = %q, %v", target, err)
	}
	for path, want := range map[string]os.FileMode{filepath.Join(repoDir, "..draft"): 0o666, manifest: 0o600, worldDir: 0o700} {
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != want {
			t.Fatalf("mode of %s = %v, %v; want %v whatever the umask", path, info.Mode(), err, want)
		}
	}
}

func TestVerifyRefusesACapsuleThatCannotReplaceItsWorld(t *testing.T) {
	worldDir, _, cacheRoot := workedWorld(t)
	aside, good := shelve(t, worldDir)
	repo := filepath.Join(aside, "app")
	archive, err := os.ReadFile(filepath.Join(good, "world.tar.gz"))
	if err != nil {
		t.Fatal(err)
	}
	meta, err := os.ReadFile(filepath.Join(good, "capsule.json"))
	if err != nil {
		t.Fatal(err)
	}
	refuses := func(name string, archive []byte, reason string) {
		t.Helper()
		dir := filepath.Join(t.TempDir(), "capsule")
		write(t, filepath.Join(dir, "capsule.json"), string(meta))
		write(t, filepath.Join(dir, "world.tar.gz"), string(archive))
		_, err := taskworld.Verify(aside, worldDir, dir, cacheRoot, 0)
		if !errors.Is(err, taskworld.ErrCapsuleDiffers) || !strings.Contains(err.Error(), reason) {
			t.Fatalf("%s: %v, want a refusal that names %q", name, err, reason)
		}
	}
	flipped := append([]byte(nil), archive...)
	flipped[len(flipped)/2] ^= 0xff
	refuses("a flipped byte", flipped, "world.tar.gz")
	refuses("a cut end", archive[:len(archive)-4], "world.tar.gz")

	// A capsule may not decide by itself what it leaves out.
	honest := meta
	for _, path := range []string{"scratch/node_modules/fixture", "app/target/clone/node_modules/fixture", "app/own/node_modules/fixture", ".worktrees/w1/app/node_modules/.modules.yaml"} {
		meta = []byte(strings.Replace(string(honest), `"leftOut": [`, `"leftOut": ["`+path+`",`, 1))
		refuses("a wrong list", archive, "it leaves out "+path)
	}
	meta = honest

	// Each write after packing would be lost with the world.
	for _, change := range []struct{ name, path, content, reason string }{
		{"an edited file", "a.txt", "later\n", "a.txt has changed"},
		{"a new file", "new.txt", "later\n", "new.txt is missing"},
		{"a new ref", ".git/refs/heads/late", run(t, repo, "git", "rev-parse", "HEAD") + "\n", "refs/heads/late is missing"},
		{"a secret beside packages", "node_modules/left-pad/.env", "KEY=1\n", "node_modules/left-pad, which a person may have written in"},
		{"a file beside packages", "node_modules/todo.txt", "mine\n", "node_modules/todo.txt is missing"},
	} {
		path := filepath.Join(repo, filepath.FromSlash(change.path))
		before, readErr := os.ReadFile(path)
		write(t, path, change.content)
		refuses(change.name, archive, change.reason)
		if readErr == nil {
			write(t, path, string(before))
		} else if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
	}

	changed := filepath.Join(repo, "untracked.txt")
	info, err := os.Stat(changed)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(changed, 0o700); err != nil {
		t.Fatal(err)
	}
	refuses("a new mode", archive, "untracked.txt has changed")
	if err := os.Chmod(changed, info.Mode()); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{changed, aside} {
		err := syscall.Setxattr(path, "user.mine", []byte("note"), 0)
		if errors.Is(err, syscall.ENOTSUP) {
			t.Log("not checked: Nix's build sandbox sets no attributes")
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		refuses("an attribute", archive, "user.mine")
		if err := syscall.Removexattr(path, "user.mine"); err != nil {
			t.Fatal(err)
		}
	}

	text, err := os.ReadFile(changed)
	if err != nil {
		t.Fatal(err)
	}
	if err := cmp.Or(os.Remove(changed), syscall.Mkfifo(changed, 0o600)); err != nil {
		t.Fatal(err)
	}
	refuses("a pipe in a file's place", archive, "untracked.txt")
	if err := cmp.Or(os.Remove(changed), os.WriteFile(changed, text, info.Mode()), os.Chmod(changed, info.Mode())); err != nil {
		t.Fatal(err)
	}

	// A process that can still write could do so after its file was compared.
	open, err := os.OpenFile(filepath.Join(repo, "untracked.txt"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	refuses("an open writer", archive, "untracked.txt: a process has it open for writing")
	mapped, err := syscall.Mmap(int(open.Fd()), 0, 1, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	_ = open.Close()
	refuses("a writable mapping", archive, "untracked.txt: a process has it open for writing")
	if err := syscall.Munmap(mapped); err != nil {
		t.Fatal(err)
	}
	if _, err := taskworld.Verify(aside, worldDir, good, cacheRoot, 0); err != nil {
		t.Fatalf("the undamaged capsule must still pass: %v", err)
	}
}

func TestVerifyRefusesWorkTheStatusDidNotSee(t *testing.T) {
	for name, change := range map[string]func(t *testing.T, worldDir, repoDir string){
		"": func(*testing.T, string, string) {},
		"something appeared in the world's folder": func(t *testing.T, worldDir, _ string) {
			write(t, filepath.Join(worldDir, "loose.txt"), "new\n")
		},
		"app/.git/logs/refs was": func(t *testing.T, _, repoDir string) {
			run(t, repoDir, "git", "notes", "add", "-m", "remember", "HEAD")
		},
		"app/.git was": func(t *testing.T, _, repoDir string) {
			// What was pushed there counted as saved.
			run(t, repoDir, "git", "update-ref", "-d", "refs/remotes/fork/topic")
		},
		"app was written after": func(t *testing.T, _, repoDir string) {
			// The files keep the change time they had elsewhere.
			if err := os.Rename(filepath.Join(filepath.Dir(filepath.Dir(repoDir)), "older"), filepath.Join(repoDir, "moved")); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			worldDir, repoDir, cacheRoot := workedWorld(t)
			write(t, filepath.Join(filepath.Dir(worldDir), "older", "plan.md"), "older\n")
			run(t, repoDir, "git", "update-ref", "refs/remotes/fork/topic", "HEAD")
			st, err := taskworld.AsOfStatus(worldDir)
			if err != nil {
				t.Fatal(err)
			}
			change(t, worldDir, repoDir)
			aside, capsule := shelve(t, worldDir)
			_, err = taskworld.Verify(aside, worldDir, capsule, cacheRoot, st.AsOf)
			if (name == "") != (err == nil) || (err != nil && !strings.Contains(err.Error(), name)) {
				t.Fatalf("Verify = %v, want a refusal that names %q", err, name)
			}
		})
	}
}

func TestPackKeepsTheReserveFree(t *testing.T) {
	worldDir, _, _ := workedWorld(t)
	out := filepath.Join(t.TempDir(), "capsule")
	_, err := taskworld.Pack(worldDir, out, taskworld.PackOptions{Shelf: true, ReserveBytes: 1 << 62})
	if err == nil || !strings.Contains(err.Error(), "short of room") {
		t.Fatalf("Pack = %v, want a refusal for room", err)
	}
}

func TestStatusSeesWorkThatHidesInTheNotes(t *testing.T) {
	worldDir, _ := cleanWorld(t)
	notes := filepath.Join(worldDir, "agent-notes")
	write(t, filepath.Join(notes, "plan.md"), "plan\n")
	origin := filepath.Join(t.TempDir(), "notes.git")
	run(t, notes, "git", "init", "-q")
	run(t, notes, "git", "init", "-q", "--bare", origin)
	run(t, notes, "git", "add", ".")
	run(t, notes, "git", "commit", "-q", "-m", "notes")
	run(t, notes, "git", "remote", "add", "origin", origin)
	run(t, notes, "git", "push", "-q", "origin", "HEAD")
	expect := func(dirty, ahead int) {
		t.Helper()
		st, err := taskworld.Status(worldDir)
		if err != nil || st.NotesError != "" || st.NotesDirty != dirty || st.NotesAhead != ahead {
			t.Fatalf("status = %+v, %v; want %d dirty and %d ahead", st, err, dirty, ahead)
		}
	}
	expect(0, 0)
	run(t, notes, "git", "config", "status.showUntrackedFiles", "no")
	write(t, filepath.Join(notes, "draft.md"), "draft\n")
	expect(1, 0)
	run(t, notes, "git", "notes", "add", "-m", "remember", "HEAD")
	expect(1, 2)
}

func TestStatusSeesWorkThatHidesFromIt(t *testing.T) {
	for _, tc := range []struct {
		name    string
		changes int
		dirty   bool
		work    func(t *testing.T, worldDir, repoDir string)
	}{
		{"a tag only pushed to a repository inside the world", 2, false, func(t *testing.T, worldDir, repoDir string) {
			draft := filepath.Join(worldDir, ".env", "tmp", "draft.git")
			run(t, worldDir, "git", "init", "-q", "--bare", draft)
			commit := run(t, repoDir, "git", "commit-tree", "HEAD^{tree}", "-m", "draft")
			run(t, repoDir, "git", "tag", "draft", commit)
			run(t, repoDir, "git", "remote", "add", "draft", draft)
			run(t, repoDir, "git", "push", "-q", "draft", "draft")
		}},
		{"a branch only pushed to a repository inside the world", 1, false, func(t *testing.T, worldDir, repoDir string) {
			draft := filepath.Join(worldDir, ".env", "tmp", "draft.git")
			run(t, worldDir, "git", "init", "-q", "--bare", draft)
			write(t, filepath.Join(repoDir, "draft.txt"), "draft\n")
			run(t, repoDir, "jj", "commit", "-m", "draft")
			run(t, repoDir, "jj", "bookmark", "create", "draft", "-r", "@-")
			run(t, repoDir, "git", "remote", "add", "draft", draft)
			run(t, repoDir, "git", "push", "-q", "draft", "draft")
		}},
		{"a merge jj just started", 1, false, func(t *testing.T, _, repoDir string) {
			run(t, repoDir, "jj", "new", "-m", "one side")
			run(t, repoDir, "jj", "new", "@", "main@origin")
		}},
		{"T3's record of a turn", 0, false, func(t *testing.T, _, repoDir string) {
			commit := run(t, repoDir, "git", "commit-tree", "HEAD^{tree}", "-m", "turn")
			run(t, repoDir, "git", "update-ref", "refs/t3/orchestration-v2/checkpoints/a/ordinal/0", commit)
		}},
		{"a stash beside empty commits", 2, false, func(t *testing.T, _, repoDir string) {
			write(t, filepath.Join(repoDir, "a.txt"), "stashed\n")
			run(t, repoDir, "git", "stash")
			for range 3 {
				run(t, repoDir, "jj", "new", "-m", "wip: nothing yet")
			}
		}},
		{"a note", 2, false, func(t *testing.T, _, repoDir string) {
			run(t, repoDir, "git", "notes", "add", "-m", "remember", "HEAD")
		}},
		{"an untracked file git was told not to show", 0, true, func(t *testing.T, _, repoDir string) {
			run(t, repoDir, "git", "config", "status.showUntrackedFiles", "no")
			run(t, repoDir, "jj", "config", "set", "--repo", "snapshot.auto-track", "none()")
			write(t, filepath.Join(repoDir, "untracked.txt"), "mine\n")
		}},
		{"only commits without changes", 0, false, func(t *testing.T, _, repoDir string) {
			run(t, repoDir, "jj", "new", "-m", "wip: nothing yet")
			run(t, repoDir, "jj", "new")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			worldDir, repoDir := cleanWorld(t)
			tc.work(t, worldDir, repoDir)
			st, err := taskworld.Status(worldDir)
			if err != nil {
				t.Fatal(err)
			}
			repo := st.Repos[0]
			if repo.Error != "" || repo.UnpushedChanges != tc.changes || (repo.Dirty > 0) != tc.dirty {
				t.Fatalf("status = %+v, want %d unpushed changes, dirty %v", repo, tc.changes, tc.dirty)
			}
		})
	}
}
