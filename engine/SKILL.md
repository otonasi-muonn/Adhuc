---
name: adhuc
description: Adds, edits, or debugs Adhuc observers - small Starlark programs that Adhuc runs on every code change and shows in VS Code (a star map of the code, a list of observers, the Problems panel). Use when the user wants to keep seeing something about their code instead of asking each time ("Adhuc で〜を見たい", "〜を観測して", "〜を毎回確認できるように", "コードの〜を可視化して", count / list / find X across the codebase continuously), or mentions Adhuc observers or .star files in .adhuc/observers or ~/.adhuc/observers.
metadata:
  adhuc-skill-version: "{{SKILL_VERSION}}"
---

# Adhuc observers

Adhuc shows the state of a codebase inside VS Code. What it can show grows with *observers*: one `.star` file each, written in Starlark (a small Python dialect), run in a sandbox that can only list and read the project's files. Adhuc picks up new or changed observer files by itself; nothing needs to be registered or restarted.

The Adhuc CLI is at `{{CLI}}` (quote the path when you run it).

## 1. Check the versions and read the spec

1. Run `"{{CLI}}" version`. It prints JSON. If its `skill` number is greater than {{SKILL_VERSION}}, this skill file is out of date: tell the user they can update it from VS Code with the command "Adhuc: Set Up for AI Agents", then continue using the spec from step 2.
2. Run `"{{CLI}}" guide` and read all of it. It is the specification for the installed Adhuc: the functions observers can use (including `syntax(path)` for the structure of TypeScript / JavaScript), the result format (`metric` / `items` / `table`), `key`, `skip()`, and the limits. Follow it over anything you remember about Adhuc or Python.

## 2. Turn the request into an observer

- Restate what the user wants to see as a question the project's files can answer (file names and contents). Observers cannot see git history, the network, the clock, or run commands; if the request needs those, say so instead of approximating silently.
- "How has X changed over time?" needs no history in the observer: count X in the files as they are. Adhuc runs the observer on past commits by itself and draws its numbers as a graph.
- Choose the place, and tell the user which one you chose:
  - `<project>/.adhuc/observers/<id>.star` - this project only; it is shared with the repository. Default when the request is about this project. Adhuc runs a project's observers only after the user allows that project once in VS Code.
  - `~/.adhuc/observers/<id>.star` - all of the user's projects. Use when the user wants it everywhere.
- `<id>` is the file name: short, lowercase, with `_`. If a file with that name already exists, read it; edit it only if that is what the user asked for, otherwise pick another name.
- Write `title` and `description` in the language the user speaks to you in; labels and units too. The description says what is looked at and how (for example "regex approximation, not a parser").

## 3. Shape the result for Adhuc

- Prefer `items` with `path` and `line`. A line falls in a statement and a function of Adhuc's structure index, so the item shows on that function's star, opens on click, and is combined with everything else observed there: Adhuc compares the places where a feature occurs by what follows them in their block, and finds rules with exceptions. An item without a line can only be combined at the file level.
- When an item names a thing (a package, a setting, an endpoint, a component), give it a `key`: the same thing gets the same key anywhere. Adhuc lines up observers by key without either knowing the other (for example declared vs. imported packages).
- For TypeScript / JavaScript, use `syntax(path)` rather than regular expressions to find functions, statements, calls, and assignments. `"{{CLI}}" syntax <file>` prints what it returns for one file. It is syntax, not semantics: report what the code is written as, not what it resolves to.
- All values in one `items` list mean the same thing in the unit given by `unit`. Do not mix different measures in one list; return several lists instead.
- Numbers are followed through past commits by their `label`: a numeric `metric`, and how many items a list has. Return the number the user cares about as the first `metric`, with a `unit`, and keep labels constant (no counts or dates in them).
- Leave `severity` out for plain data. Use `info` for "worth a look", `warning` only for things the user should check (they go to the Problems panel), `error` only for clear breakage by the observer's own definition. Never use severity to mean good or bad code.
- Security-like observers report candidates. Never present "nothing found" as "safe". Never put a secret value in a label; mask it.
- When the project has nothing the observer applies to, `return skip("reason")`. A real zero (looked, found none) is returned as a normal result.

## 4. Run it until it works

1. Run `"{{CLI}}" run --root "<project>" --only <id>`. Always name the observer with `--only`: it runs that one even in a project not allowed yet. Do not pass `--project`; it runs every observer that came with the repository, and is for Adhuc once the user has allowed the project.
2. The result is `observers[0]` in the printed JSON. Fix the observer until `observers[0].status` is `"ok"` (or `"skipped"` for a reason you intended); `observers[0].error` names the field or line at fault.
3. Check a few reported items against the files yourself. Patterns approximate; adjust them when the results are off. Check `observers[0].unparsed` too: files whose structure could not be read are not covered.

## 5. Report back

Tell the user, briefly: what the observer shows, where the file is, its known limits, and that Adhuc shows it automatically (it appears in the 観測 tab of the Adhuc panel). For a project observer, add that if Adhuc asks whether to run this project's observers, they need to allow it once.
