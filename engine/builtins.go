package main

import (
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/bmatcuk/doublestar/v4"
	"go.starlark.net/lib/json"
	"go.starlark.net/starlark"
	"go.starlark.net/starlarkstruct"
)

// predeclared is everything an observer can reach. There is no other way to
// touch the file system, the network, the clock, or the environment.
func predeclared(ws *Workspace) starlark.StringDict {
	return starlark.StringDict{
		"files": starlark.NewBuiltin("files", func(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
			if len(kwargs) > 0 {
				return nil, fmt.Errorf("%s: unexpected keyword arguments", b.Name())
			}
			patterns := make([]string, len(args))
			for i, a := range args {
				s, ok := starlark.AsString(a)
				if !ok || !doublestar.ValidatePattern(s) {
					return nil, fmt.Errorf("%s: argument %d must be a glob pattern string, got %s", b.Name(), i+1, a)
				}
				patterns[i] = s
			}
			matched := ws.Files(patterns)
			values := make([]starlark.Value, len(matched))
			for i, p := range matched {
				values[i] = starlark.String(p)
			}
			return starlark.NewList(values), nil
		}),
		"read": starlark.NewBuiltin("read", func(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
			var p string
			if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &p); err != nil {
				return nil, err
			}
			text, err := ws.Read(p)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", b.Name(), err)
			}
			return starlark.String(text), nil
		}),
		"syntax": starlark.NewBuiltin("syntax", func(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
			var p string
			if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &p); err != nil {
				return nil, err
			}
			v, err := ws.Syntax(p)
			if err != nil {
				return nil, fmt.Errorf("%s: %w", b.Name(), err)
			}
			return v, nil
		}),
		"skip": skipBuiltin,
		"json": json.Module,
		"re":   reModule,
	}
}

// syntaxValue turns a file's structure into what an observer sees: a frozen
// struct, so that one observer's calls share it safely.
func syntaxValue(s *Syntax) starlark.Value {
	fns := make([]starlark.Value, len(s.Functions))
	for i, f := range s.Functions {
		fns[i] = starlarkstruct.FromStringDict(starlarkstruct.Default, starlark.StringDict{
			"name": starlark.String(f.Name), "kind": starlark.String(f.Kind),
			"line": starlark.MakeInt(f.Line), "end": starlark.MakeInt(f.End),
			"parent": starlark.MakeInt(f.Parent), "params": starlark.MakeInt(f.Params),
		})
	}
	stmts := make([]starlark.Value, len(s.Statements))
	for i, st := range s.Statements {
		stmts[i] = starlarkstruct.FromStringDict(starlarkstruct.Default, starlark.StringDict{
			"kind": starlark.String(st.Kind), "line": starlark.MakeInt(st.Line), "end": starlark.MakeInt(st.End),
			"function": starlark.MakeInt(st.Fn), "parent": starlark.MakeInt(st.Parent), "block": starlark.MakeInt(st.Block),
			"depth": starlark.MakeInt(st.Depth), "calls": stringList(st.Calls), "assigns": stringList(st.Assigns),
			"text": starlark.String(st.Text),
		})
	}
	v := starlarkstruct.FromStringDict(starlarkstruct.Default, starlark.StringDict{
		"lang": starlark.String(s.Lang), "errors": starlark.MakeInt(s.Errors),
		"functions": starlark.NewList(fns), "statements": starlark.NewList(stmts),
	})
	v.Freeze()
	return v
}

func stringList(list []string) *starlark.List {
	out := make([]starlark.Value, len(list))
	for i, s := range list {
		out[i] = starlark.String(s)
	}
	return starlark.NewList(out)
}

// re uses Go's RE2 syntax: linear time, no backreferences or lookaround.
var reModule = &starlarkstruct.Module{
	Name: "re",
	Members: starlark.StringDict{
		"findall": starlark.NewBuiltin("re.findall", reFindall),
		"search":  starlark.NewBuiltin("re.search", reSearch),
		"sub":     starlark.NewBuiltin("re.sub", reSub),
	},
}

var reCache sync.Map // pattern -> *regexp.Regexp

func compile(fn, pattern string) (*regexp.Regexp, error) {
	if re, ok := reCache.Load(pattern); ok {
		return re.(*regexp.Regexp), nil
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", fn, err)
	}
	reCache.Store(pattern, re)
	return re, nil
}

// findall follows Python: full matches without groups, the group with one
// group, and tuples of groups with several.
func reFindall(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var pattern, text string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 2, &pattern, &text); err != nil {
		return nil, err
	}
	re, err := compile(b.Name(), pattern)
	if err != nil {
		return nil, err
	}
	var out []starlark.Value
	for _, m := range re.FindAllStringSubmatch(text, -1) {
		switch len(m) {
		case 1:
			out = append(out, starlark.String(m[0]))
		case 2:
			out = append(out, starlark.String(m[1]))
		default:
			groups := make(starlark.Tuple, len(m)-1)
			for i, g := range m[1:] {
				groups[i] = starlark.String(g)
			}
			out = append(out, groups)
		}
	}
	return starlark.NewList(out), nil
}

// search returns None, or a tuple (whole_match, group1, group2, ...).
func reSearch(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var pattern, text string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 2, &pattern, &text); err != nil {
		return nil, err
	}
	re, err := compile(b.Name(), pattern)
	if err != nil {
		return nil, err
	}
	m := re.FindStringSubmatch(text)
	if m == nil {
		return starlark.None, nil
	}
	out := make(starlark.Tuple, len(m))
	for i, g := range m {
		out[i] = starlark.String(g)
	}
	return out, nil
}

func reSub(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var pattern, repl, text string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 3, &pattern, &repl, &text); err != nil {
		return nil, err
	}
	re, err := compile(b.Name(), pattern)
	if err != nil {
		return nil, err
	}
	return starlark.String(re.ReplaceAllString(text, repl)), nil
}

// skipValue is what skip(reason) returns: the observer saying that it does not
// apply to this project (no package.json, no Go files, ...). It is its own
// status, so it is never mistaken for a result of zero.
type skipValue struct{ reason string }

func (s *skipValue) String() string        { return fmt.Sprintf("skip(%q)", s.reason) }
func (s *skipValue) Type() string          { return "skip" }
func (s *skipValue) Freeze()               {}
func (s *skipValue) Truth() starlark.Bool  { return starlark.True }
func (s *skipValue) Hash() (uint32, error) { return 0, fmt.Errorf("unhashable: skip") }

var skipBuiltin = starlark.NewBuiltin("skip", func(_ *starlark.Thread, b *starlark.Builtin, args starlark.Tuple, kwargs []starlark.Tuple) (starlark.Value, error) {
	var reason string
	if err := starlark.UnpackPositionalArgs(b.Name(), args, kwargs, 1, &reason); err != nil {
		return nil, err
	}
	if strings.TrimSpace(reason) == "" {
		return nil, fmt.Errorf("skip: give the reason, e.g. skip(\"no package.json in this project\")")
	}
	return &skipValue{reason: reason}, nil
})
