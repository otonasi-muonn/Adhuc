package main

// The project's past, read from the local git repository.
//
// Nothing here changes the repository or the working tree: commits, trees and
// blobs are read as objects (git log, git cat-file), never checked out, and
// git is kept from doing anything else on the way (see gitCommand). What a
// past commit contains is untrusted like any other file: sources are parsed in
// a process of their own, and the observers a commit holds are never run.
//
// Past states cost little because a file that did not change is the same git
// blob: its structure is parsed once, kept in the syntax cache under the blob's
// ID, and sent once.

import (
	"bufio"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

const blobsCommand = "__blobs"

var maxCommits = 10000 // of the first-parent history, newest first (the tests use fewer)

const (
	maxSubject      = 300      // of a commit message's first line
	maxPastCommits  = 64       // states asked for at once
	pastChunk       = 8        // commits whose new files are parsed together
	maxParseRequest = 32 << 20 // source handed to one parsing process
	maxTreeDepth    = 200      // directories within directories
	maxTreeBytes    = 64 << 20 // one tree object
	maxShowBytes    = 4 << 20  // a past file opened to read
)

// History is the first line of `adhuc history`. The lines after it say how
// much each commit changed (CommitScale), as git counts them. When older
// commits are left out, those do not add up to how much there is: a last line
// says that ({"lines": at the newest commit}), to count back from.
type History struct {
	// Why there is no history to show: "no-git" (not in a git repository) or
	// "no-commits".
	None    string   `json:"none,omitempty"`
	Commits []Commit `json:"commits"` // newest first
	// Truncated: there are older commits than maxCommits. Shallow: the clone
	// itself does not have the older ones.
	Truncated bool `json:"truncated,omitempty"`
	Shallow   bool `json:"shallow,omitempty"`
	// Watch is a file that git writes when HEAD moves.
	Watch string `json:"watch,omitempty"`
}

type Commit struct {
	ID      string `json:"id"`
	Time    int64  `json:"time"` // when it was committed, in seconds
	Subject string `json:"subject"`
}

// CommitScale is how much a commit changed compared with its first parent.
// Lock files are left out: they say nothing about what was made.
type CommitScale struct {
	ID      string `json:"id"`
	Files   int    `json:"files"`
	Added   int    `json:"added"`
	Removed int    `json:"removed"`
}

// PastState is the project as it was at one commit.
type PastState struct {
	Commit string `json:"commit"`
	Error  string `json:"error,omitempty"`
	// Files are [path, size, blob, language]; the language is "" for files
	// whose structure Adhuc does not read.
	Files     [][4]any `json:"files"`
	Truncated bool     `json:"truncated,omitempty"`
	// Structures holds what this state needs and was not sent before, by
	// "<blob>.<language>"; Skipped says why a file has none.
	Structures map[string]json.RawMessage `json:"structures,omitempty"`
	Skipped    map[string]string          `json:"skipped,omitempty"`
}

var lockFile = regexp.MustCompile(`(^|/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock)$`)

var objectID = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

// gitCommand prepares a git command that only reads. The repository's own
// configuration can name programs for git to run (a file system monitor, a
// signature checker, a diff driver) and can make a missing object a download:
// none of that may happen because someone looks at the past.
func gitCommand(dir string, args ...string) *exec.Cmd {
	cmd := exec.Command("git", append([]string{"-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_NO_LAZY_FETCH=1", "GIT_ALLOW_PROTOCOL=none", // no network, in new and old versions of git
		"GIT_OPTIONAL_LOCKS=0", "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	return cmd
}

func gitOutput(dir string, args ...string) (string, error) {
	out, err := gitCommand(dir, args...).Output()
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
		err = errors.New(strings.TrimSpace(string(exitErr.Stderr)))
	}
	return strings.TrimRight(string(out), "\r\n"), err
}

// logArgs picks the commits: the line of first parents (what happened on the
// branch; a merge is one event), and only those that touched the folder when
// it is part of a larger repository.
func logArgs(prefix string, args ...string) []string {
	args = append([]string{"log", "--first-parent", "--no-show-signature", "--no-color", "--no-notes", "--no-decorate", "-n", strconv.Itoa(maxCommits + 1)}, args...)
	if prefix != "" {
		args = append(args, "--", ".")
	}
	return args
}

// writeHistory prints the commits at once, and then, as git works through
// them, how much each changed.
func writeHistory(dir string, stdout io.Writer) error {
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	h := History{Commits: []Commit{}}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	if !insideGitRepository(abs) {
		h.None = "no-git"
		return enc.Encode(h)
	}
	prefix, err := gitOutput(abs, "rev-parse", "--show-prefix")
	if err != nil {
		return err
	}
	if p, err := gitOutput(abs, "rev-parse", "--git-path", "logs/HEAD"); err == nil {
		if !filepath.IsAbs(p) {
			p = filepath.Join(abs, p)
		}
		h.Watch = filepath.Clean(p)
	}
	if _, err := gitOutput(abs, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"); err != nil {
		h.None = "no-commits"
		return enc.Encode(h)
	}
	out, err := gitOutput(abs, logArgs(prefix, "-z", "--format=%H%x01%ct%x01%s%x01%b")...)
	if err != nil {
		return err
	}
	for _, line := range strings.Split(out, "\x00") {
		f := strings.SplitN(line, "\x01", 4)
		if len(f) < 4 {
			continue
		}
		if len(h.Commits) == maxCommits {
			h.Truncated = true
			break
		}
		t, _ := strconv.ParseInt(f[1], 10, 64)
		h.Commits = append(h.Commits, Commit{ID: f[0], Time: t, Subject: clip(strings.ToValidUTF8(subject(f[2], f[3]), "\uFFFD"), maxSubject)})
	}
	if s, _ := gitOutput(abs, "rev-parse", "--is-shallow-repository"); s == "true" {
		h.Shallow = true
	}
	if err := enc.Encode(h); err != nil {
		return err
	}
	if err := writeScales(abs, prefix, enc); err != nil || !h.Truncated {
		return err
	}
	n, err := linesAtHead(abs)
	if err != nil {
		return err
	}
	return enc.Encode(map[string]int{"lines": n})
}

var mergedPull = regexp.MustCompile(`^Merge pull request (#\d+) from `)

// subject is what a commit is about. The subject GitHub gives a merged pull
// request says only where it came from; its title is in the body.
func subject(line, body string) string {
	line = strings.TrimSpace(line)
	if m := mergedPull.FindStringSubmatch(line); m != nil {
		if title, _, _ := strings.Cut(strings.TrimSpace(body), "\n"); title != "" {
			return strings.TrimSpace(title) + " (" + m[1] + ")"
		}
	}
	return line
}

// uncommitted counts the files that differ from the last commit. git status
// can run programs the repository's configuration names (a clean filter), so
// it is asked only for folders the user trusts.
func uncommitted(dir string) (int, error) {
	out, err := gitOutput(dir, "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ".")
	return strings.Count(out, "\x00"), err
}

func writeScales(dir, prefix string, enc *json.Encoder) error {
	// -m: merges too, against their first parent, also before git 2.31.
	return readScales(gitCommand(dir, logArgs(prefix, "-m", "--no-ext-diff", "--no-textconv", "-z", "--numstat", "-M", "--format=%x01%H")...), nil, func(s *CommitScale) error { return enc.Encode(s) })
}

// linesAtHead counts the lines that are there now, by the same rules: all of
// them were added, compared with nothing.
func linesAtHead(dir string) (int, error) {
	nothing, err := gitOutput(dir, "hash-object", "-t", "tree", "--stdin")
	if err != nil {
		return 0, err
	}
	all := &CommitScale{}
	err = readScales(gitCommand(dir, "diff-tree", "-r", "--no-ext-diff", "--no-textconv", "-z", "--numstat", nothing, "HEAD", "--", "."), all, func(*CommitScale) error { return nil })
	return all.Added, err
}

// readScales reads what git prints with --numstat -z: for one comparison into
// cur, or for commits (cur is nil), each after a line that names it.
func readScales(cmd *exec.Cmd, cur *CommitScale, each func(*CommitScale) error) error {
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	// When the reader goes away halfway, git must not be left writing.
	defer func() { pipe.Close(); cmd.Process.Kill(); cmd.Wait() }()
	r := bufio.NewReaderSize(pipe, 1<<16)
	flush := func() error {
		if cur == nil {
			return nil
		}
		return each(cur)
	}
	for {
		field, err := r.ReadString(0)
		if err != nil {
			break
		}
		field = strings.Trim(field, "\x00\n")
		if id, ok := strings.CutPrefix(field, "\x01"); ok {
			if err := flush(); err != nil {
				return err
			}
			// A commit that changed no file is followed by the next one directly.
			cur = &CommitScale{ID: id}
			continue
		}
		f := strings.SplitN(field, "\t", 3)
		if len(f) < 3 || cur == nil {
			continue
		}
		p := f[2]
		if p == "" { // a rename: the old and the new path follow
			r.ReadString(0)
			p, _ = r.ReadString(0)
			p = strings.TrimRight(p, "\x00")
		}
		if lockFile.MatchString(p) {
			continue
		}
		added, _ := strconv.Atoi(f[0]) // "-" for binary files: no lines
		removed, _ := strconv.Atoi(f[1])
		cur.Files++
		cur.Added += added
		cur.Removed += removed
	}
	return flush()
}

// ---- reading objects ---------------------------------------------------------

// objects reads the repository through two long-lived git processes, so that
// moving through many commits does not start one for each.
type objects struct {
	reading       sync.Mutex // of content: observers read files side by side (watch.go)
	content, size *catFile
	sizes         map[string]int64
	trees         map[string][]treeEntry
	prefix        string // the folder within the repository, "" or "dir/"
	stop          func()
}

type catFile struct {
	in  io.WriteCloser
	out *bufio.Reader
}

type treeEntry struct {
	name, id string
	mode     string
}

func openObjects(dir string) (*objects, error) {
	prefix, err := gitOutput(dir, "rev-parse", "--show-prefix")
	if err != nil {
		return nil, err
	}
	o := &objects{sizes: map[string]int64{}, trees: map[string][]treeEntry{}, prefix: prefix}
	var stops []func()
	start := func(arg string) (*catFile, error) {
		cmd := gitCommand(dir, "cat-file", arg)
		in, err := cmd.StdinPipe()
		if err != nil {
			return nil, err
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			return nil, err
		}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		stops = append(stops, func() { in.Close(); cmd.Process.Kill(); cmd.Wait() })
		return &catFile{in: in, out: bufio.NewReaderSize(out, 1<<16)}, nil
	}
	o.stop = func() {
		for _, f := range stops {
			f()
		}
	}
	if o.content, err = start("--batch"); err == nil {
		o.size, err = start("--batch-check")
	}
	if err != nil {
		o.stop()
		return nil, err
	}
	return o, nil
}

var errNoObject = errors.New("git does not have this object")

// head reads the line git answers an object's name with.
func (c *catFile) head() (id, kind string, size int64, err error) {
	line, err := c.out.ReadString('\n')
	if err != nil {
		return "", "", 0, err
	}
	f := strings.Fields(line)
	if len(f) != 3 || !objectID.MatchString(f[0]) {
		return "", "", 0, errNoObject
	}
	size, err = strconv.ParseInt(f[2], 10, 64)
	return f[0], f[1], size, err
}

// largeError is what read says about an object larger than asked for.
type largeError struct{ max int64 }

func (e largeError) Error() string { return fmt.Sprintf("larger than %d KB", e.max>>10) }

// read returns an object of the kind asked for, or an error when it is
// missing or larger than max. name never comes from a file's name.
func (o *objects) read(name, kind string, max int64) ([]byte, error) {
	o.reading.Lock()
	defer o.reading.Unlock()
	if _, err := fmt.Fprintln(o.content.in, name); err != nil {
		return nil, err
	}
	_, got, size, err := o.content.head()
	if err != nil {
		return nil, err
	}
	if got != kind || size > max {
		if _, err := io.CopyN(io.Discard, o.content.out, size+1); err != nil {
			return nil, err
		}
		if got != kind {
			return nil, fmt.Errorf("%s is a %s", name, got)
		}
		return nil, largeError{max}
	}
	data := make([]byte, size)
	if _, err := io.ReadFull(o.content.out, data); err != nil {
		return nil, err
	}
	_, err = o.content.out.Discard(1)
	return data, err
}

// learnSizes asks for the sizes of blobs not seen before.
func (o *objects) learnSizes(ids []string) error {
	var ask []string
	for _, id := range ids {
		if _, ok := o.sizes[id]; !ok {
			o.sizes[id] = 0
			ask = append(ask, id)
		}
	}
	if len(ask) == 0 {
		return nil
	}
	// Written while the answers are read: either pipe alone would fill up.
	go io.WriteString(o.size.in, strings.Join(ask, "\n")+"\n")
	for _, id := range ask {
		_, _, size, err := o.size.head()
		if err != nil && err != errNoObject {
			return err
		}
		o.sizes[id] = size // 0 for a blob that is not here (a partial clone)
	}
	return nil
}

func (o *objects) tree(name string) ([]treeEntry, error) {
	if t, ok := o.trees[name]; ok {
		return t, nil
	}
	data, err := o.read(name, "tree", maxTreeBytes)
	if err != nil {
		return nil, err
	}
	idLen := 20
	if len(strings.TrimSuffix(name, "^{tree}")) == 64 {
		idLen = 32
	}
	var out []treeEntry
	for len(data) > 0 {
		sp, nul := bytes.IndexByte(data, ' '), bytes.IndexByte(data, 0)
		if sp < 0 || nul < sp || len(data) < nul+1+idLen {
			return nil, fmt.Errorf("the tree %s cannot be read", name)
		}
		out = append(out, treeEntry{mode: string(data[:sp]), name: string(data[sp+1 : nul]), id: hex.EncodeToString(data[nul+1 : nul+1+idLen])})
		data = data[nul+1+idLen:]
	}
	o.trees[name] = out
	return out, nil
}

type pastFile struct{ path, id, lang string }

// files lists a commit's regular files under the folder, as observers would
// see them today (Adhuc's own directory is left out).
func (o *objects) files(commit string) (files []pastFile, truncated bool, err error) {
	entries, err := o.tree(commit + "^{tree}")
	if err != nil {
		return nil, false, err
	}
	for _, part := range strings.Split(strings.Trim(o.prefix, "/"), "/") {
		if part == "" {
			continue
		}
		next := ""
		for _, e := range entries {
			if e.name == part && isTree(e) {
				next = e.id
			}
		}
		if next == "" {
			return nil, false, nil // the folder was not there yet
		}
		if entries, err = o.tree(next); err != nil {
			return nil, false, err
		}
	}
	var walk func(entries []treeEntry, dir string, depth int) error
	walk = func(entries []treeEntry, dir string, depth int) error {
		for _, e := range entries {
			p := dir + e.name
			if p == ".adhuc" {
				continue
			}
			switch {
			case isTree(e):
				if depth >= maxTreeDepth {
					continue
				}
				sub, err := o.tree(e.id)
				if err != nil {
					return err
				}
				if err := walk(sub, p+"/", depth+1); err != nil {
					return err
				}
			case strings.HasPrefix(e.mode, "100"): // not links (120000) or submodules (160000)
				if len(files) == maxFiles {
					truncated = true
					return nil
				}
				files = append(files, pastFile{path: strings.ToValidUTF8(p, "\uFFFD"), id: e.id, lang: syntaxLanguage(p)})
			}
		}
		return nil
	}
	if err := walk(entries, "", 0); err != nil {
		return nil, false, err
	}
	sort.Slice(files, func(a, b int) bool { return files[a].path < files[b].path })
	return files, truncated, nil
}

func isTree(e treeEntry) bool { return e.mode == "40000" }

// ---- past states ---------------------------------------------------------------

// writePast prints the project at each commit, one line each, in the order
// asked for. have lists the structures ("<blob>.<language>") the reader
// already holds; they, and those sent on an earlier line, are not sent again.
func writePast(dir string, commits []string, have map[string]bool, stdout io.Writer) error {
	if len(commits) > maxPastCommits {
		return fmt.Errorf("at most %d commits at once", maxPastCommits)
	}
	for _, c := range commits {
		if !objectID.MatchString(c) {
			return fmt.Errorf("%q is not a full commit ID", c)
		}
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	o, err := openObjects(abs)
	if err != nil {
		return err
	}
	defer o.stop()
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	cache := syntaxCacheDir()
	// The first two are what someone waits for (a commit and the one before it,
	// to say what changed); the rest are read ahead,
	// several at a time, so that fewer parsing processes are started.
	for start, n := 0, 2; start < len(commits); start, n = start+n, pastChunk {
		chunk := commits[start:min(start+n, len(commits))]
		states := make([]PastState, len(chunk))
		want := map[string]pastFile{} // structures not held or sent
		reasons := map[string]string{}
		for i, c := range chunk {
			states[i] = PastState{Commit: c, Files: [][4]any{}}
			files, truncated, err := o.files(c)
			if err != nil {
				states[i].Error = err.Error()
				continue
			}
			states[i].Truncated = truncated
			ids := make([]string, len(files))
			for k, f := range files {
				ids[k] = f.id
			}
			if err := o.learnSizes(ids); err != nil {
				return err
			}
			for _, f := range files {
				states[i].Files = append(states[i].Files, [4]any{f.path, o.sizes[f.id], f.id, f.lang})
				key := f.id + "." + f.lang
				if f.lang == "" || have[key] || reasons[key] != "" {
					continue
				}
				if o.sizes[f.id] > maxParseBytes {
					reasons[key] = fmt.Sprintf("larger than %d KB, not parsed", maxParseBytes>>10)
				} else {
					want[key] = f
				}
			}
		}
		found, need := cachedStructures(cache, want)
		if err := o.parse(need, cache, found, reasons); err != nil {
			return err
		}
		for i := range states {
			s := &states[i]
			size := 0
			for _, f := range s.Files {
				if f[3] == "" {
					continue
				}
				key := f[2].(string) + "." + f[3].(string)
				if r := reasons[key]; r != "" {
					if s.Skipped == nil {
						s.Skipped = map[string]string{}
					}
					s.Skipped[key] = r
					continue
				}
				raw := found[key]
				if raw == nil || have[key] {
					continue
				}
				if size += len(raw); size > maxIndexBytes {
					if s.Skipped == nil {
						s.Skipped = map[string]string{}
					}
					s.Skipped[key] = fmt.Sprintf("the index is full (%d MB)", maxIndexBytes>>20)
					continue
				}
				if s.Structures == nil {
					s.Structures = map[string]json.RawMessage{}
				}
				s.Structures[key] = raw
				have[key] = true
			}
			if err := enc.Encode(s); err != nil {
				return err
			}
		}
	}
	pruneCache(cache)
	return nil
}

// cachedStructures parts what is wanted into what the cache has, and the rest.
// Entries are read several at a time: where a virus scanner looks at each file
// the first time it is opened, one by one takes longer than parsing again.
func cachedStructures(cache string, want map[string]pastFile) (map[string]json.RawMessage, map[string]pastFile) {
	found, need := map[string]json.RawMessage{}, map[string]pastFile{}
	var mu sync.Mutex
	var wg sync.WaitGroup
	work := make(chan string)
	for range openers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for key := range work {
				f := want[key]
				raw := readCachedRaw(cache, syntaxKey(f.lang, f.id))
				mu.Lock()
				if raw != nil {
					found[key] = raw
				} else {
					need[key] = f
				}
				mu.Unlock()
			}
		}()
	}
	for key := range want {
		work <- key
	}
	close(work)
	wg.Wait()
	return found, need
}

// blobJob is what a parsing process gets: sources to reduce to structure.
type blobJob struct {
	Cache string     `json:"cache"`
	Blobs []blobText `json:"blobs"`
	Quiet bool       `json:"quiet,omitempty"` // only put them in the cache
}

type blobText struct {
	Key  string `json:"key"` // "<blob>.<language>"
	ID   string `json:"id"`
	Lang string `json:"lang"`
	Text []byte `json:"text"`
}

type blobResult struct {
	Structures map[string]json.RawMessage `json:"structures"`
	Skipped    map[string]string          `json:"skipped"`
}

// parse reads the structure of files in processes of their own, like the
// indexer (index.go). When one is stopped, its files are said to be unread.
// Without found, the structures are only put in the cache.
func (o *objects) parse(need map[string]pastFile, cache string, found map[string]json.RawMessage, reasons map[string]string) error {
	keys := make([]string, 0, len(need))
	for k := range need {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for len(keys) > 0 {
		job := blobJob{Cache: cache, Quiet: found == nil}
		size := 0
		for len(keys) > 0 && size < maxParseRequest {
			key := keys[0]
			keys = keys[1:]
			f := need[key]
			text, err := o.read(f.id, "blob", maxParseBytes)
			if err != nil {
				reasons[key] = "cannot be read: " + err.Error()
				continue
			}
			if isBinary(text) {
				reasons[key] = "not text"
				continue
			}
			size += len(text)
			job.Blobs = append(job.Blobs, blobText{Key: key, ID: f.id, Lang: f.lang, Text: text})
		}
		if len(job.Blobs) == 0 {
			continue
		}
		var r blobResult
		out, _, err := isolate(blobsCommand, job, syntaxLimits, maxIndexOutput)
		if err == nil {
			err = json.Unmarshal(out, &r)
		}
		if job.Quiet {
			continue
		}
		for _, b := range job.Blobs {
			switch {
			case err != nil:
				reasons[b.Key] = "cannot be read: " + err.Error()
			case r.Structures[b.Key] != nil:
				found[b.Key] = r.Structures[b.Key]
			default:
				reasons[b.Key] = r.Skipped[b.Key]
			}
			if found[b.Key] == nil && reasons[b.Key] == "" {
				reasons[b.Key] = "cannot be read"
			}
		}
	}
	return nil
}

func blobsChild(stdin io.Reader, stdout io.Writer) int {
	var j blobJob
	if err := json.NewDecoder(stdin).Decode(&j); err != nil {
		fmt.Fprintln(os.Stderr, "bad job:", err)
		return 1
	}
	limitMemory(uint64(syntaxLimits.MemoryMB) << 20)
	r := blobResult{Structures: map[string]json.RawMessage{}, Skipped: map[string]string{}}
	var mu sync.Mutex
	var wg sync.WaitGroup
	work := make(chan blobText)
	for range parallel() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for b := range work {
				var raw json.RawMessage
				s, err := ParseSyntax(b.Lang, unixLines(b.Text))
				if err == nil {
					writeCached(j.Cache, syntaxKey(b.Lang, b.ID), s)
					if j.Quiet {
						continue
					}
					raw, err = json.Marshal(s)
				}
				mu.Lock()
				if err != nil {
					r.Skipped[b.Key] = err.Error()
				} else {
					r.Structures[b.Key] = raw
				}
				mu.Unlock()
			}
		}()
	}
	for _, b := range j.Blobs {
		work <- b
	}
	close(work)
	wg.Wait()
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(r); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

// showPast returns a file as it was at a commit. The path is looked up in the
// commit's tree; it is never handed to git.
func showPast(dir, commit, path string) ([]byte, error) {
	if !objectID.MatchString(commit) {
		return nil, fmt.Errorf("%q is not a full commit ID", commit)
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	o, err := openObjects(abs)
	if err != nil {
		return nil, err
	}
	defer o.stop()
	files, _, err := o.files(commit)
	if err != nil {
		return nil, err
	}
	for _, f := range files {
		if f.path == path {
			return o.read(f.id, "blob", maxShowBytes)
		}
	}
	return nil, fmt.Errorf("%s had no file %q", commit[:10], path)
}
