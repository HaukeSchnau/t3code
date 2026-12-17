package taskworld_test

import (
	"archive/tar"
	"compress/gzip"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"worlds/internal/catalog"
	"worlds/internal/taskworld"
	"worlds/internal/testutil"
)

func run(t *testing.T, dir string, name string, args ...string) string {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.com",
		"GIT_TERMINAL_PROMPT=0",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s in %s: %v\n%s", name, strings.Join(args, " "), dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

func makeReadOnlyCatalog(t *testing.T, area string, repos map[string]map[string]string) string {
	t.Helper()
	cacheRoot := t.TempDir()
	var entries []catalog.RepoEntry
	var mirrorPaths []string

	for name, files := range repos {
		_, mirror, tip := testutil.CreateDemoMirror(t, cacheRoot, area, name, files)
		testutil.Git(t, mirror, "update-ref", "refs/remotes/origin/main", tip)
		mirrorPaths = append(mirrorPaths, mirror)
		entries = append(entries, catalog.RepoEntry{
			Name:   name,
			Branch: "main",
			Commit: tip,
			Mirror: mirror,
		})
	}
	testutil.WriteCatalog(t, cacheRoot, area, entries)

	// Enforce strictly read-only mirrors (chmod a-w recursively) to prove Task Worlds never write to mirrors.
	chmodAll := func(dir string, writable bool) {
		_ = filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			mode := info.Mode().Perm()
			if writable {
				mode |= 0o200
			} else {
				mode &^= 0o222
			}
			_ = os.Chmod(p, mode)
			return nil
		})
	}
	for _, m := range mirrorPaths {
		chmodAll(m, false)
	}
	t.Cleanup(func() {
		for _, m := range mirrorPaths {
			chmodAll(m, true)
		}
	})
	return cacheRoot
}

func TestTaskWorldLifecycleAgainstReadOnlyMirror(t *testing.T) {
	cacheRoot := makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{
		"git.schnau.dev/schnau/t3code": {
			"README.md":          "# t3code\n",
			"target/tracked.txt": "keep tracked file inside target dir\n",
		},
		"git.schnau.dev/schnau/fleet": {
			"README.md": "# fleet\n",
		},
	})
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh catalog: %v", err)
	}
	defer store.Close()

	worldsRoot := filepath.Join(t.TempDir(), "worlds")
	worldDir, m, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "t3-auth",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if m.Slug != "t3-auth" || m.Area != "schnau" {
		t.Fatalf("unexpected manifest: %+v", m)
	}

	// Add by short unique suffix against chmod a-w mirror.
	added, err := taskworld.Add(worldDir, store, "t3code", "")
	if err != nil {
		t.Fatalf("add t3code: %v", err)
	}
	if added.Dir != "t3code" {
		t.Fatalf("dir = %q, want t3code", added.Dir)
	}
	repoDir := filepath.Join(worldDir, "t3code")
	alt, err := os.ReadFile(filepath.Join(repoDir, ".git", "objects", "info", "alternates"))
	if err != nil || !strings.Contains(string(alt), "t3code.git/objects") {
		t.Fatalf("alternates = %q, err=%v", string(alt), err)
	}

	// Parent makes a live edit in @, then spawns a parallel worker via jj workspace add.
	if err := os.WriteFile(filepath.Join(repoDir, "parent.txt"), []byte("parent edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, repoDir, "jj", "--config", "signing.behavior=drop", "describe", "-m", "parent wip")

	wtDir, err := taskworld.WorktreeAdd(worldDir, "worker-1", "t3code", "@")
	if err != nil {
		t.Fatalf("worktree add: %v", err)
	}
	// Worker sees parent's uncommitted/unpushed change immediately!
	if b, err := os.ReadFile(filepath.Join(wtDir, "parent.txt")); err != nil || string(b) != "parent edit\n" {
		t.Fatalf("worker did not inherit parent edit: %q, %v", string(b), err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, "worker.txt"), []byte("worker edit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, wtDir, "jj", "--config", "signing.behavior=drop", "describe", "-m", "worker change")

	// Status must detect unpushed work + active worktree and block unsafe rm.
	st, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if !st.LostOnTeardown || len(st.Repos) != 1 || len(st.Repos[0].Worktrees) != 1 || st.Repos[0].Worktrees[0] != "worker-1" {
		t.Fatalf("unexpected status: %+v", st)
	}
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("expected ErrUnpushedWork, got %v", err)
	}

	// Pack into Slim Capsule: excludes untracked node_modules, preserves tracked target/tracked.txt!
	if err := os.MkdirAll(filepath.Join(repoDir, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "node_modules", "pkg", "index.js"), []byte("big"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worldDir, ".env", "claude", "session.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	capsuleDir := filepath.Join(t.TempDir(), "capsule")
	packRes, err := taskworld.Pack(worldDir, capsuleDir)
	if err != nil {
		t.Fatalf("pack: %v", err)
	}
	if packRes.RepoCount != 1 || packRes.ArchiveBytes == 0 {
		t.Fatalf("unexpected pack result: %+v", packRes)
	}

	// Unpack at a different root (simulating Linux /home/... -> macOS /Users/...).
	targetDir := filepath.Join(t.TempDir(), "Users", "hauke", "worlds", "t3-auth")
	unpacked, err := taskworld.Unpack(capsuleDir, targetDir, cacheRoot)
	if err != nil {
		t.Fatalf("unpack: %v", err)
	}
	if unpacked.Slug != "t3-auth" || len(unpacked.Repos) != 1 {
		t.Fatalf("unexpected unpacked manifest: %+v", unpacked)
	}
	// Verify node_modules excluded, tracked target/ preserved, provider session preserved, and jj works in BOTH!
	if _, err := os.Stat(filepath.Join(targetDir, "t3code", "node_modules")); !os.IsNotExist(err) {
		t.Fatalf("node_modules should be excluded from Slim Capsule")
	}
	if b, err := os.ReadFile(filepath.Join(targetDir, "t3code", "target", "tracked.txt")); err != nil || string(b) != "keep tracked file inside target dir\n" {
		t.Fatalf("tracked file under target/ lost during pack/unpack: %q, %v", string(b), err)
	}
	if _, err := os.Stat(filepath.Join(targetDir, ".env", "claude", "session.jsonl")); err != nil {
		t.Fatalf("provider session missing after unpack: %v", err)
	}
	unpackedWorker := filepath.Join(targetDir, ".worktrees", "worker-1", "t3code")
	if b, err := os.ReadFile(filepath.Join(unpackedWorker, "worker.txt")); err != nil || string(b) != "worker edit\n" {
		t.Fatalf("worker file missing after unpack: %q, %v", string(b), err)
	}
	run(t, filepath.Join(targetDir, "t3code"), "jj", "st")
	run(t, unpackedWorker, "jj", "st")

	// Force remove succeeds cleanly on a real Task World.
	if err := taskworld.Remove(worldDir, true); err != nil {
		t.Fatalf("force rm: %v", err)
	}
	if _, err := os.Stat(worldDir); !os.IsNotExist(err) {
		t.Fatalf("world dir still exists after force rm")
	}
}

func TestWorkerEditsAndSafetyGuards(t *testing.T) {
	cacheRoot := makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{
		"git.schnau.dev/schnau/t3code": {"README.md": "# t3code\n"},
	})
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh catalog: %v", err)
	}
	defer store.Close()

	worldsRoot := filepath.Join(t.TempDir(), "worlds")
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "guards-test",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, err := taskworld.Add(worldDir, store, "t3code", ""); err != nil {
		t.Fatalf("add: %v", err)
	}
	wtDir, err := taskworld.WorktreeAdd(worldDir, "worker-1", "t3code", "@")
	if err != nil {
		t.Fatalf("worktree add: %v", err)
	}

	// 1. Clean empty worker worktree must NOT block safe Remove (check Status first).
	st, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if st.LostOnTeardown || len(st.Repos) != 1 || st.Repos[0].UnpushedJJ != 0 || st.Repos[0].Dirty != 0 {
		t.Fatalf("expected clean status with empty worker worktree, got %+v", st)
	}

	// 2. Writing a file directly in the worker worktree WITHOUT running jj MUST block Remove(false)!
	if err := os.WriteFile(filepath.Join(wtDir, "uncommitted.txt"), []byte("unsaved\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) after raw worker write = %v, want ErrUnpushedWork", err)
	}

	// 3. WorktreeRemove must reject invalid/traversal worker names.
	if err := taskworld.WorktreeRemove(worldDir, "../escape", "t3code"); err == nil {
		t.Fatalf("expected WorktreeRemove to reject traversal worker name")
	}

	// 4. Remove(nonWorldDir, true) MUST refuse both missing AND empty/invalid world.toml!
	nonWorld := filepath.Join(t.TempDir(), "not-a-world")
	if err := os.MkdirAll(nonWorld, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nonWorld, "keep.txt"), []byte("precious"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := taskworld.Remove(nonWorld, true); err == nil {
		t.Fatalf("expected Remove(nonWorld, true) to fail")
	}
	if err := os.WriteFile(filepath.Join(nonWorld, taskworld.ManifestFile), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := taskworld.Remove(nonWorld, true); err == nil {
		t.Fatalf("expected Remove(empty world.toml, true) to fail")
	}
	if _, err := os.Stat(filepath.Join(nonWorld, "keep.txt")); err != nil {
		t.Fatalf("Remove(nonWorld, true) deleted non-world file!")
	}

	// 5. After removing the dirty worker file, tagging a local unpushed commit must STILL block safe Remove!
	if err := os.Remove(filepath.Join(wtDir, "uncommitted.txt")); err != nil {
		t.Fatal(err)
	}
	repoDir := filepath.Join(worldDir, "t3code")
	if err := os.WriteFile(filepath.Join(repoDir, "tagged.txt"), []byte("local\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, repoDir, "git", "add", "tagged.txt")
	run(t, repoDir, "git", "commit", "-q", "-m", "local tagged commit")
	run(t, repoDir, "git", "tag", "v-local-unpushed")
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with locally tagged unpushed commit = %v, want ErrUnpushedWork", err)
	}
	if err := taskworld.Remove(worldDir, true); err != nil {
		t.Fatalf("force Remove failed: %v", err)
	}
}

func TestPackRejectsOutputInsideWorldAndUnpackBlocksSymlinkSlip(t *testing.T) {
	cacheRoot := makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{
		"git.schnau.dev/schnau/t3code": {"README.md": "hi\n"},
	})
	worldsRoot := filepath.Join(t.TempDir(), "worlds")
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "pack-guard",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, err := taskworld.Pack(worldDir, filepath.Join(worldDir, "sub-out")); err == nil {
		t.Fatalf("expected Pack to reject output dir inside worldDir")
	}

	// Craft a malicious tar.gz containing a symlink pointing outside targetDir followed by a file through it.
	outside := t.TempDir()
	evilDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(evilDir, "capsule.json"), []byte(`{"version":1,"slug":"evil","area":"schnau"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(filepath.Join(evilDir, "world.tar.gz"))
	if err != nil {
		t.Fatal(err)
	}
	gz := gzip.NewWriter(f)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: "escape", Typeflag: tar.TypeSymlink, Linkname: outside, Mode: 0o777}); err != nil {
		t.Fatal(err)
	}
	payload := []byte("pwned")
	if err := tw.WriteHeader(&tar.Header{Name: "escape/pwned.txt", Typeflag: tar.TypeReg, Size: int64(len(payload)), Mode: 0o644}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(payload); err != nil {
		t.Fatal(err)
	}
	_ = tw.Close()
	_ = gz.Close()
	_ = f.Close()

	if _, err := taskworld.Unpack(evilDir, filepath.Join(t.TempDir(), "unpacked"), cacheRoot); err == nil {
		t.Fatalf("expected Unpack to reject symlink tar-slip archive")
	}
	if _, err := os.Stat(filepath.Join(outside, "pwned.txt")); !os.IsNotExist(err) {
		t.Fatalf("symlink tar-slip wrote outside targetDir!")
	}

	// Craft a second archive where .env/claude is a symlink pointing outside targetDir (must fail SetupEnvDirs).
	outsideEnv := t.TempDir()
	evilEnvDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(evilEnvDir, "capsule.json"), []byte(`{"version":1,"slug":"evil-env","area":"schnau"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	f2, err := os.Create(filepath.Join(evilEnvDir, "world.tar.gz"))
	if err != nil {
		t.Fatal(err)
	}
	gz2 := gzip.NewWriter(f2)
	tw2 := tar.NewWriter(gz2)
	manifestText := []byte("version = 1\nslug = \"evil-env\"\narea = \"schnau\"\n")
	if err := tw2.WriteHeader(&tar.Header{Name: "world.toml", Typeflag: tar.TypeReg, Size: int64(len(manifestText)), Mode: 0o644}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw2.Write(manifestText); err != nil {
		t.Fatal(err)
	}
	if err := tw2.WriteHeader(&tar.Header{Name: ".env", Typeflag: tar.TypeDir, Mode: 0o700}); err != nil {
		t.Fatal(err)
	}
	if err := tw2.WriteHeader(&tar.Header{Name: ".env/claude", Typeflag: tar.TypeSymlink, Linkname: outsideEnv, Mode: 0o777}); err != nil {
		t.Fatal(err)
	}
	_ = tw2.Close()
	_ = gz2.Close()
	_ = f2.Close()

	if _, err := taskworld.Unpack(evilEnvDir, filepath.Join(t.TempDir(), "unpacked-env"), cacheRoot); err == nil {
		t.Fatalf("expected Unpack to reject symlinked .env/claude escaping targetDir")
	}
	if ents, err := os.ReadDir(outsideEnv); err != nil || len(ents) != 0 {
		t.Fatalf("SetupEnvDirs wrote into outside dir via symlinked .env/claude: ents=%v, err=%v", ents, err)
	}
}

func TestAddCleanWhenMirrorHeadAheadOfCatalog(t *testing.T) {
	cache := t.TempDir()
	src, mirror, tip1 := testutil.CreateDemoMirror(t, cache, "schnau", "git.schnau.dev/schnau/drift", map[string]string{"f.txt": "v1\n"})
	if err := os.WriteFile(filepath.Join(src, "f.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, src, "add", "f.txt")
	testutil.Git(t, src, "commit", "-q", "-m", "v2")
	// Push newer commit to mirror HEAD while catalog.json still pins tip1.
	testutil.Git(t, src, "push", "--quiet", mirror, "main:refs/heads/main")
	testutil.WriteCatalog(t, cache, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/drift",
		Branch: "main",
		Commit: tip1,
		Mirror: mirror,
	}})

	store := catalog.NewStore(cache)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: filepath.Join(t.TempDir(), "worlds"),
		Slug:       "drift-clean",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, err := taskworld.Add(worldDir, store, "drift", ""); err != nil {
		t.Fatalf("add: %v", err)
	}
	st, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if st.LostOnTeardown || len(st.Repos) != 1 || st.Repos[0].UnpushedGit != 0 || st.Repos[0].UnpushedJJ != 0 {
		t.Fatalf("expected clean status when mirror HEAD > catalog commit, got %+v", st)
	}
	if err := taskworld.Remove(worldDir, false); err != nil {
		t.Fatalf("safe Remove failed on clean drifted checkout: %v", err)
	}
}

func TestOversizedWorkerFileNotesStashAndSymlinkPack(t *testing.T) {
	cacheRoot := makeReadOnlyCatalog(t, "schnau", map[string]map[string]string{
		"git.schnau.dev/schnau/t3code": {"README.md": "hi\n"},
	})
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	defer store.Close()

	// Create a bare remote for agent-notes so we can test stashed notes detection.
	notesSrc := filepath.Join(t.TempDir(), "notes-src")
	if err := os.MkdirAll(notesSrc, 0o755); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, notesSrc, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(notesSrc, "note.md"), []byte("init\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, notesSrc, "add", "note.md")
	testutil.Git(t, notesSrc, "commit", "-q", "-m", "init notes")
	notesBare := filepath.Join(t.TempDir(), "notes.git")
	testutil.Git(t, "", "clone", "--bare", "--quiet", notesSrc, notesBare)

	worldsRoot := filepath.Join(t.TempDir(), "worlds")
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "edge-guards",
		Area:       "schnau",
		NotesRepo:  notesBare,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, err := taskworld.Add(worldDir, store, "t3code", ""); err != nil {
		t.Fatalf("add: %v", err)
	}
	wtDir, err := taskworld.WorktreeAdd(worldDir, "w1", "t3code", "@")
	if err != nil {
		t.Fatalf("worktree add: %v", err)
	}

	// 1. A 2 MiB (>1 MiB jj max-new-file-size) file in a worker MUST block both WorktreeRemove and Remove(false)!
	big := make([]byte, 2<<20)
	if err := os.WriteFile(filepath.Join(wtDir, "big.bin"), big, 0o644); err != nil {
		t.Fatal(err)
	}
	st, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("status: %v", err)
	}
	if !st.LostOnTeardown {
		t.Fatalf("expected oversized worker file to set LostOnTeardown=true, got %+v", st)
	}
	if err := taskworld.WorktreeRemove(worldDir, "w1", "t3code"); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("WorktreeRemove with oversized file = %v, want ErrUnpushedWork", err)
	}
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with oversized worker file = %v, want ErrUnpushedWork", err)
	}
	_ = os.Remove(filepath.Join(wtDir, "big.bin"))

	// 2. Stashed draft in agent-notes MUST set NotesAhead > 0 and block Remove(false)!
	notesDir := filepath.Join(worldDir, "agent-notes")
	if err := os.WriteFile(filepath.Join(notesDir, "note.md"), []byte("unsent draft\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, notesDir, "stash", "push", "-q", "-m", "draft")
	st2, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("status notes stash: %v", err)
	}
	if st2.NotesAhead == 0 || !st2.LostOnTeardown {
		t.Fatalf("expected stashed notes to mark NotesAhead>0 and LostOnTeardown=true, got %+v", st2)
	}
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with stashed notes = %v, want ErrUnpushedWork", err)
	}

	// 3. Packing through a symlink to worldDir MUST resolve symlinks and produce a valid unpackable capsule!
	linkDir := filepath.Join(t.TempDir(), "world-link")
	if err := os.Symlink(worldDir, linkDir); err != nil {
		t.Fatal(err)
	}
	capDir := filepath.Join(t.TempDir(), "cap")
	if _, err := taskworld.Pack(linkDir, capDir); err != nil {
		t.Fatalf("pack via symlink: %v", err)
	}
	unpackedDir := filepath.Join(t.TempDir(), "unpacked-from-link")
	if _, err := taskworld.Unpack(capDir, unpackedDir, cacheRoot); err != nil {
		t.Fatalf("unpack capsule packed via symlink: %v", err)
	}
	if _, err := os.Stat(filepath.Join(unpackedDir, "t3code", "README.md")); err != nil {
		t.Fatalf("unpacked repo missing README.md: %v", err)
	}

	// 4. UnpackWithFinalDir stages into a move-owned dir while rewriting OriginDir to finalDir.
	stageBase := t.TempDir()
	stageDir := filepath.Join(stageBase, ".t3-unpack-move-1")
	finalDir := filepath.Join(stageBase, "moved-world")
	stagedManifest, err := taskworld.UnpackWithFinalDir(capDir, stageDir, finalDir, cacheRoot)
	if err != nil {
		t.Fatalf("UnpackWithFinalDir: %v", err)
	}
	if stagedManifest.OriginDir != finalDir {
		t.Fatalf("staged OriginDir = %q, want %q", stagedManifest.OriginDir, finalDir)
	}
	listedWhileStaged, err := taskworld.List(stageBase)
	if err != nil {
		t.Fatalf("List while staged: %v", err)
	}
	if len(listedWhileStaged) != 0 {
		t.Fatalf("world ls should hide staging dirs, got %+v", listedWhileStaged)
	}
	if err := os.Rename(stageDir, finalDir); err != nil {
		t.Fatalf("rename staged world into finalDir: %v", err)
	}
	listedAfterPublish, err := taskworld.List(stageBase)
	if err != nil || len(listedAfterPublish) != 1 || listedAfterPublish[0].Slug != stagedManifest.Slug {
		t.Fatalf("List after publish = (%+v, %v), want 1 manifest", listedAfterPublish, err)
	}
	if _, err := taskworld.Status(finalDir); err != nil {
		t.Fatalf("Status after atomic staging rename: %v", err)
	}
}
