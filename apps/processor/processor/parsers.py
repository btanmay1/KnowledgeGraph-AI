"""File bytes -> ordered blocks with page numbers and heading levels. No model calls here."""
from __future__ import annotations

import csv
import io
import json
import re
import zipfile
from collections import Counter

from .models import Block, ParseResult

MAX_PAGES = 3000
MAX_ROWS = 100_000
MAX_UNZIPPED = 500 * 1024 * 1024


class UnreadableDocument(ValueError):
    """The file cannot be processed however often we retry."""


def clean(text: str) -> str:
    text = text.replace("\u00ad", "").replace("\u200b", "").replace("\ufeff", "").replace("\x00", "")
    return re.sub(r"[ \t\u00a0\u2000-\u200a]+", " ", text).strip()


def decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "utf-16" if data[:2] in (b"\xff\xfe", b"\xfe\xff") else "utf-8", "cp1252"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


# --- plain text and markdown --------------------------------------------------

def parse_txt(data: bytes) -> ParseResult:
    blocks = []
    for i, page in enumerate(decode(data).replace("\r\n", "\n").split("\f")):
        for para in re.split(r"\n\s*\n", page):
            t = clean(re.sub(r"\s*\n\s*", " ", para))
            if not t:
                continue
            heading = len(t) < 80 and "\n" not in para.strip() and not re.search(r"[.!?:;,]$", t) and (t.isupper() or re.match(r"^\d+(\.\d+)*\.?\s+[A-Z]", t))
            blocks.append(Block(kind="heading" if heading else "paragraph", text=t, level=2 if heading else None, page=i + 1 if b"\f" in data else None))
    return ParseResult(blocks=blocks, page_count=None)


def _inline_md(t: str) -> str:
    t = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", t)
    t = re.sub(r"(\*\*|__)(.+?)\1", r"\2", t)
    t = re.sub(r"(?<![\w*])[*_]([^*_]+)[*_](?![\w*])", r"\1", t)
    return clean(re.sub(r"`([^`]*)`", r"\1", t))


def parse_md(data: bytes) -> ParseResult:
    lines = decode(data).replace("\r\n", "\n").split("\n")
    blocks: list[Block] = []
    para: list[str] = []
    title, meta = None, {}
    i = 0
    if lines and lines[0].strip() == "---":
        for j in range(1, min(len(lines), 60)):
            if lines[j].strip() == "---":
                for ln in lines[1:j]:
                    if m := re.match(r"^(\w[\w-]*):\s*(.+)$", ln):
                        meta[m[1].lower()] = m[2].strip().strip("\"'")
                i = j + 1
                break

    def flush():
        if para:
            blocks.append(Block(kind="paragraph", text=_inline_md(" ".join(para))))
            para.clear()

    header: list[str] | None = None
    while i < len(lines):
        ln = lines[i]
        s = ln.strip()
        if s.startswith("```"):
            flush()
            code = []
            i += 1
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            if code:
                blocks.append(Block(kind="code", text="\n".join(code)))
        elif m := re.match(r"^(#{1,6})\s+(.*?)\s*#*$", s):
            flush()
            text = _inline_md(m[2])
            title = title or text
            blocks.append(Block(kind="heading", text=text, level=len(m[1])))
        elif s.startswith("|") and s.endswith("|"):
            flush()
            cells = [_inline_md(c) for c in s.strip("|").split("|")]
            if all(re.fullmatch(r":?-{2,}:?", c.replace(" ", "")) for c in cells):
                pass
            elif header is None:
                header = cells
            else:
                blocks.append(Block(kind="table_row", text=row_text(header, cells)))
        elif m := re.match(r"^([-*+]|\d+[.)])\s+(.*)$", s):
            flush()
            blocks.append(Block(kind="list_item", text=_inline_md(m[2])))
        elif not s:
            flush()
            header = None
        else:
            para.append(s.lstrip("> "))
        i += 1
    flush()
    return ParseResult(title=meta.get("title") or title, blocks=[b for b in blocks if b.text], metadata=meta)


# --- tabular ------------------------------------------------------------------

def row_text(header: list[str], cells: list[str]) -> str:
    pairs = [f"{h or f'Column {i + 1}'}: {c}" for i, (h, c) in enumerate(zip(header, cells)) if c]
    return "; ".join(pairs) + ("." if pairs else "")


def parse_csv(data: bytes) -> ParseResult:
    text = decode(data)
    try:
        dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    rows = [[clean(c) for c in r] for r in csv.reader(io.StringIO(text), dialect)]
    rows = [r for r in rows if any(r)]
    if not rows:
        raise UnreadableDocument("The CSV file has no rows.")
    if len(rows) > MAX_ROWS:
        raise UnreadableDocument(f"The CSV file has {len(rows)} rows; the limit is {MAX_ROWS}.")
    header, body = rows[0], rows[1:]
    if not body:
        raise UnreadableDocument("The CSV file has a header but no data rows.")
    return ParseResult(blocks=[Block(kind="table_row", text=t) for r in body if (t := row_text(header, r))],
                       metadata={"columns": header, "rows": len(body)})


def parse_json(data: bytes) -> ParseResult:
    try:
        value = json.loads(decode(data))
    except (json.JSONDecodeError, RecursionError) as e:
        raise UnreadableDocument(f"The file is not valid JSON: {e}") from e
    blocks: list[Block] = []

    def scalar(v):
        return clean(str(v)) if not isinstance(v, bool) else ("yes" if v else "no")

    def walk(v, path: str, depth: int):
        if len(blocks) > MAX_ROWS:
            raise UnreadableDocument("The JSON file holds too many records.")
        if depth > 40:
            raise UnreadableDocument("The JSON file is nested too deeply.")
        if isinstance(v, dict):
            flat = {k: scalar(x) for k, x in v.items() if x is not None and not isinstance(x, (dict, list))}
            flat |= {k: ", ".join(scalar(i) for i in x) for k, x in v.items()
                     if isinstance(x, list) and x and all(not isinstance(i, (dict, list)) for i in x)}
            prose = [k for k, x in flat.items() if len(x) > 80 or re.search(r"\w[.!?]$", x)]
            short = {k: x for k, x in flat.items() if k not in prose}
            if short:
                blocks.append(Block(kind="table_row", text=row_text([k.replace("_", " ").capitalize() for k in short], list(short.values()))))
            blocks.extend(Block(kind="paragraph", text=flat[k]) for k in prose)
            for k, x in v.items():
                if isinstance(x, (dict, list)) and k not in flat:
                    blocks.append(Block(kind="heading", text=k.replace("_", " ").capitalize(), level=min(6, depth + 2)))
                    walk(x, f"{path}.{k}", depth + 1)
        elif isinstance(v, list):
            for x in v:
                walk(x, path, depth + 1)
        elif v is not None:
            blocks.append(Block(kind="paragraph", text=scalar(v)))

    walk(value, "$", 0)
    # A heading directly followed by another heading or nothing carries no content.
    blocks = [b for i, b in enumerate(blocks) if b.text and not (b.kind == "heading" and i + 1 == len(blocks))]
    title = value.get("title") or value.get("name") if isinstance(value, dict) else None
    return ParseResult(title=title if isinstance(title, str) else None, blocks=blocks)


# --- html ---------------------------------------------------------------------

def parse_html(data: bytes) -> ParseResult:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(data, "lxml")
    title = clean(soup.title.get_text()) if soup.title else None
    meta = {}
    for m in soup.find_all("meta"):
        k = (m.get("name") or m.get("property") or "").lower()
        if k in ("author", "description", "date", "article:published_time", "og:site_name") and m.get("content"):
            meta[k] = m["content"][:500]
    for t in soup(["script", "style", "noscript", "template", "svg", "iframe", "form", "nav", "footer", "aside", "button"]):
        t.decompose()
    # Hidden text is invisible to the reader, so it must not become evidence.
    for t in soup.find_all(lambda e: e.has_attr("hidden") or e.get("aria-hidden") == "true" or re.search(r"display\s*:\s*none|visibility\s*:\s*hidden", e.get("style") or "")):
        t.decompose()
    root = soup.find("main") or soup.find("article") or soup.body or soup
    blocks: list[Block] = []
    header: list[str] = []
    done = set()
    for el in root.find_all(["h1", "h2", "h3", "h4", "h5", "h6", "p", "li", "tr", "pre", "blockquote", "td", "div"]):
        if any(id(p) in done for p in el.parents):
            continue
        if el.name == "div":
            if el.find(["p", "div", "li", "table", "h1", "h2", "h3", "h4", "pre", "ul", "ol"]):
                continue
        if el.name == "td" or (el.name in ("li", "blockquote") and el.find(["p", "li"])):
            continue
        done.add(id(el))
        if el.name == "tr":
            cells = [clean(c.get_text(" ")) for c in el.find_all(["td", "th"])]
            if el.find("th") and not el.find("td"):
                header = cells
            elif any(cells):
                blocks.append(Block(kind="table_row", text=row_text(header or [""] * len(cells), cells)))
            continue
        t = clean(re.sub(r"\s+", " ", el.get_text("" if el.name == "pre" else " ")))
        t = re.sub(r"\s+([,.;:!?)])", r"\1", t)
        if not t:
            continue
        if el.name[0] == "h" and el.name[1:].isdigit():
            blocks.append(Block(kind="heading", text=t, level=int(el.name[1])))
        else:
            blocks.append(Block(kind={"li": "list_item", "pre": "code"}.get(el.name, "paragraph"), text=t))
    if not blocks:
        t = clean(re.sub(r"\s+", " ", root.get_text(" ")))
        blocks = [Block(kind="paragraph", text=t)] if t else []
    return ParseResult(title=title, blocks=blocks, metadata=meta)


# --- docx ---------------------------------------------------------------------

def parse_docx(data: bytes) -> ParseResult:
    import docx
    from docx.table import Table

    try:
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            if sum(i.file_size for i in z.infolist()) > MAX_UNZIPPED:
                raise UnreadableDocument("The DOCX file expands to more than 500 MB.")
        d = docx.Document(io.BytesIO(data))
    except UnreadableDocument:
        raise
    except Exception as e:
        raise UnreadableDocument(f"The DOCX file is corrupt or password-protected: {e}") from e
    blocks: list[Block] = []
    page = 1
    saw_break = False
    for item in d.iter_inner_content():
        if isinstance(item, Table):
            rows = [[clean(c.text) for c in r.cells] for r in item.rows]
            if len(rows) > 1:
                blocks += [Block(kind="table_row", text=t, page=page) for r in rows[1:] if (t := row_text(rows[0], r))]
            elif rows:
                blocks.append(Block(kind="table_row", text=row_text([""] * len(rows[0]), rows[0]), page=page))
            continue
        breaks = len(item._p.xpath('.//w:br[@w:type="page"] | .//w:lastRenderedPageBreak'))
        t = clean(item.text.replace("\n", " "))
        style = (item.style.name or "") if item.style else ""
        if t:
            if m := re.match(r"Heading (\d)", style):
                blocks.append(Block(kind="heading", text=t, level=min(6, int(m[1])), page=page))
            elif style == "Title":
                blocks.append(Block(kind="heading", text=t, level=1, page=page))
            else:
                blocks.append(Block(kind="list_item" if style.startswith("List") else "paragraph", text=t, page=page))
        if breaks:
            page += breaks
            saw_break = True
    if not saw_break:  # Word stores page numbers only when it laid the file out
        for b in blocks:
            b.page = None
    p = d.core_properties
    meta = {k: str(v) for k, v in {"author": p.author, "created": p.created and p.created.date()}.items() if v}
    return ParseResult(title=p.title or None, blocks=blocks, page_count=page if saw_break else None, metadata=meta)


# --- pdf ----------------------------------------------------------------------

def parse_pdf(data: bytes) -> ParseResult:
    import pdfplumber
    from pdfminer.pdfdocument import PDFPasswordIncorrect

    try:
        pdf = pdfplumber.open(io.BytesIO(data))
    except Exception as e:
        if isinstance(e, PDFPasswordIncorrect) or "Password" in repr(e):
            raise UnreadableDocument("The PDF is password-protected.") from e
        raise UnreadableDocument(f"The PDF is corrupt: {type(e).__name__}") from e
    with pdf:
        n = len(pdf.pages)
        if n > MAX_PAGES:
            raise UnreadableDocument(f"The PDF has {n} pages; the limit is {MAX_PAGES}.")
        pages: list[list[dict]] = []
        for page in pdf.pages:
            lines = []
            for ln in page.extract_text_lines(return_chars=True, strip=True):
                sizes = [c["size"] for c in ln["chars"] if c["text"].strip()]
                if not sizes:
                    continue
                bold = sum("bold" in c["fontname"].lower() for c in ln["chars"]) > len(ln["chars"]) * 0.8
                lines.append({"text": clean(ln["text"]), "size": round(max(set(sizes), key=sizes.count), 1), "top": ln["top"], "bottom": ln["bottom"],
                              "x1": ln["x1"], "bold": bold, "height": page.height, "width": page.width})
            pages.append([x for x in lines if x["text"]])
            page.close()
        info = {k.lower(): str(v) for k, v in (pdf.metadata or {}).items() if k in ("Title", "Author", "CreationDate") and v}

    all_lines = [x for p in pages for x in p]
    if not all_lines:
        raise UnreadableDocument("The PDF has no text layer. It is probably a scan; run OCR on it first.")
    body = Counter(x["size"] for x in all_lines for _ in range(len(x["text"]))).most_common(1)[0][0]

    # Running headers and footers repeat at the page edge with only the number changing.
    edge = Counter()
    norm = lambda t: re.sub(r"\d+", "#", t)
    for p in pages:
        for x in {norm(l["text"]) for l in p if l["top"] < l["height"] * 0.08 or l["bottom"] > l["height"] * 0.92}:
            edge[x] += 1
    repeated = {t for t, c in edge.items() if len(pages) >= 3 and c > len(pages) * 0.5}

    heading_sizes = sorted({x["size"] for x in all_lines if x["size"] > body * 1.12}, reverse=True)
    blocks: list[Block] = []
    for pno, lines in enumerate(pages, 1):
        cur: list[dict] = []

        def flush():
            if cur:
                t = cur[0]["text"]
                for l in cur[1:]:
                    t = t[:-1] + l["text"] if re.search(r"[a-z]-$", t) and l["text"][:1].islower() else f"{t} {l['text']}"
                bullet = re.match(r"^[•‣▪●–-]\s+", t)
                blocks.append(Block(kind="list_item" if bullet else "paragraph", text=t[bullet.end():] if bullet else t, page=pno))
                cur.clear()

        for l in lines:
            at_edge = l["top"] < l["height"] * 0.08 or l["bottom"] > l["height"] * 0.92
            if at_edge and (norm(l["text"]) in repeated or re.fullmatch(r"(page\s*)?\d+(\s*(of|/)\s*\d+)?", l["text"], re.I)):
                continue
            is_heading = len(l["text"]) < 120 and (l["size"] > body * 1.12 or (l["bold"] and l["size"] >= body and not re.search(r"[.;,]$", l["text"]) and len(l["text"]) < 70))
            if is_heading:
                flush()
                level = min(6, heading_sizes.index(l["size"]) + 1) if l["size"] in heading_sizes else min(6, len(heading_sizes) + 1)
                blocks.append(Block(kind="heading", text=l["text"], level=level, page=pno))
                continue
            if cur and (l["top"] - cur[-1]["bottom"] > l["size"] * 0.8 or re.match(r"^[•‣▪●]\s", l["text"])):
                flush()
            cur.append(l)
        flush()
    title = info.pop("title", None)
    if title and title.lower() in ("untitled", "(anonymous)", "anonymous"):
        title = None
    warnings = [f"{e} of {n} pages have no text layer." for e in [sum(not p for p in pages)] if e]
    return ParseResult(title=title, blocks=blocks, page_count=n, metadata=info, warnings=warnings)


PARSERS = {"pdf": parse_pdf, "docx": parse_docx, "txt": parse_txt, "md": parse_md, "csv": parse_csv, "json": parse_json, "html": parse_html}


def parse(data: bytes, fmt: str) -> ParseResult:
    if fmt not in PARSERS:
        raise UnreadableDocument(f"Unsupported format: {fmt}")
    r = PARSERS[fmt](data)
    r.blocks = [b for b in r.blocks if b.text.strip()]
    if not any(b.kind != "heading" for b in r.blocks):
        raise UnreadableDocument("No readable text was found in this file.")
    if not r.title:
        first = next((b for b in r.blocks[:3] if b.kind == "heading"), None)
        r.title = first.text if first else None
    return r
