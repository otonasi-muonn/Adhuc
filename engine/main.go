// Command adhuc runs observation programs against a project and prints the
// observations as JSON. It is the engine behind the VS Code extension, and it
// is usable on its own from a terminal or by an AI agent.
package main

import (
	_ "embed"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// EngineVersion identifies this build. SkillVersion changes whenever the
// skill text changes, so an installed skill can tell it is out of date.
const (
	EngineVersion = "0.2.0"
	SkillVersion  = 2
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
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

const usage = `usage:
  adhuc run [--root DIR] [--only ID,...] [--except ID,...] [--files] [--timeout 10s] [--memory 256]
                     observe a project and print the observations as JSON
  adhuc guide        print how to write an observer (the observation standard)
  adhuc version      print the engine, standard, and skill versions as JSON
  adhuc skill --cli PATH
                     print the agent skill for this version, calling the CLI at PATH

Observers are loaded from the builtins, then $ADHUC_HOME/observers
(default ~/.adhuc/observers), then <root>/.adhuc/observers.
An observer with the same file name replaces the earlier one.
`

func run(args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	switch args[0] {
	case childCommand:
		return child(os.Stdin, stdout)
	case "guide":
		fmt.Fprint(stdout, guide)
		return 0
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
		withFiles := fs.Bool("files", false, "include the visible files and their sizes (for the code map)")
		timeout := fs.Duration("timeout", DefaultLimits.Timeout, "time limit per observer")
		memory := fs.Int("memory", DefaultLimits.MemoryMB, "memory limit per observer, in MB")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		report, err := observe(*root, idSet(*only), idSet(*except), Limits{Timeout: *timeout, MemoryMB: *memory})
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

func observe(root string, only, except map[string]bool, limits Limits) (*Report, error) {
	ws, err := OpenWorkspace(root)
	if err != nil {
		return nil, err
	}
	defer ws.Close()
	dirs := map[string]string{"project": filepath.Join(ws.Dir, ".adhuc", "observers")}
	if home := adhucHome(); home != "" {
		dirs["user"] = filepath.Join(home, "observers")
	}
	all, err := Discover([]ObserverDir{
		{Source: "user", Dir: dirs["user"]},
		{Source: "project", Dir: dirs["project"]},
	})
	if err != nil {
		return nil, err
	}
	var obs []Observer
	for _, o := range all {
		if (len(only) == 0 || only[o.ID]) && !except[o.ID] {
			obs = append(obs, o)
		}
	}
	for id := range only {
		if !hasID(all, id) {
			return nil, fmt.Errorf("no observer with ID %q", id)
		}
	}
	return &Report{
		Version:   StandardVersion,
		Engine:    EngineVersion,
		Root:      ws.Dir,
		FileCount: len(ws.files),
		Scope:     ws.Scope,
		Files:     ws.FileList(),
		Dirs:      dirs,
		Observers: RunAll(ws, obs, limits),
	}, nil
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
