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
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/bmatcuk/doublestar/v4"
	"go.starlark.net/starlark"
)

// maxReadBytes is the largest file read() returns. Larger files read as ""
// and are reported in the result as not observed.
const maxReadBytes = 4 << 20

// maxWalkFiles caps the directory walk used outside git repositories, so that
// opening a home directory does not mean reading all of it.
const maxWalkFiles = 20000

// maxFiles caps the visible files of a git repository. Every observer process
// receives the list and the code map draws it, so it is bounded like any
// other output (a very large monorepo is observed in part: Scope.Truncated).
const maxFiles = 100000

// openers is how many files are opened at the same time where many are.
const openers = 8

// Scope says how the set of visible files was decided, so that "nothing
// found" can be told apart from "not looked at".
type Scope struct {
	// "git": the files git would track (tracked + untracked, not ignored).
	// "walk": not a git repository; every file except hidden ones and
	// dependency directories, up to maxWalkFiles.
	// Truncated: there were more files than the limit; the rest is not seen.
	Mode      string `json:"mode"`
	Truncated bool   `json:"truncated,omitempty"`
}

// Workspace is the part of the file system an observer is allowed to see.
// All reads go through os.Root, so paths cannot escape Dir even via symlinks.
type Workspace struct {
	Dir     string
	Scope   Scope
	root    *os.Root
	files   []string // slash-separated, relative to Dir, sorted
	sizes   map[string]int64
	allowed map[string]bool
	// What the one observer using this workspace actually looked at.
	listed   map[string]bool // returned by files()
	read     map[string]bool // passed to read() or syntax()
	tooLarge []string        // read() could not return them
	unparsed []string        // syntax() could not return their structure
	// cache is where parsed structure is kept (only read here; the indexer
	// writes it), and syntaxes what this observer already asked for.
	cache    string
	syntaxes map[string]starlark.Value
	// past is set when these are the files of a commit: they are not read from
	// Dir, but from git, by the blob each of them was (watch.go).
	past  *blobs
	blobs map[string]string // path -> blob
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
	var candidates []string
	scope := Scope{Mode: "git"}
	if insideGitRepository(abs) {
		// Without git there is no way to know which files are ignored (.env,
		// build output, ...), so a failure here must not widen what is visible.
		candidates, err = gitFiles(abs)
	} else {
		scope.Mode = "walk"
		candidates, scope.Truncated, err = walkFiles(root)
	}
	if err != nil {
		root.Close()
		return nil, err
	}
	ws := &Workspace{Dir: abs, Scope: scope, root: root, allowed: map[string]bool{}, sizes: map[string]int64{}}
	for i := range candidates {
		candidates[i] = path.Clean(candidates[i])
	}
	// Observers are about the project, not about Adhuc: its own directory
	// (the observers themselves) is not part of what they see.
	candidates = slices.DeleteFunc(candidates, func(p string) bool { return p == ".adhuc" || strings.HasPrefix(p, ".adhuc/") })
	for start := 0; start < len(candidates) && !ws.Scope.Truncated; start += maxFiles {
		chunk := candidates[start:min(start+maxFiles, len(candidates))]
		for i, size := range fileSizes(root, chunk) {
			switch p := chunk[i]; {
			case size < 0 || ws.allowed[p]:
			case len(ws.files) == maxFiles:
				ws.Scope.Truncated = true
			default:
				ws.add(p)
				ws.sizes[p] = size
			}
		}
	}
	sort.Strings(ws.files)
	return ws, nil
}

// fileSizes gives each file's size, or -1 for what is not a file to observe:
// deleted but tracked, a submodule, or a link leaving root. Several are looked
// at a time: on Windows each is opened, and where a virus scanner checks a file
// the first time that happens, one by one takes minutes in a large repository.
func fileSizes(root *os.Root, files []string) []int64 {
	sizes := make([]int64, len(files))
	var next atomic.Int64
	var wg sync.WaitGroup
	for range openers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := int(next.Add(1)) - 1; i < len(files); i = int(next.Add(1)) - 1 {
				sizes[i] = -1
				if info, err := root.Stat(filepath.FromSlash(files[i])); err == nil && info.Mode().IsRegular() {
					sizes[i] = info.Size()
				}
			}
		}()
	}
	wg.Wait()
	return sizes
}

// openWorkspaceFiles is used by observer processes: the parent has already
// decided the visible files, the child only re-opens the root.
func openWorkspaceFiles(dir string, scope Scope, files []string) (*Workspace, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	ws := &Workspace{Dir: dir, Scope: scope, root: root, allowed: make(map[string]bool, len(files))}
	for _, p := range files {
		ws.add(p)
	}
	return ws, nil
}

func (w *Workspace) add(p string) {
	w.allowed[p] = true
	w.files = append(w.files, p)
}

func (w *Workspace) Close() error { return w.root.Close() }

// insideGitRepository looks for .git without running git, so that a broken or
// missing git cannot make a repository look like a plain directory.
func insideGitRepository(dir string) bool {
	for {
		if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return false
		}
		dir = parent
	}
}

func gitFiles(dir string) ([]string, error) {
	// core.fsmonitor in a repository's own .git/config names a command git
	// would run on our behalf; observing a project must not execute it.
	cmd := exec.Command("git", "-c", "core.fsmonitor=false", "-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
	out, err := cmd.Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
			err = errors.New(strings.TrimSpace(string(exitErr.Stderr)))
		}
		return nil, fmt.Errorf("this folder is in a git repository, but listing its files with git failed, so nothing was observed: %w", err)
	}
	var files []string
	for _, p := range strings.Split(string(out), "\x00") {
		if p != "" {
			files = append(files, p)
		}
	}
	return files, nil
}

var skippedDirs = map[string]bool{"node_modules": true, "__pycache__": true}

var errWalkLimit = errors.New("walk limit")

// walkFiles is used for directories that are not git repositories. Hidden
// entries are skipped because that is where secrets usually live (.env,
// .ssh, .aws, .npmrc) and nothing says they are meant to be seen.
func walkFiles(root *os.Root) (files []string, truncated bool, err error) {
	err = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if p == "." {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".") || (d.IsDir() && skippedDirs[d.Name()]) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			return nil
		}
		if len(files) == maxWalkFiles {
			return errWalkLimit
		}
		files = append(files, p)
		return nil
	})
	if errors.Is(err, errWalkLimit) {
		return files, true, nil
	}
	return files, false, err
}

// Files returns workspace files matching any of the patterns (all files if none).
// A pattern without "/" matches the base name at any depth ("*.go");
// a pattern with "/" matches the whole path ("src/**/*.ts").
func (w *Workspace) Files(patterns []string) []string {
	var out []string
	defer func() { w.note(&w.listed, out) }()
	if len(patterns) == 0 {
		out = w.files
		return out
	}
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

// IsFile reports whether p is a file observers may see and refer to.
func (w *Workspace) IsFile(p string) bool { return w.allowed[p] }

// Read returns the text of a workspace file. Binary files read as "" (they
// have no text). Files larger than maxReadBytes also read as "", so naive
// "for every file" loops keep working, but they are recorded as not observed.
func (w *Workspace) Read(p string) (string, error) {
	p = path.Clean(strings.ReplaceAll(p, "\\", "/"))
	if !w.allowed[p] {
		return "", fmt.Errorf("%q is not a file in this workspace (use a path returned by files())", p)
	}
	w.note(&w.read, []string{p})
	text, large, err := w.text(p)
	if err != nil {
		return "", err
	}
	if large && !contains(w.tooLarge, p) {
		w.tooLarge = append(w.tooLarge, p)
	}
	return text, nil
}

// text reads a file: "" when it is binary, or too large (which is said).
func (w *Workspace) text(p string) (text string, large bool, err error) {
	if w.past != nil {
		return w.past.text(w.blobs[p])
	}
	f, err := w.root.Open(filepath.FromSlash(p))
	if err != nil {
		return "", false, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxReadBytes+1))
	if err != nil && !errors.Is(err, io.EOF) {
		return "", false, err
	}
	if len(data) > maxReadBytes {
		return "", true, nil
	}
	if isBinary(data) {
		return "", false, nil
	}
	return string(data), false, nil
}

// Syntax returns the structure of a TypeScript / JavaScript file as an
// observer sees it, or None for a file of another language and for one whose
// structure cannot be read (too large, or the parse did not finish). Those
// are recorded, so a result never silently leaves them out.
func (w *Workspace) Syntax(p string) (starlark.Value, error) {
	p = path.Clean(strings.ReplaceAll(p, "\\", "/"))
	if !w.allowed[p] {
		return nil, fmt.Errorf("%q is not a file in this workspace (use a path returned by files())", p)
	}
	if v, ok := w.syntaxes[p]; ok {
		return v, nil
	}
	if len(w.syntaxes) >= 8 {
		w.syntaxes = nil // a few recent files are kept; older ones are read again if asked for
	}
	lang := syntaxLanguage(p)
	if lang == "" {
		return starlark.None, nil
	}
	w.note(&w.read, []string{p})
	var v starlark.Value = starlark.None
	if w.past != nil {
		v = w.past.syntax(lang, w.blobs[p])
	} else if src, reason := readSource(w, p); reason == "" {
		if s, _, err := fileSyntax(lang, src, w.cache, false); err == nil {
			v = syntaxValue(s)
		}
	}
	if v == starlark.None && !contains(w.unparsed, p) {
		w.unparsed = append(w.unparsed, p)
	}
	if w.syntaxes == nil {
		w.syntaxes = map[string]starlark.Value{}
	}
	w.syntaxes[p] = v
	return v, nil
}

// Coverage is measured by the engine, not declared by the observer: a result
// built from no files at all says nothing about the project, which is
// different from a result that looked and found nothing.
type Coverage struct {
	Listed int `json:"listed"` // distinct files returned by files()
	Read   int `json:"read"`   // distinct files passed to read()
}

func (w *Workspace) Coverage() Coverage { return Coverage{Listed: len(w.listed), Read: len(w.read)} }

func (w *Workspace) note(set *map[string]bool, paths []string) {
	if *set == nil {
		*set = map[string]bool{}
	}
	for _, p := range paths {
		(*set)[p] = true
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func isBinary(data []byte) bool {
	head := data
	if len(head) > 8000 {
		head = head[:8000]
	}
	return bytes.IndexByte(head, 0) >= 0
}

// File is one visible file as the viewer sees it: the base of the code map.
type File struct {
	Path string `json:"path"`
	Size int64  `json:"size"`
}

func (w *Workspace) FileList() []File {
	out := make([]File, len(w.files))
	for i, p := range w.files {
		out[i] = File{Path: p, Size: w.sizes[p]}
	}
	return out
}
