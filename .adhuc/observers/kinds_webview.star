title = "共通規格の kind：Webview"
description = "Adhuc 自身のための観測。表現（extension/media/main.js）が描き分ける kind。項目の key は kind の名前なので、ほかの場所の kind を出す観測と名前で照らし合わされます（この観測はそれらを知りません）。"

PATH = "extension/media/main.js"
# 観測結果（o）の kind だけ。関数の種類（u.kind）などは別のもの。
PATTERN = r'\bo\.kind === "(\w+)"'

def observe():
    if PATH not in files(PATH):
        return skip("%s がありません" % PATH)
    items = []
    for i, line in enumerate(read(PATH).splitlines()):
        for k in re.findall(PATTERN, line):
            if k not in [it["key"] for it in items]:
                items.append({"label": k, "key": k, "path": PATH, "line": i + 1})
    return {"kind": "items", "label": "kind", "items": items}
