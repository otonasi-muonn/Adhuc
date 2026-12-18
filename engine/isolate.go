package main

// Every observer runs in its own short-lived process (this same binary, with
// the hidden command childCommand). Inside, the Starlark sandbox decides what
// the observer can reach; the process boundary is what makes the limits hard:
//
//   - time: the interpreter is asked to stop at the timeout, which works
//     between Starlark steps; a builtin that keeps running (a huge re.sub) is
//     killed with the process killGrace later.
//   - memory: the child watches its own heap and exits when it passes the
//     limit, so a runaway observer cannot take the editor's memory or the
//     other observers down with it.
//   - crashes: anything that escapes the interpreter ends one process, not
//     the run.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strings"
	"sync"
	"time"
)

const childCommand = "__observe"

// exitMemory is the exit code of a child that went over its memory limit.
const exitMemory = 87

// What the parent accepts, so that observers cannot make the engine (or the
// editor reading its output) hold an unbounded amount of data:
//   - maxChildOutput: one observer's result; more is an error for it.
//   - maxChildStderr: what is kept of its diagnostics; the rest is dropped.
//   - maxReportBytes: all results together; past it, the largest results are
//     replaced by an error (see budget).
const (
	maxChildOutput = 16 << 20
	maxChildStderr = 64 << 10
	maxReportBytes = 32 << 20
)

// parallel bounds concurrent observer processes: at most 4, and at most half
// the CPUs so the editor keeps the rest. Worst-case memory for a run is
// parallel × (Limits.MemoryMB + 64 MB) on Windows; measured observers use
// 12-40 MB each.
func parallel() int { return max(1, min(4, runtime.NumCPU()/2)) }

var killGrace = time.Second

type Limits struct {
	Timeout  time.Duration
	MemoryMB int
}

var DefaultLimits = Limits{Timeout: 10 * time.Second, MemoryMB: 256}

type job struct {
	Root     string   `json:"root"`
	Scope    Scope    `json:"scope"`
	Files    []string `json:"files"`
	Observer Observer `json:"observer"`
	Limits   Limits   `json:"limits"`
	Cache    string   `json:"cache"` // parsed structure, for syntax()
}

// RunAll runs observers in separate processes and returns results in the
// input order. It never fails as a whole: each failure is that observer's.
func RunAll(ws *Workspace, obs []Observer, limits Limits) []Result {
	b := &budget{max: maxReportBytes, results: make([]Result, len(obs))}
	sem := make(chan struct{}, parallel())
	var wg sync.WaitGroup
	for i, ob := range obs {
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			b.add(i, runIsolated(ws, ob, limits))
		}()
	}
	wg.Wait()
	return b.results
}

// budget holds the results accepted so far: at most max bytes of them, so
// the engine's own memory stays bounded however many observers return large
// results. When one more would go over, the largest are left out (each
// replaced by an error that says so) until the rest fit. Because the largest
// go first, which results are left out does not depend on the order the
// observers finish in (up to results of exactly equal size).
type budget struct {
	mu      sync.Mutex
	max     int
	total   int
	results []Result
}

func (b *budget) add(i int, r Result) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.results[i] = r
	b.total += r.size
	for b.total > b.max {
		big := 0
		for j := range b.results {
			if b.results[j].size > b.results[big].size {
				big = j
			}
		}
		r := b.results[big]
		b.total -= r.size
		b.results[big] = Result{ID: r.ID, Source: r.Source, Path: r.Path, Title: r.Title, Status: "error", DurationMs: r.DurationMs,
			Error:        fmt.Sprintf("its result (%d MB) was left out: the results of all observers together may be at most %d MB", (r.size+1<<20-1)>>20, b.max>>20),
			Observations: []Observation{}}
	}
}

func runIsolated(ws *Workspace, ob Observer, limits Limits) Result {
	start := time.Now()
	fail := func(format string, args ...any) Result {
		return Result{ID: ob.ID, Source: ob.Source, Path: ob.Path, Title: ob.ID, Status: "error",
			Error: fmt.Sprintf(format, args...), Observations: []Observation{}, DurationMs: time.Since(start).Milliseconds()}
	}
	if ob.Invalid != "" {
		return fail("%s", ob.Invalid)
	}
	out, peak, err := isolate(childCommand, job{Root: ws.Dir, Scope: ws.Scope, Files: ws.files, Observer: ob, Limits: limits, Cache: syntaxCacheDir()}, limits, maxChildOutput)
	if err != nil {
		if err == errTimeout {
			return fail("timed out after %s; the observer was stopped (it was inside a builtin that kept running)", limits.Timeout)
		}
		if err == errMemory {
			return fail("used more than %d MB of memory; the observer was stopped", limits.MemoryMB)
		}
		return fail("%v", err)
	}
	// The observations were checked against the standard in the child; here
	// they are only passed on. Decoding them would multiply their size in
	// memory (measured: 30 results of 15 MB took the engine to 814 MB).
	var r struct {
		Result
		Observations json.RawMessage `json:"observations"`
	}
	if err := json.Unmarshal(out, &r); err != nil {
		return fail("the observer process returned something unreadable: %v", err)
	}
	res := r.Result
	res.Observations, res.raw = nil, r.Observations
	res.DurationMs = time.Since(start).Milliseconds()
	res.size = len(out)
	res.PeakMemoryMB = peak
	return res
}

var (
	errTimeout = errors.New("timed out")
	errMemory  = errors.New("over the memory limit")
)

// isolate runs this binary with command in a child process under limits,
// sends it input as JSON on stdin, and returns what it printed (at most
// maxOut bytes) and its peak memory in MB (Windows only).
func isolate(command string, input any, limits Limits, maxOut int) ([]byte, int, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, 0, fmt.Errorf("cannot start the process: %v", err)
	}
	data, err := json.Marshal(input)
	if err != nil {
		return nil, 0, fmt.Errorf("cannot start the process: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), limits.Timeout+killGrace)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, command)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, 0, fmt.Errorf("cannot start the process: %v", err)
	}
	stdout := &cappedBuffer{max: maxOut}
	stderr := &headBuffer{max: maxChildStderr}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if err := cmd.Start(); err != nil {
		if ctx.Err() != nil {
			return nil, 0, errTimeout // the time ran out before it could start
		}
		return nil, 0, fmt.Errorf("cannot start the process: %v", err)
	}
	// The child waits for its job on stdin, so it cannot run any observer code
	// (or read any file) before the cap is in place. The headroom is for the
	// runtime itself; the watchdog inside the child stops gradual growth at
	// the limit first.
	mem, err := capMemory(cmd.Process, uint64(limits.MemoryMB+64)<<20)
	if err != nil {
		cmd.Process.Kill()
		cmd.Wait()
		return nil, 0, fmt.Errorf("cannot limit the process's memory: %v", err)
	}
	defer mem.close()
	go func() {
		stdin.Write(data)
		stdin.Close()
	}()
	err = cmd.Wait()

	var exitErr *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return nil, 0, errTimeout
	case errors.As(err, &exitErr) && (exitErr.ExitCode() == exitMemory || strings.Contains(stderr.String(), "out of memory")):
		return nil, 0, errMemory
	case stdout.overflow:
		return nil, 0, fmt.Errorf("produced more than %d MB of output", maxOut>>20)
	case err != nil:
		return nil, 0, fmt.Errorf("the process failed: %v %s", err, lastLines(stderr.String(), 5))
	}
	return stdout.Bytes(), int(mem.peak() >> 20), nil
}

// child is the observer process: read one job, run it, print one Result.
func child(stdin io.Reader, stdout io.Writer) int {
	var j job
	if err := json.NewDecoder(stdin).Decode(&j); err != nil {
		fmt.Fprintln(os.Stderr, "bad job:", err)
		return 1
	}
	limitMemory(uint64(j.Limits.MemoryMB) << 20)
	ws, err := openWorkspaceFiles(j.Root, j.Scope, j.Files)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer ws.Close()
	ws.cache = j.Cache
	res := Run(ws, j.Observer, j.Limits.Timeout)
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(res); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	return 0
}

// limitMemory makes the GC work hard below the limit and exits the process
// once the heap passes it, with a clear message. It is a polling check, so a
// single large allocation can finish before it runs (measured: a 4 GB list
// got through about half the time); the hard ceiling is capMemory.
func limitMemory(limit uint64) {
	if limit == 0 {
		return
	}
	debug.SetMemoryLimit(int64(limit / 4 * 3))
	sample := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	go func() {
		for range time.Tick(5 * time.Millisecond) {
			metrics.Read(sample)
			if sample[0].Value.Uint64() > limit {
				os.Exit(exitMemory)
			}
		}
	}()
}

// The buffers below hold a bytes.Buffer in a field instead of embedding it:
// an embedded one would bring its ReadFrom method along, and io.Copy (which
// os/exec uses) would call that and never go through the limit in Write.

// headBuffer keeps the first max bytes written to it and drops the rest
// without failing the writer (an observer process is never blocked on it).
type headBuffer struct {
	buf bytes.Buffer
	max int
}

func (b *headBuffer) Write(p []byte) (int, error) {
	if room := b.max - b.buf.Len(); room > 0 {
		b.buf.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}

func (b *headBuffer) String() string { return b.buf.String() }

// cappedBuffer accepts at most max bytes; past that, writing fails and
// overflow is set.
type cappedBuffer struct {
	buf      bytes.Buffer
	max      int
	overflow bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	if b.buf.Len()+len(p) > b.max {
		b.overflow = true
		return 0, errors.New("output limit")
	}
	return b.buf.Write(p)
}

func (b *cappedBuffer) Bytes() []byte { return b.buf.Bytes() }
func (b *cappedBuffer) Len() int      { return b.buf.Len() }

func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimSpace(s), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// parentMemoryTarget is the engine's own soft memory target (see run).
const parentMemoryTarget = 128 << 20
