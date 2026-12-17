package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/bmatcuk/doublestar/v4"
)

// maxReadBytes is the largest file read() returns. Larger files read as "".
const maxReadBytes = 4 << 20

// Workspace is the part of the file system an observer is allowed to see:
// the files git would track (tracked + untracked-but-not-ignored) under dir.
// All reads go through os.Root, so paths cannot escape dir even via symlinks.
type Workspace struct {
	Dir     string
	root    *os.Root
	files   []string // slash-separated, relative to Dir, sorted
	allowed map[string]bool
	cache   sync.Map // path -> string
}

func OpenWorkspace(dir string) (*Workspace, error) {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(abs)
	if err != nil {
		return nil, err
	}
	candidates, err := gitFiles(abs)
	if err != nil {
		candidates, err = walkFiles(root)
		if err != nil {
			root.Close()
			return nil, err
		}
	}
	ws := &Workspace{Dir: abs, root: root, allowed: map[string]bool{}}
	for _, p := range candidates {
		p = path.Clean(p)
		if ws.allowed[p] {
			continue
		}
		// Drops deleted-but-tracked files, submodules, and symlinks leaving root.
		info, err := root.Stat(filepath.FromSlash(p))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		ws.allowed[p] = true
		ws.files = append(ws.files, p)
	}
	sort.Strings(ws.files)
	return ws, nil
}

func (w *Workspace) Close() error { return w.root.Close() }

func gitFiles(dir string) ([]string, error) {
	// core.fsmonitor in a repository's own .git/config names a command git
	// would run on our behalf; observing a project must not execute it.
	cmd := exec.Command("git", "-c", "core.fsmonitor=false", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	var files []string
	for _, p := range strings.Split(string(out), "\x00") {
		if p != "" {
			files = append(files, p)
		}
	}
	return files, nil
}

var skippedDirs = map[string]bool{".git": true, "node_modules": true, ".venv": true, "__pycache__": true}

// walkFiles is the fallback for directories that are not git repositories.
func walkFiles(root *os.Root) ([]string, error) {
	var files []string
	err := fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != "." && skippedDirs[d.Name()] {
				return fs.SkipDir
			}
			return nil
		}
		files = append(files, p)
		return nil
	})
	return files, err
}

// Files returns workspace files matching any of the patterns (all files if none).
// A pattern without "/" matches the base name at any depth ("*.go");
// a pattern with "/" matches the whole path ("src/**/*.ts").
func (w *Workspace) Files(patterns []string) []string {
	if len(patterns) == 0 {
		return w.files
	}
	var out []string
	for _, f := range w.files {
		for _, pat := range patterns {
			target := f
			if !strings.Contains(pat, "/") {
				target = path.Base(f)
			}
			if ok, _ := doublestar.Match(pat, target); ok {
				out = append(out, f)
				break
			}
		}
	}
	return out
}

// Read returns the text of a workspace file. Binary files and files larger
// than maxReadBytes read as "" so that naive "for every file" loops keep working.
func (w *Workspace) Read(p string) (string, error) {
	p = path.Clean(strings.ReplaceAll(p, "\\", "/"))
	if !w.allowed[p] {
		return "", fmt.Errorf("%q is not a file in this workspace (use a path returned by files())", p)
	}
	if v, ok := w.cache.Load(p); ok {
		return v.(string), nil
	}
	f, err := w.root.Open(filepath.FromSlash(p))
	if err != nil {
		return "", err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxReadBytes+1))
	if err != nil && !errors.Is(err, io.EOF) {
		return "", err
	}
	text := ""
	if len(data) <= maxReadBytes && !isBinary(data) {
		text = string(data)
	}
	w.cache.Store(p, text)
	return text, nil
}

func isBinary(data []byte) bool {
	head := data
	if len(head) > 8000 {
		head = head[:8000]
	}
	return bytes.IndexByte(head, 0) >= 0
}
