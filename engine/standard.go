package main

// The observation standard (v2).
//
// An observer returns one observation or a list of them, or skip(reason).
// "kind" is the shape of the data, not a chart: the viewer decides how to
// show each shape, and knows shapes, never individual observers.
//
//	metric {"kind","label"?,"value": number|string,"unit"?}
//	items  {"kind","label"?,"unit"?,"items": [{"label","value"?: number,"path"?,"line"?,"key"?,"severity"?}]}
//	table  {"kind","label"?,"columns": [string],"rows": [[scalar]]}
//
// What is shared between observers is where things are (path, line) and
// what they are (key). A path is a file observers can see, so any located
// item can be shown on the map and in the editor; a line falls in a
// statement and a function of the structure index (--syntax), which is where
// observers that never heard of each other meet. Items with the same key are
// the same thing, wherever they are (v2). What a value means stays the observer's:
// all values in one items list share its label and unit, items are never
// summed or merged by the viewer, and several items may point at one file.
// severity is the observer asking for attention (info < warning < error);
// without it an item is plain data. It is never a verdict on the code.
//
// Validation is strict (unknown fields are errors) because most observers are
// written by people or AIs who have never read this file.

import (
	"fmt"
	"math"
	"path"
	"sort"
	"strings"

	"go.starlark.net/starlark"
)

const StandardVersion = 2

// maxItems and maxRows cap the entries of one observation; the rest is
// dropped and "truncated" is set so the UI can say so. Items are what
// observations are combined by, so they get more room than table rows.
const (
	maxItems = 10000
	maxRows  = 2000
)

// maxObservations caps how many observations one observer returns, and
// maxString the length of any string in them (longer ones are cut).
const (
	maxObservations = 50
	maxString       = 4096
)

type Observation = map[string]any

// toJSON converts a Starlark value into plain JSON-compatible Go values.
func toJSON(v starlark.Value, at string) (any, error) {
	switch v := v.(type) {
	case starlark.NoneType:
		return nil, nil
	case starlark.Bool:
		return bool(v), nil
	case starlark.Int:
		if i, ok := v.Int64(); ok {
			return i, nil
		}
		return nil, fmt.Errorf("%s: integer %s is too large", at, v)
	case starlark.Float:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return nil, fmt.Errorf("%s: %v is not a finite number", at, f)
		}
		return f, nil
	case starlark.String:
		return clip(string(v), maxString), nil
	case *starlark.List:
		return seqToJSON(v, v.Len(), at)
	case starlark.Tuple:
		return seqToJSON(v, v.Len(), at)
	case *skipValue:
		return nil, fmt.Errorf("%s: return skip(...) on its own, not inside a list or dict", at)
	case *starlark.Dict:
		out := make(map[string]any, v.Len())
		for _, item := range v.Items() {
			k, ok := starlark.AsString(item[0])
			if !ok {
				return nil, fmt.Errorf("%s: dict keys must be strings, got %s", at, item[0].Type())
			}
			val, err := toJSON(item[1], at+"."+k)
			if err != nil {
				return nil, err
			}
			out[k] = val
		}
		return out, nil
	}
	return nil, fmt.Errorf("%s: a %s cannot be part of an observation", at, v.Type())
}

func seqToJSON(seq starlark.Indexable, n int, at string) ([]any, error) {
	out := make([]any, n)
	for i := range n {
		val, err := toJSON(seq.Index(i), fmt.Sprintf("%s[%d]", at, i))
		if err != nil {
			return nil, err
		}
		out[i] = val
	}
	return out, nil
}

// Normalize validates what observe() returned and turns it into observations.
func Normalize(v starlark.Value, ws *Workspace) ([]Observation, error) {
	if v == starlark.None {
		return nil, fmt.Errorf("observe() returned None: return an observation dict such as {\"kind\": \"metric\", \"value\": 1}, a list of them, or skip(\"reason\") when the observer does not apply to this project")
	}
	raw, err := toJSON(v, "result")
	if err != nil {
		return nil, err
	}
	if m, ok := raw.(map[string]any); ok {
		o, err := validateObservation(m, "result", ws)
		if err != nil {
			return nil, err
		}
		return []Observation{o}, nil
	}
	list, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("result: observe() must return a dict or a list of dicts, got %T", raw)
	}
	if len(list) > maxObservations {
		return nil, fmt.Errorf("result: %d observations returned, at most %d", len(list), maxObservations)
	}
	out := make([]Observation, 0, len(list))
	for i, item := range list {
		at := fmt.Sprintf("result[%d]", i)
		m, ok := item.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%s: must be a dict with a \"kind\"", at)
		}
		o, err := validateObservation(m, at, ws)
		if err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, nil
}

var kindFields = map[string][]string{
	"metric": {"kind", "label", "value", "unit"},
	"items":  {"kind", "label", "unit", "items"},
	"table":  {"kind", "label", "columns", "rows"},
}

var severities = map[string]bool{"info": true, "warning": true, "error": true}

func validateObservation(m map[string]any, at string, ws *Workspace) (Observation, error) {
	kind, _ := m["kind"].(string)
	if kind == "bars" || kind == "findings" {
		return nil, fmt.Errorf("%s.kind: %q was replaced by \"items\" in standard v1 (findings' \"message\" is now \"label\")", at, kind)
	}
	fields, ok := kindFields[kind]
	if !ok {
		return nil, fmt.Errorf("%s.kind: must be one of %s, got %v", at, kindList(), m["kind"])
	}
	if err := onlyFields(m, at, fields...); err != nil {
		return nil, err
	}
	o := Observation{"kind": kind}
	if err := optString(m, o, "label", at); err != nil {
		return nil, err
	}

	switch kind {
	case "metric":
		switch m["value"].(type) {
		case int64, float64, string:
			o["value"] = m["value"]
		default:
			return nil, fmt.Errorf("%s.value: must be a number or a string", at)
		}
		if err := optString(m, o, "unit", at); err != nil {
			return nil, err
		}

	case "items":
		if err := optString(m, o, "unit", at); err != nil {
			return nil, err
		}
		items, err := entries(m, o, "items", at, maxItems)
		if err != nil {
			return nil, err
		}
		valued := -1 // -1 unknown, 0 no item has a value, 1 every item has one
		for i, raw := range items {
			iat := fmt.Sprintf("%s.items[%d]", at, i)
			it, ok := raw.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("%s: must be a dict like {\"label\": \"parse()\", \"value\": 120, \"path\": \"src/a.go\", \"line\": 3}", iat)
			}
			if err := onlyFields(it, iat, "label", "value", "path", "line", "key", "severity"); err != nil {
				return nil, err
			}
			out := map[string]any{}
			if err := reqString(it, out, "label", iat); err != nil {
				return nil, err
			}
			has := 0
			if v, ok := it["value"]; ok && v != nil {
				switch v.(type) {
				case int64, float64:
					out["value"] = v
					has = 1
				default:
					return nil, fmt.Errorf("%s.value: must be a number", iat)
				}
			}
			// Values in one list share one meaning and one unit, so a list is
			// either all measured or not measured at all.
			if valued == -1 {
				valued = has
			} else if valued != has {
				return nil, fmt.Errorf("%s.value: either every item has a value or none does (values in one list share the meaning given by its label and unit)", iat)
			}
			if k, ok := it["key"]; ok && k != nil {
				ks, ok := k.(string)
				if !ok || strings.TrimSpace(ks) == "" {
					return nil, fmt.Errorf("%s.key: must be a non-empty string naming what the item is, the same for the same thing anywhere (a function name, a setting, a kind)", iat)
				}
				out["key"] = clip(ks, maxKey)
			}
			if s, ok := it["severity"]; ok && s != nil {
				if str, _ := s.(string); !severities[str] {
					return nil, fmt.Errorf("%s.severity: must be \"info\", \"warning\", or \"error\" (or left out for plain data)", iat)
				}
				out["severity"] = s
			}
			if err := location(it, out, iat, ws); err != nil {
				return nil, err
			}
			items[i] = out
		}
		o["items"] = items
	case "table":
		rawCols, ok := m["columns"].([]any)
		if !ok || len(rawCols) == 0 {
			return nil, fmt.Errorf("%s.columns: must be a non-empty list of strings", at)
		}
		for i, c := range rawCols {
			if _, ok := c.(string); !ok {
				return nil, fmt.Errorf("%s.columns[%d]: must be a string", at, i)
			}
		}
		o["columns"] = rawCols
		rows, err := entries(m, o, "rows", at, maxRows)
		if err != nil {
			return nil, err
		}
		for i, raw := range rows {
			rat := fmt.Sprintf("%s.rows[%d]", at, i)
			row, ok := raw.([]any)
			if !ok || len(row) != len(rawCols) {
				return nil, fmt.Errorf("%s: must be a list of %d values (one per column)", rat, len(rawCols))
			}
			for j, cell := range row {
				switch cell.(type) {
				case nil, bool, int64, float64, string:
				default:
					return nil, fmt.Errorf("%s[%d]: cells must be strings, numbers, booleans, or None", rat, j)
				}
			}
		}
		o["rows"] = rows

	}
	return o, nil
}

func kindList() string {
	kinds := make([]string, 0, len(kindFields))
	for k := range kindFields {
		kinds = append(kinds, fmt.Sprintf("%q", k))
	}
	sort.Strings(kinds)
	return strings.Join(kinds, ", ")
}

func onlyFields(m map[string]any, at string, allowed ...string) error {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		found := false
		for _, a := range allowed {
			if k == a {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("%s: unknown field %q (allowed: %s)", at, k, strings.Join(allowed, ", "))
		}
	}
	return nil
}

func optString(in, out map[string]any, key, at string) error {
	v, ok := in[key]
	if !ok || v == nil {
		return nil
	}
	s, ok := v.(string)
	if !ok {
		return fmt.Errorf("%s.%s: must be a string", at, key)
	}
	out[key] = s
	return nil
}

func reqString(in, out map[string]any, key, at string) error {
	if s, ok := in[key].(string); ok {
		out[key] = s
		return nil
	}
	return fmt.Errorf("%s.%s: required, must be a string", at, key)
}

// maxKey bounds an item's key: it names a thing, it does not describe it.
const maxKey = 200

// entries returns m[key] as a list capped at max, marking truncation on o.
func entries(m map[string]any, o Observation, key, at string, max int) ([]any, error) {
	list, ok := m[key].([]any)
	if !ok {
		return nil, fmt.Errorf("%s.%s: required, must be a list", at, key)
	}
	if len(list) > max {
		list = list[:max]
		o["truncated"] = true
	}
	return list, nil
}

// location validates optional path/line. Paths are workspace-relative with "/".
func location(in, out map[string]any, at string, ws *Workspace) error {
	if v, ok := in["path"]; ok && v != nil {
		p, ok := v.(string)
		if !ok {
			return fmt.Errorf("%s.path: must be a string", at)
		}
		p = path.Clean(strings.ReplaceAll(p, "\\", "/"))
		// The UI opens these paths and attaches problems to them, so they are
		// held to the same scope as read(): files the observer could see.
		if !ws.IsFile(p) {
			return fmt.Errorf("%s.path: %q is not a file in this workspace (use a path returned by files())", at, v)
		}
		out["path"] = p
	}
	if v, ok := in["line"]; ok && v != nil {
		n, ok := v.(int64)
		if !ok || n < 1 {
			return fmt.Errorf("%s.line: must be an integer >= 1", at)
		}
		out["line"] = n
	}
	return nil
}

// clip cuts s to at most n bytes plus "…", without leaving half a character.
func clip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return strings.ToValidUTF8(s[:n], "") + "…"
}
