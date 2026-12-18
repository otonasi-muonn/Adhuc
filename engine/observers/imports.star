title = "外部パッケージの import"
description = "コードが import / require している外部パッケージ（TypeScript / JavaScript / Go）。相対パス、Node.js と Go の標準ライブラリ、自分のモジュールは除きます。TypeScript / JavaScript は構文解析した import 文と require() の中だけを見ます（Go は行の照合による近似）。動的に組み立てた名前は見えません。項目の key はパッケージ名です。"

JS_EXTS = (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs")

NODE_BUILTINS = {n: True for n in [
    "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto",
    "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2", "https",
    "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring",
    "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events", "tty",
    "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib", "test",
]}

JS_PATTERNS = [
    r"\bfrom\s*[\"']([^\"']+)[\"']",
    r"^\s*import\s*[\"']([^\"']+)[\"']",
    r"\brequire\s*\(\s*[\"']([^\"']+)[\"']\s*\)",
    r"\bimport\s*\(\s*[\"']([^\"']+)[\"']\s*\)",
]

def js_package(spec):
    """import の指定からパッケージ名。外部でなければ None。"""
    if spec.startswith(".") or spec.startswith("/") or spec.startswith("node:") or "://" in spec:
        return None
    # パッケージ名の形をしているものだけ（文字列の中の "from ', '" などを除く）
    if not re.search(r"^(?:@[a-z0-9][\w.-]*/)?[a-z0-9][\w.-]*(?:/[^\s]*)?$", spec):
        return None
    parts = spec.split("/")
    name = parts[0]
    if name.startswith("@") and len(parts) > 1:
        name = parts[0] + "/" + parts[1]
    if NODE_BUILTINS.get(name):
        return None
    return name

def go_modules():
    """go.mod ごとの (自分のモジュール, [依存モジュール])"""
    out = []
    for path in files("go.mod"):
        own = ""
        req = []
        for line in read(path).splitlines():
            m = re.search(r"^module\s+(\S+)", line)
            if m:
                own = m[1]
            m = re.search(r"^\s*(?:require\s+)?([\w.\-]+\.[\w\-]+(?:/\S*)?)\s+v\S+", line)
            if m:
                req.append(m[1])
        out.append((own, req))
    return out

def go_package(spec, mods):
    first = spec.split("/")[0]
    if "." not in first:
        return None  # 標準ライブラリ
    best = ""
    for own, req in mods:
        if own and (spec == own or spec.startswith(own + "/")):
            return None  # 自分のモジュール
        for r in req:
            if (spec == r or spec.startswith(r + "/")) and len(r) > len(best):
                best = r
    return best or spec

def observe():
    js = [p for p in files() if p.endswith(JS_EXTS) and not p.endswith(".d.ts") and not p.endswith(".min.js")]
    gofiles = files("*.go")
    if not js and not gofiles:
        return skip("TypeScript / JavaScript / Go のファイルがありません")
    items = []
    for path in js:
        text = read(path)
        if "import" not in text and "require" not in text:
            continue
        # 構造を読めたファイルでは、import / export 文と require()・import() を呼ぶ文の行だけを見る
        # （文字列やテンプレートの中に書かれた import は数えない）。
        lines_ok = None
        s = syntax(path)
        if s != None:
            lines_ok = {}
            for st in s.statements:
                if st.kind == "import" or st.kind == "export" or "require" in st.calls or "import" in st.calls:
                    for l in range(st.line, st.end + 1):
                        lines_ok[l] = True
        for i, line in enumerate(text.splitlines()):
            if "from" not in line and "import" not in line and "require" not in line:
                continue
            if lines_ok != None and not lines_ok.get(i + 1):
                continue
            head = line.lstrip()
            if head.startswith("//") or head.startswith("*") or head.startswith("/*"):
                continue  # コメント（JSDoc の import('x') など）
            for pat in JS_PATTERNS:
                for spec in re.findall(pat, line):
                    name = js_package(spec)
                    if name:
                        items.append({"label": name, "key": name, "path": path, "line": i + 1})
    mods = go_modules() if gofiles else []
    for path in gofiles:
        block = False
        for i, line in enumerate(read(path).splitlines()):
            s = line.strip()
            if s.startswith("import ("):
                block = True
                continue
            if block and s == ")":
                block = False
                continue
            m = None
            if block:
                m = re.search(r"^(?:[\w.]+\s+)?\"([^\"]+)\"", s)
            elif s.startswith("import "):
                m = re.search(r"^import\s+(?:[\w.]+\s+)?\"([^\"]+)\"", s)
            if m:
                name = go_package(m[1], mods)
                if name:
                    items.append({"label": name, "key": name, "path": path, "line": i + 1})
            if not block and (s.startswith("func ") or s.startswith("type ") or s.startswith("var ")):
                break  # import は宣言より前にしか書けない
    names = {}
    for it in items:
        names[it["key"]] = True
    return [
        {"kind": "metric", "label": "外部パッケージ", "value": len(names), "unit": "packages"},
        {"kind": "items", "label": "import している場所", "items": items},
    ]
