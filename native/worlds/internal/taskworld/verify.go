package taskworld

import (
	"archive/tar"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"worlds/internal/catalog"
)

// ErrCapsuleDiffers means a capsule can't stand in for its world, so the world must stay.
var ErrCapsuleDiffers = errors.New("the capsule doesn't match its world")

// VerifyResult says what a capsule was checked for.
type VerifyResult struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
	// LeftOut counts what the capsule leaves out, by the last part of its path.
	LeftOut map[string]int `json:"leftOut"`
}

type capsuleEntry struct {
	kind byte
	mode fs.FileMode
	link string
	sum  [sha256.Size]byte
}

// Verify reads a finished capsule back and compares it with the world it was packed from. Every
// file the capsule should carry must be in it with the same type, mode and content, .git and .jj
// included, so its commits, refs, index and uncommitted files are too. What the capsule leaves out
// must be something a tool can make again. Any difference fails, also one from a write after packing.
func Verify(worldDir, capsuleDir, cacheRoot string) (*VerifyResult, error) {
	differs := func(format string, args ...any) error {
		return fmt.Errorf("%w: %s", ErrCapsuleDiffers, fmt.Sprintf(format, args...))
	}
	m, err := LoadManifest(worldDir)
	if err != nil {
		return nil, err
	}
	absWorld, err := resolveRealPath(worldDir)
	if err != nil {
		return nil, err
	}
	metaBytes, err := os.ReadFile(filepath.Join(capsuleDir, "capsule.json"))
	if err != nil {
		return nil, err
	}
	var meta capsuleMeta
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		return nil, differs("capsule.json: %v", err)
	}
	if meta.SourceDir != absWorld || meta.Slug != m.Slug || meta.Area != m.Area {
		return nil, differs("it was packed from %s", meta.SourceDir)
	}
	if err := verifyAlternates(absWorld, m, cacheRoot, differs); err != nil {
		return nil, err
	}
	packed, err := readCapsuleEntries(filepath.Join(capsuleDir, "world.tar.gz"))
	if err != nil {
		return nil, differs("world.tar.gz: %v", err)
	}
	protectedDirs, err := collectProtectedDirs(absWorld, m)
	if err != nil {
		return nil, err
	}
	res := &VerifyResult{LeftOut: map[string]int{}}
	err = walkCapsuleFiles(absWorld, m, protectedDirs, func(p, slashRel string, d fs.DirEntry) error {
		res.LeftOut[d.Name()]++
		if reason, err := handWritten(p, slashRel, d); err != nil {
			return err
		} else if reason != "" {
			return differs("it leaves out %s", reason)
		}
		return nil
	}, func(p, slashRel string, info fs.FileInfo) error {
		entry, ok := packed[slashRel]
		if !ok {
			return differs("%s is missing", slashRel)
		}
		delete(packed, slashRel)
		var live capsuleEntry
		live.mode = info.Mode().Perm()
		switch {
		case info.IsDir():
			live.kind = tar.TypeDir
		case info.Mode()&os.ModeSymlink != 0:
			live.kind = tar.TypeSymlink
			if live.link, err = os.Readlink(p); err != nil {
				return err
			}
		default:
			live.kind = tar.TypeReg
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			n, sum, err := hash(f)
			_ = f.Close()
			if err != nil {
				return err
			}
			live.sum = sum
			res.Files++
			res.Bytes += n
		}
		if entry != live {
			return differs("%s has changed or is damaged", slashRel)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	for rel := range packed {
		return nil, differs("%s is no longer in the world", rel)
	}
	return res, nil
}

func hash(r io.Reader) (int64, [sha256.Size]byte, error) {
	h := sha256.New()
	n, err := io.Copy(h, r)
	return n, [sha256.Size]byte(h.Sum(nil)), err
}

// readCapsuleEntries reads the whole archive, so a truncated or damaged one fails here.
func readCapsuleEntries(tarPath string) (map[string]capsuleEntry, error) {
	f, err := os.Open(tarPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return nil, err
	}
	entries := map[string]capsuleEntry{}
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		rel := strings.TrimSuffix(hdr.Name, "/")
		if _, twice := entries[rel]; twice {
			return nil, fmt.Errorf("%s is in it twice", rel)
		}
		entry := capsuleEntry{kind: hdr.Typeflag, mode: fs.FileMode(hdr.Mode).Perm(), link: hdr.Linkname}
		if hdr.Typeflag == tar.TypeReg {
			if _, entry.sum, err = hash(tr); err != nil {
				return nil, err
			}
		}
		entries[rel] = entry
	}
	// The tar's end comes before gzip's checksum, which only reading on checks.
	if _, err := io.Copy(io.Discard, gz); err != nil {
		return nil, err
	}
	return entries, nil
}

// verifyAlternates fails when a repo borrows objects from anywhere but the mirror, since Unpack
// writes the mirror as its only alternate.
func verifyAlternates(absWorld string, m *Manifest, cacheRoot string, differs func(string, ...any) error) error {
	if cacheRoot == "" {
		cacheRoot = catalog.DefaultCacheRoot
	}
	store := catalog.NewStore(cacheRoot)
	_ = store.Refresh()
	defer store.Close()
	for _, re := range m.Repos {
		raw, err := os.ReadFile(filepath.Join(absWorld, filepath.FromSlash(re.Dir), ".git", "objects", "info", "alternates"))
		if err != nil && !os.IsNotExist(err) {
			return err
		}
		mirror := mirrorObjectsDir(store, cacheRoot, m, re)
		if _, err := os.Stat(mirror); err != nil {
			return differs("unpacking %s needs %s: %v", re.Dir, mirror, err)
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") && filepath.Clean(line) != filepath.Clean(mirror) {
				return differs("%s borrows objects from %s, which unpacking wouldn't restore", re.Dir, line)
			}
		}
	}
	return nil
}

// Files that tools write directly into a disposable directory.
var toolFiles = map[string]bool{"CACHEDIR.TAG": true, "pyvenv.cfg": true}

// Directories one tool owns and writes plain files into, where only notes look like a person's.
var toolDirs = map[string]bool{".turbo": true, ".direnv": true, ".devenv": true, ".gradle": true}

// handWritten names something in a left-out path that a person may have written, or returns "".
func handWritten(p, slashRel string, d fs.DirEntry) (string, error) {
	switch {
	case slashRel == lockFileName || d.Type()&(os.ModeSocket|os.ModeNamedPipe|os.ModeDevice) != 0:
		return "", nil
	case strings.HasPrefix(slashRel, ".env/claude/") || strings.HasPrefix(slashRel, ".env/codex/"):
		names := claudeHostAuthNames
		if strings.HasPrefix(slashRel, ".env/codex/") {
			names = codexHostAuthNames
		}
		if slices.Contains(names, strings.SplitN(slashRel, "/", 3)[2]) {
			return "", nil
		}
		return slashRel, nil
	case !d.IsDir():
		return slashRel, nil
	}
	found := ""
	err := filepath.WalkDir(p, func(q string, e fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		name := e.Name()
		topLevel := filepath.Dir(q) == p && e.Type().IsRegular() && !strings.HasPrefix(name, ".") &&
			!toolFiles[name] && !strings.HasSuffix(name, ".pyc") &&
			(!toolDirs[d.Name()] || strings.HasSuffix(name, ".md"))
		if name == ".git" || name == ".jj" || topLevel ||
			(!e.IsDir() && (name == ".env" || strings.HasPrefix(name, ".env."))) {
			rel, _ := filepath.Rel(p, q)
			found = slashRel + "/" + filepath.ToSlash(rel)
			return filepath.SkipAll
		}
		return nil
	})
	return found, err
}
