package main

import (
	"embed"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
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
}

type ObserverDir struct {
	Source string
	Dir    string
}

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// Discover lists observers from the builtins and then each dir in order.
// Observers in later dirs replace earlier ones with the same ID.
func Discover(dirs []ObserverDir) ([]Observer, error) {
	byID := map[string]Observer{}
	entries, err := builtinObservers.ReadDir("observers")
	if err != nil {
		return nil, err
	}
	for _, e := range entries {
		code, err := builtinObservers.ReadFile("observers/" + e.Name())
		if err != nil {
			return nil, err
		}
		id := strings.TrimSuffix(e.Name(), ".star")
		byID[id] = Observer{ID: id, Source: "builtin", Code: code}
	}
	for _, d := range dirs {
		if d.Dir == "" {
			continue
		}
		entries, err := os.ReadDir(d.Dir)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		for _, e := range entries {
			id, ok := strings.CutSuffix(e.Name(), ".star")
			if !ok || e.IsDir() || !idPattern.MatchString(id) {
				continue
			}
			p := filepath.Join(d.Dir, e.Name())
			code, err := os.ReadFile(p)
			if err != nil {
				return nil, err
			}
			byID[id] = Observer{ID: id, Source: d.Source, Path: p, Code: code}
		}
	}
	out := make([]Observer, 0, len(byID))
	for _, o := range byID {
		out = append(out, o)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

type Result struct {
	ID           string        `json:"id"`
	Source       string        `json:"source"`
	Path         string        `json:"path,omitempty"`
	Title        string        `json:"title"`
	Description  string        `json:"description,omitempty"`
	Status       string        `json:"status"` // "ok" or "error"
	Error        string        `json:"error,omitempty"`
	Logs         []string      `json:"logs,omitempty"`
	DurationMs   int64         `json:"durationMs"`
	Observations []Observation `json:"observations"`
}

const maxLogLines = 200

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
			res.Error = evalErr.Backtrace()
		} else {
			res.Error = err.Error()
		}
		res.Status = "error"
		return res
	}

	thread := &starlark.Thread{
		Name: ob.ID,
		Print: func(_ *starlark.Thread, msg string) {
			if len(res.Logs) < maxLogLines {
				res.Logs = append(res.Logs, msg)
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
		res.Title = string(t)
	}
	if d, ok := globals["description"].(starlark.String); ok {
		res.Description = string(d)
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
	obs, err := Normalize(v)
	if err != nil {
		return fail(err)
	}
	res.Status, res.Observations = "ok", obs
	return res
}

// RunAll runs observers in parallel and returns results in the input order.
func RunAll(ws *Workspace, obs []Observer, timeout time.Duration) []Result {
	results := make([]Result, len(obs))
	sem := make(chan struct{}, runtime.NumCPU())
	var wg sync.WaitGroup
	for i, ob := range obs {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			results[i] = Run(ws, ob, timeout)
		}()
	}
	wg.Wait()
	return results
}
