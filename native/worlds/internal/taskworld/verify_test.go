package taskworld_test

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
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
	if _, err := taskworld.WorktreeAdd(worldDir, "w1", "app", "@"); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(worldDir, ".worktrees", "w1", re.Dir, "worker.txt"), "worker\n")
	write(t, filepath.Join(repoDir, "a.txt"), "uncommitted\n")
	write(t, filepath.Join(repoDir, "staged.txt"), "staged\n")
	run(t, repoDir, "git", "add", "staged.txt")
	write(t, filepath.Join(repoDir, "untracked.txt"), "untracked\n")
	write(t, filepath.Join(repoDir, ".env"), "SECRET=1\n")
	write(t, filepath.Join(repoDir, "node_modules", "left-pad", "index.js"), "module\n")
	write(t, filepath.Join(worldDir, "agent-notes", "plan.md"), "plan\n")
	run(t, filepath.Join(worldDir, "agent-notes"), "git", "init", "-q")
	return worldDir, repoDir, cacheRoot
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

func TestVerifiedCapsuleBringsAllWorkBack(t *testing.T) {
	worldDir, repoDir, cacheRoot := workedWorld(t)
	capsule := filepath.Join(t.TempDir(), "capsule")
	if _, err := taskworld.Pack(worldDir, capsule); err != nil {
		t.Fatal(err)
	}
	res, err := taskworld.Verify(worldDir, capsule, cacheRoot)
	if err != nil {
		t.Fatal(err)
	}
	if res.LeftOut["node_modules"] != 1 {
		t.Fatalf("left out = %v, want node_modules named", res.LeftOut)
	}
	state := func() string {
		return strings.Join([]string{
			run(t, repoDir, "git", "for-each-ref"),
			run(t, repoDir, "git", "log", "--all", "--format=%H %s"),
			run(t, repoDir, "git", "diff", "--cached", "--name-only"),
			run(t, repoDir, "git", "status", "--porcelain", "--ignored=no"),
			run(t, repoDir, "jj", "--ignore-working-copy", "log", "--no-graph", "-r", "all()", "-T", `commit_id ++ " " ++ bookmarks ++ "\n"`),
		}, "\n--\n")
	}
	before := state()
	if err := taskworld.Remove(worldDir, true); err != nil {
		t.Fatal(err)
	}
	if _, err := taskworld.Unpack(capsule, worldDir, cacheRoot); err != nil {
		t.Fatal(err)
	}
	if after := state(); after != before {
		t.Fatalf("restored state differs\nbefore:\n%s\nafter:\n%s", before, after)
	}
	run(t, repoDir, "git", "fsck", "--connectivity-only")
	for path, want := range map[string]string{
		filepath.Join(repoDir, "a.txt"):                                                   "uncommitted\n",
		filepath.Join(repoDir, "untracked.txt"):                                           "untracked\n",
		filepath.Join(repoDir, ".env"):                                                    "SECRET=1\n",
		filepath.Join(worldDir, "agent-notes", "plan.md"):                                 "plan\n",
		filepath.Join(worldDir, ".worktrees", "w1", filepath.Base(repoDir), "worker.txt"): "worker\n",
	} {
		if got, err := os.ReadFile(path); err != nil || string(got) != want {
			t.Fatalf("%s = %q, %v; want %q", path, got, err, want)
		}
	}
}

func TestVerifyRefusesACapsuleThatCannotReplaceItsWorld(t *testing.T) {
	worldDir, repoDir, cacheRoot := workedWorld(t)
	good := filepath.Join(t.TempDir(), "good")
	if _, err := taskworld.Pack(worldDir, good); err != nil {
		t.Fatal(err)
	}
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
		_, err := taskworld.Verify(worldDir, dir, cacheRoot)
		if !errors.Is(err, taskworld.ErrCapsuleDiffers) || !strings.Contains(err.Error(), reason) {
			t.Fatalf("%s: %v, want a refusal that names %q", name, err, reason)
		}
	}
	flipped := append([]byte(nil), archive...)
	flipped[len(flipped)/2] ^= 0xff
	refuses("a flipped byte", flipped, "world.tar.gz")
	refuses("a cut end", archive[:len(archive)-4], "world.tar.gz")

	// Each write after packing would be lost with the world.
	changes := []struct {
		name, path, content, reason string
	}{
		{"an edited file", filepath.Join(repoDir, "a.txt"), "later\n", "a.txt has changed"},
		{"a new file", filepath.Join(repoDir, "new.txt"), "later\n", "new.txt is missing"},
		{"a moved ref", filepath.Join(repoDir, ".git", "refs", "heads", "late"), run(t, repoDir, "git", "rev-parse", "HEAD") + "\n", "refs/heads/late is missing"},
		{"a secret beside packages", filepath.Join(repoDir, "node_modules", "left-pad", ".env"), "KEY=1\n", "node_modules/left-pad/.env"},
		{"notes in a build folder", filepath.Join(repoDir, "target", "findings.txt"), "mine\n", "target/findings.txt"},
		{"a checkout in a cache", filepath.Join(repoDir, "node_modules", "fork", ".git", "HEAD"), "ref\n", "node_modules/fork/.git"},
	}
	for _, change := range changes {
		before, readErr := os.ReadFile(change.path)
		write(t, change.path, change.content)
		refuses(change.name, archive, change.reason)
		if readErr == nil {
			write(t, change.path, string(before))
		} else if err := os.RemoveAll(change.path); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.RemoveAll(filepath.Join(repoDir, "node_modules", "fork")); err != nil {
		t.Fatal(err)
	}
	if _, err := taskworld.Verify(worldDir, good, cacheRoot); err != nil {
		t.Fatalf("the undamaged capsule must still pass: %v", err)
	}
}
