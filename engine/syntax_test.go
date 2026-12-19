package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The shape the comparison in the viewer depends on: each statement knows
// its block, its place in it, and what it is nested in. These are the four
// ctx.beginPath() of Adhuc 0.2's map: the same count of arc() and of
// stroke()/fill() (3 of 4 each), in different places.
const canvasFixture = `function arcBand(ctx, r0, r1, a0, a1) {
  ctx.beginPath();
  ctx.arc(0, 0, r1, a0, a1);
  ctx.arc(0, 0, r0, a1, a0, true);
  ctx.closePath();
}

function draw() {
  for (const r of rings) {
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  for (let i = 0; i < 120; i++) {
    const a = i / 120;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a), Math.sin(a));
    ctx.stroke();
  }
  if (done) {
    state.isLoading = false;
    sendDone();
  }
  window.addEventListener("message", (ev) => {
    ctx.beginPath();
    ctx.arc(x, y, 2, 0, 7);
    ctx.fill();
  });
}

class View {
  render() { this.paint(); }
  get size() { return 1; }
}
`

func parseFixture(t *testing.T, lang, src string) *Syntax {
	t.Helper()
	s, err := ParseSyntax(lang, []byte(src))
	if err != nil {
		t.Fatal(err)
	}
	if s.Errors != 0 {
		t.Fatalf("fixture should parse without errors, got %d", s.Errors)
	}
	return s
}

func TestSyntaxStructure(t *testing.T) {
	s := parseFixture(t, "javascript", canvasFixture)
	names := map[string]Function{}
	for _, f := range s.Functions {
		names[f.Name] = f
	}
	for _, want := range []string{"arcBand", "draw", `window.addEventListener("message", …)`, "View.render", "View.size"} {
		if _, ok := names[want]; !ok {
			t.Errorf("function %q not found; have %v", want, keys(names))
		}
	}
	if f := names["arcBand"]; f.Line != 1 || f.End != 6 || f.Params != 5 {
		t.Errorf("arcBand: got %+v", f)
	}
	if names["View.size"].Kind != "getter" || names["View.render"].Kind != "method" {
		t.Errorf("method kinds: render=%s size=%s", names["View.render"].Kind, names["View.size"].Kind)
	}
	cb := names[`window.addEventListener("message", …)`]
	if s.Functions[cb.Parent].Name != "draw" {
		t.Errorf("the callback is written inside draw, got parent %d", cb.Parent)
	}

	// For each beginPath: the calls that follow it in its own block.
	var sites []int
	for i, st := range s.Statements {
		if has(st.Calls, "ctx.beginPath") {
			sites = append(sites, i)
		}
	}
	if len(sites) != 4 {
		t.Fatalf("want 4 ctx.beginPath() statements, got %d", len(sites))
	}
	following := func(i int) []string {
		var out []string
		for j := i + 1; j < len(s.Statements); j++ {
			st := s.Statements[j]
			if st.Block == s.Statements[i].Block {
				out = append(out, st.Calls...)
			}
		}
		return out
	}
	want := [][2]bool{{true, false}, {true, true}, {false, true}, {true, true}} // arc, stroke|fill
	for k, i := range sites {
		f := following(i)
		got := [2]bool{has(f, "ctx.arc"), has(f, "ctx.stroke") || has(f, "ctx.fill")}
		if got != want[k] {
			t.Errorf("beginPath #%d (line %d): arc/stroke-or-fill = %v, want %v (following: %v)", k+1, s.Statements[i].Line, got, want[k], f)
		}
	}
	// Statements in a loop body are one level down and point at the loop.
	loop := s.Statements[sites[1]]
	if loop.Depth != 1 || s.Statements[loop.Parent].Kind != "for" {
		t.Errorf("beginPath in a for body: depth=%d parent kind=%s", loop.Depth, s.Statements[loop.Parent].Kind)
	}
	// Statements in the callback belong to the callback, not to draw.
	last := s.Statements[sites[3]]
	if s.Functions[last.Fn].Name != cb.Name || last.Parent != -1 || last.Depth != 0 {
		t.Errorf("callback statement: fn=%d parent=%d depth=%d", last.Fn, last.Parent, last.Depth)
	}
	// Assignments keep literal values, so "= false" and "= true" can be told apart.
	for _, st := range s.Statements {
		if strings.HasPrefix(st.Text, "state.isLoading") && !(has(st.Assigns, "state.isLoading =") && has(st.Assigns, "state.isLoading = false")) {
			t.Errorf("assigns: %v", st.Assigns)
		}
	}
}

func TestSyntaxTypeScriptAndRecovery(t *testing.T) {
	s := parseFixture(t, "tsx", `export const App = ({ id }: { id: string }) => {
  const [v, setV] = useState<number>(0);
  useEffect(() => { fetch("/a").then((r) => r.json()).then(setV); }, [id]);
  return <div onClick={() => setV(v + 1)}>{v}</div>;
};
`)
	if len(s.Functions) != 2 || s.Functions[0].Name != "App" || s.Functions[1].Name != "useEffect(…)" {
		t.Errorf("functions: %+v", s.Functions)
	}
	var calls []string
	for _, st := range s.Statements {
		calls = append(calls, st.Calls...)
	}
	for _, c := range []string{"useState", "useEffect", "fetch().then().then", "fetch().then", "fetch", "r.json", "setV"} {
		if !has(calls, c) {
			t.Errorf("call %q not found in %v", c, calls)
		}
	}
	// A file with an error still gives its structure, and says it had one.
	broken, err := ParseSyntax("typescript", []byte("function ok() { a(); }\nfunction bad( { b(); \n"))
	if err != nil {
		t.Fatal(err)
	}
	if broken.Errors == 0 || len(broken.Functions) == 0 || broken.Functions[0].Name != "ok" {
		t.Errorf("recovered parse: errors=%d functions=%+v", broken.Errors, broken.Functions)
	}
}

// The index is part of a report when asked for; files Adhuc does not parse
// are listed with the reason, never left out silently; a second run reads
// unchanged files from the cache; and when the indexer fails, the
// observers still run.
func TestSyntaxIndexInReport(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	t.Setenv("ADHUC_HOME", t.TempDir())
	big := "var x = 1;\n" + strings.Repeat("// padding padding padding padding padding\n", maxParseBytes/40)
	dir := project(t, map[string]string{
		"src/app.ts":     canvasFixture,
		"src/types.d.ts": "export type A = string;\n",
		"dist/bundle.js": big,
		"main.go":        "package main\n",
	})
	runReport := func() Report {
		var out, errOut bytes.Buffer
		if code := run([]string{"run", "--root", dir, "--syntax", "--only", "loc"}, &out, &errOut); code != 0 {
			t.Fatalf("run failed: %s", errOut.String())
		}
		var r Report
		if err := json.Unmarshal(out.Bytes(), &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	var idx SyntaxIndex
	r := runReport()
	if err := json.Unmarshal(r.Syntax, &idx); err != nil {
		t.Fatal(err)
	}
	if idx.Status != "ok" || len(idx.Files) != 1 || idx.Files[0].Path != "src/app.ts" || len(idx.Files[0].Functions) < 4 {
		t.Fatalf("index: status=%s files=%v error=%s", idx.Status, idx.Files, idx.Error)
	}
	if len(idx.Skipped) != 1 || idx.Skipped[0].Path != "dist/bundle.js" || !strings.Contains(idx.Skipped[0].Reason, "larger than") {
		t.Errorf("the large file must be listed as skipped, got %+v", idx.Skipped)
	}
	if idx.Cached != 0 {
		t.Errorf("first run cannot come from the cache, got %d", idx.Cached)
	}
	json.Unmarshal(runReport().Syntax, &idx)
	if idx.Cached != 1 {
		t.Errorf("an unchanged file should come from the cache, got cached=%d", idx.Cached)
	}

	old, grace := syntaxLimits, killGrace
	syntaxLimits, killGrace = Limits{Timeout: time.Nanosecond, MemoryMB: 64}, 0
	defer func() { syntaxLimits, killGrace = old, grace }()
	r = runReport()
	json.Unmarshal(r.Syntax, &idx)
	if idx.Status != "error" || !strings.Contains(idx.Error, "stopped") {
		t.Errorf("an indexer over its limit is an error of the index, got status=%s error=%q", idx.Status, idx.Error)
	}
	if len(r.Observers) != 1 || r.Observers[0].Status != "ok" {
		t.Errorf("observers run without the index, got %+v", r.Observers)
	}
}

func TestSyntaxForObservers(t *testing.T) {
	t.Setenv("ADHUC_CACHE", t.TempDir())
	dir := project(t, map[string]string{
		"src/app.js": canvasFixture,
		"main.go":    "package main\n",
		"big.ts":     "let x = 1;\n" + strings.Repeat("// padding padding padding padding padding\n", maxParseBytes/40),
	})
	res := runCode(t, dir, `
def observe():
    s = syntax("src/app.js")
    if syntax("main.go") != None:
        fail("Go has no structure here")
    if syntax("big.ts") != None:
        fail("too large to parse")
    items = []
    for st in s.statements:
        if "ctx.beginPath" in st.calls:
            fn = s.functions[st.function]
            items.append({"label": fn.name, "path": "src/app.js", "line": st.line, "key": fn.name})
    return {"kind": "items", "items": items}
`)
	if res.Status != "ok" {
		t.Fatal(res.Error)
	}
	items := res.Observations[0]["items"].([]any)
	if len(items) != 4 || items[0].(map[string]any)["key"] != "arcBand" {
		t.Errorf("items: %v", items)
	}
	if len(res.Unparsed) != 1 || res.Unparsed[0] != "big.ts" {
		t.Errorf("a file whose structure could not be read is recorded, got %v", res.Unparsed)
	}
	if res.Coverage == nil || res.Coverage.Read != 2 {
		t.Errorf("syntax() counts as reading a file, got %+v", res.Coverage)
	}
	res = runCode(t, dir, "def observe():\n    return syntax(\"../outside.ts\")\n")
	if res.Status != "error" || !strings.Contains(res.Error, "not a file in this workspace") {
		t.Errorf("syntax() is limited to workspace files, got %s %q", res.Status, res.Error)
	}
	res = runCode(t, dir, "def observe():\n    return {\"kind\": \"items\", \"items\": [{\"label\": \"a\", \"key\": 3}]}\n")
	if res.Status != "error" || !strings.Contains(res.Error, "key: must be a non-empty string") {
		t.Errorf("key must be a string, got %s %q", res.Status, res.Error)
	}
}

func TestSyntaxCacheIgnoresDamage(t *testing.T) {
	dir := t.TempDir()
	src := []byte("function f() { g(); }\n")
	key := syntaxKey("javascript", blobID(src))
	os.MkdirAll(filepath.Join(dir, key[:2]), 0o755)
	os.WriteFile(filepath.Join(dir, key[:2], key+".json"), []byte("{not json"), 0o644)
	s, cached, err := fileSyntax("javascript", src, dir, true)
	if err != nil || cached || len(s.Functions) != 1 {
		t.Fatalf("a damaged entry is parsed again: cached=%v err=%v s=%+v", cached, err, s)
	}
	if _, cached, _ = fileSyntax("javascript", src, dir, false); !cached {
		t.Errorf("the parse replaces the damaged entry")
	}
}

func has(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

func keys(m map[string]Function) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	return out
}

// Shapes found in review: namespace bodies are blocks, `else if` chains are
// flat, the operator of an update is its own, and a file nested beyond
// reason is bounded instead of growing the index with its depth.
func TestSyntaxShapes(t *testing.T) {
	s := parseFixture(t, "typescript", `namespace N { a(); b(); }
function f(x: number) {
  if (x === 1) { one(); }
  else if (x === 2) { two(); }
  else if (x === 3) { three(); }
  a[i--]++;
}
`)
	byText := map[string]Statement{}
	for _, st := range s.Statements {
		byText[st.Text] = st
	}
	if a, b := byText["a();"], byText["b();"]; a.Block != b.Block || a.Parent != 0 || a.Depth != 1 {
		t.Errorf("namespace body: a=%+v b=%+v", a, b)
	}
	for _, text := range []string{"two();", "three();"} {
		if d := byText[text].Depth; d != 1 {
			t.Errorf("%s in an else-if chain: depth %d, want 1", text, d)
		}
	}
	if got := byText["a[i--]++;"].Assigns; !has(got, "a[]++") || !has(got, "i--") {
		t.Errorf("update operators: %v", got)
	}

	deep := strings.Repeat("if (x) {\n", 200) + "y();\n" + strings.Repeat("}\n", 200)
	d := parseFixture(t, "javascript", deep)
	max := 0
	for _, st := range d.Statements {
		max = maxInt(max, st.Depth)
	}
	if max >= maxDepth || len(d.Statements) > maxDepth+1 {
		t.Errorf("nesting is bounded: depth %d, %d statements", max, len(d.Statements))
	}
	if last := d.Statements[len(d.Statements)-1]; !has(last.Calls, "y") {
		t.Errorf("what is deeper than the bound belongs to the statement at the bound: %+v", last)
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
