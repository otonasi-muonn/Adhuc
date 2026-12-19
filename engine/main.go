// Command adhuc runs observation programs against a project and prints the
// observations as JSON. It is the engine behind the VS Code extension, and it
// is usable on its own from a terminal or by an AI agent.
package main

import (
	"bufio"
	_ "embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
)

// EngineVersion identifies this build. SkillVersion changes whenever the
// skill text changes, so an installed skill can tell it is out of date.
const (
	EngineVersion = "0.4.0"
	SkillVersion  = 6
)

//go:embed GUIDE.md
var guide string

//go:embed SKILL.md
var skillTemplate string

type Report struct {
	Version   int               `json:"version"` // observation standard
	Engine    string            `json:"engine"`
	Root      string            `json:"root"`
	FileCount int               `json:"fileCount"`
	Scope     Scope             `json:"scope"`
	Files     []File            `json:"files,omitempty"` // with --files: the base of the code map
	Dirs      map[string]string `json:"dirs"`
	Observers []Result          `json:"observers"`
	// Syntax (with --syntax) is the structure of the TypeScript / JavaScript
	// files: functions and statements, the places observers' items fall in.
	Syntax json.RawMessage `json:"syntax,omitempty"`
	// Pending lists the project's own observers that were found but not run
	// (see observe): they are not part of this report.
	Pending []Pending `json:"pending,omitempty"`
}

type Pending struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

const usage = `usage:
  adhuc run [--root DIR] [--only ID,...] [--except ID,...] [--project] [--files] [--syntax] [--timeout 10s] [--memory 256]
                     observe a project and print the observations as JSON
  adhuc history [--root DIR]
                     list the project's commits (one JSON line), then how much each
                     changed (a line per commit)
  adhuc history [--root DIR] --status
                     count the files that are not committed (runs git status: only for
                     folders you trust)
  adhuc history [--root DIR] --at COMMIT,... [--have FILE|-]
                     print the files and their structure as they were at commits,
                     read from git without touching the working tree
  adhuc history [--root DIR] --at COMMIT --show PATH
                     print a file as it was at a commit
  adhuc history [--root DIR] --at COMMIT,...|- --observe ID [--project]
                     run one of today's observers on the files as they were at commits,
                     and print a line for each (- reads the commits from standard input,
                     one per line, up to an empty line)
  adhuc guide        print how to write an observer (the observation standard)
  adhuc syntax FILE  print the structure Adhuc reads from a TypeScript/JavaScript file
                     (what an observer gets from syntax(path))
  adhuc version      print the engine, standard, and skill versions as JSON
  adhuc skill --cli PATH
                     print the agent skill for this version, calling the CLI at PATH

Observers are loaded from the builtins, then $ADHUC_HOME/observers
(default ~/.adhuc/observers), then <root>/.adhuc/observers.
An observer with the same file name replaces the earlier one.

The project's own observers (<root>/.adhuc/observers) come with the
repository, so a plain "adhuc run" does not run them: it lists them under
"pending". They run with --project (for projects the user has allowed), and
an observer named with --only always runs, to check the one you are writing.
`

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case childCommand:
		return child(os.Stdin, stdout)
	case syntaxCommand:
		return syntaxChild(os.Stdin, stdout)
	case blobsCommand:
		return blobsChild(os.Stdin, stdout)
	case pastCommand:
		return pastChild(os.Stdin, stdout)
	case "history":
		return history(args[1:], stdout, stderr)
	case "guide":
		fmt.Fprint(stdout, guide)
		return 0
	case "syntax":
		// What syntax(path) gives an observer for one file.
		if len(args) != 2 {
			fmt.Fprintln(stderr, "usage: adhuc syntax FILE")
			return 2
		}
		lang := syntaxLanguage(filepath.ToSlash(args[1]))
		if lang == "" {
			fmt.Fprintln(stderr, "adhuc: Adhuc reads the structure of TypeScript and JavaScript files only")
			return 1
		}
		src, err := os.ReadFile(args[1])
		if err != nil {
			fmt.Fprintln(stderr, "adhuc:", err)
			return 1
		}
		if len(src) > maxParseBytes {
			fmt.Fprintf(stderr, "adhuc: larger than %d KB; Adhuc does not read the structure of such files\n", maxParseBytes>>10)
			return 1
		}
		s, err := ParseSyntax(lang, src)
		if err != nil {
			fmt.Fprintln(stderr, "adhuc:", err)
			return 1
		}
		return writeJSON(stdout, stderr, s)
	case "version":
		return writeJSON(stdout, stderr, map[string]any{"engine": EngineVersion, "standard": StandardVersion, "skill": SkillVersion})
	case "skill":
		fs := flag.NewFlagSet("skill", flag.ContinueOnError)
		fs.SetOutput(stderr)
		cli := fs.String("cli", "", "path of the adhuc CLI the skill should call")
		if err := fs.Parse(args[1:]); err != nil || *cli == "" {
			fmt.Fprintln(stderr, "adhuc skill: --cli PATH is required")
			return 2
		}
		r := strings.NewReplacer("{{CLI}}", filepath.ToSlash(*cli), "{{SKILL_VERSION}}", fmt.Sprint(SkillVersion))
		fmt.Fprint(stdout, r.Replace(skillTemplate))
		return 0
	case "run":
		fs := flag.NewFlagSet("run", flag.ContinueOnError)
		fs.SetOutput(stderr)
		root := fs.String("root", ".", "project directory to observe")
		only := fs.String("only", "", "run only these observers (comma-separated IDs)")
		except := fs.String("except", "", "do not run these observers (comma-separated IDs)")
		project := fs.Bool("project", false, "also run the project's own observers (<root>/.adhuc/observers); pass it only for projects the user has allowed")
		withFiles := fs.Bool("files", false, "include the visible files and their sizes (for the code map)")
		withSyntax := fs.Bool("syntax", false, "include the structure of TypeScript / JavaScript files (functions and statements)")
		timeout := fs.Duration("timeout", DefaultLimits.Timeout, "time limit per observer")
		memory := fs.Int("memory", DefaultLimits.MemoryMB, "memory limit per observer, in MB")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		// A soft target, not a cap: past it the garbage collector works harder.
		// What the engine holds is bounded by the output limits (see isolate.go);
		// this keeps garbage from piling up on top of it.
		debug.SetMemoryLimit(parentMemoryTarget)
		report, err := observe(*root, selection{only: idSet(*only), except: idSet(*except), project: *project, syntax: *withSyntax}, Limits{Timeout: *timeout, MemoryMB: *memory})
		if err != nil {
			fmt.Fprintln(stderr, "adhuc:", err)
			return 1
		}
		if !*withFiles {
			report.Files = nil
		}
		return writeJSON(stdout, stderr, report)
	}
	fmt.Fprint(stderr, usage)
	return 2
}

func history(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("history", flag.ContinueOnError)
	fs.SetOutput(stderr)
	root := fs.String("root", ".", "project directory")
	status := fs.Bool("status", false, "only count the files that are not committed (runs git status; pass it only for folders the user trusts)")
	at := fs.String("at", "", "print the project as it was at these commits (comma-separated full IDs)")
	have := fs.String("have", "", "with --at: a file (or - for standard input) naming the structures already held, one <blob>.<language> per line")
	show := fs.String("show", "", "with --at: print this file as it was at the commit")
	observer := fs.String("observe", "", "with --at: run this observer, as it is now, on the files of the commits")
	project := fs.Bool("project", false, "with --observe: the project's own observers count too; pass it only for projects the user has allowed")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	debug.SetMemoryLimit(parentMemoryTarget)
	fail := func(err error) int {
		fmt.Fprintln(stderr, "adhuc:", err)
		return 1
	}
	if *status {
		n, err := uncommitted(*root)
		if err != nil {
			return fail(err)
		}
		return writeJSON(stdout, stderr, map[string]int{"uncommitted": n})
	}
	if *at == "" {
		if err := writeHistory(*root, stdout); err != nil {
			return fail(err)
		}
		return 0
	}
	if *show != "" {
		data, err := showPast(*root, *at, *show)
		if err != nil {
			return fail(err)
		}
		stdout.Write(data)
		return 0
	}
	if *observer != "" {
		ob, err := findObserver(*root, *observer, *project)
		if err != nil {
			return fail(err)
		}
		commits, more := strings.Split(*at, ","), io.Reader(nil)
		if *at == "-" {
			in := bufio.NewReader(os.Stdin)
			for commits = nil; ; {
				line, err := in.ReadString('\n')
				if line = strings.TrimSpace(line); line == "" {
					break
				}
				commits = append(commits, line)
				if err != nil {
					break
				}
			}
			more = in
		}
		if err := observePast(*root, ob, commits, more, DefaultLimits, stdout); err != nil {
			return fail(err)
		}
		return 0
	}
	held := map[string]bool{}
	if *have != "" {
		in := io.Reader(os.Stdin)
		if *have != "-" {
			f, err := os.Open(*have)
			if err != nil {
				return fail(err)
			}
			defer f.Close()
			in = f
		}
		data, err := io.ReadAll(io.LimitReader(in, 64<<20))
		if err != nil {
			return fail(err)
		}
		for _, key := range strings.Fields(string(data)) {
			held[key] = true
		}
	}
	if err := writePast(*root, strings.Split(*at, ","), held, stdout); err != nil {
		return fail(err)
	}
	return 0
}

func writeJSON(stdout, stderr io.Writer, v any) int {
	enc := json.NewEncoder(stdout)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		fmt.Fprintln(stderr, "adhuc:", err)
		return 1
	}
	return 0
}

func idSet(list string) map[string]bool {
	set := map[string]bool{}
	for _, id := range strings.Split(list, ",") {
		if id = strings.TrimSpace(id); id != "" {
			set[id] = true
		}
	}
	return set
}

func observe(root string, sel selection, limits Limits) (*Report, error) {
	ws, err := OpenWorkspace(root)
	if err != nil {
		return nil, err
	}
	defer ws.Close()
	dirs := map[string]string{"project": filepath.Join(ws.Dir, ".adhuc", "observers")}
	var user []Observer
	if home := adhucHome(); home != "" {
		dirs["user"] = filepath.Join(home, "observers")
		user = loadObservers("user", dirs["user"], ".")
	}
	// A project's own observers come with the repository, so they are not run
	// just because the folder was observed: only when the user has allowed this
	// project (--project), or when someone names them (--only) to check one.
	// Until then they cannot replace a builtin or user observer either.
	var project []Observer
	var pending []Pending
	for _, o := range loadObservers("project", ws.Dir, filepath.Join(".adhuc", "observers")) {
		if sel.except[o.ID] {
			continue
		}
		if sel.project || sel.only[o.ID] {
			project = append(project, o)
		} else {
			pending = append(pending, Pending{ID: o.ID, Path: o.Path})
		}
	}
	all := merge(builtins(), user, project)
	var obs []Observer
	for _, o := range all {
		if (len(sel.only) == 0 || sel.only[o.ID]) && !sel.except[o.ID] {
			obs = append(obs, o)
		}
	}
	for id := range sel.only {
		if !hasID(all, id) {
			return nil, fmt.Errorf("no observer with ID %q", id)
		}
	}
	// The index is read first: it stores each file's structure, so observers
	// that ask for it (syntax()) read what was parsed instead of parsing the
	// same files again, and do not spend their own time limit on it. With the
	// cache warm this takes a fraction of the run.
	var syntax json.RawMessage
	if sel.syntax {
		syntax = runSyntax(ws)
	}
	results := RunAll(ws, obs, limits)
	return &Report{
		Version:   StandardVersion,
		Engine:    EngineVersion,
		Root:      ws.Dir,
		FileCount: len(ws.files),
		Scope:     ws.Scope,
		Files:     ws.FileList(),
		Dirs:      dirs,
		Observers: results,
		Syntax:    syntax,
		Pending:   pending,
	}, nil
}

// findObserver picks the observer a run of the project uses under an ID today.
func findObserver(root, id string, withProject bool) (Observer, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return Observer{}, err
	}
	layers := [][]Observer{builtins()}
	if home := adhucHome(); home != "" {
		layers = append(layers, loadObservers("user", filepath.Join(home, "observers"), "."))
	}
	project := loadObservers("project", abs, filepath.Join(".adhuc", "observers"))
	if withProject {
		layers = append(layers, project)
	}
	for _, o := range merge(layers...) {
		if o.ID == id {
			return o, nil
		}
	}
	if hasID(project, id) {
		return Observer{}, fmt.Errorf("%q is an observer of the project itself: it runs only with --project (for projects the user has allowed)", id)
	}
	return Observer{}, fmt.Errorf("no observer with ID %q", id)
}

// selection is which observers a run includes (see the run flags).
type selection struct {
	only, except map[string]bool
	project      bool
	syntax       bool // also index the structure
}

func hasID(obs []Observer, id string) bool {
	for _, o := range obs {
		if o.ID == id {
			return true
		}
	}
	return false
}

func adhucHome() string {
	if h := os.Getenv("ADHUC_HOME"); h != "" {
		return h
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".adhuc")
}
