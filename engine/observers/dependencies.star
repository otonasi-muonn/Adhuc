title = "依存関係"
description = "package.json / go.mod / requirements.txt に宣言された依存パッケージ。"

def from_package_json(path):
    rows = []
    data = json.decode(read(path))
    for section, kind in [("dependencies", "runtime"), ("devDependencies", "dev"), ("peerDependencies", "peer")]:
        for name, version in data.get(section, {}).items():
            rows.append([name, version, kind, path])
    return rows

def from_go_mod(path):
    rows = []
    for line in read(path).splitlines():
        m = re.search(r"^\s*(?:require\s+)?([\w.\-]+\.[\w\-]+(?:/\S*)?)\s+(v\S+)(\s*//\s*indirect)?", line)
        if m:
            rows.append([m[1], m[2], "indirect" if m[3] else "runtime", path])
    return rows

def from_requirements(path):
    rows = []
    for line in read(path).splitlines():
        line = line.split("#")[0].strip()
        if not line or line.startswith("-"):
            continue
        m = re.search(r"^([A-Za-z0-9_.\-\[\]]+)\s*(.*)$", line)
        if m:
            rows.append([m[1], m[2] or "*", "runtime", path])
    return rows

def observe():
    rows = []
    manifests = files("package.json", "go.mod", "requirements*.txt")
    for path in manifests:
        if path.endswith("package.json"):
            rows += from_package_json(path)
        elif path.endswith("go.mod"):
            rows += from_go_mod(path)
        else:
            rows += from_requirements(path)
    if not manifests:
        return skip("package.json / go.mod / requirements.txt がありません")
    direct = [r for r in rows if r[2] != "indirect"]
    return [
        {"kind": "metric", "label": "直接依存", "value": len(direct), "unit": "packages"},
        {"kind": "metric", "label": "間接依存 (go.mod)", "value": len(rows) - len(direct), "unit": "packages"},
        {"kind": "table", "label": "宣言された依存", "columns": ["package", "version", "type", "manifest"], "rows": rows},
    ]
