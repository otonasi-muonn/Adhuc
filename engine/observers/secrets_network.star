title = "秘密情報・外部通信の候補"
description = "API キーやトークンらしい文字列と、外部と通信しているらしいコードの候補。正規表現による近似で、見落としも誤検出もあります。testdata / vendor は対象外です。候補が見つからないことは、安全であることを意味しません。"

# 正規表現は大きなテキストでは遅いので、まず部分文字列（hints）で行を絞ってから使う。

# 秘密情報らしい文字列（どのファイルでも探す）: (名前, hints, 正規表現)
SECRETS = [
    ("AWS アクセスキー", ["AKIA", "ASIA"], r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ("GitHub トークン", ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})"),
    ("OpenAI / Anthropic キー", ["sk-"], r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}"),
    ("Slack トークン", ["xox"], r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
    ("Google API キー", ["AIza"], r"\bAIza[0-9A-Za-z_-]{35}"),
    ("Stripe キー", ["_live_"], r"\b[rs]k_live_[0-9A-Za-z]{20,}"),
    ("秘密鍵", ["PRIVATE KEY-----"], r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("JWT", ["eyJ"], r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    ("URL 内の認証情報", ["://"], r"\b[a-z][a-z0-9+.-]*://[^/\s:@\"']+:[^/\s:@\"']+@"),
]

# key = "value" の形で、キー名が秘密っぽく、値が英字と数字を含む 12 文字以上のもの
KEY_WORDS = ["key", "secret", "token", "passw", "credential"]
GENERIC = r"(?i)([\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential|private[_-]?key)[\w.-]*)[\"']?\s*[:=]\s*[\"']([^\"'\s]{12,})[\"']"
# .env などの設定ファイルで、引用符なしで書かれた値
ENV_LINE = r"(?i)^\s*(?:export\s+)?([\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential)[\w.-]*)\s*[=:]\s*([^\s\"'#]{12,})\s*$"
ENV_EXTS = (".properties", ".ini", ".conf", ".cfg")

# 外部通信らしいコード（ソースコードだけで探す）: (名前, 言語, hints, 正規表現)
NETWORK = [
    ("Go: ネットワーク系パッケージの import", "go", ["\"net", "crypto/tls", "grpc\"", "websocket\""], r"^\s*(?:\w+\s+)?\"(net|net/http|net/rpc|net/smtp|crypto/tls|google\.golang\.org/grpc|github\.com/gorilla/websocket)\"\s*$"),
    ("Go: HTTP 通信", "go", ["http."], r"\bhttp\.(?:Get|Post|PostForm|Head|NewRequest|NewRequestWithContext|ListenAndServe|ListenAndServeTLS|DefaultClient|Client\s*\{)"),
    ("Go: ソケット", "go", ["net.", "tls."], r"\b(?:net|tls)\.(?:Dial\w*|Listen\w*)\s*\("),
    ("Go: gRPC", "go", ["grpc."], r"\bgrpc\.(?:Dial|NewClient|NewServer)\s*\("),
    ("JS/TS: fetch", "js", ["fetch"], r"(?:^|[^\w.])fetch\s*\("),
    ("JS/TS: XMLHttpRequest / WebSocket / EventSource", "js", ["XMLHttpRequest", "WebSocket", "EventSource"], r"\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b"),
    ("JS/TS: 通信ライブラリ", "js", ["http", "net", "tls", "dgram", "axios", "fetch", "undici", "ws", "got", "superagent", "socket.io"], r"(?:from\s+|require\s*\(\s*)[\"'](?:node:)?(?:https?|http2|net|tls|dgram|axios|node-fetch|undici|ws|got|superagent|socket\.io-client)[\"']"),
    ("JS/TS: http(s) モジュール呼び出し", "js", ["http."], r"\bhttps?\.(?:get|request|createServer)\s*\("),
    ("JS/TS: sendBeacon", "js", ["sendBeacon"], r"\bnavigator\.sendBeacon\s*\("),
    ("Python: 通信", "py", ["requests", "httpx", "urllib", "socket", "aiohttp", "http.client"], r"(?:^\s*(?:import|from)\s+(?:requests|httpx|urllib|socket|aiohttp|http\.client)\b|\brequests\.(?:get|post|put|delete)\s*\()"),
]

JS_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")
LOCKFILES = ("go.sum", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock")

def basename(path):
    return path[path.rfind("/") + 1:]

def lang_of(path):
    if path.endswith(".go"):
        return "go"
    if path.endswith(".py"):
        return "py"
    if path.endswith(JS_EXTS):
        return "js"
    return ""

# テスト用データとベンダー化された外部コードは、このプロジェクトのコードではないので見ない。
def excluded(path):
    p = "/" + path
    return "/testdata/" in p or "/vendor/" in p or "/node_modules/" in p or path.endswith(".min.js")

def mask(s):
    if len(s) <= 8:
        return s[:2] + "…"
    return "%s…（%d 文字）" % (s[:4], len(s))

def looks_secret(v):
    if v.startswith("${") or v.startswith("<") or v.startswith("%") or "process.env" in v:
        return False
    return re.search(r"[A-Za-z]", v) != None and re.search(r"[0-9]", v) != None

def has_any(text, hints):
    for h in hints:
        if h in text:
            return True
    return False

def scan(path, text, secrets, network):
    name = basename(path)
    lang = lang_of(path)
    is_env = name.startswith(".env") or name.endswith(ENV_EXTS)
    generic = name not in LOCKFILES and has_any(text.lower(), KEY_WORDS)
    secret_rules = [s for s in SECRETS if has_any(text, s[1])]
    net_rules = [n for n in NETWORK if n[1] == lang and has_any(text, n[2])]
    if not (generic or secret_rules or net_rules):
        return

    for i, line in enumerate(text.splitlines()):
        for label, hints, pat in secret_rules:
            if has_any(line, hints):
                m = re.search(pat, line)
                if m:
                    # 値そのものは表示しない（画面や問題パネルに秘密情報を広げない）
                    secrets.append({"label": "%s らしい文字列: %s" % (label, mask(m[0])),
                                    "path": path, "line": i + 1, "severity": "warning"})
        if generic and has_any(line.lower(), KEY_WORDS):
            m = re.search(GENERIC, line)
            if not m and is_env:
                m = re.search(ENV_LINE, line)
            if m and looks_secret(m[2]):
                secrets.append({"label": "%s に値が直接書かれている: %s" % (m[1], mask(m[2])),
                                "path": path, "line": i + 1, "severity": "warning"})
        for label, _, hints, pat in net_rules:
            if has_any(line, hints):
                m = re.search(pat, line)
                if m:
                    network.append({"label": "%s: %s" % (label, m[0].strip()), "path": path, "line": i + 1})

def observe():
    secrets = []
    network = []
    for path in files():
        if excluded(path):
            continue
        text = read(path)
        if text != "":
            scan(path, text, secrets, network)
    return [
        {"kind": "metric", "label": "秘密情報の候補", "value": len(secrets), "unit": "件"},
        {"kind": "metric", "label": "外部通信の候補", "value": len(network), "unit": "件"},
        {"kind": "items", "label": "秘密情報の候補（確認を勧めます）", "items": secrets},
        {"kind": "items", "label": "外部通信の候補", "items": network},
    ]
