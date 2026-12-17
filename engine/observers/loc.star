title = "コード行数"
description = "ソースコードの行数。どのファイル・言語にコードが集中しているか。"

LANGUAGES = {
    "go": "Go", "ts": "TypeScript", "tsx": "TypeScript", "js": "JavaScript",
    "jsx": "JavaScript", "mjs": "JavaScript", "cjs": "JavaScript", "vue": "Vue",
    "svelte": "Svelte", "py": "Python", "rb": "Ruby", "rs": "Rust", "java": "Java",
    "kt": "Kotlin", "swift": "Swift", "c": "C", "h": "C", "cc": "C++", "cpp": "C++",
    "hpp": "C++", "cs": "C#", "php": "PHP", "dart": "Dart", "lua": "Lua",
    "scala": "Scala", "ex": "Elixir", "exs": "Elixir", "hs": "Haskell",
    "html": "HTML", "css": "CSS", "scss": "SCSS", "sql": "SQL", "sh": "Shell",
    "ps1": "PowerShell", "star": "Starlark", "zig": "Zig", "gd": "GDScript",
}

def language(path):
    name = path.rsplit("/", 1)[-1]
    if name.endswith(".min.js") or "." not in name:
        return None
    return LANGUAGES.get(name.rsplit(".", 1)[-1].lower())

def observe():
    total = 0
    by_file = []
    by_language = {}
    for path in files():
        lang = language(path)
        if lang == None:
            continue
        n = len(read(path).splitlines())
        total += n
        by_file.append({"label": path, "value": n, "path": path})
        by_language[lang] = by_language.get(lang, 0) + n

    by_file = sorted(by_file, key = lambda x: -x["value"])
    langs = sorted(by_language.items(), key = lambda x: -x[1])
    return [
        {"kind": "metric", "label": "合計", "value": total, "unit": "行"},
        {"kind": "metric", "label": "ファイル数", "value": len(by_file), "unit": "files"},
        {"kind": "bars", "label": "行数の多いファイル", "unit": "行", "items": by_file[:30]},
        {"kind": "bars", "label": "言語別", "unit": "行", "items": [{"label": l, "value": n} for l, n in langs]},
    ]
