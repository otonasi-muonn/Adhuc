title = "共通規格の kind：Engine"
description = "Adhuc 自身のための観測。検証（Engine）が受け付ける kind。項目の key は kind の名前なので、ほかの場所の kind を出す観測と名前で照らし合わされます（この観測はそれらを知りません）。"

PATH = "engine/standard.go"
PATTERN = r'^\s*"(\w+)":\s*\{"kind"'

def observe():
    if PATH not in files(PATH):
        return skip("%s がありません" % PATH)
    items = []
    for i, line in enumerate(read(PATH).splitlines()):
        m = re.search(PATTERN, line)
        if m and m[1] not in [it["key"] for it in items]:
            items.append({"label": m[1], "key": m[1], "path": PATH, "line": i + 1})
    return {"kind": "items", "label": "kind", "items": items}
