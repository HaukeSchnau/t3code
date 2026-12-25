package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"worlds/internal/catalog"
	"worlds/internal/taskworld"
)

var revision = "dev"

func main() {
	if err := run(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			os.Exit(0)
		}
		fmt.Fprintf(os.Stderr, "world: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 || args[0] == "-h" || args[0] == "--help" || args[0] == "help" {
		usage()
		return nil
	}
	switch args[0] {
	case "version", "--version":
		fmt.Println(revision)
		return nil
	case "create":
		return cmdCreate(args[1:])
	case "add":
		return cmdAdd(args[1:])
	case "worktree":
		return cmdWorktree(args[1:])
	case "enter":
		return cmdEnter(args[1:])
	case "status":
		return cmdStatus(args[1:])
	case "rm":
		return cmdRemove(args[1:])
	case "ls":
		return cmdList(args[1:])
	case "pack":
		return cmdPack(args[1:])
	case "verify":
		return cmdVerify(args[1:])
	case "unpack":
		return cmdUnpack(args[1:])
	default:
		return fmt.Errorf("unknown subcommand %q (run `world help`)", args[0])
	}
}

func usage() {
	fmt.Print(`world — manage Collaborative Task Worlds (~/worlds/<slug>)

Usage:
  world create <slug> --area <area> [--notes-repo <url>] [--root <dir>] [--json]
  world add <repo...> [--world <slug-or-dir>] [--cache <dir>] [--dir <rel>] [--json]
  world worktree add <worker> <repo> [--world <slug-or-dir>] [--rev <rev>] [--json]
  world worktree rm <worker> <repo> [--world <slug-or-dir>]
  world enter <slug-or-dir> [--pnpm-store <dir>] [-- <command...>]
  world status [<slug-or-dir>] [--as-of] [--json]
  world rm <slug-or-dir> [--force]
  world ls [--root <dir>] [--json]
  world pack <slug-or-dir> --out <dir> [--shelf] [--reserve-bytes <n>] [--background] [--json]
  world verify <slug-or-dir> --capsule <dir> [--source <dir>] [--as-of <ms>] [--cache <dir>] [--background] [--json]
  world unpack --from <dir> --to <world-dir> [--final-dir <world-dir>] [--cache <dir>] [--json]
`)
}

func resolveWorldDir(arg, worldsRoot string) (string, error) {
	if arg == "" {
		if envDir := os.Getenv("WORLD_DIR"); envDir != "" {
			return filepath.Abs(envDir)
		}
		cwd, err := os.Getwd()
		if err != nil {
			return "", err
		}
		for cur := cwd; ; cur = filepath.Dir(cur) {
			if _, err := os.Stat(filepath.Join(cur, taskworld.ManifestFile)); err == nil {
				return cur, nil
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
		}
		return "", fmt.Errorf("no world specified and no %s found in current directory or parents", taskworld.ManifestFile)
	}
	if strings.ContainsRune(arg, os.PathSeparator) || strings.HasPrefix(arg, ".") {
		return filepath.Abs(arg)
	}
	root := worldsRoot
	if root == "" {
		var err error
		root, err = taskworld.DefaultWorldsRoot()
		if err != nil {
			return "", err
		}
	}
	return filepath.Join(root, arg), nil
}

func printJSON(v any) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

// parseInterspersed allows flags before or after positional arguments (unlike Go's default flag.FlagSet).
func parseInterspersed(fs *flag.FlagSet, args []string) error {
	var flags, positional []string
	boolFlags := map[string]bool{}
	fs.VisitAll(func(f *flag.Flag) {
		type boolFlagger interface{ IsBoolFlag() bool }
		if bf, ok := f.Value.(boolFlagger); ok && bf.IsBoolFlag() {
			boolFlags[f.Name] = true
		}
	})
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			positional = append(positional, args[i+1:]...)
			break
		}
		if strings.HasPrefix(a, "-") && a != "-" {
			flags = append(flags, a)
			name := strings.TrimLeft(a, "-")
			if !strings.Contains(name, "=") && !boolFlags[name] && i+1 < len(args) {
				i++
				flags = append(flags, args[i])
			}
			continue
		}
		positional = append(positional, a)
	}
	return fs.Parse(append(flags, append([]string{"--"}, positional...)...))
}

func cmdCreate(args []string) error {
	fs := flag.NewFlagSet("create", flag.ContinueOnError)
	area := fs.String("area", "schnau", "catalog area name")
	notesRepo := fs.String("notes-repo", "", "optional world notes git URL")
	root := fs.String("root", "", "worlds root directory (default ~/worlds)")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("usage: world create <slug> --area <area>")
	}
	dir, m, err := taskworld.Create(taskworld.CreateOptions{
		WorldsRoot: *root,
		Slug:       fs.Arg(0),
		Area:       *area,
		NotesRepo:  *notesRepo,
	})
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(map[string]any{"path": dir, "manifest": m})
	}
	fmt.Println(dir)
	return nil
}

func cmdAdd(args []string) error {
	fs := flag.NewFlagSet("add", flag.ContinueOnError)
	worldArg := fs.String("world", "", "world slug or directory")
	root := fs.String("root", "", "worlds root directory")
	cacheDir := fs.String("cache", catalog.DefaultCacheRoot, "catalog cache root")
	dirOverride := fs.String("dir", "", "optional relative directory name (single repo only)")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() == 0 {
		return fmt.Errorf("usage: world add <repo...> [--world <slug>]")
	}
	if *dirOverride != "" && fs.NArg() > 1 {
		return fmt.Errorf("--dir can only be used when adding a single repository")
	}
	worldDir, err := resolveWorldDir(*worldArg, *root)
	if err != nil {
		return err
	}
	store := catalog.NewStore(*cacheDir)
	if err := store.Refresh(); err != nil {
		return fmt.Errorf("load catalog from %s: %w", *cacheDir, err)
	}
	defer store.Close()

	var added []*taskworld.RepoEntry
	for _, spec := range fs.Args() {
		entry, err := taskworld.Add(worldDir, store, spec, *dirOverride)
		if err != nil {
			return err
		}
		added = append(added, entry)
	}
	if *asJSON {
		return printJSON(map[string]any{"world": worldDir, "repos": added})
	}
	for _, e := range added {
		fmt.Printf("%s -> %s (%s)\n", e.Name, filepath.Join(worldDir, filepath.FromSlash(e.Dir)), e.BaseCommit[:min(12, len(e.BaseCommit))])
	}
	return nil
}

func cmdWorktree(args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("usage: world worktree <add|rm> ...")
	}
	switch args[0] {
	case "add":
		fs := flag.NewFlagSet("worktree add", flag.ContinueOnError)
		worldArg := fs.String("world", "", "world slug or directory")
		root := fs.String("root", "", "worlds root directory")
		rev := fs.String("rev", "@", "jj revision to branch from")
		asJSON := fs.Bool("json", false, "output JSON")
		if err := parseInterspersed(fs, args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 2 {
			return fmt.Errorf("usage: world worktree add <worker> <repo> [--rev @]")
		}
		worldDir, err := resolveWorldDir(*worldArg, *root)
		if err != nil {
			return err
		}
		wtDir, err := taskworld.WorktreeAdd(worldDir, fs.Arg(0), fs.Arg(1), *rev)
		if err != nil {
			return err
		}
		if *asJSON {
			return printJSON(map[string]any{"path": wtDir, "worker": fs.Arg(0), "repo": fs.Arg(1), "rev": *rev})
		}
		fmt.Println(wtDir)
		return nil
	case "rm":
		fs := flag.NewFlagSet("worktree rm", flag.ContinueOnError)
		worldArg := fs.String("world", "", "world slug or directory")
		root := fs.String("root", "", "worlds root directory")
		if err := parseInterspersed(fs, args[1:]); err != nil {
			return err
		}
		if fs.NArg() != 2 {
			return fmt.Errorf("usage: world worktree rm <worker> <repo>")
		}
		worldDir, err := resolveWorldDir(*worldArg, *root)
		if err != nil {
			return err
		}
		return taskworld.WorktreeRemove(worldDir, fs.Arg(0), fs.Arg(1))
	default:
		return fmt.Errorf("unknown worktree subcommand %q (use add or rm)", args[0])
	}
}

func cmdEnter(args []string) error {
	flagArgs := args
	var cmdArgs []string
	if i := slices.Index(args, "--"); i >= 0 {
		flagArgs, cmdArgs = args[:i], args[i+1:]
	}
	fs := flag.NewFlagSet("enter", flag.ContinueOnError)
	root := fs.String("root", "", "worlds root directory")
	pnpmStore := fs.String("pnpm-store", "", "optional shared pnpm store directory")
	if err := parseInterspersed(fs, flagArgs); err != nil {
		return err
	}
	if fs.NArg() > 1 {
		return fmt.Errorf("usage: world enter [<slug-or-dir>] [-- <command...>]")
	}
	worldDir, err := resolveWorldDir(fs.Arg(0), *root)
	if err != nil {
		return err
	}
	m, err := taskworld.LoadManifest(worldDir)
	if err != nil {
		return err
	}
	if err := taskworld.SetupEnvDirs(worldDir); err != nil {
		return err
	}
	if err := os.Chdir(worldDir); err != nil {
		return err
	}
	if len(cmdArgs) == 0 {
		shell := os.Getenv("SHELL")
		if shell == "" {
			shell = "/bin/sh"
		}
		cmdArgs = []string{shell}
	}
	bin, err := exec.LookPath(cmdArgs[0])
	if err != nil {
		return err
	}
	env := mergeEnv(os.Environ(), taskworld.Env(worldDir, m, *pnpmStore))
	return syscall.Exec(bin, cmdArgs, env)
}

func mergeEnv(base, overrides []string) []string {
	idx := map[string]int{}
	out := make([]string, len(base))
	copy(out, base)
	for i, kv := range out {
		if k, _, ok := strings.Cut(kv, "="); ok {
			idx[k] = i
		}
	}
	for _, kv := range overrides {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if pos, exists := idx[k]; exists {
			out[pos] = kv
		} else {
			idx[k] = len(out)
			out = append(out, kv)
		}
	}
	return out
}

func cmdStatus(args []string) error {
	fs := flag.NewFlagSet("status", flag.ContinueOnError)
	asOf := fs.Bool("as-of", false, "also say from when on a later change shows, for verify --as-of")
	root := fs.String("root", "", "worlds root directory")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	worldDir, err := resolveWorldDir(fs.Arg(0), *root)
	if err != nil {
		return err
	}
	read := taskworld.Status
	if *asOf {
		read = taskworld.AsOfStatus
	}
	st, err := read(worldDir)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(st)
	}
	fmt.Printf("world %s (%s) at %s\n", st.Slug, st.Area, st.Path)
	for _, r := range st.Repos {
		wt := ""
		if len(r.Worktrees) > 0 {
			wt = " worktrees=[" + strings.Join(r.Worktrees, ",") + "]"
		}
		errPart := ""
		if r.Error != "" {
			errPart = " error=" + r.Error
		}
		fmt.Printf("  %s (%s): dirty=%d git=%d jj=%d%s%s\n", r.Dir, r.Name, r.Dirty, r.UnpushedGit, r.UnpushedJJ, wt, errPart)
	}
	if st.NotesDirty > 0 || st.NotesAhead > 0 || st.NotesError != "" {
		fmt.Printf("  agent-notes: dirty=%d ahead=%d error=%s\n", st.NotesDirty, st.NotesAhead, st.NotesError)
	}
	if len(st.LooseFiles) > 0 {
		fmt.Printf("  loose files: %s\n", strings.Join(st.LooseFiles, ", "))
	}
	return nil
}

func cmdRemove(args []string) error {
	fs := flag.NewFlagSet("rm", flag.ContinueOnError)
	root := fs.String("root", "", "worlds root directory")
	force := fs.Bool("force", false, "remove even when unpushed or dirty work exists")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return fmt.Errorf("usage: world rm <slug-or-dir> [--force]")
	}
	worldDir, err := resolveWorldDir(fs.Arg(0), *root)
	if err != nil {
		return err
	}
	return taskworld.Remove(worldDir, *force)
}

func cmdList(args []string) error {
	fs := flag.NewFlagSet("ls", flag.ContinueOnError)
	root := fs.String("root", "", "worlds root directory")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	list, err := taskworld.List(*root)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(list)
	}
	for _, m := range list {
		fmt.Printf("%s\t%s\t%d repos\n", m.Slug, m.Area, len(m.Repos))
	}
	return nil
}

func cmdPack(args []string) error {
	fs := flag.NewFlagSet("pack", flag.ContinueOnError)
	root := fs.String("root", "", "worlds root directory")
	outDir := fs.String("out", "", "output directory for Slim Capsule")
	shelf := fs.Bool("shelf", false, "leave out only what a tool can make again, since the world is removed")
	reserve := fs.Uint64("reserve-bytes", 0, "free space that must remain beside the archive")
	background := fs.Bool("background", false, "take only the CPU and disk time nothing else wants")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 || *outDir == "" {
		return fmt.Errorf("usage: world pack <slug-or-dir> --out <dir>")
	}
	worldDir, err := resolveWorldDir(fs.Arg(0), *root)
	if err != nil {
		return err
	}
	if *background {
		if err := taskworld.LowerPriority(); err != nil {
			return err
		}
	}
	res, err := taskworld.Pack(worldDir, *outDir, taskworld.PackOptions{Shelf: *shelf, ReserveBytes: *reserve})
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(res)
	}
	fmt.Printf("packed %s (%d repos, %d bytes) -> %s\n", res.Slug, res.RepoCount, res.ArchiveBytes, *outDir)
	return nil
}

func cmdVerify(args []string) error {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	root := fs.String("root", "", "worlds root directory")
	capsuleDir := fs.String("capsule", "", "Slim Capsule directory to check against the world")
	asOf := fs.Int64("as-of", 0, "refuse what changed since this time in Unix milliseconds, from status --as-of")
	source := fs.String("source", "", "where the world stood when it was packed (default: where it is)")
	background := fs.Bool("background", false, "take only the CPU and disk time nothing else wants")
	cacheDir := fs.String("cache", catalog.DefaultCacheRoot, "host catalog cache root")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if fs.NArg() != 1 || *capsuleDir == "" {
		return fmt.Errorf("usage: world verify <slug-or-dir> --capsule <dir>")
	}
	worldDir, err := resolveWorldDir(fs.Arg(0), *root)
	if err != nil {
		return err
	}
	if *source == "" {
		*source = worldDir
	}
	if *background {
		if err := taskworld.LowerPriority(); err != nil {
			return err
		}
	}
	res, err := taskworld.Verify(worldDir, *source, *capsuleDir, *cacheDir, *asOf)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(res)
	}
	fmt.Printf("%s holds all %d files of %s\n", *capsuleDir, res.Files, worldDir)
	return nil
}

func cmdUnpack(args []string) error {
	fs := flag.NewFlagSet("unpack", flag.ContinueOnError)
	fromDir := fs.String("from", "", "Slim Capsule directory")
	toDir := fs.String("to", "", "destination Task World directory")
	finalDir := fs.String("final-dir", "", "final Task World directory path for rewritten metadata")
	cacheDir := fs.String("cache", catalog.DefaultCacheRoot, "target host catalog cache root")
	asJSON := fs.Bool("json", false, "output JSON")
	if err := parseInterspersed(fs, args); err != nil {
		return err
	}
	if *fromDir == "" || *toDir == "" {
		return fmt.Errorf("usage: world unpack --from <dir> --to <world-dir>")
	}
	m, err := taskworld.UnpackWithFinalDir(*fromDir, *toDir, *finalDir, *cacheDir)
	if err != nil {
		return err
	}
	if *asJSON {
		return printJSON(map[string]any{"path": *toDir, "manifest": m})
	}
	fmt.Printf("unpacked %s (%d repos) -> %s\n", m.Slug, len(m.Repos), *toDir)
	return nil
}
