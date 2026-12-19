package main

// The structure index: what Adhuc knows about the shape of a file below the
// file level. For TypeScript and JavaScript, a tree-sitter parse is reduced to
// functions and statements; each statement keeps the block it is in, its
// place in that block, the statement it is nested in, and the calls and
// assignments it makes itself. That is enough to place an observer's
// (path, line) inside a statement and a function, and to ask what follows a
// statement in its block, without passing syntax trees around.
//
// It is syntax, not semantics: "ctx.beginPath" is the text of a callee, not a
// resolved function. Nothing here claims more than the parse shows.

import (
	"bytes"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	ts "github.com/odvcencio/gotreesitter"
	"github.com/odvcencio/gotreesitter/grammars/javascript"
	"github.com/odvcencio/gotreesitter/grammars/tsx"
	"github.com/odvcencio/gotreesitter/grammars/typescript"
)

// syntaxFormat changes whenever what is extracted changes; it is part of the
// cache key, so an engine update never reads entries in an older shape.
const syntaxFormat = 1

// maxParseBytes: larger files (bundles, generated code) are not parsed. They
// are listed as skipped, so "no functions" is never claimed for them.
const maxParseBytes = 1 << 20

// parseTimeout and parseMemory bound one file's parse, inside the process
// limits of whoever parses it; extractTimeout bounds reducing the tree.
const (
	parseTimeout   = 3 * time.Second
	parseMemory    = 192 << 20
	extractTimeout = 2 * time.Second
)

// Bounds on what one file can make the index hold, whatever its shape:
// statements nested deeper than maxDepth belong to their ancestor at that
// depth, and one statement keeps at most maxFeatures calls and assignments.
const (
	maxDepth    = 64
	maxFeatures = 100
)

// Syntax is one file's structure.
type Syntax struct {
	Lang       string      `json:"lang"`
	Errors     int         `json:"errors,omitempty"` // syntax errors the parser recovered from
	Functions  []Function  `json:"functions"`
	Statements []Statement `json:"statements"`
}

// Function is a function, method, or arrow function with a block body.
// Arrow functions with an expression body (x => x.id) are not functions here:
// what they do belongs to the statement they are written in.
type Function struct {
	Name   string `json:"name"` // "" when it has none and none can be inferred
	Kind   string `json:"kind"` // function, arrow, method, getter, setter, constructor
	Line   int    `json:"line"`
	End    int    `json:"end"`
	Parent int    `json:"parent"` // enclosing function, -1 at the top level
	Params int    `json:"params"`
}

// Statement is one statement, in document order.
type Statement struct {
	Kind    string   `json:"kind"`
	Line    int      `json:"line"`
	End     int      `json:"end"`
	Fn      int      `json:"fn"`     // function whose body it is in, -1 at the top level of the file
	Parent  int      `json:"parent"` // statement it is nested in (same function), -1 at the top of a body
	Block   int      `json:"block"`  // the statement list it belongs to; numbered per file
	Depth   int      `json:"depth"`  // number of statements it is nested in
	Calls   []string `json:"calls,omitempty"`
	Assigns []string `json:"assigns,omitempty"`
	Text    string   `json:"text"` // its first line, trimmed
}

// syntaxLanguage returns the grammar for a file, or "" when Adhuc has none.
func syntaxLanguage(p string) string {
	base := strings.ToLower(path.Base(p))
	if strings.HasSuffix(base, ".d.ts") || strings.HasSuffix(base, ".min.js") {
		return ""
	}
	switch path.Ext(base) {
	case ".ts", ".mts", ".cts":
		return "typescript"
	case ".tsx":
		return "tsx"
	case ".js", ".jsx", ".mjs", ".cjs":
		return "javascript"
	}
	return ""
}

func grammar(lang string) *ts.Language {
	switch lang {
	case "typescript":
		return typescript.Language()
	case "tsx":
		return tsx.Language()
	case "javascript":
		return javascript.Language()
	}
	return nil
}

// errStoppedEarly: the parse hit its time or memory budget. A partial tree
// would make missing functions look like no functions, so it is not used.
var errStoppedEarly = errors.New("the parse did not finish within its time or memory budget")

// ParseSyntax parses src and reduces it to its structure. It never panics.
func ParseSyntax(lang string, src []byte) (s *Syntax, err error) {
	g := grammar(lang)
	if g == nil {
		return nil, fmt.Errorf("no grammar for %q", lang)
	}
	defer func() {
		if r := recover(); r != nil {
			if r == errStoppedEarly {
				s, err = nil, errStoppedEarly
				return
			}
			s, err = nil, fmt.Errorf("the parser failed: %v", r)
		}
	}()
	p := ts.NewParser(g)
	p.SetTimeoutMicros(uint64(parseTimeout / time.Microsecond))
	p.SetMemoryBudgetBytes(parseMemory)
	tree, err := p.Parse(src)
	if err != nil {
		return nil, err
	}
	defer tree.Release()
	// A tree whose error recovery was cut short by the timeout differs from
	// the full parse even though it reads as accepted; neither is used.
	if tree.ParseStoppedEarly() || tree.RetryStopReason() != ts.ParseStopNone {
		return nil, errStoppedEarly
	}
	x := &extractor{src: src, g: g, out: &Syntax{Lang: lang, Functions: []Function{}, Statements: []Statement{}}, deadline: time.Now().Add(extractTimeout)}
	root := tree.RootNode()
	x.countErrors(root)
	x.block(root, -1, -1, 0, true)
	return x.out, nil
}

type extractor struct {
	src      []byte
	g        *ts.Language
	out      *Syntax
	blocks   int
	steps    int
	deadline time.Time
}

// tick stops an extraction that takes too long (a pathological file).
func (x *extractor) tick() {
	x.steps++
	if x.steps&4095 == 0 && time.Now().After(x.deadline) {
		panic(errStoppedEarly)
	}
}

func (x *extractor) typ(n *ts.Node) string  { return n.Type(x.g) }
func (x *extractor) text(n *ts.Node) string { return n.Text(x.src) }
func (x *extractor) field(n *ts.Node, name string) *ts.Node {
	return n.ChildByFieldName(name, x.g)
}

func (x *extractor) countErrors(n *ts.Node) {
	if n.IsError() || n.IsMissing() {
		x.out.Errors++
	}
	if !n.HasError() && !n.IsMissing() {
		return
	}
	for i := 0; i < n.ChildCount(); i++ {
		x.countErrors(n.Child(i))
	}
}

func lines(n *ts.Node) (int, int) {
	start, end := int(n.StartPoint().Row)+1, int(n.EndPoint().Row)+1
	if n.EndPoint().Column == 0 && end > start {
		end--
	}
	return start, end
}

// block reads a statement list. container is a statement_block, the program,
// a switch case, or (when list is false) a single statement standing in for
// a block, as in `if (x) return;`.
func (x *extractor) block(container *ts.Node, fn, parent, depth int, list bool) {
	id := x.blocks
	x.blocks++
	if !list {
		x.statement(container, fn, parent, depth, id)
		return
	}
	skip := x.field(container, "value") // a switch case's label is not a statement
	for i := 0; i < container.NamedChildCount(); i++ {
		c := container.NamedChild(i)
		if c == skip || c.IsExtra() {
			continue
		}
		x.statement(c, fn, parent, depth, id)
	}
}

var statementKinds = map[string]string{
	"expression_statement":           "expression",
	"lexical_declaration":            "declaration",
	"variable_declaration":           "declaration",
	"if_statement":                   "if",
	"for_statement":                  "for",
	"for_in_statement":               "for",
	"while_statement":                "while",
	"do_statement":                   "do",
	"switch_statement":               "switch",
	"try_statement":                  "try",
	"return_statement":               "return",
	"throw_statement":                "throw",
	"break_statement":                "break",
	"continue_statement":             "continue",
	"function_declaration":           "function",
	"generator_function_declaration": "function",
	"class_declaration":              "class",
	"abstract_class_declaration":     "class",
	"import_statement":               "import",
	"export_statement":               "export",
	"labeled_statement":              "label",
	"statement_block":                "block",
	"type_alias_declaration":         "type",
	"interface_declaration":          "type",
	"enum_declaration":               "type",
	"ambient_declaration":            "type",
	"function_signature":             "type",
	"internal_module":                "namespace",
	"module":                         "namespace",
	// Not statements: comments and the like.
	"comment":         "",
	"html_comment":    "",
	"hash_bang_line":  "",
	"empty_statement": "",
}

// statement records one statement and everything in it: its own calls and
// assignments, the functions written inside it, and the statements nested in
// its blocks (each a block of its own).
func (x *extractor) statement(n *ts.Node, fn, parent, depth, block int) {
	t := x.typ(n)
	kind, known := statementKinds[t]
	if known && kind == "" {
		return
	}
	if !known {
		kind = "other"
	}
	start, end := lines(n)
	idx := len(x.out.Statements)
	x.tick()
	x.out.Statements = append(x.out.Statements, Statement{
		Kind: kind, Line: start, End: end, Fn: fn, Parent: parent, Block: block, Depth: depth, Text: firstLine(x.src[n.StartByte():min(int(n.EndByte()), int(n.StartByte())+512)]),
	})
	if isFunctionNode(t) {
		if body := x.field(n, "body"); body != nil && x.typ(body) == "statement_block" {
			x.function(n, body, fn)
			return
		}
	}
	// The parts of a statement that hold statements of their own.
	var nested []*ts.Node
	var module *ts.Node // a namespace written inside the statement
	add := func(c *ts.Node) {
		if c != nil {
			nested = append(nested, c)
		}
	}
	switch t {
	case "if_statement":
		add(x.field(n, "consequence"))
		add(x.field(n, "alternative"))
	case "for_statement", "for_in_statement", "while_statement", "do_statement", "with_statement", "labeled_statement", "internal_module", "module":
		add(x.field(n, "body"))
	case "try_statement":
		add(x.field(n, "body"))
		add(x.field(n, "handler"))
		add(x.field(n, "finalizer"))
	case "switch_statement":
		add(x.field(n, "body"))
	case "statement_block":
		add(n)
	case "expression_statement", "export_statement":
		// `namespace N { ... }` is written as an expression in TypeScript's
		// grammar; its body holds statements like any block.
		for i := 0; i < n.NamedChildCount(); i++ {
			c := n.NamedChild(i)
			if ct := x.typ(c); ct == "internal_module" || ct == "module" {
				if body := x.field(c, "body"); body != nil {
					add(body)
					module = c
				}
			}
		}
	}
	isNested := func(c *ts.Node) bool {
		for _, s := range nested {
			if s == c {
				return true
			}
		}
		return false
	}
	if t != "statement_block" {
		for i := 0; i < n.ChildCount(); i++ {
			c := n.Child(i)
			if c == module {
				for j := 0; j < c.ChildCount(); j++ {
					if cc := c.Child(j); !isNested(cc) {
						x.scan(cc, idx, fn)
					}
				}
				continue
			}
			if !isNested(c) {
				x.scan(c, idx, fn)
			}
		}
	}
	for _, c := range nested {
		if depth+1 >= maxDepth {
			// Too deep to keep apart: what is inside belongs to this statement.
			x.scan(c, idx, fn)
			continue
		}
		x.slot(c, fn, idx, depth+1)
	}
}

// slot reads the statements held by one part of a statement.
func (x *extractor) slot(n *ts.Node, fn, parent, depth int) {
	switch x.typ(n) {
	case "statement_block":
		x.block(n, fn, parent, depth, true)
	case "else_clause":
		for i := 0; i < n.NamedChildCount(); i++ {
			c := n.NamedChild(i)
			if x.typ(c) == "if_statement" {
				// `else if` continues the chain; it is not one level deeper.
				x.block(c, fn, parent, depth-1, false)
				continue
			}
			x.slot(c, fn, parent, depth)
		}
	case "catch_clause", "finally_clause":
		if b := x.field(n, "body"); b != nil {
			x.block(b, fn, parent, depth, true)
		}
	case "switch_body":
		for i := 0; i < n.NamedChildCount(); i++ {
			c := n.NamedChild(i)
			if t := x.typ(c); t == "switch_case" || t == "switch_default" {
				x.block(c, fn, parent, depth, true)
			}
		}
	default:
		if !n.IsExtra() {
			x.block(n, fn, parent, depth, false)
		}
	}
}

func isFunctionNode(t string) bool {
	switch t {
	case "function_declaration", "generator_function_declaration", "function_expression", "function", "generator_function", "arrow_function", "method_definition":
		return true
	}
	return false
}

// scan walks the expression parts of statement stmt (-1: none, as in a
// default parameter value), collecting its calls and assignments and turning
// functions with a block body into functions of their own.
func (x *extractor) scan(n *ts.Node, stmt, fn int) {
	if n.IsExtra() {
		return
	}
	x.tick()
	t := x.typ(n)
	if isFunctionNode(t) {
		body := x.field(n, "body")
		if body != nil && x.typ(body) == "statement_block" {
			x.function(n, body, fn)
			return
		}
	}
	if stmt >= 0 {
		s := &x.out.Statements[stmt]
		switch t {
		case "call_expression":
			if k := x.ref(x.field(n, "function"), 0); k != "" && k != "…" {
				s.Calls = appendOnce(s.Calls, k)
			}
		case "new_expression":
			if k := x.ref(x.field(n, "constructor"), 0); k != "" && k != "…" {
				s.Calls = appendOnce(s.Calls, "new "+k)
			}
		case "assignment_expression":
			if k := x.ref(x.field(n, "left"), 0); k != "" && k != "…" {
				s.Assigns = appendOnce(s.Assigns, k+" =")
				if lit := x.literal(x.field(n, "right")); lit != "" {
					s.Assigns = appendOnce(s.Assigns, k+" = "+lit)
				}
			}
		case "augmented_assignment_expression":
			if k := x.ref(x.field(n, "left"), 0); k != "" && k != "…" {
				op := "op="
				if o := x.field(n, "operator"); o != nil {
					op = x.text(o)
				}
				s.Assigns = appendOnce(s.Assigns, k+" "+op)
			}
		case "update_expression":
			if k := x.ref(x.field(n, "argument"), 0); k != "" && k != "…" {
				op := "++"
				if o := x.field(n, "operator"); o != nil && x.text(o) == "--" {
					op = "--"
				}
				s.Assigns = appendOnce(s.Assigns, k+op)
			}
		}
	}
	for i := 0; i < n.ChildCount(); i++ {
		x.scan(n.Child(i), stmt, fn)
	}
}

func appendOnce(list []string, s string) []string {
	if len(list) >= maxFeatures {
		return list
	}
	for _, v := range list {
		if v == s {
			return list
		}
	}
	return append(list, s)
}

// function records a function and reads its body as a block of its own.
// Its parameters are scanned for functions only (a default value's calls do
// not belong to any statement).
func (x *extractor) function(n, body *ts.Node, parent int) {
	start, end := lines(n)
	idx := len(x.out.Functions)
	name, kind := x.nameOf(n)
	x.out.Functions = append(x.out.Functions, Function{Name: name, Kind: kind, Line: start, End: end, Parent: parent, Params: x.params(n)})
	for i := 0; i < n.ChildCount(); i++ {
		if c := n.Child(i); c != body {
			x.scan(c, -1, idx)
		}
	}
	x.block(body, idx, -1, 0, true)
}

func (x *extractor) params(n *ts.Node) int {
	if p := x.field(n, "parameters"); p != nil {
		return p.NamedChildCount()
	}
	if x.field(n, "parameter") != nil {
		return 1
	}
	return 0
}

// nameOf names a function by what it is or where it is written: its own
// name, the variable, property, or field it is assigned to, or the call it is
// passed to (`addEventListener("click", …)`). Methods carry their class.
func (x *extractor) nameOf(n *ts.Node) (string, string) {
	t := x.typ(n)
	kind := "function"
	if t == "arrow_function" {
		kind = "arrow"
	}
	if t == "method_definition" {
		kind = "method"
		for i := 0; i < n.ChildCount(); i++ {
			switch x.text(n.Child(i)) {
			case "get":
				kind = "getter"
			case "set":
				kind = "setter"
			}
		}
		name := ""
		if nm := x.field(n, "name"); nm != nil {
			name = unquote(x.text(nm))
		}
		if name == "constructor" {
			kind = "constructor"
		}
		return x.qualify(n, name), kind
	}
	if nm := x.field(n, "name"); nm != nil {
		return x.text(nm), kind
	}
	p := n.Parent()
	for p != nil {
		switch x.typ(p) {
		case "parenthesized_expression", "as_expression", "satisfies_expression", "non_null_expression", "type_assertion":
			p = p.Parent()
			continue
		}
		break
	}
	if p == nil {
		return "", kind
	}
	switch x.typ(p) {
	case "variable_declarator":
		if nm := x.field(p, "name"); nm != nil && x.typ(nm) == "identifier" {
			return x.text(nm), kind
		}
	case "assignment_expression":
		if k := x.ref(x.field(p, "left"), 0); k != "…" {
			return k, kind
		}
	case "pair":
		if k := x.field(p, "key"); k != nil {
			return unquote(x.text(k)), kind
		}
	case "public_field_definition", "field_definition":
		if k := x.field(p, "name"); k != nil {
			return x.qualify(p, unquote(x.text(k))), kind
		}
		if k := x.field(p, "property"); k != nil {
			return x.qualify(p, unquote(x.text(k))), kind
		}
	case "arguments":
		if call := p.Parent(); call != nil {
			callee := x.field(call, "function")
			if callee == nil {
				callee = x.field(call, "constructor")
			}
			name := x.ref(callee, 0)
			if first := p.NamedChild(0); first != nil && first != n && x.typ(first) == "string" && len(x.text(first)) <= 32 {
				return name + "(" + x.text(first) + ", …)", kind
			}
			return name + "(…)", kind
		}
	case "export_statement":
		return "default", kind
	}
	return "", kind
}

// qualify prefixes a class member with its class name.
func (x *extractor) qualify(member *ts.Node, name string) string {
	body := member.Parent()
	if body == nil || x.typ(body) != "class_body" {
		return name
	}
	class := body.Parent()
	if class == nil {
		return name
	}
	if nm := x.field(class, "name"); nm != nil {
		return x.text(nm) + "." + name
	}
	if p := class.Parent(); p != nil && x.typ(p) == "variable_declarator" {
		if nm := x.field(p, "name"); nm != nil {
			return x.text(nm) + "." + name
		}
	}
	return name
}

// ref writes an expression the way it is referred to: a chain of names,
// with calls as () and indexing as [] (`ctx.beginPath`, `items[].render`,
// `fetch().then`). What has no name is "…".
func (x *extractor) ref(n *ts.Node, depth int) string {
	if n == nil || depth > 12 {
		return "…"
	}
	var s string
	switch x.typ(n) {
	case "identifier", "property_identifier", "private_property_identifier", "shorthand_property_identifier", "type_identifier", "statement_identifier":
		s = x.text(n)
	case "this", "super", "import":
		s = x.typ(n)
	case "member_expression":
		s = x.ref(x.field(n, "object"), depth+1) + "." + x.text(x.field(n, "property"))
	case "subscript_expression":
		s = x.ref(x.field(n, "object"), depth+1) + "[]"
	case "call_expression":
		s = x.ref(x.field(n, "function"), depth+1) + "()"
	case "new_expression":
		s = "new " + x.ref(x.field(n, "constructor"), depth+1) + "()"
	case "parenthesized_expression", "non_null_expression", "as_expression", "satisfies_expression", "await_expression", "type_assertion", "instantiation_expression":
		if c := n.NamedChild(0); c != nil {
			return x.ref(c, depth+1)
		}
		s = "…"
	case "string", "template_string":
		s = `""`
	default:
		s = "…"
	}
	return clip(s, 80)
}

// literal is the text of a literal value, or "" for anything else.
func (x *extractor) literal(n *ts.Node) string {
	if n == nil {
		return ""
	}
	switch x.typ(n) {
	case "true", "false", "null", "undefined", "number":
		return x.text(n)
	case "identifier":
		if x.text(n) == "undefined" {
			return "undefined"
		}
	case "string":
		if s := x.text(n); len(s) <= 32 && !strings.ContainsAny(s, "\n") {
			return s
		}
	case "template_string":
		if s := x.text(n); len(s) <= 32 && !strings.Contains(s, "${") && !strings.ContainsAny(s, "\n") {
			return s
		}
	case "unary_expression":
		if a := x.field(n, "argument"); a != nil && x.typ(a) == "number" {
			return strings.ReplaceAll(x.text(n), " ", "")
		}
	case "array":
		if n.NamedChildCount() == 0 {
			return "[]"
		}
	case "object":
		if n.NamedChildCount() == 0 {
			return "{}"
		}
	}
	return ""
}

func unquote(s string) string {
	if len(s) >= 2 && (s[0] == '"' || s[0] == '\'') && s[len(s)-1] == s[0] {
		return s[1 : len(s)-1]
	}
	return s
}

// firstLine is a statement's first line with its spacing collapsed, read
// from the start of its source (never the whole statement).
func firstLine(src []byte) string {
	if i := bytes.IndexByte(src, '\n'); i >= 0 {
		src = src[:i]
	}
	return clip(strings.Join(strings.Fields(string(src)), " "), 120)
}

// ---- the cache -----------------------------------------------------------
//
// A file's structure depends only on its language and contents, so it is
// kept under both, the contents named as git names them (blobID): a file that
// is the same at some commit is the same entry, without reading it (history.go).
// Entries never change once written; an edited file is a new entry. Entries
// not written for cacheTTL are removed, and the oldest ones past cacheMax.

const (
	cacheTTL = 14 * 24 * time.Hour
	cacheMax = 512 << 20
)

// unixLines makes a file checked out with CRLF the same as the LF one git
// stores. What is extracted does not depend on it.
func unixLines(src []byte) []byte {
	return bytes.ReplaceAll(src, []byte("\r\n"), []byte("\n"))
}

// blobID is the ID git gives to contents.
func blobID(src []byte) string {
	h := sha1.New()
	fmt.Fprintf(h, "blob %d\x00", len(src))
	h.Write(src)
	return hex.EncodeToString(h.Sum(nil))
}

func syntaxCacheDir() string {
	if d := os.Getenv("ADHUC_CACHE"); d != "" {
		return filepath.Join(d, "syntax")
	}
	d, err := os.UserCacheDir()
	if err != nil {
		return ""
	}
	return filepath.Join(d, "adhuc", "syntax")
}

func syntaxKey(lang, blob string) string {
	return sha256Hex([]byte(fmt.Sprintf("adhuc-syntax/%d/%s/%s/%s", syntaxFormat, EngineVersion, lang, blob)))
}

func sha256Hex(data []byte) string {
	h := sha256.Sum256(data)
	return hex.EncodeToString(h[:])
}

func cachePath(dir, key string) string { return filepath.Join(dir, key[:2], key+".json") }

// readCachedRaw returns an entry as it was written, checked for shape only:
// past states are passed on, not looked into.
func readCachedRaw(dir, key string) json.RawMessage {
	if dir == "" {
		return nil
	}
	data, err := os.ReadFile(cachePath(dir, key))
	if err != nil || !bytes.HasPrefix(data, []byte(`{"lang":`)) || !bytes.Contains(data, []byte(`"functions":[`)) || !bytes.Contains(data, []byte(`"statements":[`)) || !json.Valid(data) {
		return nil
	}
	return data
}

func readCached(dir, key string) *Syntax {
	if dir == "" {
		return nil
	}
	data, err := os.ReadFile(cachePath(dir, key))
	if err != nil {
		return nil
	}
	var s Syntax
	if json.Unmarshal(data, &s) != nil || s.Functions == nil || s.Statements == nil {
		return nil
	}
	return &s
}

func writeCached(dir, key string, s *Syntax) {
	if dir == "" {
		return
	}
	data, err := json.Marshal(s)
	if err != nil {
		return
	}
	sub := filepath.Join(dir, key[:2])
	if os.MkdirAll(sub, 0o755) != nil {
		return
	}
	tmp, err := os.CreateTemp(sub, key+".*.tmp")
	if err != nil {
		return
	}
	_, werr := tmp.Write(data)
	cerr := tmp.Close()
	if werr != nil || cerr != nil || os.Rename(tmp.Name(), cachePath(dir, key)) != nil {
		os.Remove(tmp.Name())
	}
}

// pruneCache removes old entries, at most once an hour.
func pruneCache(dir string) {
	if dir == "" {
		return
	}
	marker := filepath.Join(dir, "pruned")
	if st, err := os.Stat(marker); err == nil && time.Since(st.ModTime()) < time.Hour {
		return
	}
	os.MkdirAll(dir, 0o755)
	os.WriteFile(marker, nil, 0o644)
	type entry struct {
		path string
		size int64
		at   time.Time
	}
	var kept []entry
	total := int64(0)
	now := time.Now()
	subs, _ := os.ReadDir(dir)
	for _, sub := range subs {
		if !sub.IsDir() {
			continue
		}
		entries, _ := os.ReadDir(filepath.Join(dir, sub.Name()))
		for _, e := range entries {
			info, err := e.Info()
			if err != nil {
				continue
			}
			p := filepath.Join(dir, sub.Name(), e.Name())
			if now.Sub(info.ModTime()) > cacheTTL {
				os.Remove(p)
				continue
			}
			kept = append(kept, entry{p, info.Size(), info.ModTime()})
			total += info.Size()
		}
	}
	if total <= cacheMax {
		return
	}
	sort.Slice(kept, func(a, b int) bool { return kept[a].at.Before(kept[b].at) })
	for _, e := range kept {
		if total <= cacheMax/4*3 {
			break
		}
		if os.Remove(e.path) == nil {
			total -= e.size
		}
	}
}

// fileSyntax returns the structure of one workspace file's contents, from
// the cache when it is there. write says whether a parse is stored.
func fileSyntax(lang string, src []byte, cache string, write bool) (*Syntax, bool, error) {
	src = unixLines(src)
	key := syntaxKey(lang, blobID(src))
	if s := readCached(cache, key); s != nil {
		return s, true, nil
	}
	s, err := ParseSyntax(lang, src)
	if err != nil {
		return nil, false, err
	}
	if write {
		writeCached(cache, key, s)
	}
	return s, false, nil
}
