package serve

import (
	"bytes"
	"container/list"
	"context"
	"encoding/binary"
	"io"
	"math"
	"net"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/go-git/go-billy/v5"
	nfs "github.com/willscott/go-nfs"
	nfsfile "github.com/willscott/go-nfs/file"

	"worlds/internal/catalog"
)

const (
	nfsBlobCacheMax = 64 << 20 // 64 MiB byte-bounded LRU for stateless NFSv3 READ chunks
)

// CatalogFS adapts catalog.Store to a strictly read-only billy.Filesystem
// (used by loopback NFSv3 on macOS m1 and portable integration tests).
type CatalogFS struct {
	store *catalog.Store
	base  string
	blobs *blobLRU
}

// NewCatalogFS constructs a read-only billy.Filesystem rooted at "/".
func NewCatalogFS(store *catalog.Store) *CatalogFS {
	return &CatalogFS{
		store: store,
		blobs: newBlobLRU(nfsBlobCacheMax),
	}
}

var _ billy.Filesystem = (*CatalogFS)(nil)
var _ billy.Capable = (*CatalogFS)(nil)

// Capabilities reports strictly read-only support so go-nfs returns NFSStatusROFS
// and masks write/delete bits in ACCESS responses.
func (fs *CatalogFS) Capabilities() billy.Capability {
	return billy.ReadCapability | billy.SeekCapability
}

func (fs *CatalogFS) resolvePath(filename string) string {
	clean := path.Clean("/" + filename)
	if fs.base != "" {
		clean = path.Clean("/" + fs.base + clean)
	}
	return strings.TrimPrefix(clean, "/")
}

type nodeKind int

const (
	kindRoot nodeKind = iota
	kindArea
	kindPrefix
	kindRepoEntry
)

type resolvedNode struct {
	kind   nodeKind
	area   *catalog.Area
	prefix string
	repo   *catalog.Repo
	tree   *catalog.Tree
	entry  *catalog.Entry
	name   string
	ino    uint64
}

func (fs *CatalogFS) lookup(rel string) (*resolvedNode, error) {
	if rel == "" || rel == "." {
		return &resolvedNode{kind: kindRoot, name: "/", ino: 1}, nil
	}
	parts := strings.Split(rel, "/")
	area := fs.store.Area(parts[0])
	if area == nil {
		return nil, os.ErrNotExist
	}
	if len(parts) == 1 {
		return &resolvedNode{kind: kindArea, area: area, name: area.Name, ino: catalog.InoFor("dir", area.Name)}, nil
	}
	rest := parts[1:]
	// Longest prefix match against repos in this area.
	for i := len(rest); i >= 1; i-- {
		cand := strings.Join(rest[:i], "/")
		if repo := area.Repos[cand]; repo != nil {
			t, err := repo.Tree()
			if err != nil {
				return nil, err
			}
			cur := t.Root
			for _, seg := range rest[i:] {
				cur = cur.Kids[seg]
				if cur == nil {
					return nil, os.ErrNotExist
				}
			}
			name := rest[len(rest)-1]
			return &resolvedNode{
				kind:  kindRepoEntry,
				area:  area,
				repo:  repo,
				tree:  t,
				entry: cur,
				name:  name,
				ino:   cur.PathIno,
			}, nil
		}
	}
	// Check if rel is a directory prefix of at least one repo.
	prefix := strings.Join(rest, "/")
	withSlash := prefix + "/"
	for _, rname := range area.Sorted {
		if strings.HasPrefix(rname, withSlash) {
			return &resolvedNode{
				kind:   kindPrefix,
				area:   area,
				prefix: prefix,
				name:   rest[len(rest)-1],
				ino:    catalog.InoFor("dir", area.Name, prefix),
			}, nil
		}
	}
	return nil, os.ErrNotExist
}

type roFileInfo struct {
	name  string
	size  int64
	mode  os.FileMode
	mtime time.Time
	ino   uint64
}

func (fi roFileInfo) Name() string       { return fi.name }
func (fi roFileInfo) Size() int64        { return fi.size }
func (fi roFileInfo) Mode() os.FileMode  { return fi.mode }
func (fi roFileInfo) ModTime() time.Time { return fi.mtime }
func (fi roFileInfo) IsDir() bool        { return fi.mode.IsDir() }
func (fi roFileInfo) Sys() any {
	nlink := uint32(1)
	if fi.mode.IsDir() {
		nlink = 2
	}
	return &nfsfile.FileInfo{
		Nlink:  nlink,
		UID:    uint32(os.Getuid()),
		GID:    uint32(os.Getgid()),
		Fileid: fi.ino,
	}
}

func (n *resolvedNode) fileInfo() os.FileInfo {
	switch n.kind {
	case kindRoot, kindArea, kindPrefix:
		var mt time.Time
		if n.area != nil {
			mt = n.area.Mtime
		}
		return roFileInfo{name: n.name, size: 4096, mode: os.ModeDir | 0o555, mtime: mt, ino: n.ino}
	default:
		mt := time.Unix(int64(n.tree.Mtime), 0)
		switch n.entry.Mode {
		case 0o40000, 0o160000:
			return roFileInfo{name: n.name, size: 4096, mode: os.ModeDir | 0o555, mtime: mt, ino: n.ino}
		case 0o120000:
			return roFileInfo{name: n.name, size: int64(n.entry.Size), mode: os.ModeSymlink | 0o777, mtime: mt, ino: n.ino}
		default:
			perm := os.FileMode(n.entry.Mode&0o777) &^ 0o222
			return roFileInfo{name: n.name, size: int64(n.entry.Size), mode: perm, mtime: mt, ino: n.ino}
		}
	}
}

func (fs *CatalogFS) Stat(filename string) (os.FileInfo, error) {
	n, err := fs.lookup(fs.resolvePath(filename))
	if err != nil {
		return nil, err
	}
	return n.fileInfo(), nil
}

func (fs *CatalogFS) Lstat(filename string) (os.FileInfo, error) {
	return fs.Stat(filename)
}

func (fs *CatalogFS) ReadDir(dirname string) ([]os.FileInfo, error) {
	n, err := fs.lookup(fs.resolvePath(dirname))
	if err != nil {
		return nil, err
	}
	switch n.kind {
	case kindRoot:
		names := fs.store.AreaNames()
		out := make([]os.FileInfo, 0, len(names))
		for _, name := range names {
			a := fs.store.Area(name)
			if a != nil {
				out = append(out, roFileInfo{
					name:  name,
					size:  4096,
					mode:  os.ModeDir | 0o555,
					mtime: a.Mtime,
					ino:   catalog.InoFor("dir", name),
				})
			}
		}
		return out, nil
	case kindArea, kindPrefix:
		pre := n.prefix
		if pre != "" {
			pre += "/"
		}
		seen := map[string]bool{}
		var names []string
		for _, rname := range n.area.Sorted {
			if !strings.HasPrefix(rname, pre) {
				continue
			}
			rest := rname[len(pre):]
			seg := rest
			if i := strings.IndexByte(rest, '/'); i >= 0 {
				seg = rest[:i]
			}
			if !seen[seg] {
				seen[seg] = true
				names = append(names, seg)
			}
		}
		sort.Strings(names)
		out := make([]os.FileInfo, 0, len(names))
		for _, seg := range names {
			childPrefix := pre + seg
			ino := catalog.InoFor("dir", n.area.Name, childPrefix)
			if r := n.area.Repos[childPrefix]; r != nil {
				ino = r.ID
			}
			out = append(out, roFileInfo{name: seg, size: 4096, mode: os.ModeDir | 0o555, mtime: n.area.Mtime, ino: ino})
		}
		return out, nil
	case kindRepoEntry:
		if !n.entry.IsDir() {
			return nil, syscall.ENOTDIR
		}
		names := make([]string, 0, len(n.entry.Kids))
		for k := range n.entry.Kids {
			names = append(names, k)
		}
		sort.Strings(names)
		out := make([]os.FileInfo, 0, len(names))
		for _, k := range names {
			e := n.entry.Kids[k]
			child := &resolvedNode{kind: kindRepoEntry, area: n.area, repo: n.repo, tree: n.tree, entry: e, name: k, ino: e.PathIno}
			out = append(out, child.fileInfo())
		}
		return out, nil
	}
	return nil, os.ErrNotExist
}

func (fs *CatalogFS) readBlob(r *catalog.Repo, oid string) ([]byte, error) {
	key := r.Mirror + "\x00" + oid
	if b, ok := fs.blobs.get(key); ok {
		return b, nil
	}
	b, err := r.Blob(oid)
	if err != nil {
		return nil, err
	}
	fs.blobs.put(key, b)
	return b, nil
}

func (fs *CatalogFS) Readlink(link string) (string, error) {
	n, err := fs.lookup(fs.resolvePath(link))
	if err != nil {
		return "", err
	}
	if n.kind != kindRepoEntry || n.entry.Mode != 0o120000 {
		return "", syscall.EINVAL
	}
	b, err := fs.readBlob(n.repo, n.entry.OID)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func (fs *CatalogFS) Open(filename string) (billy.File, error) {
	return fs.OpenFile(filename, os.O_RDONLY, 0)
}

func (fs *CatalogFS) OpenFile(filename string, flag int, _ os.FileMode) (billy.File, error) {
	if flag&(os.O_WRONLY|os.O_RDWR|os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0 {
		return nil, syscall.EROFS
	}
	n, err := fs.lookup(fs.resolvePath(filename))
	if err != nil {
		return nil, err
	}
	if n.kind != kindRepoEntry || n.entry.IsDir() {
		return nil, syscall.EISDIR
	}
	data, err := fs.readBlob(n.repo, n.entry.OID)
	if err != nil {
		return nil, err
	}
	return &roMemFile{name: filename, r: bytes.NewReader(data)}, nil
}

func (fs *CatalogFS) Create(string) (billy.File, error)           { return nil, syscall.EROFS }
func (fs *CatalogFS) MkdirAll(string, os.FileMode) error          { return syscall.EROFS }
func (fs *CatalogFS) Remove(string) error                         { return syscall.EROFS }
func (fs *CatalogFS) Rename(string, string) error                 { return syscall.EROFS }
func (fs *CatalogFS) Symlink(string, string) error                { return syscall.EROFS }
func (fs *CatalogFS) TempFile(string, string) (billy.File, error) { return nil, syscall.EROFS }
func (fs *CatalogFS) Join(elem ...string) string                  { return path.Join(elem...) }
func (fs *CatalogFS) Root() string                                { return "/" + fs.base }

func (fs *CatalogFS) Chroot(p string) (billy.Filesystem, error) {
	return &CatalogFS{store: fs.store, base: fs.resolvePath(p), blobs: fs.blobs}, nil
}

type roMemFile struct {
	name string
	r    *bytes.Reader
}

func (f *roMemFile) Name() string                              { return f.name }
func (f *roMemFile) Read(p []byte) (int, error)                { return f.r.Read(p) }
func (f *roMemFile) ReadAt(p []byte, off int64) (int, error)   { return f.r.ReadAt(p, off) }
func (f *roMemFile) Seek(off int64, whence int) (int64, error) { return f.r.Seek(off, whence) }
func (f *roMemFile) Write([]byte) (int, error)                 { return 0, syscall.EROFS }
func (f *roMemFile) Close() error                              { return nil }
func (f *roMemFile) Lock() error                               { return nil }
func (f *roMemFile) Unlock() error                             { return nil }
func (f *roMemFile) Truncate(int64) error                      { return syscall.EROFS }

var _ io.ReaderAt = (*roMemFile)(nil)

type blobLRUEntry struct {
	key  string
	data []byte
}

type blobLRU struct {
	mu       sync.Mutex
	maxBytes int64
	curBytes int64
	ll       *list.List
	items    map[string]*list.Element
}

func newBlobLRU(maxBytes int64) *blobLRU {
	return &blobLRU{maxBytes: maxBytes, ll: list.New(), items: map[string]*list.Element{}}
}

func (c *blobLRU) get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		return el.Value.(*blobLRUEntry).data, true
	}
	return nil, false
}

func (c *blobLRU) put(key string, data []byte) {
	sz := int64(len(data))
	if sz > c.maxBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		return
	}
	for c.curBytes+sz > c.maxBytes && c.ll.Len() > 0 {
		back := c.ll.Back()
		ent := back.Value.(*blobLRUEntry)
		c.curBytes -= int64(len(ent.data))
		delete(c.items, ent.key)
		c.ll.Remove(back)
	}
	el := c.ll.PushFront(&blobLRUEntry{key: key, data: data})
	c.items[key] = el
	c.curBytes += sz
}

const (
	fhKindRoot      byte = 0x00
	fhKindDirPath   byte = 0x01
	fhKindRepoEntry byte = 0x02
	fhKindLongDir   byte = 0x03
)

// statelessNFSHandler derives deterministic NFSv3 file handles from CatalogFS paths and repo/path
// hashes so handles never evict under large catalog scans and survive catalogfs restarts.
type statelessNFSHandler struct {
	store *catalog.Store
	fs    *CatalogFS
}

func newStatelessNFSHandler(store *catalog.Store) *statelessNFSHandler {
	return &statelessNFSHandler{
		store: store,
		fs:    NewCatalogFS(store),
	}
}

var _ nfs.Handler = (*statelessNFSHandler)(nil)

func (h *statelessNFSHandler) Mount(_ context.Context, _ net.Conn, _ nfs.MountRequest) (nfs.MountStatus, billy.Filesystem, []nfs.AuthFlavor) {
	return nfs.MountStatusOk, h.fs, []nfs.AuthFlavor{nfs.AuthFlavorNull}
}

func (h *statelessNFSHandler) Change(_ billy.Filesystem) billy.Change { return nil }

func (h *statelessNFSHandler) FSStat(_ context.Context, _ billy.Filesystem, stat *nfs.FSStat) error {
	stat.TotalSize = 1 << 40
	stat.FreeSize = 0
	stat.AvailableSize = 0
	stat.TotalFiles = 1 << 24
	stat.FreeFiles = 0
	stat.AvailableFiles = 0
	return nil
}

func (h *statelessNFSHandler) HandleLimit() int { return math.MaxInt32 }

func (h *statelessNFSHandler) InvalidateHandle(_ billy.Filesystem, _ []byte) error { return nil }

func (h *statelessNFSHandler) ToHandle(_ billy.Filesystem, parts []string) []byte {
	clean := make([]string, 0, len(parts))
	for _, p := range parts {
		if p != "" && p != "." {
			clean = append(clean, p)
		}
	}
	if len(clean) == 0 {
		return []byte{fhKindRoot}
	}
	if area := h.store.Area(clean[0]); area != nil && len(clean) >= 2 {
		rest := clean[1:]
		for i := len(rest); i >= 1; i-- {
			cand := strings.Join(rest[:i], "/")
			if repo := area.Repos[cand]; repo != nil {
				var pathIno uint64
				if i < len(rest) {
					rel := strings.Join(rest[i:], "/")
					pathIno = catalog.InoFor("path", area.Name, repo.Name, rel)
				}
				fh := make([]byte, 17)
				fh[0] = fhKindRepoEntry
				binary.BigEndian.PutUint64(fh[1:9], repo.ID)
				binary.BigEndian.PutUint64(fh[9:17], pathIno)
				return fh
			}
		}
	}
	joined := strings.Join(clean, "/")
	if len(joined) <= 63 {
		fh := make([]byte, 1+len(joined))
		fh[0] = fhKindDirPath
		copy(fh[1:], joined)
		return fh
	}
	id := catalog.InoFor("longdir", joined)
	fh := make([]byte, 9)
	fh[0] = fhKindLongDir
	binary.BigEndian.PutUint64(fh[1:9], id)
	return fh
}

func (h *statelessNFSHandler) FromHandle(fh []byte) (billy.Filesystem, []string, error) {
	if len(fh) == 0 {
		return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	}
	switch fh[0] {
	case fhKindRoot:
		if len(fh) != 1 {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		return h.fs, []string{}, nil
	case fhKindDirPath:
		joined := string(fh[1:])
		if joined == "" {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		if _, err := h.fs.lookup(joined); err != nil {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		return h.fs, strings.Split(joined, "/"), nil
	case fhKindRepoEntry:
		if len(fh) != 17 {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		repoID := binary.BigEndian.Uint64(fh[1:9])
		pathIno := binary.BigEndian.Uint64(fh[9:17])
		repo := h.store.RepoByID(repoID)
		if repo == nil {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		parts := append([]string{repo.Area}, strings.Split(repo.Name, "/")...)
		if pathIno == 0 {
			return h.fs, parts, nil
		}
		tree, err := repo.Tree()
		if err != nil {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusIO}
		}
		rel, ok := tree.PathByPathIno(pathIno)
		if !ok {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		if rel != "" {
			parts = append(parts, strings.Split(rel, "/")...)
		}
		return h.fs, parts, nil
	case fhKindLongDir:
		if len(fh) != 9 {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		id := binary.BigEndian.Uint64(fh[1:9])
		parts, ok := h.store.DirPrefixByID(id)
		if !ok {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		if _, err := h.fs.lookup(strings.Join(parts, "/")); err != nil {
			return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
		}
		return h.fs, parts, nil
	default:
		return nil, nil, &nfs.NFSStatusError{NFSStatus: nfs.NFSStatusStale}
	}
}

// StartNFS starts a read-only loopback NFSv3 server exposing store and returns its TCP address.
func StartNFS(ctx context.Context, store *catalog.Store, listenAddr string) (string, error) {
	if listenAddr == "" {
		listenAddr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return "", err
	}
	handler := newStatelessNFSHandler(store)
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	go func() {
		_ = nfs.Serve(ln, handler)
	}()
	return ln.Addr().String(), nil
}
