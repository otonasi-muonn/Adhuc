package main

// The indexer reads the structure of every TypeScript / JavaScript file in
// the workspace once per run, in a process of its own (like an observer):
// the files come from the repository, and a parser fed with them must not be
// able to stop or exhaust the engine. Parses are cached by content, so after
// an edit only the edited files are parsed again.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

const syntaxCommand = "__syntax"

// What the indexer may use: more than an observer, because it parses every
// file (in parallel) where an observer usually reads a few.
var syntaxLimits = Limits{Timeout: 60 * time.Second, MemoryMB: 1024}

// The index is bounded like any other output: past maxIndexStatements the
// remaining files are listed as skipped ("index full"), and the whole index
// is at most maxIndexOutput.
const (
	maxIndexStatements = 200000
	maxIndexBytes      = 48 << 20 // what files may add up to; below maxIndexOutput
	maxIndexOutput     = 64 << 20
)

// SyntaxIndex is the "syntax" section of a report.
type SyntaxIndex struct {
	Status     string        `json:"status"` // "ok", or "error" (see Error): no structure is known
	Error      string        `json:"error,omitempty"`
	Files      []SyntaxFile  `json:"files"`
	Skipped    []SkippedFile `json:"skipped,omitempty"`
	Statements int           `json:"statements"`
	Cached     int           `json:"cached"` // files whose structure came from the cache
	DurationMs int64         `json:"durationMs"`
}

type SyntaxFile struct {
	Path string `json:"path"`
	*Syntax
}

// SkippedFile is a file of a supported language whose structure is not in
// the index, and why.
type SkippedFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

type syntaxJob struct {
	Root  string   `json:"root"`
	Scope Scope    `json:"scope"`
	Files []string `json:"files"`
	Cache string   `json:"cache"`
}

// runSyntax indexes the workspace in a child process. It never fails as a
// whole: a failure is the index's status.
func runSyntax(ws *Workspace) json.RawMessage {
	start := time.Now()
	fail := func(msg string) json.RawMessage {
		data, _ := json.Marshal(SyntaxIndex{Status: "error", Error: msg, Files: []SyntaxFile{}, DurationMs: time.Since(start).Milliseconds()})
		return data
	}
	var candidates []string
	for _, p := range ws.files {
		if syntaxLanguage(p) != "" {
			candidates = append(candidates, p)
		}
	}
	if len(candidates) == 0 {
		data, _ := json.Marshal(SyntaxIndex{Status: "ok", Files: []SyntaxFile{}})
		return data
	}
	out, _, err := isolate(syntaxCommand, syntaxJob{Root: ws.Dir, Scope: ws.Scope, Files: candidates, Cache: syntaxCacheDir()}, syntaxLimits, maxIndexOutput)
	switch {
	case err == errTimeout:
		return fail(fmt.Sprintf("reading the structure took more than %s and was stopped", syntaxLimits.Timeout))
	case err == errMemory:
		return fail(fmt.Sprintf("reading the structure used more than %d MB and was stopped", syntaxLimits.MemoryMB))
	case err != nil:
		return fail(err.Error())
	}
	// Checked for shape only; it is passed on as it is.
	var head struct {
		Status string `json:"status"`
	}
	if json.Unmarshal(out, &head) != nil || head.Status == "" {
		return fail("the indexer returned something unreadable")
	}
	return out
}

func syntaxChild(stdin io.Reader, stdout io.Writer) int {
	var j syntaxJob
	if err := json.NewDecoder(stdin).Decode(&j); err != nil {
		fmt.Fprintln(os.Stderr, "bad job:", err)
		return 1
	}
	limitMemory(uint64(syntaxLimits.MemoryMB) << 20)
	ws, err := openWorkspaceFiles(j.Root, j.Scope, j.Files)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer ws.Close()
	idx := indexSyntax(ws, j.Files, j.Cache)
	pruneCache(j.Cache)
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(idx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

// indexSyntax parses files (in parallel) and returns their structure in path order.
func indexSyntax(ws *Workspace, files []string, cache string) SyntaxIndex {
	start := time.Now()
	type parsed struct {
		s      *Syntax
		cached bool
		reason string
	}
	results := make([]parsed, len(files))
	work := make(chan int)
	var wg sync.WaitGroup
	for range parallel() {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				src, reason := readSource(ws, files[i])
				if reason != "" {
					results[i] = parsed{reason: reason}
					continue
				}
				s, cached, err := fileSyntax(syntaxLanguage(files[i]), src, cache, true)
				if err != nil {
					results[i] = parsed{reason: err.Error()}
					continue
				}
				results[i] = parsed{s: s, cached: cached}
				// Observers open the new entries next, one at a time and within
				// their own time limit. A virus scanner's look at a file when it
				// is first opened is better waited for here, where several are
				// read at once, as long as the index itself has time to spare.
				if !cached && time.Since(start) < syntaxLimits.Timeout/4 {
					fileSyntax(syntaxLanguage(files[i]), src, cache, false)
				}
			}
		}()
	}
	for i := range files {
		work <- i
	}
	close(work)
	wg.Wait()

	idx := SyntaxIndex{Status: "ok", Files: []SyntaxFile{}}
	size := 0
	order := make([]int, len(files))
	for i := range order {
		order[i] = i
	}
	sort.Slice(order, func(a, b int) bool { return files[order[a]] < files[order[b]] })
	for _, i := range order {
		r := results[i]
		switch {
		case r.reason != "":
			idx.Skipped = append(idx.Skipped, SkippedFile{Path: files[i], Reason: r.reason})
		case idx.Statements+len(r.s.Statements) > maxIndexStatements:
			idx.Skipped = append(idx.Skipped, SkippedFile{Path: files[i], Reason: fmt.Sprintf("the index is full (%d statements)", maxIndexStatements)})
		case size+jsonSize(r.s) > maxIndexBytes:
			idx.Skipped = append(idx.Skipped, SkippedFile{Path: files[i], Reason: fmt.Sprintf("the index is full (%d MB)", maxIndexBytes>>20)})
		default:
			size += jsonSize(r.s)
			idx.Files = append(idx.Files, SyntaxFile{Path: files[i], Syntax: r.s})
			idx.Statements += len(r.s.Statements)
			if r.cached {
				idx.Cached++
			}
		}
	}
	idx.DurationMs = time.Since(start).Milliseconds()
	return idx
}

func jsonSize(s *Syntax) int {
	data, _ := json.Marshal(s)
	return len(data) + 64
}

// readSource reads a file to parse, or says why it is not parsed.
func readSource(ws *Workspace, p string) ([]byte, string) {
	f, err := ws.root.Open(filepath.FromSlash(p))
	if err != nil {
		return nil, "cannot be read: " + err.Error()
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxParseBytes+1))
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, "cannot be read: " + err.Error()
	}
	if len(data) > maxParseBytes {
		return nil, fmt.Sprintf("larger than %d KB, not parsed", maxParseBytes>>10)
	}
	if isBinary(data) {
		return nil, "not text"
	}
	return data, ""
}
