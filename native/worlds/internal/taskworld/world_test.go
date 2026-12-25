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
			".gitignore":         "node_modules/\n",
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
	packRes, err := taskworld.Pack(worldDir, capsuleDir, taskworld.PackOptions{})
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
	if _, err := taskworld.Pack(worldDir, filepath.Join(worldDir, "sub-out"), taskworld.PackOptions{}); err == nil {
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
	if _, err := taskworld.Pack(linkDir, capDir, taskworld.PackOptions{}); err != nil {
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

func TestAddCleanWithTagsCRLFAndPackLooseGuards(t *testing.T) {
	cacheRoot := t.TempDir()
	work, mirror, _ := testutil.CreateDemoMirror(t, cacheRoot, "schnau", "git.schnau.dev/schnau/app", map[string]string{
		".gitattributes": "*.bat text eol=crlf\n",
		".gitignore":     "node_modules/\n",
		"gradlew.bat":    "@echo off\necho hi\n",
	})
	// Add a tag-only commit off an orphan/detached branch so the mirror holds a tag outside any branch.
	testutil.Git(t, work, "checkout", "--orphan", "tag-only")
	if err := os.WriteFile(filepath.Join(work, "release.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, work, "add", "release.txt")
	testutil.Git(t, work, "commit", "-q", "-m", "tag only release")
	testutil.Git(t, work, "tag", "v1.0.0")
	testutil.Git(t, work, "push", "-q", mirror, "v1.0.0")
	testutil.Git(t, work, "checkout", "-q", "main")
	testutil.Git(t, work, "branch", "-D", "tag-only")
	tip := strings.TrimSpace(testutil.Git(t, work, "rev-parse", "HEAD"))
	testutil.WriteCatalog(t, cacheRoot, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/app",
		Branch: "main",
		Commit: tip,
		Mirror: mirror,
	}})

	worldsRoot := t.TempDir()
	worldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "clean-check",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("Create: %v", err)
	}
	store := catalog.NewStore(cacheRoot)
	if err := store.Refresh(); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	defer store.Close()

	re, err := taskworld.Add(worldDir, store, "app", "")
	if err != nil {
		t.Fatalf("Add: %v", err)
	}
	repoDir := filepath.Join(worldDir, re.Dir)

	// Promisor config must be set and zero local heads should be created by Add.
	if got := strings.TrimSpace(testutil.Git(t, repoDir, "config", "--get", "remote.origin.promisor")); got != "true" {
		t.Fatalf("remote.origin.promisor = %q, want true", got)
	}
	if got := strings.TrimSpace(testutil.Git(t, repoDir, "config", "--get", "remote.origin.partialclonefilter")); got != "blob:none" {
		t.Fatalf("remote.origin.partialclonefilter = %q, want blob:none", got)
	}
	if heads := strings.TrimSpace(testutil.Git(t, repoDir, "for-each-ref", "refs/heads")); heads != "" {
		t.Fatalf("expected 0 local heads after Add, got %q", heads)
	}

	// Old release tags came with the clone too, some reaching commits no branch has. jj links none of
	// these to origin, as in every fleet-management world.
	for _, tag := range []string{"v0.1.0", "v0.2.0"} {
		commit := strings.TrimSpace(testutil.Git(t, work, "commit-tree", "HEAD^{tree}", "-m", tag))
		if tag == "v0.1.0" {
			testutil.Git(t, work, "tag", tag, commit)
		} else {
			testutil.Git(t, work, "tag", "-a", "-m", tag, tag, commit)
		}
		testutil.Git(t, work, "push", "-q", mirror, tag)
		oid := strings.TrimSpace(testutil.Git(t, mirror, "rev-parse", "refs/tags/"+tag))
		testutil.Git(t, repoDir, "update-ref", "refs/tags/"+tag, oid)
	}

	// Untouched checkout with tag-only mirror commits and eol=crlf must be clean in both git and jj.
	st, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("Status: %v", err)
	}
	if st.LostOnTeardown || len(st.Repos) != 1 || st.Repos[0].Dirty != 0 || st.Repos[0].UnpushedGit != 0 || st.Repos[0].UnpushedJJ != 0 {
		t.Fatalf("expected clean untouched status, got %+v", st)
	}

	// Loose files at top level must flag LostOnTeardown and block Remove(false).
	loosePath := filepath.Join(worldDir, "analysis.md")
	if err := os.WriteFile(loosePath, []byte("keep me\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	stLoose, err := taskworld.Status(worldDir)
	if err != nil {
		t.Fatalf("Status loose: %v", err)
	}
	if !stLoose.LostOnTeardown || len(stLoose.LooseFiles) != 1 || stLoose.LooseFiles[0] != "analysis.md" {
		t.Fatalf("expected loose analysis.md to set LostOnTeardown, got %+v", stLoose)
	}
	if err := taskworld.Remove(worldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with loose file = %v, want ErrUnpushedWork", err)
	}
	_ = os.Remove(loosePath)

	// Pack must respect worker-local .gitignore overrides (while primary still ignores target/),
	// preserve world-local settings.json, skip git-ignored node_modules/, and strip regular-file
	// credentials in .env/{claude,codex}.
	primaryIgnoredTarget := filepath.Join(repoDir, "src", "target", "primary-ignored.ts")
	if err := os.MkdirAll(filepath.Dir(primaryIgnoredTarget), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(primaryIgnoredTarget, []byte("export const ignored = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Primary ignores target/ and node_modules/, while worker overrides .gitignore to unignore target/.
	if err := os.WriteFile(filepath.Join(repoDir, ".gitignore"), []byte("node_modules/\ntarget/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	wtDir, err := taskworld.WorktreeAdd(worldDir, "w-ignore", "app", "@")
	if err != nil {
		t.Fatalf("WorktreeAdd: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtDir, ".gitignore"), []byte("node_modules/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	wtTarget := filepath.Join(wtDir, "target", "worker.ts")
	if err := os.MkdirAll(filepath.Dir(wtTarget), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(wtTarget, []byte("worker target\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	ignoredMod := filepath.Join(repoDir, "node_modules", "pkg", "index.js")
	if err := os.MkdirAll(filepath.Dir(ignoredMod), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(ignoredMod, []byte("ignored\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	claudeCred := filepath.Join(worldDir, ".env", "claude", ".credentials.json")
	claudeSettings := filepath.Join(worldDir, ".env", "claude", "settings.json")
	codexAuth := filepath.Join(worldDir, ".env", "codex", "auth.json")
	_ = os.Remove(claudeCred)
	_ = os.Remove(claudeSettings)
	_ = os.Remove(codexAuth)
	if err := os.WriteFile(claudeCred, []byte(`{"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(claudeSettings, []byte(`{"worldLocal":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(codexAuth, []byte(`{"token":"secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	capDir := t.TempDir()
	if _, err := taskworld.Pack(worldDir, capDir, taskworld.PackOptions{}); err != nil {
		t.Fatalf("Pack: %v", err)
	}
	unpackedDir := filepath.Join(t.TempDir(), "unpacked")
	if _, err := taskworld.Unpack(capDir, unpackedDir, cacheRoot); err != nil {
		t.Fatalf("Unpack: %v", err)
	}
	if _, err := os.Stat(filepath.Join(unpackedDir, "app", "src", "target", "primary-ignored.ts")); !os.IsNotExist(err) {
		t.Fatalf("expected primary git-ignored src/target/primary-ignored.ts to be excluded, stat err = %v", err)
	}
	if _, err := os.Stat(filepath.Join(unpackedDir, ".worktrees", "w-ignore", "app", "target", "worker.ts")); err != nil {
		t.Fatalf("expected worker-unignored target/worker.ts in unpacked capsule: %v", err)
	}
	if _, err := os.Stat(filepath.Join(unpackedDir, "app", "node_modules", "pkg", "index.js")); !os.IsNotExist(err) {
		t.Fatalf("expected git-ignored node_modules to be excluded, stat err = %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(unpackedDir, ".env", "claude", "settings.json")); err != nil || string(b) != `{"worldLocal":true}` {
		t.Fatalf("expected world-local regular settings.json preserved, got %q, %v", string(b), err)
	}
	for _, secretRel := range []string{filepath.Join(".env", "claude", ".credentials.json"), filepath.Join(".env", "codex", "auth.json")} {
		fi, err := os.Lstat(filepath.Join(unpackedDir, secretRel))
		if err == nil && fi.Mode().IsRegular() {
			t.Fatalf("regular credential file %s must never be packed into capsule", secretRel)
		}
	}

	// Removing root .gitignore preserves brand-new unsnapshotted src/target/new.ts during Pack.
	_ = os.Remove(filepath.Join(repoDir, ".gitignore"))
	newTarget := filepath.Join(repoDir, "src", "target", "new.ts")
	if err := os.WriteFile(newTarget, []byte("export const x = 1;\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	capNoIgnore := t.TempDir()
	if _, err := taskworld.Pack(worldDir, capNoIgnore, taskworld.PackOptions{}); err != nil {
		t.Fatalf("Pack without root .gitignore: %v", err)
	}
	unpackedNoIgnore := filepath.Join(t.TempDir(), "unpacked-no-ignore")
	if _, err := taskworld.Unpack(capNoIgnore, unpackedNoIgnore, cacheRoot); err != nil {
		t.Fatalf("Unpack without root .gitignore: %v", err)
	}
	if _, err := os.Stat(filepath.Join(unpackedNoIgnore, "app", "src", "target", "new.ts")); err != nil {
		t.Fatalf("expected src/target/new.ts preserved when root .gitignore absent: %v", err)
	}
	if err := taskworld.Remove(worldDir, true); err != nil {
		t.Fatalf("Remove(true) worldDir: %v", err)
	}

	// Fresh clean world to isolate local tag teardown guards (starting from exact 0/0/0).
	tagWorldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "tag-guard-world",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("Create tagWorldDir: %v", err)
	}
	tagRe, err := taskworld.Add(tagWorldDir, store, "app", "")
	if err != nil {
		t.Fatalf("Add tagWorldDir: %v", err)
	}
	tagRepoDir := filepath.Join(tagWorldDir, tagRe.Dir)
	stClean, err := taskworld.Status(tagWorldDir)
	if err != nil {
		t.Fatalf("Status clean tagWorldDir: %v", err)
	}
	if stClean.LostOnTeardown || len(stClean.Repos) != 1 || stClean.Repos[0].Dirty != 0 || stClean.Repos[0].UnpushedGit != 0 || stClean.Repos[0].UnpushedJJ != 0 {
		t.Fatalf("expected clean tagWorldDir before tagging, got %+v", stClean)
	}

	// 1) Local annotated tag on an already-pushed commit must block teardown in both git and jj.
	testutil.Git(t, tagRepoDir, "tag", "-a", "local-release", "-m", "local release notes", tip)
	stPushedTag, err := taskworld.Status(tagWorldDir)
	if err != nil {
		t.Fatalf("Status local tag on pushed commit: %v", err)
	}
	if !stPushedTag.LostOnTeardown || len(stPushedTag.Repos) != 1 || stPushedTag.Repos[0].UnpushedGit != 1 || stPushedTag.Repos[0].UnpushedJJ != 1 {
		t.Fatalf("expected local annotated tag on pushed commit to report 1/1 unpushed, got %+v", stPushedTag)
	}
	if err := taskworld.Remove(tagWorldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with local tag on pushed commit = %v, want ErrUnpushedWork", err)
	}
	testutil.Git(t, tagRepoDir, "tag", "-d", "local-release")
	stAfterDel, err := taskworld.Status(tagWorldDir)
	if err != nil {
		t.Fatalf("Status after deleting local tag: %v", err)
	}
	if stAfterDel.LostOnTeardown || stAfterDel.Repos[0].UnpushedGit != 0 || stAfterDel.Repos[0].UnpushedJJ != 0 {
		t.Fatalf("expected clean status after deleting local tag, got %+v", stAfterDel)
	}

	// 2) Local tag on a non-HEAD unpushed commit must be counted by both commit reachability and tag identity (2/2).
	run(t, tagRepoDir, "jj", "--no-pager", "--config", "signing.behavior=drop", "new", tip)
	if err := os.WriteFile(filepath.Join(tagRepoDir, "tagged.txt"), []byte("local tag work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, tagRepoDir, "jj", "--no-pager", "--config", "signing.behavior=drop", "commit", "-m", "tagged commit")
	taggedCommit := run(t, tagRepoDir, "jj", "--no-pager", "log", "--no-graph", "-r", "@-", "-T", "commit_id")
	run(t, tagRepoDir, "jj", "--no-pager", "--config", "signing.behavior=drop", "new", tip)
	testutil.Git(t, tagRepoDir, "tag", "local-v1", taggedCommit)
	stTagged, err := taskworld.Status(tagWorldDir)
	if err != nil {
		t.Fatalf("Status local tag on unpushed commit: %v", err)
	}
	if !stTagged.LostOnTeardown || len(stTagged.Repos) != 1 || stTagged.Repos[0].UnpushedGit != 2 || stTagged.Repos[0].UnpushedJJ != 2 {
		t.Fatalf("expected unpushed commit + local tag to report 2/2 unpushed, got %+v", stTagged)
	}
	if err := taskworld.Remove(tagWorldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with local tag on unpushed commit = %v, want ErrUnpushedWork", err)
	}
	if err := taskworld.Remove(tagWorldDir, true); err != nil {
		t.Fatalf("Remove(true) tagWorldDir: %v", err)
	}

	// 3) Synced remote annotated tag + same-named local branch stays clean, while replacing the
	// remote annotated tag locally on the same commit with a new message blocks teardown.
	annMirror := filepath.Join(t.TempDir(), "annotated-mirror.git")
	testutil.Git(t, "", "init", "--bare", "-b", "main", annMirror)
	testutil.Git(t, annMirror, "remote", "add", "origin", annMirror)
	annWork := filepath.Join(t.TempDir(), "annotated-work")
	testutil.Git(t, "", "clone", annMirror, annWork)
	testutil.Git(t, annWork, "config", "user.name", "Test")
	testutil.Git(t, annWork, "config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(annWork, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	testutil.Git(t, annWork, "add", "README.md")
	testutil.Git(t, annWork, "commit", "-q", "-m", "initial")
	testutil.Git(t, annWork, "tag", "-a", "release", "-m", "upstream release note")
	testutil.Git(t, annWork, "push", "-q", "origin", "main", "--tags")
	annTip := strings.TrimSpace(testutil.Git(t, annWork, "rev-parse", "HEAD"))

	annCacheRoot := t.TempDir()
	testutil.WriteCatalog(t, annCacheRoot, "schnau", []catalog.RepoEntry{{
		Name:   "git.schnau.dev/schnau/annotated",
		Branch: "main",
		Commit: annTip,
		Mirror: annMirror,
	}})
	annStore := catalog.NewStore(annCacheRoot)
	if err := annStore.Refresh(); err != nil {
		t.Fatalf("annStore.Refresh: %v", err)
	}
	defer annStore.Close()

	annWorldDir, _, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: worldsRoot,
		Slug:       "annotated-tag-world",
		Area:       "schnau",
	})
	if err != nil {
		t.Fatalf("Create annWorldDir: %v", err)
	}
	annRe, err := taskworld.Add(annWorldDir, annStore, "annotated", "")
	if err != nil {
		t.Fatalf("Add annWorldDir: %v", err)
	}
	annRepoDir := filepath.Join(annWorldDir, annRe.Dir)

	// Fetch remote annotated tag and create an identically named local branch on the pushed commit.
	run(t, annRepoDir, "jj", "--no-pager", "git", "fetch")
	testutil.Git(t, annRepoDir, "branch", "release", annTip)
	stSyncedAnn, err := taskworld.Status(annWorldDir)
	if err != nil {
		t.Fatalf("Status synced annotated tag + ambiguous branch: %v", err)
	}
	if stSyncedAnn.LostOnTeardown || len(stSyncedAnn.Repos) != 1 || stSyncedAnn.Repos[0].UnpushedGit != 0 || stSyncedAnn.Repos[0].UnpushedJJ != 0 {
		t.Fatalf("expected synced remote annotated tag with same-named branch to stay clean, got %+v", stSyncedAnn)
	}

	// Replace the remote annotated tag locally on the exact same commit with a different message.
	testutil.Git(t, annRepoDir, "tag", "-f", "-a", "release", "-m", "local modified release note", annTip)
	stReplacedAnn, err := taskworld.Status(annWorldDir)
	if err != nil {
		t.Fatalf("Status replaced annotated tag: %v", err)
	}
	if !stReplacedAnn.LostOnTeardown || len(stReplacedAnn.Repos) != 1 || stReplacedAnn.Repos[0].UnpushedGit != 1 {
		t.Fatalf("expected locally re-annotated tag on same commit to report UnpushedGit=1, got %+v", stReplacedAnn)
	}
	if err := taskworld.Remove(annWorldDir, false); !errors.Is(err, taskworld.ErrUnpushedWork) {
		t.Fatalf("Remove(false) with replaced annotated tag = %v, want ErrUnpushedWork", err)
	}
	if err := taskworld.Remove(annWorldDir, true); err != nil {
		t.Fatalf("Remove(true) annWorldDir: %v", err)
	}
}
