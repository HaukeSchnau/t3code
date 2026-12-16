package taskworld

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/BurntSushi/toml"
	"golang.org/x/sys/unix"

	"worlds/internal/catalog"
)

const (
	ManifestFile = "world.toml"
	lockFileName = ".world.lock"
)

var slugRe = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

// Manifest is stored at <worldDir>/world.toml.
type Manifest struct {
	Version   int         `toml:"version" json:"version"`
	Slug      string      `toml:"slug" json:"slug"`
	Area      string      `toml:"area" json:"area"`
	CreatedAt time.Time   `toml:"created_at" json:"createdAt"`
	NotesRepo string      `toml:"notes_repo,omitempty" json:"notesRepo,omitempty"`
	OriginDir string      `toml:"origin_dir,omitempty" json:"originDir,omitempty"`
	Repos     []RepoEntry `toml:"repos" json:"repos"`
}

// RepoEntry records one repository checked out into the Task World.
type RepoEntry struct {
	Name       string    `toml:"name" json:"name"`
	Dir        string    `toml:"dir" json:"dir"`
	Branch     string    `toml:"branch" json:"branch"`
	BaseCommit string    `toml:"base_commit" json:"baseCommit"`
	AddedAt    time.Time `toml:"added_at" json:"addedAt"`
}

// DefaultWorldsRoot returns ~/worlds.
func DefaultWorldsRoot() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, "worlds"), nil
}

// ValidSlug checks whether slug is safe as a directory name.
func ValidSlug(slug string) bool { return slugRe.MatchString(slug) }

// Validate checks that m is a well-formed Task World manifest.
func (m *Manifest) Validate() error {
	if m.Version != 1 {
		return fmt.Errorf("unsupported world manifest version %d", m.Version)
	}
	if !ValidSlug(m.Slug) {
		return fmt.Errorf("invalid world slug %q", m.Slug)
	}
	if !catalog.ValidAreaName(m.Area) {
		return fmt.Errorf("invalid world area %q", m.Area)
	}
	for i, r := range m.Repos {
		if !catalog.ValidRepoName(r.Name) {
			return fmt.Errorf("invalid repo name %q in manifest", r.Name)
		}
		if !catalog.ValidRepoName(r.Dir) || isReservedRepoDir(r.Dir) {
			return fmt.Errorf("invalid or reserved repo dir %q in manifest", r.Dir)
		}
		for j := 0; j < i; j++ {
			if dirsOverlap(r.Dir, m.Repos[j].Dir) {
				return fmt.Errorf("overlapping repo dirs %q and %q in manifest", r.Dir, m.Repos[j].Dir)
			}
		}
	}
	return nil
}

// LoadManifest reads and validates <worldDir>/world.toml.
func LoadManifest(worldDir string) (*Manifest, error) {
	p := filepath.Join(worldDir, ManifestFile)
	b, err := os.ReadFile(p)
	if err != nil {
		return nil, fmt.Errorf("read %s: %w", p, err)
	}
	var m Manifest
	if err := toml.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("parse %s: %w", p, err)
	}
	if err := m.Validate(); err != nil {
		return nil, fmt.Errorf("invalid %s: %w", p, err)
	}
	return &m, nil
}

// SaveManifest atomically writes <worldDir>/world.toml via a unique temporary file.
func SaveManifest(worldDir string, m *Manifest) error {
	if m.Version == 0 {
		m.Version = 1
	}
	if err := m.Validate(); err != nil {
		return err
	}
	var buf bytes.Buffer
	if err := toml.NewEncoder(&buf).Encode(m); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(worldDir, "world.toml.*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if _, err := tmpFile.Write(buf.Bytes()); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Chmod(0o644); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, filepath.Join(worldDir, ManifestFile)); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// withWorldLock serializes concurrent manifest/repo mutations inside worldDir via flock.
func withWorldLock(worldDir string, fn func() error) error {
	f, err := os.OpenFile(filepath.Join(worldDir, lockFileName), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return fmt.Errorf("open world lock: %w", err)
	}
	defer f.Close()
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX); err != nil {
		return fmt.Errorf("acquire world lock: %w", err)
	}
	defer func() { _ = unix.Flock(int(f.Fd()), unix.LOCK_UN) }()
	return fn()
}
