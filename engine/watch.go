package main

// Today's observers on the code of the past.
//
// The program stays the same and only the code under it changes: the observer
// that is used now is run once for each commit, on the files that commit had.
// So every point in time is measured the same way, also by an observer written
// long after. Observers found in past commits are never looked at.
//
// A program is run whole for every commit, whatever it does: nothing is
// assumed about which files its result depends on. What makes this fast is
// around it. One isolated process runs the observer for many commits, and keeps
// the files it has read by their git blob, since most files are the same from
// one commit to the next. That cannot change a result: texts and structures
// are immutable in Starlark, and everything else starts anew for each commit.
//
// The process has no files of its own. It is given a commit's paths and blobs,
// and asks this one for the contents, which come from git as objects.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.starlark.net/starlark"
)

const pastCommand = "__past"

const (
	// keepBytes is about how much an observer process keeps of what it read,
	// well inside its memory limit (DefaultLimits).
	keepBytes = 80 << 20
	// commitsPerProcess: fewer commits than this do not need one more process.
	commitsPerProcess = 8
	// maxStrikes: an observer that goes over its limits this many times in a
	// row is stopped, instead of taking its time limit at every commit.
	maxStrikes = 3
)

// PastObserver is the first line of `adhuc history --observe`.
type PastObserver struct {
	ID     string `json:"id"`
	Source string `json:"source"`
	Path   string `json:"path,omitempty"`
	Method string `json:"method"` // names the program: "sha:" and the start of its SHA-256
}

// PastObservation is what an observer says about one commit. Result comes last:
// a reader that only wants the numbers can stop before it.
type PastObservation struct {
	Commit string          `json:"commit"`
	Status string          `json:"status"` // "ok", "skipped", or "error", as in Result
	Reason string          `json:"reason,omitempty"`
	Error  string          `json:"error,omitempty"`
	Values []Value         `json:"values"`
	Result json.RawMessage `json:"result,omitempty"`
}

// Value is a number in a result that can be followed through time: a metric, or
// how many items a list has. Items' own values are not added up (they may be
// anything), and what is not a number has no line.
type Value struct {
	Of    string `json:"of"` // "metric" or "items"
	Label string `json:"label"`
	Unit  string `json:"unit,omitempty"`
	Value any    `json:"value"`
	More  bool   `json:"more,omitempty"` // the list was cut: there are more
}

func valuesOf(obs []Observation) []Value {
	out := []Value{}
	for _, o := range obs {
		label, _ := o["label"].(string)
		switch o["kind"] {
		case "metric":
			switch o["value"].(type) {
			case int64, float64:
				unit, _ := o["unit"].(string)
				out = append(out, Value{Of: "metric", Label: label, Unit: unit, Value: o["value"]})
			}
		case "items":
			items, _ := o["items"].([]any)
			more, _ := o["truncated"].(bool)
			out = append(out, Value{Of: "items", Label: label, Value: len(items), More: more})
		}
	}
	return out
}

// ---- the engine's side -----------------------------------------------------------

// observePast runs one observer on commits and prints a line for each as it is
// done, in no particular order: the first commit asked for comes first, then
// those spread over the whole history, so that its shape shows early. Commits
// read from more are done next, while the rest goes on.
func observePast(dir string, ob Observer, commits []string, more io.Reader, limits Limits, stdout io.Writer) error {
	if len(commits) == 0 || len(commits) > maxCommits {
		return fmt.Errorf("give 1 to %d commits", maxCommits)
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
	if err := enc.Encode(map[string]PastObserver{"observer": {ID: ob.ID, Source: ob.Source, Path: ob.Path, Method: ob.method()}}); err != nil {
		return err
	}
	if ob.Invalid != "" {
		return errors.New(ob.Invalid)
	}

	n := min(parallel(), (len(commits)+commitsPerProcess-1)/commitsPerProcess)
	w := &watch{objects: o, observer: ob, limits: limits, cache: syntaxCacheDir(), out: enc}
	w.queue = newPastQueue(commits, n)
	if more != nil {
		go func() {
			for lines := bufio.NewScanner(more); lines.Scan(); {
				w.queue.want(lines.Text())
			}
		}()
	}
	var wg sync.WaitGroup
	for i := range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w.work(i)
		}()
	}
	// An observer that asks for structure reads what the indexer left in the
	// cache. What is missing there is parsed once for all commits, before the
	// processes get to them; the first commit does not wait for it. (A program
	// that only mentions the word costs a little time here, never its result.)
	if w.cache != "" && bytes.Contains(ob.Code, []byte("syntax")) {
		w.prepare(commits)
	}
	w.queue.open()
	wg.Wait()
	pruneCache(w.cache)
	return w.err
}

func (o Observer) method() string { return "sha:" + sha256Hex(o.Code)[:16] }

type watch struct {
	objects  *objects
	listing  sync.Mutex // of objects.files: it keeps the trees it has read
	observer Observer
	limits   Limits
	cache    string
	queue    *pastQueue

	mu      sync.Mutex // of what follows
	out     *json.Encoder
	err     error
	strikes int
}

func (w *watch) files(commit string) ([]pastFile, bool, error) {
	w.listing.Lock()
	defer w.listing.Unlock()
	return w.objects.files(commit)
}

func (w *watch) prepare(commits []string) {
	need := map[string]pastFile{}
	seen := map[string]bool{}
	for _, c := range commits {
		files, _, err := w.files(c)
		if err != nil {
			continue // said when the commit's turn comes
		}
		for _, f := range files {
			key := f.id + "." + f.lang
			if f.lang == "" || seen[key] {
				continue
			}
			seen[key] = true
			if _, err := os.Stat(cachePath(w.cache, syntaxKey(f.lang, f.id))); err != nil {
				need[key] = f
			}
		}
	}
	w.objects.parse(need, w.cache, nil, map[string]string{})
}

// work observes commits in one process until there are none left. A process
// that goes over a limit is replaced.
func (w *watch) work(i int) {
	var p *pastProcess
	defer func() {
		if p != nil {
			p.stop()
		}
	}()
	for {
		commit, ok := w.queue.next(i)
		if !ok {
			return
		}
		files, truncated, err := w.files(commit)
		if err != nil {
			w.say(PastObservation{Commit: commit, Status: "error", Error: err.Error()}, false)
			continue
		}
		turn := pastTurn{Commit: commit, Scope: Scope{Mode: "git", Truncated: truncated}, Files: make([][2]string, len(files))}
		for k, f := range files {
			turn.Files[k] = [2]string{f.path, f.id}
		}
		var line []byte
		for keep := keepBytes; ; keep = 0 {
			if p == nil {
				if p, err = startPast(pastJob{Observer: w.observer, Limits: w.limits, Cache: w.cache, Keep: keep}); err != nil {
					break
				}
			}
			alone := p.turns == 0 && p.keep == 0
			if line, err = p.observe(turn, w.contents); err == nil {
				if p.keep == 0 {
					p.stop() // it was for this commit only
					p = nil
				}
				break
			}
			p.stop()
			p = nil
			// What the process kept from other commits took memory too: the
			// observer gets its whole limit before it is said to need more.
			if err != errMemory || alone {
				break
			}
		}
		var o PastObservation
		if err == nil {
			err = json.Unmarshal(line, &o)
		}
		hit := err == errTimeout || err == errMemory
		switch {
		case err == errTimeout:
			err = fmt.Errorf("timed out after %s; the observer was stopped", w.limits.Timeout)
		case err == errMemory:
			err = fmt.Errorf("used more than %d MB of memory; the observer was stopped", w.limits.MemoryMB)
		}
		if err != nil {
			o = PastObservation{Status: "error", Error: err.Error()}
		}
		o.Commit = commit
		w.say(o, hit || strings.Contains(o.Error, "timed out after"))
	}
}

// contents answers an observer process: a blob of the commit it is given.
func (w *watch) contents(id string) ([]byte, error) {
	return w.objects.read(id, "blob", maxReadBytes)
}

func (w *watch) say(o PastObservation, strike bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if o.Values == nil {
		o.Values = []Value{}
	}
	if w.strikes = w.strikes + 1; !strike {
		w.strikes = 0
	}
	if w.err == nil {
		w.err = w.out.Encode(o)
	}
	if w.err == nil && w.strikes >= maxStrikes {
		w.err = fmt.Errorf("stopped: the observer went over its limits (%s, %d MB) %d times in a row", w.limits.Timeout, w.limits.MemoryMB, maxStrikes)
	}
	if w.err != nil {
		w.queue.close()
	}
}

// pastQueue hands out commits. Each process has a stretch of the history to
// itself, where most files stay the same, and helps with the others' when it
// is through.
type pastQueue struct {
	mu      sync.Mutex
	changed *sync.Cond
	wanted  []string
	parts   [][]string
	todo    map[string]bool
	known   map[string]bool
	ready   bool // the stretches are open (what is wanted goes first)
	closed  bool
}

func newPastQueue(commits []string, n int) *pastQueue {
	q := &pastQueue{wanted: commits[:1], todo: map[string]bool{}, known: map[string]bool{}}
	q.changed = sync.NewCond(&q.mu)
	var all []string
	for _, c := range commits {
		if !q.todo[c] {
			q.todo[c], q.known[c] = true, true
			all = append(all, c)
		}
	}
	for i := range n {
		q.parts = append(q.parts, spread(all[len(all)*i/n:len(all)*(i+1)/n]))
	}
	return q
}

// spread orders a stretch so that wherever it is cut off, what came before
// covers all of it: every 64th, then those halfway between, and so on.
func spread(ids []string) []string {
	step := 1
	for step*2 <= len(ids) {
		step *= 2
	}
	out := make([]string, 0, len(ids))
	for first := true; step > 0; first, step = false, step/2 {
		for i := 0; i < len(ids); i += step {
			if first || i/step%2 == 1 {
				out = append(out, ids[i])
			}
		}
	}
	return out
}

func (q *pastQueue) next(i int) (string, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	take := func(list *[]string) (string, bool) {
		for len(*list) > 0 {
			c := (*list)[0]
			*list = (*list)[1:]
			if q.todo[c] {
				delete(q.todo, c)
				return c, true
			}
		}
		return "", false
	}
	for {
		if c, ok := take(&q.wanted); ok {
			return c, true
		}
		if len(q.todo) == 0 {
			return "", false
		}
		if q.ready {
			if c, ok := take(&q.parts[i]); ok {
				return c, true
			}
			most := 0
			for k, p := range q.parts {
				if len(p) > len(q.parts[most]) {
					most = k
				}
			}
			if c, ok := take(&q.parts[most]); ok {
				return c, true
			}
			continue
		}
		q.changed.Wait()
	}
}

// want puts a commit first. It may be one that was not listed; one that is
// done, or being done, is not done again.
func (q *pastQueue) want(commit string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	commit = strings.TrimSpace(commit)
	if !q.closed && !q.known[commit] && len(q.known) < maxCommits && objectID.MatchString(commit) {
		q.known[commit], q.todo[commit] = true, true
	}
	q.wanted = append(q.wanted, commit)
	q.changed.Broadcast()
}

func (q *pastQueue) open() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.ready = true
	q.changed.Broadcast()
}

func (q *pastQueue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.todo, q.closed = map[string]bool{}, true
	q.changed.Broadcast()
}

// ---- the observer process -----------------------------------------------------------
//
// It is sent one pastJob, then a pastTurn per commit, each a JSON line. Until
// it answers a turn, it may ask for contents: "?" and the blob's ID. That is
// answered with the number of bytes, a line end, and the bytes ("!" and a
// message instead when there are none to give, "+" for a file over
// maxReadBytes). Its answer is "=" and a PastObservation.

type pastJob struct {
	Observer Observer `json:"observer"`
	Limits   Limits   `json:"limits"`
	Cache    string   `json:"cache"`
	Keep     int      `json:"keep"` // bytes of what was read to keep between commits
}

type pastTurn struct {
	Commit string      `json:"commit"`
	Scope  Scope       `json:"scope"`
	Files  [][2]string `json:"files"` // path, blob
}

type pastProcess struct {
	cmd    *exec.Cmd
	cancel context.CancelFunc
	in     io.WriteCloser
	out    *bufio.Reader
	errs   *headBuffer
	memory *memoryCap
	limits Limits
	keep   int
	turns  int
}

// startPast starts an observer process under the same limits as any other
// (isolate.go): capped before it is given anything to run.
func startPast(job pastJob) (*pastProcess, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("cannot start the process: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	p := &pastProcess{cmd: exec.CommandContext(ctx, exe, pastCommand), cancel: cancel, errs: &headBuffer{max: maxChildStderr}, limits: job.Limits, keep: job.Keep}
	p.cmd.Stderr = p.errs
	in, err := p.cmd.StdinPipe()
	if err == nil {
		var out io.ReadCloser
		if out, err = p.cmd.StdoutPipe(); err == nil {
			p.in, p.out = in, bufio.NewReaderSize(out, 1<<16)
			err = p.cmd.Start()
		}
	}
	if err != nil {
		cancel()
		return nil, fmt.Errorf("cannot start the process: %v", err)
	}
	if p.memory, err = capMemory(p.cmd.Process, uint64(job.Limits.MemoryMB+64)<<20); err != nil {
		cancel()
		p.cmd.Wait()
		return nil, fmt.Errorf("cannot limit the process's memory: %v", err)
	}
	if err := p.send(job); err != nil {
		p.stop()
		return nil, fmt.Errorf("cannot start the process: %v", err)
	}
	return p, nil
}

func (p *pastProcess) send(v any) error {
	data, err := json.Marshal(v)
	if err == nil {
		_, err = p.in.Write(append(data, '\n'))
	}
	return err
}

func (p *pastProcess) stop() {
	p.in.Close()
	p.cancel()
	p.cmd.Wait()
	p.memory.close()
}

// observe has the process do one commit, and serves the contents it asks for.
func (p *pastProcess) observe(turn pastTurn, contents func(id string) ([]byte, error)) ([]byte, error) {
	p.turns++
	var late sync.Once
	over := false
	timer := time.AfterFunc(p.limits.Timeout+killGrace, func() { late.Do(func() { over = true; p.cancel() }) })
	defer timer.Stop()
	line, err := p.converse(turn, contents)
	late.Do(func() {}) // from here on, over does not change
	if err == nil {
		return line, nil
	}
	if over {
		return nil, errTimeout
	}
	// The process is gone, or said something it should not: it ends here.
	p.cancel()
	var exitErr *exec.ExitError
	if werr := p.cmd.Wait(); errors.As(werr, &exitErr) && exitErr.ExitCode() == exitMemory || strings.Contains(p.errs.String(), "out of memory") {
		return nil, errMemory
	}
	return nil, fmt.Errorf("the process failed: %v %s", err, lastLines(p.errs.String(), 5))
}

func (p *pastProcess) converse(turn pastTurn, contents func(id string) ([]byte, error)) ([]byte, error) {
	if err := p.send(turn); err != nil {
		return nil, err
	}
	known := make(map[string]bool, len(turn.Files))
	for _, f := range turn.Files {
		known[f[1]] = true
	}
	for {
		line, err := readLine(p.out, maxChildOutput)
		if err != nil {
			return nil, err
		}
		if len(line) == 0 {
			return nil, errors.New("an empty answer")
		}
		switch line[0] {
		case '=':
			return line[1:], nil
		case '?':
			id := string(line[1:])
			if !known[id] {
				return nil, errors.New("it asked for a file that is not in the commit")
			}
			data, err := contents(id)
			head := strconv.Itoa(len(data)) + "\n"
			if errors.As(err, new(largeError)) {
				head = "+\n"
			} else if err != nil {
				head = "!" + lastLines(err.Error(), 1) + "\n"
			}
			if _, err := io.WriteString(p.in, head); err != nil {
				return nil, err
			}
			if _, err := p.in.Write(data); err != nil {
				return nil, err
			}
		default:
			return nil, errors.New("an unknown answer")
		}
	}
}

// readLine reads up to a line end, at most max bytes.
func readLine(r *bufio.Reader, max int) ([]byte, error) {
	var out []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(out)+len(part) > max {
			return nil, fmt.Errorf("produced more than %d MB of output", max>>20)
		}
		out = append(out, part...)
		if err == nil {
			return out[:len(out)-1], nil
		}
		if err != bufio.ErrBufferFull {
			return nil, err
		}
	}
}

// pastChild is the observer process.
func pastChild(stdin io.Reader, stdout io.Writer) int {
	in, out := bufio.NewReaderSize(stdin, 1<<16), bufio.NewWriterSize(stdout, 1<<16)
	read := func(v any) error {
		line, err := readLine(in, 1<<30)
		if err == nil {
			err = json.Unmarshal(line, v)
		}
		return err
	}
	var j pastJob
	if err := read(&j); err != nil {
		fmt.Fprintln(os.Stderr, "bad job:", err)
		return 1
	}
	limitMemory(uint64(j.Limits.MemoryMB) << 20)
	b := &blobs{in: in, out: out, cache: j.Cache, max: j.Keep, kept: map[string]*keptBlob{}}
	for {
		var t pastTurn
		if err := read(&t); err == io.EOF {
			return 0
		} else if err != nil {
			fmt.Fprintln(os.Stderr, "bad commit:", err)
			return 1
		}
		b.turn()
		ws := &Workspace{Scope: t.Scope, past: b, files: make([]string, len(t.Files)), allowed: make(map[string]bool, len(t.Files)), blobs: make(map[string]string, len(t.Files))}
		for i, f := range t.Files {
			ws.files[i], ws.allowed[f[0]], ws.blobs[f[0]] = f[0], true, f[1]
		}
		res := Run(ws, j.Observer, j.Limits.Timeout)
		raw, err := json.Marshal(res)
		if err == nil {
			var answer []byte
			if answer, err = json.Marshal(PastObservation{Commit: t.Commit, Status: res.Status, Reason: res.Reason, Error: res.Error, Values: valuesOf(res.Observations), Result: raw}); err == nil {
				out.WriteByte('=')
				out.Write(answer)
				out.WriteByte('\n')
				err = out.Flush()
			}
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
	}
}

// blobs is what an observer process knows of the files: their contents, asked
// for when first read, and their structure. Both are kept while the commits
// using them go by, up to max bytes.
type blobs struct {
	in    *bufio.Reader
	out   *bufio.Writer
	cache string
	max   int
	size  int
	now   int
	kept  map[string]*keptBlob
}

type keptBlob struct {
	text   string
	large  bool
	syntax starlark.Value
	size   int
	used   int // the turn it was last used in
}

// turn begins a commit: when much is kept, what the last one did not use goes.
func (b *blobs) turn() {
	b.now++
	if b.size <= b.max/4*3 {
		return
	}
	for key, k := range b.kept {
		if k.used < b.now-1 {
			b.size -= k.size
			delete(b.kept, key)
		}
	}
}

func (b *blobs) keep(key string, k *keptBlob) {
	k.size += 128
	if k.used = b.now; b.size+k.size <= b.max {
		b.kept[key] = k
		b.size += k.size
	}
}

func (b *blobs) find(key string) *keptBlob {
	k := b.kept[key]
	if k != nil {
		k.used = b.now
	}
	return k
}

func (b *blobs) fetch(id string) (data []byte, large bool, err error) {
	b.out.WriteString("?" + id + "\n")
	if err := b.out.Flush(); err != nil {
		return nil, false, err
	}
	head, err := readLine(b.in, maxErrorBytes)
	if err != nil {
		return nil, false, err
	}
	switch {
	case len(head) == 0:
		return nil, false, errors.New("no answer")
	case head[0] == '+':
		return nil, true, nil
	case head[0] == '!':
		return nil, false, errors.New(string(head[1:]))
	}
	n, err := strconv.Atoi(string(head))
	if err != nil || n < 0 || n > maxReadBytes {
		return nil, false, errors.New("an unknown answer")
	}
	data = make([]byte, n)
	_, err = io.ReadFull(b.in, data)
	return data, false, err
}

// text is a blob as read() gives it (see Workspace.text).
func (b *blobs) text(id string) (string, bool, error) {
	if k := b.find(id); k != nil {
		return k.text, k.large, nil
	}
	data, large, err := b.fetch(id)
	if err != nil {
		return "", false, err
	}
	k := &keptBlob{large: large}
	if !large && !isBinary(data) {
		k.text = string(data)
	}
	k.size = len(k.text)
	b.keep(id, k)
	return k.text, k.large, nil
}

// syntax is a blob's structure as syntax() gives it, or None. It is read from
// the indexer's cache; what is not there is parsed here, like any other file.
func (b *blobs) syntax(lang, id string) starlark.Value {
	key := id + "." + lang
	if k := b.find(key); k != nil {
		return k.syntax
	}
	s := readCached(b.cache, syntaxKey(lang, id))
	if s == nil {
		if text, large, err := b.text(id); err == nil && !large && text != "" && len(text) <= maxParseBytes {
			s, _ = ParseSyntax(lang, unixLines([]byte(text)))
		}
	}
	k := &keptBlob{syntax: starlark.None}
	if s != nil {
		k.syntax = syntaxValue(s)
		k.size = len(s.Statements)*800 + len(s.Functions)*500
	}
	b.keep(key, k)
	return k.syntax
}
