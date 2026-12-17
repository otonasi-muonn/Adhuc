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
	"time"
)

// project creates a git repository with the given files and returns its path.
func project(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	for name, body := range files {
		p := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if out, err := exec.Command("git", "-C", dir, "init", "-q").CombinedOutput(); err != nil {
		t.Fatalf("git init: %v %s", err, out)
	}
	return dir
}

// Observers run in child processes of this binary; in tests that is the test
// binary, so it has to answer the child command too.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == childCommand {
		os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
	}
	os.Exit(m.Run())
}

func runCode(t *testing.T, dir, code string) Result {
	t.Helper()
	ws, err := OpenWorkspace(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.Close() })
	return Run(ws, Observer{ID: "t", Source: "project", Code: []byte(code)}, 2*time.Second)
}

func TestAccessIsLimitedToWorkspaceFiles(t *testing.T) {
	outside := filepath.Join(t.TempDir(), "secret.txt")
	os.WriteFile(outside, []byte("secret"), 0o644)
	dir := project(t, map[string]string{
		"a.go":       "package a\n",
		".gitignore": ".env\n",
		".env":       "TOKEN=xyz\n",
	})
	link := filepath.Join(dir, "link.txt")
	hasLink := os.Symlink(outside, link) == nil

	res := runCode(t, dir, `
def observe():
    return {"kind": "table", "columns": ["path"], "rows": [[p] for p in files()]}
`)
	if res.Status != "ok" {
		t.Fatal(res.Error)
	}
	listed := map[string]bool{}
	for _, r := range res.Observations[0]["rows"].([]any) {
		listed[r.([]any)[0].(string)] = true
	}
	if !listed["a.go"] || !listed[".gitignore"] {
		t.Errorf("expected workspace files to be listed, got %v", listed)
	}
	if listed[".env"] || listed["link.txt"] {
		t.Errorf("ignored files and links leaving the workspace must not be listed, got %v", listed)
	}

	denied := []string{"../secret.txt", outside, ".env", "a.go/../../x", ".git/config"}
	if hasLink {
		denied = append(denied, "link.txt")
	}
	for _, p := range denied {
		res := runCode(t, dir, "def observe():\n    return {\"kind\": \"metric\", \"value\": read("+jsonString(p)+")}\n")
		if res.Status != "error" || !strings.Contains(res.Error, "not a file in this workspace") {
			t.Errorf("read(%q) should be denied, got status=%s error=%q obs=%v", p, res.Status, res.Error, res.Observations)
		}
	}
}

// What is visible never silently grows: a repository git cannot list is not
// observed at all, and outside git hidden files stay hidden.
func TestScopeDoesNotWiden(t *testing.T) {
	broken := t.TempDir()
	os.WriteFile(filepath.Join(broken, ".git"), []byte("gitdir: does-not-exist\n"), 0o644)
	os.WriteFile(filepath.Join(broken, ".env"), []byte("TOKEN=xyz\n"), 0o644)
	if ws, err := OpenWorkspace(broken); err == nil {
		ws.Close()
		t.Fatalf("a repository git cannot list must not fall back to a directory walk; got files %v", ws.files)
	}

	plain := t.TempDir()
	for _, f := range []string{"a.go", ".env", ".ssh/id_rsa", "node_modules/x/i.js", "src/b.go"} {
		p := filepath.Join(plain, filepath.FromSlash(f))
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, []byte("x\n"), 0o644)
	}
	ws, err := OpenWorkspace(plain)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	if ws.Scope.Mode != "walk" || strings.Join(ws.files, ",") != "a.go,src/b.go" {
		t.Errorf("outside git only non-hidden files should be visible, got mode=%s files=%v", ws.Scope.Mode, ws.files)
	}
}

func TestFailuresAreIsolatedAndReported(t *testing.T) {
	dir := project(t, map[string]string{"a.go": "x\n"})
	ws, _ := OpenWorkspace(dir)
	defer ws.Close()
	obs := []Observer{
		{ID: "loop", Code: []byte("def observe():\n    while True:\n        pass\n")},
		// A builtin the interpreter cannot interrupt; only killing the process stops it.
		{ID: "stuck", Code: []byte("def observe():\n    s = 'a' * 20000000\n    for i in range(1000):\n        s = re.sub('a', 'a', s)\n")},
		{ID: "hog", Code: []byte("def observe():\n    xs = []\n    for i in range(100000000):\n        xs.append('x' * 1000)\n")},
		{ID: "crash", Code: []byte("def observe():\n    return 1 // 0\n")},
		{ID: "syntax", Code: []byte("def observe(:\n")},
		{ID: "missing", Code: []byte("x = 1\n")},
		{ID: "none", Code: []byte("def observe():\n    pass\n")},
		{ID: "good", Code: []byte("def observe():\n    print('hi')\n    return {\"kind\": \"metric\", \"value\": len(files())}\n")},
	}
	if runtime.GOOS == "windows" {
		// One sudden 4 GB allocation: only the OS-level cap (Windows only so far)
		// stops this reliably.
		obs = append(obs, Observer{ID: "spike", Code: []byte("def observe():\n    return {\"kind\": \"metric\", \"value\": len([0] * (1 << 28))}\n")})
	}
	killGrace = 500 * time.Millisecond
	start := time.Now()
	results := RunAll(ws, obs, Limits{Timeout: 300 * time.Millisecond, MemoryMB: 64})
	if time.Since(start) > 5*time.Second {
		t.Fatalf("limits did not stop the runaway observers in time (%s)", time.Since(start))
	}
	want := map[string]string{
		"loop":    "timed out",
		"stuck":   "timed out",
		"hog":     "more than 64 MB",
		"spike":   "more than 64 MB",
		"crash":   "division by zero",
		"syntax":  "syntax.star:1", // parse errors point at the line
		"missing": "def observe()",
		"none":    "returned None",
	}
	for _, r := range results {
		if r.ID == "good" {
			if r.Status != "ok" || r.Observations[0]["value"] != float64(1) || len(r.Logs) != 1 {
				t.Errorf("good observer was affected: %+v", r)
			}
			continue
		}
		if r.Status != "error" || !strings.Contains(r.Error, want[r.ID]) {
			t.Errorf("%s: want error containing %q, got status=%s error=%q", r.ID, want[r.ID], r.Status, r.Error)
		}
	}
}

func TestStandardValidation(t *testing.T) {
	dir := project(t, map[string]string{"a.go": "x\n", "src/a.go": "x\n", ".gitignore": ".env\n", ".env": "T=1\n"})
	invalid := map[string]string{
		`{"kind": "pie", "value": 1}`:                                              `kind: must be one of`,
		`{"kind": "bars", "items": []}`:                                            `replaced by "items"`,
		`{"kind": "metric", "value": 1, "lable": "x"}`:                             `unknown field "lable"`,
		`{"kind": "metric", "value": [1]}`:                                         `value: must be a number or a string`,
		`{"kind": "items", "items": [{"label": "a", "value": "3"}]}`:               `items[0].value: must be a number`,
		`{"kind": "items", "items": [{"value": 3}]}`:                               `items[0].label: required`,
		`{"kind": "items", "items": [{"label": "a", "value": 1, "path": "../x"}]}`: `items[0].path`,
		// One list, one meaning: values are all there or not at all.
		`{"kind": "items", "items": [{"label": "a", "value": 1}, {"label": "b"}]}`: `items[1].value: either every item has a value or none does`,
		// Output paths have the same scope as read(): no ignored or invisible files.
		`{"kind": "items", "items": [{"label": "m", "path": ".env"}]}`:        `not a file in this workspace`,
		`{"kind": "items", "items": [{"label": "m", "path": ".git/config"}]}`: `not a file in this workspace`,
		`{"kind": "items", "items": [{"label": "m", "path": "C:/x.go"}]}`:     `not a file in this workspace`,
		`{"kind": "table", "columns": ["a", "b"], "rows": [["x"]]}`:           `rows[0]: must be a list of 2 values`,
		`{"kind": "items", "items": [{"label": "m", "severity": "fatal"}]}`:   `severity`,
		`{"kind": "items", "items": [{"label": "m", "line": 0}]}`:             `line: must be an integer >= 1`,
		`[{"kind": "metric", "value": 1}, 3]`:                                 `result[1]: must be a dict`,
		`[{"kind": "metric", "value": 1}, skip("x")]`:                         `return skip(...) on its own`,
		`{"kind": "metric", "value": float("nan")}`:                           `not a finite number`,
		`{"kind": "metric", "value": files}`:                                  `cannot be part of an observation`,
	}
	for ret, want := range invalid {
		res := runCode(t, dir, "def observe():\n    return "+ret+"\n")
		if res.Status != "error" || !strings.Contains(res.Error, want) {
			t.Errorf("return %s: want error containing %q, got status=%s error=%q", ret, want, res.Status, res.Error)
		}
	}

	res := runCode(t, dir, `
def observe():
    return [
        {"kind": "metric", "label": "n", "value": 2.5, "unit": "x"},
        {"kind": "items", "unit": "lines", "items": [{"label": "f", "value": i, "path": "src\\a.go", "line": 1} for i in range(2500)]},
        {"kind": "items", "items": [{"label": "m"}, {"label": "w", "path": "a.go", "severity": "warning"}]},
    ]
`)
	if res.Status != "ok" {
		t.Fatal(res.Error)
	}
	list := res.Observations[1]
	items := list["items"].([]any)
	if len(items) != maxEntries || list["truncated"] != true {
		t.Errorf("items should be truncated to %d, got %d truncated=%v", maxEntries, len(items), list["truncated"])
	}
	if p := items[0].(map[string]any)["path"]; p != "src/a.go" {
		t.Errorf("path should be normalized to slashes, got %v", p)
	}
	// Without a severity an item is plain data, not a finding.
	if sev, ok := res.Observations[2]["items"].([]any)[0].(map[string]any)["severity"]; ok {
		t.Errorf("severity must not be invented, got %v", sev)
	}

	// skip() is its own status with the observer's reason, not a result of zero.
	res = runCode(t, dir, "def observe():\n    return skip(\"no package.json\")\n")
	if res.Status != "skipped" || res.Reason != "no package.json" {
		t.Errorf("skip: got status=%s reason=%q error=%q", res.Status, res.Reason, res.Error)
	}
}

// The whole loop through the CLI: builtins observe a real project, an added
// observer appears without touching the engine, and a project observer
// replaces one with the same ID from the user directory.
func TestRunCommand(t *testing.T) {
	dir := project(t, map[string]string{
		"main.go":           "package main\n\nfunc main() {}\n",
		"web/app.ts":        "a\nb\nc\nd\n",
		"package-lock.json": strings.Repeat("{}\n", 1000),
		"package.json":      `{"dependencies": {"react": "^18.0.0"}, "devDependencies": {"vite": "5.0.0"}}`,
	})
	home := t.TempDir()
	t.Setenv("ADHUC_HOME", home)
	userDir := filepath.Join(home, "observers")
	projDir := filepath.Join(dir, ".adhuc", "observers")
	os.MkdirAll(userDir, 0o755)
	os.MkdirAll(projDir, 0o755)
	os.WriteFile(filepath.Join(userDir, "count.star"), []byte("def observe():\n    return {\"kind\": \"metric\", \"value\": \"user\"}\n"), 0o644)
	os.WriteFile(filepath.Join(userDir, "mine.star"), []byte("title = \"Mine\"\ndef observe():\n    return {\"kind\": \"metric\", \"value\": len(files(\"*.ts\"))}\n"), 0o644)
	os.WriteFile(filepath.Join(projDir, "count.star"), []byte("def observe():\n    return {\"kind\": \"metric\", \"value\": \"project\"}\n"), 0o644)

	var stdout, stderr bytes.Buffer
	if code := run([]string{"run", "--root", dir}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit %d: %s", code, stderr.String())
	}
	var report struct {
		Version   int
		Observers []struct {
			ID, Source, Title, Status, Error string
			Observations                     []map[string]any
		}
	}
	if err := json.Unmarshal(stdout.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	got := map[string]int{}
	for i, o := range report.Observers {
		if o.Status != "ok" {
			t.Errorf("%s failed: %s", o.ID, o.Error)
		}
		got[o.ID] = i
	}
	byID := func(id string) (src string, obs []map[string]any) {
		i, ok := got[id]
		if !ok {
			t.Fatalf("observer %q missing from %v", id, got)
		}
		return report.Observers[i].Source, report.Observers[i].Observations
	}

	_, loc := byID("loc")
	// 3 lines of Go + 4 of TypeScript; the lock file is not code, and the
	// project's own observers (.adhuc/) are not part of the project
	if loc[0]["value"] != float64(7) {
		t.Errorf("loc total = %v, want 7", loc[0]["value"])
	}
	_, deps := byID("dependencies")
	if deps[0]["value"] != float64(2) {
		t.Errorf("direct dependencies = %v, want 2", deps[0]["value"])
	}
	if src, obs := byID("mine"); src != "user" || obs[0]["value"] != float64(1) {
		t.Errorf("user observer: source=%s obs=%v", src, obs)
	}
	if src, obs := byID("count"); src != "project" || obs[0]["value"] != "project" {
		t.Errorf("project observer should override the user one: source=%s obs=%v", src, obs)
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// "Found nothing" and "looked at nothing" must be distinguishable, and the
// engine, not the observer, says which one it was.
func TestCoverageIsMeasured(t *testing.T) {
	dir := project(t, map[string]string{"a.go": "x\n", "b.go": "y\n"})
	cases := map[string]Coverage{
		`len(files("*.rs"))`:               {Listed: 0, Read: 0},
		`len(files("*.go"))`:               {Listed: 2, Read: 0},
		`len(read("a.go") + read("a.go"))`: {Listed: 0, Read: 1},
	}
	for expr, want := range cases {
		res := runCode(t, dir, "def observe():\n    return {\"kind\": \"metric\", \"value\": "+expr+"}\n")
		if res.Status != "ok" || res.Coverage == nil || *res.Coverage != want {
			t.Errorf("%s: want coverage %+v, got status=%s error=%q coverage=%+v", expr, want, res.Status, res.Error, res.Coverage)
		}
	}
}
