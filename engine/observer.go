package main

import (
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"go.starlark.net/starlark"
	"go.starlark.net/syntax"
)

//go:embed observers/*.star
var builtinObservers embed.FS

// Observer is one observation program. Builtins use exactly the same
// mechanism as observers people add; they are only shipped inside the binary.
type Observer struct {
	ID     string // file name without ".star"; a later source overrides an earlier one
	Source string // "builtin", "user", or "project"
	Path   string // absolute path of the .star file; empty for builtins
	Code   []byte
	// Invalid says why the file cannot be an observer (a link, too large,
	// unreadable). Such an observer is reported with that error, never run.
	Invalid string `json:"-"`
}

// maxObserverBytes bounds an observer's source. Observers are short programs;
// anything larger is a mistake, and is not read into memory to find out.
const maxObserverBytes = 256 << 10

func builtins() []Observer {
	entries, _ := builtinObservers.ReadDir("observers")
	var out []Observer
	for _, e := range entries {
		code, _ := builtinObservers.ReadFile("observers/" + e.Name())
		out = append(out, Observer{ID: strings.TrimSuffix(e.Name(), ".star"), Source: "builtin", Code: code})
	}
	return out
}

// loadObservers reads the observers in base/rel. Reads go through os.Root at
// base, so neither the directory nor a file can lead outside it (the project
// for its own observers), and only regular files are used: a .star symlink to
// some other file is reported, not read. A directory that does not exist has
// no observers.
func loadObservers(source, base, rel string) []Observer {
	root, err := os.OpenRoot(base)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	dir := filepath.Join(base, rel)
	if err != nil {
		return []Observer{{ID: filepath.ToSlash(rel), Source: source, Path: dir, Invalid: "cannot read the observers directory: " + err.Error()}}
	}
	defer root.Close()
	entries, err := fs.ReadDir(root.FS(), filepath.ToSlash(rel))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return []Observer{{ID: filepath.ToSlash(rel), Source: source, Path: dir, Invalid: "cannot read the observers directory: " + err.Error()}}
	}
	var out []Observer
	for _, e := range entries {
		id, ok := strings.CutSuffix(e.Name(), ".star")
		if !ok || id == "" || e.IsDir() {
			continue
		}
		ob := Observer{ID: id, Source: source, Path: filepath.Join(dir, e.Name())}
		ob.Code, err = readObserver(root, filepath.Join(rel, e.Name()), e)
		if err != nil {
			ob.Code, ob.Invalid = nil, err.Error()
		}
		out = append(out, ob)
	}
	return out
}

func readObserver(root *os.Root, name string, e fs.DirEntry) ([]byte, error) {
	if !e.Type().IsRegular() {
		return nil, errors.New("not used as an observer: it is not a regular file (links are not followed)")
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	code, err := io.ReadAll(io.LimitReader(f, maxObserverBytes+1))
	if err != nil {
		return nil, err
	}
	if len(code) > maxObserverBytes {
		return nil, fmt.Errorf("not used as an observer: it is larger than %d KB", maxObserverBytes>>10)
	}
	return code, nil
}

// merge returns one observer per ID; a later layer replaces an earlier one.
func merge(layers ...[]Observer) []Observer {
	byID := map[string]Observer{}
	for _, layer := range layers {
		for _, o := range layer {
			byID[o.ID] = o
		}
	}
	out := make([]Observer, 0, len(byID))
	for _, o := range byID {
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

type Result struct {
	ID           string        `json:"id"`
	Source       string        `json:"source"`
	Path         string        `json:"path,omitempty"`
	Title        string        `json:"title"`
	Description  string        `json:"description,omitempty"`
	Status       string        `json:"status"` // "ok", "skipped" (see Reason), or "error"
	Reason       string        `json:"reason,omitempty"`
	Error        string        `json:"error,omitempty"`
	Logs         []string      `json:"logs,omitempty"`
	DurationMs   int64         `json:"durationMs"`
	Observations []Observation `json:"observations"`
	// TooLarge lists files the observer tried to read but could not (over
	// maxReadBytes): its result does not cover them.
	TooLarge []string `json:"tooLarge,omitempty"`
	// Unparsed lists files whose structure syntax() could not read: the
	// result does not cover their structure.
	Unparsed []string  `json:"unparsed,omitempty"`
	Coverage *Coverage `json:"coverage,omitempty"`
	// PeakMemoryMB is measured by the OS (Windows only; 0 elsewhere).
	PeakMemoryMB int `json:"peakMemoryMB,omitempty"`
	// size is the result's size as the observer process sent it (see budget).
	size int
	// raw holds the observations as the observer process sent them, when the
	// engine passes them on without decoding (see runIsolated).
	raw json.RawMessage
}

// MarshalJSON writes raw observations as they are.
func (r Result) MarshalJSON() ([]byte, error) {
	type plain Result
	if r.raw == nil {
		return json.Marshal(plain(r))
	}
	return json.Marshal(struct {
		plain
		Observations json.RawMessage `json:"observations"`
	}{plain(r), r.raw})
}

// What an observer prints and the errors it causes are bounded like its results.
const (
	maxLogLines   = 200
	maxErrorBytes = 16 << 10
)

var fileOptions = &syntax.FileOptions{
	Set:             true,
	While:           true,
	TopLevelControl: true,
	GlobalReassign:  true,
	Recursion:       true, // the interpreter still caps call depth
}

// Run executes one observer with a time limit. It never panics and never
// returns an error: every failure becomes a Result with Status "error", so one
// broken observer cannot take the others down.
func Run(ws *Workspace, ob Observer, timeout time.Duration) (res Result) {
	start := time.Now()
	res = Result{ID: ob.ID, Source: ob.Source, Path: ob.Path, Title: ob.ID, Observations: []Observation{}}
	defer func() {
		if r := recover(); r != nil {
			res.Status, res.Error, res.Observations = "error", fmt.Sprintf("internal error: %v", r), []Observation{}
		}
		res.DurationMs = time.Since(start).Milliseconds()
	}()
	fail := func(err error) Result {
		var evalErr *starlark.EvalError
		if errors.As(err, &evalErr) {
			res.Error = clip(evalErr.Backtrace(), maxErrorBytes)
		} else {
			res.Error = clip(err.Error(), maxErrorBytes)
		}
		res.Status = "error"
		return res
	}

	thread := &starlark.Thread{
		Name: ob.ID,
		Print: func(_ *starlark.Thread, msg string) {
			if len(res.Logs) < maxLogLines {
				res.Logs = append(res.Logs, clip(msg, maxString))
			}
		},
		Load: func(*starlark.Thread, string) (starlark.StringDict, error) {
			return nil, errors.New("load() is not available in observers")
		},
	}
	timer := time.AfterFunc(timeout, func() { thread.Cancel(fmt.Sprintf("timed out after %s", timeout)) })
	defer timer.Stop()

	globals, err := starlark.ExecFileOptions(fileOptions, thread, ob.ID+".star", ob.Code, predeclared(ws))
	if err != nil {
		return fail(err)
	}
	if t, ok := globals["title"].(starlark.String); ok && t != "" {
		res.Title = clip(string(t), maxString)
	}
	if d, ok := globals["description"].(starlark.String); ok {
		res.Description = clip(string(d), maxString)
	}
	fn, ok := globals["observe"].(*starlark.Function)
	if !ok {
		return fail(errors.New("define a function `def observe():` that returns the observation"))
	}
	if fn.NumParams() != 0 {
		return fail(errors.New("observe() must take no parameters"))
	}
	v, err := starlark.Call(thread, fn, nil, nil)
	if err != nil {
		return fail(err)
	}
	if s, ok := v.(*skipValue); ok {
		cov := ws.Coverage()
		res.Status, res.Reason, res.Coverage = "skipped", s.reason, &cov
		res.Unparsed = ws.unparsed
		return res
	}
	obs, err := Normalize(v, ws)
	if err != nil {
		return fail(err)
	}
	res.Status, res.Observations, res.TooLarge, res.Unparsed = "ok", obs, ws.tooLarge, ws.unparsed
	cov := ws.Coverage()
	res.Coverage = &cov
	return res
}
