//go:build linux

package serve

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"worlds/internal/catalog"
)

const (
	frozenTTL   = time.Hour
	uncachedTTL = time.Nanosecond
)

func clearStaleMount(mountPoint string) {
	log.Printf("catalogfs recovering stale FUSE mount at %s", mountPoint)
	if out, err := exec.Command("fusermount3", "-u", "-z", mountPoint).CombinedOutput(); err != nil {
		log.Printf("catalogfs stale lazy unmount %s: %v: %s", mountPoint, err, string(out))
	}
}

// MountAndServe mounts a stateless read-only FUSE filesystem at mountPoint
// exposing <mountPoint>/<area>/<forge-path>/... and blocks until ctx is done.
func MountAndServe(ctx context.Context, store *catalog.Store, mountPoint string) error {
	if err := os.MkdirAll(mountPoint, 0o755); err != nil {
		if errors.Is(err, syscall.ENOTCONN) {
			clearStaleMount(mountPoint)
			err = os.MkdirAll(mountPoint, 0o755)
		}
		if err != nil {
			return fmt.Errorf("mkdir %s: %w", mountPoint, err)
		}
	}
	neg := time.Second
	srv, err := fs.Mount(mountPoint, &dirNode{store: store}, &fs.Options{
		MountOptions: fuse.MountOptions{
			FsName:        "catalogfs",
			Name:          "catalogfs",
			MaxReadAhead:  128 << 10,
			DisableXAttrs: true,
			Options:       []string{"ro"},
		},
		NegativeTimeout: &neg,
		UID:             uint32(os.Getuid()),
		GID:             uint32(os.Getgid()),
	})
	if err != nil {
		return fmt.Errorf("fuse mount %s: %w", mountPoint, err)
	}
	done := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			if err := srv.Unmount(); err != nil {
				log.Printf("catalogfs unmount %s: %v (falling back to lazy unmount)", mountPoint, err)
				if out, err2 := exec.Command("fusermount3", "-u", "-z", mountPoint).CombinedOutput(); err2 != nil {
					log.Printf("catalogfs lazy unmount %s: %v: %s", mountPoint, err2, string(out))
				}
			}
		case <-done:
		}
	}()
	srv.Wait()
	close(done)
	return nil
}

type dirNode struct {
	fs.Inode
	store  *catalog.Store
	area   string
	prefix string
}

func fillDirAttr(a *fuse.Attr) {
	a.Mode = syscall.S_IFDIR | 0o555
	a.Nlink = 2
	a.Uid, a.Gid = uint32(os.Getuid()), uint32(os.Getgid())
	a.Size = 4096
}

func (n *dirNode) Getattr(_ context.Context, _ fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fillDirAttr(&out.Attr)
	out.SetTimeout(time.Second)
	return 0
}

func (n *dirNode) children() map[string]fs.InodeEmbedder {
	kids := map[string]fs.InodeEmbedder{}
	if n.area == "" {
		for _, name := range n.store.AreaNames() {
			kids[name] = &dirNode{store: n.store, area: name}
		}
	} else if a := n.store.Area(n.area); a != nil {
		pre := n.prefix
		if pre != "" {
			pre += "/"
		}
		for _, rname := range a.Sorted {
			if !strings.HasPrefix(rname, pre) {
				continue
			}
			rest := rname[len(pre):]
			if i := strings.IndexByte(rest, '/'); i >= 0 {
				seg := rest[:i]
				kids[seg] = &dirNode{store: n.store, area: n.area, prefix: pre + seg}
			} else {
				kids[rest] = nil // repo root loaded on lookup
			}
		}
	}
	return kids
}

func (n *dirNode) Readdir(_ context.Context) (fs.DirStream, syscall.Errno) {
	kids := n.children()
	list := make([]fuse.DirEntry, 0, len(kids))
	for name := range kids {
		list = append(list, fuse.DirEntry{Name: name, Mode: syscall.S_IFDIR})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return fs.NewListDirStream(list), 0
}

func (n *dirNode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	out.SetEntryTimeout(uncachedTTL)
	if n.area != "" {
		repoName := path.Join(n.prefix, name)
		if r := n.store.Repo(n.area, repoName); r != nil {
			_, commit := r.Head()
			ino := catalog.InoFor(n.area, repoName, commit)
			rn := &repoRootNode{repo: r, commit: commit, ino: ino}
			fillDirAttr(&out.Attr)
			out.Attr.Ino = ino
			// Short TTL on the repo root so catalog updates become visible quickly;
			// defer r.Tree() until the repo is actually entered so READDIRPLUS over org dirs spawns zero git processes.
			out.SetEntryTimeout(5 * time.Second)
			out.SetAttrTimeout(5 * time.Second)
			return n.NewInode(ctx, rn, fs.StableAttr{Mode: syscall.S_IFDIR, Ino: ino}), 0
		}
	}
	k := n.children()[name]
	if k == nil {
		return nil, syscall.ENOENT
	}
	fillDirAttr(&out.Attr)
	out.SetEntryTimeout(time.Second)
	out.SetAttrTimeout(time.Second)
	ino := catalog.InoFor("dir", n.area, n.prefix, name)
	out.Attr.Ino = ino
	return n.NewInode(ctx, k, fs.StableAttr{Mode: syscall.S_IFDIR, Ino: ino}), 0
}

type repoRootNode struct {
	fs.Inode
	repo   *catalog.Repo
	commit string
	ino    uint64
}

func (n *repoRootNode) Getattr(_ context.Context, _ fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	fillDirAttr(&out.Attr)
	out.Attr.Ino = n.ino
	out.SetTimeout(5 * time.Second)
	return 0
}

func (n *repoRootNode) load() (*catalog.Tree, syscall.Errno) {
	t, err := n.repo.Tree()
	if err != nil {
		log.Printf("catalogfs tree %s/%s: %v", n.repo.Area, n.repo.Name, err)
		return nil, syscall.EIO
	}
	return t, 0
}

func (n *repoRootNode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	t, errno := n.load()
	if errno != 0 {
		return nil, errno
	}
	e := t.Root.Kids[name]
	if e == nil {
		return nil, syscall.ENOENT
	}
	c := &treeNode{repo: n.repo, tree: t, entry: e}
	c.fillAttr(&out.Attr)
	out.SetEntryTimeout(frozenTTL)
	out.SetAttrTimeout(frozenTTL)
	return n.NewInode(ctx, c, fs.StableAttr{Mode: out.Attr.Mode & syscall.S_IFMT, Ino: e.Ino}), 0
}

func (n *repoRootNode) Readdir(_ context.Context) (fs.DirStream, syscall.Errno) {
	t, errno := n.load()
	if errno != 0 {
		return nil, errno
	}
	return readdirEntries(n.repo, t, t.Root), 0
}

func (n *repoRootNode) OpendirHandle(ctx context.Context, _ uint32) (fs.FileHandle, uint32, syscall.Errno) {
	ds, errno := n.Readdir(ctx)
	if errno != 0 {
		return nil, 0, errno
	}
	return ds, fuse.FOPEN_CACHE_DIR | fuse.FOPEN_KEEP_CACHE, 0
}

type treeNode struct {
	fs.Inode
	repo  *catalog.Repo
	tree  *catalog.Tree
	entry *catalog.Entry
}

func (n *treeNode) fillAttr(a *fuse.Attr) {
	e := n.entry
	a.Ino = e.Ino
	a.Mtime, a.Ctime, a.Atime = n.tree.Mtime, n.tree.Mtime, n.tree.Mtime
	a.Uid, a.Gid = uint32(os.Getuid()), uint32(os.Getgid())
	a.Blksize = 4096
	switch e.Mode {
	case 0o40000, 0o160000:
		a.Mode = syscall.S_IFDIR | 0o555
		a.Nlink = 2
		a.Size = 4096
	case 0o120000:
		a.Mode = syscall.S_IFLNK | 0o777
		a.Nlink = 1
		a.Size = e.Size
	default:
		a.Mode = syscall.S_IFREG | ((e.Mode & 0o777) &^ 0o222)
		a.Nlink = 1
		a.Size = e.Size
	}
	a.Blocks = (a.Size + 511) / 512
}

func (n *treeNode) Getattr(_ context.Context, _ fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	n.fillAttr(&out.Attr)
	out.SetTimeout(frozenTTL)
	return 0
}

func (n *treeNode) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	e := n.entry.Kids[name]
	if e == nil {
		return nil, syscall.ENOENT
	}
	c := &treeNode{repo: n.repo, tree: n.tree, entry: e}
	c.fillAttr(&out.Attr)
	out.SetEntryTimeout(frozenTTL)
	out.SetAttrTimeout(frozenTTL)
	return n.NewInode(ctx, c, fs.StableAttr{Mode: out.Attr.Mode & syscall.S_IFMT, Ino: e.Ino}), 0
}

func readdirEntries(repo *catalog.Repo, tree *catalog.Tree, dir *catalog.Entry) fs.DirStream {
	list := make([]fuse.DirEntry, 0, len(dir.Kids))
	for _, k := range dir.Kids {
		var a fuse.Attr
		(&treeNode{repo: repo, tree: tree, entry: k}).fillAttr(&a)
		list = append(list, fuse.DirEntry{Name: k.Name, Mode: a.Mode, Ino: k.Ino})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return fs.NewListDirStream(list)
}

func (n *treeNode) Readdir(_ context.Context) (fs.DirStream, syscall.Errno) {
	return readdirEntries(n.repo, n.tree, n.entry), 0
}

func (n *treeNode) OpendirHandle(ctx context.Context, _ uint32) (fs.FileHandle, uint32, syscall.Errno) {
	ds, errno := n.Readdir(ctx)
	return ds, fuse.FOPEN_CACHE_DIR | fuse.FOPEN_KEEP_CACHE, errno
}

func (n *treeNode) Readlink(_ context.Context) ([]byte, syscall.Errno) {
	b, err := n.repo.Blob(n.entry.OID)
	if err != nil {
		return nil, syscall.EIO
	}
	return b, 0
}

const writeFlags = syscall.O_WRONLY | syscall.O_RDWR | syscall.O_TRUNC | syscall.O_APPEND | syscall.O_CREAT

func (n *treeNode) Open(_ context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	if flags&writeFlags != 0 {
		return nil, 0, syscall.EROFS
	}
	return &memFile{n: n}, fuse.FOPEN_KEEP_CACHE, 0
}

type memFile struct {
	n    *treeNode
	once sync.Once
	data []byte
	err  error
}

func (f *memFile) Read(_ context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	f.once.Do(func() {
		f.data, f.err = f.n.repo.Blob(f.n.entry.OID)
	})
	if f.err != nil {
		return nil, syscall.EIO
	}
	if off >= int64(len(f.data)) {
		return fuse.ReadResultData(nil), 0
	}
	end := min(off+int64(len(dest)), int64(len(f.data)))
	return fuse.ReadResultData(f.data[off:end]), 0
}
