title = "依存関係"
description = "package.json / go.mod / requirements.txt に宣言された依存パッケージ。項目の key はパッケージ名なので、同じ名前を出す別の観測（import など）と照らし合わせられます。"

def line_of(lines, needle, start):
    """needle を含む最初の行（1 始まり）。見つからなければ start。"""
    for i in range(len(lines)):
        if needle in lines[i]:
            return i + 1
    return start

def from_package_json(path):
    out = []
    text = read(path)
    lines = text.splitlines()
    data = json.decode(text)
    for section, kind in [("dependencies", "実行時"), ("devDependencies", "開発用"), ("peerDependencies", "peer")]:
        for name, version in data.get(section, {}).items():
            out.append({"name": name, "version": version, "kind": kind, "path": path, "line": line_of(lines, "\"%s\"" % name, 1)})
    return out

def from_go_mod(path):
    out = []
    for i, line in enumerate(read(path).splitlines()):
        m = re.search(r"^\s*(?:require\s+)?([\w.\-]+\.[\w\-]+(?:/\S*)?)\s+(v\S+)(\s*//\s*indirect)?", line)
        if m:
            out.append({"name": m[1], "version": m[2], "kind": "間接" if m[3] else "実行時", "path": path, "line": i + 1})
    return out

def from_requirements(path):
    out = []
    for i, line in enumerate(read(path).splitlines()):
        line = line.split("#")[0].strip()
        if not line or line.startswith("-"):
            continue
        m = re.search(r"^([A-Za-z0-9_.\-]+)(?:\[[^\]]*\])?\s*(.*)$", line)
        if m:
            out.append({"name": m[1].lower().replace("_", "-"), "version": m[2] or "*", "kind": "実行時", "path": path, "line": i + 1})
    return out

def observe():
    deps = []
    manifests = files("package.json", "go.mod", "requirements*.txt")
    if not manifests:
        return skip("package.json / go.mod / requirements.txt がありません")
    for path in manifests:
        if path.endswith("package.json"):
            deps += from_package_json(path)
        elif path.endswith("go.mod"):
            deps += from_go_mod(path)
        else:
            deps += from_requirements(path)
    direct = [d for d in deps if d["kind"] != "間接"]
    return [
        {"kind": "metric", "label": "直接依存", "value": len(direct), "unit": "packages"},
        {"kind": "metric", "label": "間接依存 (go.mod)", "value": len(deps) - len(direct), "unit": "packages"},
        {"kind": "items", "label": "宣言された依存", "items": [
            {"label": "%s %s（%s）" % (d["name"], d["version"], d["kind"]), "key": d["name"], "path": d["path"], "line": d["line"]}
            for d in deps
        ]},
    ]
