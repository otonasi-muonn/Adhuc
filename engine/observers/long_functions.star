title = "長い関数"
description = "60 行を超える関数（Go / TypeScript / JavaScript / Python）。括弧やインデントの数え上げによる近似で、構文解析ではありません。ファイル全体を包むだけの無名関数（即時実行関数など）は関数として数えません。長いこと自体は良し悪しではなく、見ておく候補です。"

LIMIT = 60
KEYWORDS = {
    "if": True, "for": True, "while": True, "switch": True, "catch": True,
    "return": True, "function": True, "new": True, "await": True, "typeof": True,
    "super": True, "with": True, "do": True, "else": True, "try": True,
    "import": True, "export": True, "throw": True, "yield": True, "delete": True,
    "void": True, "in": True, "of": True, "case": True,
}

def strip_strings(s):
    s = re.sub(r'"(?:[^"\\]|\\.)*"', '""', s)
    s = re.sub(r"'(?:[^'\\]|\\.)*'", "''", s)
    s = re.sub(r"`[^`]*`", "``", s)
    return s

def clean_lines(text):
    """文字列とコメントを取り除いた行のリスト（行番号は元と同じ）。"""
    out = []
    in_block = False
    for line in text.splitlines():
        s = line
        if in_block:
            j = s.find("*/")
            if j < 0:
                out.append("")
                continue
            s = s[j + 2:]
            in_block = False
        s = strip_strings(s)
        s = re.sub(r"/\*.*?\*/", " ", s)
        c = s.find("//")
        b = s.find("/*")
        if c >= 0 and (b < 0 or c < b):
            s = s[:c]
        elif b >= 0:
            s = s[:b]
            in_block = True
        out.append(s)
    return out

def go_start(s):
    """(名前, 開始位置) または None"""
    m = re.search(r"^func\s*(?:\([^)]*\)\s*)?(\w+)", s)
    if m:
        return (m[1], 0)
    # 関数リテラル: func(...) ... { の形（型や引数の func(...) は除く）
    if re.search(r"(?:^|[^\w.])func\s*\([^)]*\)[^{]*\{", s):
        i = s.find("func(")
        if i < 0:
            i = s.find("func (")
        return ("(無名関数)", i)
    return None

def ts_start(s):
    """(名前, 開始位置) または None。開始位置 -1 は式本体のアロー関数（括弧なし）。"""
    m = re.search(r"\bfunction\b\s*\*?\s*(\w*)\s*[<(]", s)
    if m:
        return (m[1] or "(無名関数)", s.find("function"))
    m = re.search(r"\b(?:const|let|var)\s+(\w+)\s*(?::[^=]*)?=\s*(?:async\s+)?(?:\([^)]*\)|\w+)\s*(?::[^=]*)?=>", s)
    if m:
        if re.search(r"=>\s*\{", s):
            return (m[1], s.find("=>"))
        return (m[1], -1)
    m = re.search(r"^\s*(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*\*?(\w+)\s*(?:<[^>]*>)?\s*\(.*\)\s*(?::[^;]*)?\{\s*$", s)
    if m and not KEYWORDS.get(m[1]):
        return (m[1], 0)
    if re.search(r"=>\s*\{", s):
        return ("(無名関数)", s.find("=>"))
    return None

def net(s):
    d = 0
    for ch in s.elems():
        if ch == "{":
            d += 1
        elif ch == "}":
            d -= 1
    return d

def find_end(lines, i, offset):
    """lines[i][offset:] から始まる関数の閉じ括弧の行番号（0始まり）。見つからなければ -1。

    本体の { が出るまでは、行内で閉じる { } （interface{} や分割代入の引数）を無視する。
    """
    first = lines[i][offset:]
    depth = net(first)
    j = i
    if depth <= 0:
        if "{" in first:
            return i  # 1行で閉じる関数
        # 引数が複数行にわたる。本体の { が開くまで探す
        for k in range(i + 1, min(i + 20, len(lines))):
            d = net(lines[k])
            if d > 0:
                depth = d
                j = k
                break
        if depth <= 0:
            return -1
    for k in range(j + 1, len(lines)):
        s = lines[k]
        if "}" not in s:
            depth += s.count("{")
            continue
        for ch in s.elems():
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth <= 0:
                    return k
    return -1

def python_functions(text):
    """(名前, 開始行, 行数) のリスト。def の行より深いインデントが続く範囲を本体とみなす。"""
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
        out.append((m[2], i, end - i + 1))
    return out

def go_functions(text):
    """(名前, 開始行, 行数) のリスト。gofmt された Go では、トップレベルの関数は
    行頭の "func " で始まり、行頭の "}" で終わる。文字ごとの解析をしないので速い。"""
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
            out.append((name, start, i - start + 1))
            start = -1
    return out


def code_span(lines):
    """空でない最初と最後の行。"""
    first, last = -1, -1
    for i, s in enumerate(lines):
        if s.strip():
            if first < 0:
                first = i
            last = i
    return first, last

def observe():
    long = []
    total = 0
    unparsed = 0
    targets = [p for p in files("*.go", "*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.py")
               if not p.endswith(".d.ts") and not p.endswith(".min.js")]
    if not targets:
        return skip("Go / TypeScript / JavaScript / Python のファイルがありません")
    for path in targets:
        if path.endswith(".py"):
            for name, start, n in python_functions(read(path)):
                total += 1
                if n > LIMIT:
                    long.append({"label": name, "value": n, "path": path, "line": start + 1, "severity": "info"})
            continue
        if path.endswith(".go"):
            for name, start, n in go_functions(read(path)):
                total += 1
                if n > LIMIT:
                    long.append({"label": name, "value": n, "path": path, "line": start + 1, "severity": "info"})
            continue
        lines = clean_lines(read(path))
        first, last = code_span(lines)
        for i, s in enumerate(lines):
            st = ts_start(s)
            if st == None:
                continue
            name, offset = st
            if offset < 0:
                total += 1
                continue  # 式本体のアロー関数。長さは数えない
            end = find_end(lines, i, offset)
            if end < 0:
                total += 1
                unparsed += 1
                continue
            if name == "(無名関数)" and i - first <= 3 and last - end <= 3:
                continue  # ファイル全体を包むだけの関数（モジュールの包み）
            total += 1
            n = end - i + 1
            if n > LIMIT:
                long.append({"label": name, "value": n, "path": path, "line": i + 1, "severity": "info"})

    result = [
        {"kind": "metric", "label": "%d 行を超える関数" % LIMIT, "value": len(long), "unit": "個"},
        {"kind": "metric", "label": "調べた関数", "value": total, "unit": "個"},
    ]
    if unparsed:
        result.append({"kind": "metric", "label": "終わりを特定できなかった関数", "value": unparsed, "unit": "個"})
    result.append({"kind": "items", "label": "長い関数", "unit": "行", "items": sorted(long, key = lambda f: -f["value"])})
    return result
