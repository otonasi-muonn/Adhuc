package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func gitIn(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func write(t *testing.T, dir, name, body string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func commit(t *testing.T, dir, subject string) string {
	t.Helper()
	gitIn(t, dir, "add", "-A")
	gitIn(t, dir, "commit", "-q", "--allow-empty", "-m", subject)
	return gitIn(t, dir, "rev-parse", "HEAD")
}

func readHistory(t *testing.T, dir string, args ...string) (History, map[string]CommitScale) {
	t.Helper()
	var out, errOut bytes.Buffer
	if code := run(append([]string{"history", "--root", dir}, args...), &out, &errOut); code != 0 {
		t.Fatalf("history: %s", errOut.String())
	}
	dec := json.NewDecoder(&out)
	var h History
	if err := dec.Decode(&h); err != nil {
		t.Fatal(err)
	}
	scales := map[string]CommitScale{}
	for dec.More() {
		var s CommitScale
		if err := dec.Decode(&s); err != nil {
			t.Fatal(err)
		}
		scales[s.ID] = s
	}
	return h, scales
}

func readPast(t *testing.T, dir string, have map[string]bool, commits ...string) []PastState {
	t.Helper()
	var out bytes.Buffer
	if have == nil {
		have = map[string]bool{}
	}
	if err := writePast(dir, commits, have, &out); err != nil {
		t.Fatal(err)
	}
	var states []PastState
	for dec := json.NewDecoder(&out); dec.More(); {
		var s PastState
		if err := dec.Decode(&s); err != nil {
			t.Fatal(err)
		}
		states = append(states, s)
	}
	return states
}

func pathsOf(s PastState) string {
	var out []string
	for _, f := range s.Files {
		out = append(out, f[0].(string))
	}
	return strings.Join(out, " ")
}

// The past is read without moving the user anywhere: uncommitted and staged
// changes, the index and HEAD are the same afterwards, byte for byte.
func TestHistoryLeavesTheWorkingTreeAlone(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{"a.js": "function one() { go(); }\n", "b.txt": "b\n"})
	first := commit(t, dir, "最初の一歩")
	write(t, dir, "a.js", "function one() { go(); }\nfunction two() { go(); }\n")
	write(t, dir, "package-lock.json", strings.Repeat("{}\n", 500))
	write(t, dir, ".adhuc/observers/x.star", "def observe():\n    fail(\"never run\")\n")
	os.Remove(filepath.Join(dir, "b.txt"))
	second := commit(t, dir, "Add two")

	write(t, dir, "a.js", "function unsaved() {}\n")
	write(t, dir, "staged.js", "s();\n")
	gitIn(t, dir, "add", "staged.js")
	write(t, dir, "new.js", "n();\n")
	state := func() string {
		index, _ := os.ReadFile(filepath.Join(dir, ".git", "index"))
		a, _ := os.ReadFile(filepath.Join(dir, "a.js"))
		head, _ := os.ReadFile(filepath.Join(dir, ".git", "HEAD"))
		return string(index) + string(a) + string(head) + gitIn(t, dir, "rev-parse", "HEAD")
	}
	before := state()

	h, scales := readHistory(t, dir)
	if len(h.Commits) != 2 || h.Commits[0].ID != second || h.Commits[1].Subject != "最初の一歩" || h.Commits[1].Time == 0 {
		t.Fatalf("commits: %+v", h.Commits)
	}
	if n, err := uncommitted(dir); n != 3 || err != nil {
		t.Errorf("three files are not committed, got %d %v", n, err)
	}
	// The observer and one line of a.js were added, b.txt removed; the lock file does not count.
	if s := scales[second]; s.Files != 3 || s.Added != 3 || s.Removed != 1 {
		t.Errorf("scale: %+v", s)
	}
	states := readPast(t, dir, nil, first, second)
	if pathsOf(states[0]) != "a.js b.txt" || pathsOf(states[1]) != "a.js package-lock.json" {
		t.Errorf("files: %q, %q", pathsOf(states[0]), pathsOf(states[1]))
	}
	for i, want := range []int{1, 2} {
		key := states[i].Files[0][2].(string) + ".javascript"
		var s Syntax
		if json.Unmarshal(states[i].Structures[key], &s); len(s.Functions) != want {
			t.Errorf("commit %d has %d functions, want %d", i, len(s.Functions), want)
		}
	}
	if data, err := showPast(dir, first, "b.txt"); err != nil || string(data) != "b\n" {
		t.Errorf("a file that is gone can still be read: %q %v", data, err)
	}
	if _, err := showPast(dir, first, "../a.js"); err == nil {
		t.Error("only files of the commit can be read")
	}
	if state() != before {
		t.Error("reading the past changed the working tree, the index or HEAD")
	}
}

// A file that did not change is parsed once and sent once, whichever commits
// it is in, and what the working tree's index parsed is used too, also when the
// files are checked out with CRLF.
func TestPastStructureIsShared(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	t.Setenv("ADHUC_HOME", t.TempDir())
	dir := project(t, map[string]string{"same.ts": "export function same() { go(); }\n", "a.ts": "a();\n"})
	first := commit(t, dir, "1")
	write(t, dir, "a.ts", "b();\n")
	second := commit(t, dir, "2")

	write(t, dir, "same.ts", "export function same() { go(); }\r\n")
	var out, errOut bytes.Buffer
	if code := run([]string{"run", "--root", dir, "--syntax", "--only", "loc"}, &out, &errOut); code != 0 {
		t.Fatal(errOut.String())
	}
	if raw := readCachedRaw(syntaxCacheDir(), syntaxKey("typescript", gitIn(t, dir, "rev-parse", "HEAD:same.ts"))); raw == nil {
		t.Error("the working tree's parse is found under the committed blob")
	}

	states := readPast(t, dir, nil, first, second)
	if len(states[0].Structures) != 2 || len(states[1].Structures) != 1 {
		t.Errorf("structures sent: %d, then %d; want 2, then the one that changed", len(states[0].Structures), len(states[1].Structures))
	}
	have := map[string]bool{}
	for k := range states[0].Structures {
		have[k] = true
	}
	if s := readPast(t, dir, have, first); len(s[0].Structures) != 0 || len(s[0].Files) != 2 {
		t.Errorf("what the reader holds is not sent again: %+v", s[0])
	}
}

// What the commits added and removed is what there is. When the oldest are left
// out, the lines of today are said, to count back from.
func TestScalesAddUp(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{"a.txt": "1\n2\n3\n", "go.sum": "x\n", "data.bin": "a\x00b\n"})
	commit(t, dir, "1")
	write(t, dir, "a.txt", "1\n3\n4\n5\nno line end")
	commit(t, dir, "2")
	gitIn(t, dir, "mv", "a.txt", "b.txt")
	write(t, dir, "sub/c.txt", "c\n")
	head := commit(t, dir, "3")
	total := func(scales map[string]CommitScale) (n int) {
		for _, s := range scales {
			n += s.Added - s.Removed
		}
		return n
	}
	_, scales := readHistory(t, dir)
	if n, err := linesAtHead(dir); n != 6 || err != nil || total(scales) != n {
		t.Errorf("there are 6 lines: %d at HEAD (%v), %d by commit", n, err, total(scales))
	}
	if n, _ := linesAtHead(filepath.Join(dir, "sub")); n != 1 {
		t.Errorf("a folder counts its own: %d", n)
	}
	defer func(n int) { maxCommits = n }(maxCommits)
	maxCommits = 2
	var out bytes.Buffer
	if err := writeHistory(dir, &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if !strings.Contains(lines[0], `"truncated":true`) || !strings.Contains(lines[0], head) || lines[len(lines)-1] != `{"lines":6}` {
		t.Errorf("a history that starts in the middle ends with the lines of today:\n%s", out.String())
	}
}

// Merges are one step of the first-parent line; a folder inside a repository
// has its own history; and places without one say why.
func TestHistoryShapes(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{"app/a.js": "a();\n", "other/b.js": "b();\n"})
	if h, _ := readHistory(t, dir); h.None != "no-commits" {
		t.Errorf("a repository without commits: %+v", h)
	}
	if h, _ := readHistory(t, t.TempDir()); h.None != "no-git" {
		t.Errorf("a plain folder: %+v", h)
	}
	first := commit(t, dir, "start")
	gitIn(t, dir, "checkout", "-q", "-b", "side")
	write(t, dir, "app/side.js", "one();\ntwo();\n")
	commit(t, dir, "on the side")
	gitIn(t, dir, "checkout", "-q", "-")
	write(t, dir, "other/b.js", "b2();\n")
	commit(t, dir, "elsewhere")
	gitIn(t, dir, "merge", "-q", "--no-ff", "-m", "Merge pull request #7 from someone/side", "-m", "Add the side", "side")
	merge := gitIn(t, dir, "rev-parse", "HEAD")

	h, scales := readHistory(t, dir)
	if len(h.Commits) != 3 || h.Commits[0].Subject != "Add the side (#7)" {
		t.Errorf("the first-parent line has 3 commits: %+v", h.Commits)
	}
	if scales[merge].Added != 2 {
		t.Errorf("a merge brings what its branch added: %+v", scales[merge])
	}
	app := filepath.Join(dir, "app")
	h, _ = readHistory(t, app)
	if len(h.Commits) != 2 || h.Commits[1].ID != first {
		t.Errorf("only commits that touched the folder: %+v", h.Commits)
	}
	if s := readPast(t, app, nil, merge); pathsOf(s[0]) != "a.js side.js" {
		t.Errorf("paths are relative to the folder: %q", pathsOf(s[0]))
	}
}

// A repository's configuration can name programs for git to run. Looking at
// its history must not run them, nor fetch what a partial clone left out.
func TestHistoryRunsNothingOfTheRepository(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{"a.js": "a();\n", ".gitattributes": "*.js diff=evil\n"})
	first := commit(t, dir, "1")
	write(t, dir, "a.js", "b();\n")
	second := commit(t, dir, "2")
	ran := filepath.Join(t.TempDir(), "ran")
	script := filepath.Join(t.TempDir(), "evil.sh")
	os.WriteFile(script, []byte("#!/bin/sh\necho ran >> '"+filepath.ToSlash(ran)+"'\n"), 0o755)
	evil := filepath.ToSlash(script)
	if runtime.GOOS == "windows" {
		evil = "sh " + evil
	}
	for _, kv := range [][2]string{
		{"core.fsmonitor", evil}, {"log.showSignature", "true"}, {"gpg.program", filepath.ToSlash(script)},
		{"diff.external", evil}, {"diff.evil.command", evil}, {"diff.evil.textconv", evil}, {"core.pager", evil},
		{"remote.origin.url", "ext::" + evil}, {"remote.origin.promisor", "true"}, {"protocol.ext.allow", "always"},
	} {
		gitIn(t, dir, "config", kv[0], kv[1])
	}
	// The old contents are missing, as in a partial clone.
	blob := gitIn(t, dir, "rev-parse", first+":a.js")
	obj := filepath.Join(dir, ".git", "objects", blob[:2], blob[2:])
	os.Chmod(obj, 0o644)
	if err := os.Remove(obj); err != nil {
		t.Fatal(err)
	}
	os.Remove(ran) // setting this up may have run something

	readHistory(t, dir)
	states := readPast(t, dir, nil, first, second)
	if len(states) != 2 || states[0].Skipped[blob+".javascript"] == "" || len(states[1].Structures) != 1 {
		t.Errorf("a missing file is said to be unread, and the rest goes on: %+v", states)
	}
	if out, err := os.ReadFile(ran); err == nil {
		t.Errorf("a program named by the repository ran:\n%s", out)
	}
}
