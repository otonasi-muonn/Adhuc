title = "長い関数"
description = "60 行を超える関数。TypeScript / JavaScript は構文解析した構造から、Go / Python は書き方の決まり（gofmt の行頭の func と }、インデント）からの近似です。ファイル全体を包むだけの無名関数（即時実行関数など）は数えません。長いこと自体は良し悪しではなく、見ておく候補です。"

LIMIT = 60
JS_EXTS = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")

def js_functions(path):
    """(名前, 開始行, 行数) のリスト。構造を読めないファイルは None。"""
    s = syntax(path)
    if s == None:
        return None
    first, last = 0, 0
    for st in s.statements:
        if st.parent == -1 and st.function == -1:
            if first == 0:
                first = st.line
            last = st.end
    out = []
    for f in s.functions:
        n = f.end - f.line + 1
        # ファイル全体を包むだけの無名関数（モジュールの包み）
        if f.name == "" and f.parent == -1 and f.line - first <= 3 and last - f.end <= 3:
            continue
        out.append((f.name or "(無名関数)", f.line, n))
    return out

def python_functions(text):
    """def の行より深いインデントが続く範囲を本体とみなす。"""
    lines = text.splitlines()
    out = []
    for i, line in enumerate(lines):
        m = re.search(r"^(\s*)(?:async\s+)?def\s+(\w+)", line)
        if not m:
            continue
        indent = len(m[1])
        end = i
        for k in range(i + 1, len(lines)):
            s = lines[k]
            if s.strip() == "" or s.lstrip().startswith("#"):
                continue
            if len(s) - len(s.lstrip()) <= indent:
                break
            end = k
        out.append((m[2], i + 1, end - i + 1))
    return out

def go_functions(text):
    """gofmt された Go では、トップレベルの関数は行頭の "func " で始まり、行頭の "}" で終わる。"""
    out = []
    start = -1
    name = ""
    for i, line in enumerate(text.splitlines()):
        if start < 0:
            if line.startswith("func ") and line.rstrip().endswith("{"):
                m = re.search(r"^func\s*(?:\([^)]*\)\s*)?(\w+)", line)
                name = m[1] if m else "(無名関数)"
                start = i
        elif line == "}":
            out.append((name, start + 1, i - start + 1))
            start = -1
    return out

def observe():
    targets = [p for p in files("*.go", "*.py") + [p for p in files() if p.endswith(JS_EXTS)]
               if not p.endswith(".d.ts") and not p.endswith(".min.js")]
    if not targets:
        return skip("Go / TypeScript / JavaScript / Python のファイルがありません")
    long = []
    total = 0
    for path in sorted(targets):
        if path.endswith(".py"):
            fns = python_functions(read(path))
        elif path.endswith(".go"):
            fns = go_functions(read(path))
        else:
            fns = js_functions(path)
            if fns == None:
                continue  # 構造を読めなかったファイル（Adhuc が「読めなかった」として表示する）
        for name, line, n in fns:
            total += 1
            if n > LIMIT:
                long.append({"label": name, "value": n, "path": path, "line": line, "severity": "info"})
    return [
        {"kind": "metric", "label": "%d 行を超える関数" % LIMIT, "value": len(long), "unit": "個"},
        {"kind": "metric", "label": "調べた関数", "value": total, "unit": "個"},
        {"kind": "items", "label": "長い関数", "unit": "行", "items": sorted(long, key = lambda f: -f["value"])},
    ]
