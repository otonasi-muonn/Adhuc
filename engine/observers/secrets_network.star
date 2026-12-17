title = "秘密情報・外部通信の候補"
description = "API キーやトークンらしい文字列と、外部と通信しているらしいコード・URL の候補。正規表現による近似で、見落としも誤検出もあります。候補が見つからないことは、安全であることを意味しません。"
# 秘密情報らしき文字列（どのファイルでも探す）
SECRETS = [
    ("AWS アクセスキー", r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"),
    ("GitHub トークン", r"\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})"),
    ("OpenAI / Anthropic キー", r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}"),
    ("Slack トークン", r"\bxox[abposr]-[A-Za-z0-9-]{10,}"),
    ("Google API キー", r"\bAIza[0-9A-Za-z_-]{35}"),
    ("Stripe キー", r"\b[rs]k_live_[0-9A-Za-z]{20,}"),
    ("秘密鍵", r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    ("JWT", r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    ("URL 内の認証情報", r"\b[a-z][a-z0-9+.-]*://[^/\s:@\"']+:[^/\s:@\"']+@"),
]

# key = "value" の形で、キー名が秘密っぽく値が英字と数字を含む 12 文字以上のもの
GENERIC = r"(?i)([\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential|private[_-]?key)[\w.-]*)[\"']?\s*[:=]\s*[\"']([^\"'\s]{12,})[\"']"

# .env などの設定ファイルで、引用符なしで書かれた値
ENV_LINE = r"(?i)^\s*(?:export\s+)?([\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential)[\w.-]*)\s*[=:]\s*([^\s\"'#]{12,})\s*$"
ENV_EXTS = (".properties", ".ini", ".conf", ".cfg")

# 外部通信らしきコード（ソースコードだけで探す）
NETWORK = [
    ("Go: ネットワーク系パッケージの import", ".go", r"^\s*(?:\w+\s+)?\"(net|net/http|net/rpc|net/smtp|net/url|crypto/tls|google\.golang\.org/grpc|github\.com/gorilla/websocket)\"\s*$"),
    ("Go: HTTP 通信", ".go", r"\bhttp\.(?:Get|Post|PostForm|Head|NewRequest|NewRequestWithContext|ListenAndServe|ListenAndServeTLS|DefaultClient|Client\s*\{)"),
    ("Go: ソケット", ".go", r"\b(?:net|tls)\.(?:Dial\w*|Listen\w*)\s*\("),
    ("Go: gRPC", ".go", r"\bgrpc\.(?:Dial|NewClient|NewServer)\s*\("),
    ("JS/TS: fetch", "js", r"(?:^|[^\w.])fetch\s*\("),
    ("JS/TS: XMLHttpRequest / WebSocket / EventSource", "js", r"\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource)\b"),
    ("JS/TS: 通信ライブラリ", "js", r"(?:from\s+|require\s*\(\s*)[\"'](?:node:)?(?:https?|http2|net|tls|dgram|axios|node-fetch|undici|ws|got|superagent|socket\.io-client)[\"']"),
    ("JS/TS: http(s) モジュール呼び出し", "js", r"\bhttps?\.(?:get|request|createServer)\s*\("),
    ("JS/TS: sendBeacon", "js", r"\bnavigator\.sendBeacon\s*\("),
    ("Python: 通信", ".py", r"(?:^\s*(?:import|from)\s+(?:requests|httpx|urllib|socket|aiohttp|http\.client)\b|\brequests\.(?:get|post|put|delete)\s*\()"),
]

URL = r"\bhttps?://[^\s\"'`<>)\]]+"

JS_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs")
CODE_EXTS = (".go", ".py") + JS_EXTS
LOCKFILES = ("go.sum", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock")

def basename(path):
    return path[path.rfind("/") + 1:]

def mask(s):
    if len(s) <= 8:
        return s[:2] + "…"
    return "%s…（%d 文字）" % (s[:4], len(s))

def lang_of(path):
    if path.endswith(".go"):
        return ".go"
    if path.endswith(".py"):
        return ".py"
    if path.endswith(JS_EXTS):
        return "js"
    return ""

def looks_secret(v):
    if v.startswith("${") or v.startswith("<") or v.startswith("%") or "process.env" in v:
        return False
    return re.search(r"[A-Za-z]", v) != None and re.search(r"[0-9]", v) != None

def scan(path, text, secrets, network):
    secret_any = "|".join([p for _, p in SECRETS])
    net_any = "|".join([p for _, _, p in NETWORK])
    name = basename(path)
    lang = lang_of(path)
    is_lock = name in LOCKFILES
    is_env = name.startswith(".env") or name.endswith(ENV_EXTS)

    has_secret = (re.search(secret_any, text) != None or re.search(GENERIC, text) != None or
                  (is_env and re.search("(?m)" + ENV_LINE, text) != None))
    has_net = lang != "" and re.search("(?m)" + net_any, text) != None
    has_url = path.endswith(CODE_EXTS) and re.search(URL, text) != None
    if not (has_secret or has_net or has_url):
        return

    for i, line in enumerate(text.splitlines()):
        if has_secret:
            for label, pat in SECRETS:
                m = re.search(pat, line)
                if m:
                    # 値そのものは表示しない（画面や問題パネルに秘密情報を広げない）
                    secrets.append({"label": "%s らしい文字列: %s" % (label, mask(m[0])),
                                    "path": path, "line": i + 1, "severity": "warning"})
            if not is_lock:
                m = re.search(GENERIC, line)
                if not m and is_env:
                    m = re.search(ENV_LINE, line)
                if m and looks_secret(m[2]):
                    secrets.append({"label": "%s に値が直接書かれている: %s" % (m[1], mask(m[2])),
                                    "path": path, "line": i + 1, "severity": "warning"})
        if has_net:
            for label, l, pat in NETWORK:
                if l != lang:
                    continue
                m = re.search(pat, line)
                if m:
                    network.append({"label": "%s: %s" % (label, m[0].strip()), "path": path, "line": i + 1})
        if has_url:
            for u in re.findall(URL, line):
                network.append({"label": "URL: " + u, "path": path, "line": i + 1})

def observe():
    secrets = []
    network = []
    for path in files():
        if path.startswith(".adhuc/observers/"):
            continue  # 観測プログラム自身のパターンを拾わない
        text = read(path)
        if text != "":
            scan(path, text, secrets, network)
    return [
        {"kind": "metric", "label": "秘密情報の候補", "value": len(secrets), "unit": "件"},
        {"kind": "metric", "label": "外部通信の候補", "value": len(network), "unit": "件"},
        {"kind": "items", "label": "秘密情報の候補（確認を勧めます）", "items": secrets},
        {"kind": "items", "label": "外部通信の候補", "items": network},
    ]
