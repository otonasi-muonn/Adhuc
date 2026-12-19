package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func observed(t *testing.T, dir string, ob Observer, limits Limits, commits ...string) (map[string]PastObservation, error) {
	t.Helper()
	var out bytes.Buffer
	err := observePast(dir, ob, commits, nil, limits, &out)
	got := map[string]PastObservation{}
	dec := json.NewDecoder(&out)
	var head map[string]PastObserver
	if dec.Decode(&head) != nil || head["observer"].ID != ob.ID {
		t.Fatalf("the first line names the observer: %+v", head)
	}
	for dec.More() {
		var o PastObservation
		if err := dec.Decode(&o); err != nil {
			t.Fatal(err)
		}
		if _, twice := got[o.Commit]; twice {
			t.Errorf("%s came twice", o.Commit)
		}
		got[o.Commit] = o
	}
	return got, err
}

// What an observer says about a commit is what it would have said with that
// commit checked out, whatever it looks at: the list of files, paths, texts,
// structure. One process does many commits, so nothing may carry over.
func TestPastObservationsAreThoseOfACheckout(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	home := t.TempDir()
	t.Setenv("ADHUC_HOME", home)
	write(t, home, "observers/all.star", `
title = "すべて"
def observe():
    names = files("*.ts", "*.md", "*.bin")
    if not names:
        return skip("ファイルがありません")
    items = []
    calls = 0
    for p in names:
        s = syntax(p)
        calls += len([c for st in s.statements for c in st.calls]) if s else 0
        items.append({"label": "%s %d %s" % (p, len(read(p)), s.functions[0].name if s and s.functions else "-"), "path": p, "line": 1})
    if any(["TODO" in read(p) for p in names]):
        fail("TODO があります")
    return [{"kind": "metric", "label": "呼び出し", "value": calls, "unit": "回"},
            {"kind": "metric", "label": "版", "value": "v%d" % calls}, {"kind": "items", "label": "ファイル", "items": items}]
`)
	dir := project(t, map[string]string{"LICENSE": "x\n"})
	commits := []string{commit(t, dir, "nothing to look at")}
	step := func(subject string) { commits = append(commits, commit(t, dir, subject)) }
	write(t, dir, "a.ts", "function one() { go(); }\n")
	write(t, dir, "data.bin", "a\x00b")
	// An observer of the same name that the commit brings along is not run.
	write(t, dir, ".adhuc/observers/all.star", "def observe():\n    return {\"kind\": \"metric\", \"value\": 99}\n")
	step("a file")
	write(t, dir, "b.ts", "function one() { go(); }\n") // the same contents under another path
	step("a copy")
	os.Remove(filepath.Join(dir, "a.ts"))
	write(t, dir, "b.ts", "function two() { go(); stop(); }\n")
	step("gone and changed")
	write(t, dir, "notes.md", "TODO\n")
	step("fails")
	write(t, dir, "big.md", strings.Repeat("x", maxReadBytes+1))
	os.Remove(filepath.Join(dir, "notes.md"))
	step("too large")
	write(t, dir, "big.md", "small\n")
	write(t, dir, "a.ts", "function one() { go(); }\n")
	step("and back")
	write(t, dir, "a.ts", "unsaved\n")

	ob, err := findObserver(dir, "all", false)
	if err != nil || ob.Source != "user" {
		t.Fatalf("the user's observer is the one in use: %+v %v", ob, err)
	}
	got, err := observed(t, dir, ob, DefaultLimits, commits...)
	if err != nil || len(got) != len(commits) {
		t.Fatalf("%d commits, %v", len(got), err)
	}
	statuses := ""
	for _, c := range commits {
		tree := filepath.Join(t.TempDir(), "checkout")
		gitIn(t, dir, "worktree", "add", "-q", "--detach", tree, c)
		ws, err := OpenWorkspace(tree)
		if err != nil {
			t.Fatal(err)
		}
		want := Run(ws, ob, time.Minute)
		ws.Close()
		var have Result
		if err := json.Unmarshal(got[c].Result, &have); err != nil {
			t.Fatal(err)
		}
		want.DurationMs, have.DurationMs = 0, 0
		w, _ := json.Marshal(want)
		h, _ := json.Marshal(have)
		if !bytes.Equal(w, h) {
			t.Errorf("at %s\n got %s\nwant %s", c[:7], h, w)
		}
		statuses += got[c].Status + " "
	}
	if statuses != "skipped ok ok ok error ok ok " {
		t.Errorf("statuses: %s", statuses)
	}
	// Numbers can be followed through time; a metric that is text cannot.
	want := []Value{{Of: "metric", Label: "呼び出し", Unit: "回", Value: 2.0}, {Of: "items", Label: "ファイル", Value: 3.0}}
	if v := got[commits[2]].Values; !reflect.DeepEqual(v, want) {
		t.Errorf("values: %+v", v)
	}
	if v := got[commits[0]].Values; len(v) != 0 {
		t.Errorf("a commit without anything to look at has no values, not zero: %+v", v)
	}

	// The project's own observer is used only once the user has allowed it.
	write(t, dir, ".adhuc/observers/own.star", "def observe():\n    return {\"kind\": \"metric\", \"value\": 1}\n")
	if _, err := findObserver(dir, "own", false); err == nil {
		t.Error("the project's observer needs --project")
	}
	if ob, _ := findObserver(dir, "all", true); ob.Source != "project" {
		t.Error("with --project, the project's observer replaces the user's, as in a run")
	}
}

// The limits are those of any observer, for each commit; one that goes over
// them every time is given up, and what one commit leaves behind does not count
// against the next.
func TestPastObservationsAreLimited(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{"a.txt": "ok\n"})
	var commits []string
	for _, body := range []string{"ok", "forever", "ok 2", "huge", "ok 3"} {
		write(t, dir, "a.txt", body+"\n")
		commits = append(commits, commit(t, dir, body))
	}
	ob := Observer{ID: "t", Code: []byte(`
def observe():
    text = read("a.txt")
    if "forever" in text:
        while True:
            pass
    if "huge" in text:
        x = ["a" * 1000000 + str(i) for i in range(4000)]
    return {"kind": "metric", "value": len(text)}
`)}
	limits := Limits{Timeout: 2 * time.Second, MemoryMB: 64}
	got, err := observed(t, dir, ob, limits, commits...)
	if err != nil {
		t.Fatal(err)
	}
	for i, want := range []string{"", "timed out", "", "memory", ""} {
		o := got[commits[i]]
		if want == "" && o.Status != "ok" || want != "" && (o.Status != "error" || !strings.Contains(o.Error, want)) {
			t.Errorf("commit %d: %s %q", i, o.Status, o.Error)
		}
	}

	ob.Code = []byte("def observe():\n    while True:\n        pass\n")
	start := time.Now()
	got, err = observed(t, dir, ob, Limits{Timeout: 300 * time.Millisecond, MemoryMB: 64}, commits...)
	if err == nil || !strings.Contains(err.Error(), "in a row") || len(got) != maxStrikes || time.Since(start) > 20*time.Second {
		t.Errorf("an observer that never ends is given up: %d commits, %v", len(got), err)
	}
}

// What the user goes to while the history is being counted comes next, and
// every commit is handed out once.
func TestPastQueue(t *testing.T) {
	all := strings.Split("abcdefghijklmnop", "")
	if s := strings.Join(spread(all[:9]), ""); s != "aiecgbdfh" {
		t.Errorf("spread: %s", s)
	}
	q := newPastQueue(append([]string{"p"}, all...), 2)
	first, _ := q.next(1)
	q.want("k")
	second, _ := q.next(0) // before the stretches are open
	q.want("p")            // already done
	late := strings.Repeat("a", 40)
	q.want(late)           // one that was not listed
	q.want("not a commit") // and one that is none
	q.open()
	seen := map[string]int{first: 1, second: 1}
	for {
		c, ok := q.next(0) // one process does them all
		if !ok {
			break
		}
		seen[c]++
	}
	q.want(late)
	if c, ok := q.next(1); ok {
		t.Errorf("%s was handed out again", c)
	}
	if first != "p" || second != "k" || len(seen) != 17 || seen[late] != 1 {
		t.Errorf("%s, %s, then the rest: %v", first, second, seen)
	}
	for c, n := range seen {
		if n != 1 {
			t.Errorf("%s was handed out %d times", c, n)
		}
	}
}
