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
)

//go:embed GUIDE.md
var guide string

type Report struct {
	Version   int               `json:"version"`
	Root      string            `json:"root"`
	FileCount int               `json:"fileCount"`
	Scope     Scope             `json:"scope"`
	Dirs      map[string]string `json:"dirs"`
	Observers []Result          `json:"observers"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

const usage = `usage:
  adhuc run [--root DIR] [--only ID] [--timeout 10s] [--memory 512]
                                    observe a project, print JSON
  adhuc guide                                         print how to write an observer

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
	case "run":
		fs := flag.NewFlagSet("run", flag.ContinueOnError)
		fs.SetOutput(stderr)
		root := fs.String("root", ".", "project directory to observe")
		only := fs.String("only", "", "run only the observer with this ID")
		timeout := fs.Duration("timeout", DefaultLimits.Timeout, "time limit per observer")
		memory := fs.Int("memory", DefaultLimits.MemoryMB, "memory limit per observer, in MB")
		if err := fs.Parse(args[1:]); err != nil {
			return 2
		}
		report, err := observe(*root, *only, Limits{Timeout: *timeout, MemoryMB: *memory})
		if err != nil {
			fmt.Fprintln(stderr, "adhuc:", err)
			return 1
		}
		enc := json.NewEncoder(stdout)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(report); err != nil {
			fmt.Fprintln(stderr, "adhuc:", err)
			return 1
		}
		return 0
	}
	fmt.Fprint(stderr, usage)
	return 2
}

func observe(root, only string, limits Limits) (*Report, error) {
	ws, err := OpenWorkspace(root)
	if err != nil {
		return nil, err
	}
	defer ws.Close()
	dirs := map[string]string{"project": filepath.Join(ws.Dir, ".adhuc", "observers")}
	if home := adhucHome(); home != "" {
		dirs["user"] = filepath.Join(home, "observers")
	}
	obs, err := Discover([]ObserverDir{
		{Source: "user", Dir: dirs["user"]},
		{Source: "project", Dir: dirs["project"]},
	})
	if err != nil {
		return nil, err
	}
	if only != "" {
		var picked []Observer
		for _, o := range obs {
			if o.ID == only {
				picked = append(picked, o)
			}
		}
		if len(picked) == 0 {
			return nil, fmt.Errorf("no observer with ID %q", only)
		}
		obs = picked
	}
	return &Report{
		Version:   StandardVersion,
		Root:      ws.Dir,
		FileCount: len(ws.files),
		Scope:     ws.Scope,
		Dirs:      dirs,
		Observers: RunAll(ws, obs, limits),
	}, nil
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
