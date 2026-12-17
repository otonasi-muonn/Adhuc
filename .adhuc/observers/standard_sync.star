title = "共通規格の整合性"
description = "Adhuc 自身のための観測。観測結果の kind が、検証（Engine）・仕様（GUIDE.md）・表現（Webview）の3か所で揃っているか。"

PLACES = [
    # (場所, ファイル, kind を取り出す正規表現)
    ("Engine", "engine/standard.go", r'(?m)^\s*"(\w+)":\s*\{"kind"'),
    ("GUIDE", "engine/GUIDE.md", r"(?m)^### (\w+) — "),
    ("Webview", "extension/media/main.js", r'kind === "(\w+)"'),
]

def observe():
    found = {}
    kinds = []
    for place, path, pattern in PLACES:
        found[place] = re.findall(pattern, read(path))
        for k in found[place]:
            if k not in kinds:
                kinds.append(k)

    rows = []
    problems = []
    for k in kinds:
        row = [k]
        for place, path, _ in PLACES:
            ok = k in found[place]
            row.append("✓" if ok else "—")
            if not ok:
                problems.append({"label": "kind \"%s\" が %s にない" % (k, place), "path": path, "severity": "warning"})
        rows.append(row)

    return [
        {"kind": "metric", "label": "不一致", "value": len(problems), "unit": "件"},
        {"kind": "metric", "label": "kind", "value": len(kinds)},
        {"kind": "table", "columns": ["kind"] + [p[0] for p in PLACES], "rows": rows},
        {"kind": "items", "label": "揃っていない箇所", "items": problems},
    ]
