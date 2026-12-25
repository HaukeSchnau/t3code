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
	"path"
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
	// LeftOut counts what the capsule leaves out, by the last part of its path, or as node_modules.
	LeftOut map[string]int `json:"leftOut"`
}

type capsuleEntry struct {
	kind byte
	mode fs.FileMode
	link string
	sum  [sha256.Size]byte
}

// Verify reads a finished shelf capsule back and compares it with the world it was packed from,
// which its caller has moved from sourceDir to worldDir so that nothing finds it by its path. Every
// path must be in the capsule with the same type, mode and content, .git and .jj included, so
// commits, refs, index and uncommitted files are too, or be one it lists as left out that a tool can
// make again. Any difference fails, and so does a file some process can still write to, or one that
// changed since asOf, the time in Unix milliseconds its status holds for (0: it wasn't read).
func Verify(worldDir, sourceDir, capsuleDir, cacheRoot string, asOf int64) (*VerifyResult, error) {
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
	source, err := resolveRealPath(sourceDir)
	if err != nil {
		return nil, err
	}
	if meta.SourceDir != source || meta.Slug != m.Slug || meta.Area != m.Area {
		return nil, differs("it was packed from %s", meta.SourceDir)
	}
	if err := verifyRoot(absWorld, meta, asOf, differs); err != nil {
		return nil, err
	}
	if err := verifyAlternates(absWorld, m, cacheRoot, differs); err != nil {
		return nil, err
	}
	packed, err := readCapsuleEntries(filepath.Join(capsuleDir, "world.tar.gz"))
	if err != nil {
		return nil, differs("world.tar.gz: %v", err)
	}
	listed := make(map[string]bool, len(meta.LeftOut))
	for _, rel := range meta.LeftOut {
		listed[rel] = true
	}
	res := &VerifyResult{LeftOut: map[string]int{}}
	protectedDirs, err := collectProtectedDirs(absWorld, m)
	if err != nil {
		return nil, err
	}
	mayLeave := shelfCapsuleLeaves(absWorld, m, protectedDirs)
	leaves := func(p, slashRel string, d fs.DirEntry) (bool, error) {
		if !listed[slashRel] {
			return false, nil
		}
		again, err := mayLeave(p, slashRel, d)
		if err == nil && !again {
			err = differs("it leaves out %s, which a person may have written in", slashRel)
		}
		return true, err
	}
	leftOut := func(slashRel string) {
		name := path.Base(slashRel)
		if path.Base(path.Dir(slashRel)) == "node_modules" {
			name = "node_modules"
		}
		res.LeftOut[name]++
	}
	err = walkCapsuleFiles(absWorld, leaves, leftOut, func(p, slashRel string, info fs.FileInfo) error {
		entry, ok := packed[slashRel]
		if !ok {
			return differs("%s is missing", slashRel)
		}
		delete(packed, slashRel)
		attributes, err := userAttributes(p)
		if err != nil {
			return err
		}
		if attributes != "" {
			return differs("%s has attributes it can't carry: %s", slashRel, attributes)
		}
		live := capsuleEntry{mode: info.Mode().Perm()}
		switch {
		case info.IsDir():
			live.kind = tar.TypeDir
		case info.Mode()&os.ModeSymlink != 0:
			live.kind = tar.TypeSymlink
			if live.link, err = os.Readlink(p); err != nil {
				return err
			}
		case !info.Mode().IsRegular():
			return differs("%s is no file a capsule can carry", slashRel)
		default:
			live.kind = tar.TypeReg
			var size int64
			if size, live.sum, err = readSettled(p); err != nil {
				return differs("%s: %v", slashRel, err)
			}
			res.Files++
			res.Bytes += size
		}
		if entry != live {
			return differs("%s has changed or is damaged", slashRel)
		}
		// Reading the status locks jj's folders, which changes their time but no file's.
		if asOf != 0 && changeTime(info) >= asOf*1e6 && !(info.IsDir() && slices.Contains(strings.Split(slashRel, "/"), ".jj")) {
			return differs("%s was written after the world's work was read", slashRel)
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

// verifyRoot checks the world folder itself, which has no entry in the archive.
func verifyRoot(absWorld string, meta capsuleMeta, asOf int64, differs func(string, ...any) error) error {
	info, err := os.Stat(absWorld)
	if err != nil {
		return err
	}
	attributes, err := userAttributes(absWorld)
	if err != nil {
		return err
	}
	if attributes != "" || info.Mode().Perm() != meta.RootMode {
		return differs("the world's folder has mode %v and attributes %q it can't restore", info.Mode().Perm(), attributes)
	}
	// Moving the folder changes its change time, but not when its list of files changed.
	if asOf != 0 && info.ModTime().UnixMilli() >= asOf {
		return differs("something appeared in the world's folder after its work was read")
	}
	return nil
}

// readSettled hashes a file once no process can write to it any more.
func readSettled(p string) (int64, [sha256.Size]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return 0, [sha256.Size]byte{}, err
	}
	defer f.Close()
	if err := noWriter(f); err != nil {
		return 0, [sha256.Size]byte{}, err
	}
	return hash(f)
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
		if !filepath.IsLocal(filepath.FromSlash(rel)) {
			return nil, fmt.Errorf("unpacking would refuse the path %q", hdr.Name)
		}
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
