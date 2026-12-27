"""Normalize verified duplicate OCR overlays in the job's private working copy."""
import io
import logging
import re
import tempfile
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

import pymupdf

from pdf2zh_pro.source_map import output_layout

LOG = logging.getLogger("zotero_pdf2zh_server.translate")


def _strip_invisible(data):
    """Drop invisible text-show operations and preserve surrounding artwork."""
    from babeldoc.pdfminer.pdfinterp import PDFContentParser, PDFStream
    from babeldoc.pdfminer.psparser import PSEOF, PSKeyword

    parser = PDFContentParser([PDFStream({}, data)])
    mode = 0
    stack = []
    operands = []
    chunks = []
    cursor = 0
    while True:
        try:
            pos, operand = parser.nextobject()
        except PSEOF:
            break
        if not isinstance(operand, PSKeyword):
            operands.append((pos, operand))
            continue
        op = operand.name
        if op == b"q":
            stack.append(mode)
        elif op == b"Q":
            mode = stack.pop()
        elif op == b"Tr":
            mode = operands[-1][1]
        elif mode == 3 and op in (b"Tj", b"TJ", b"'", b'"'):
            start = operands[-3 if op == b'"' else -1][0]
            chunks.append(data[cursor:start] + b" ")
            cursor = pos + len(op)
        operands.clear()
    if not cursor:
        return None
    chunks.append(data[cursor:])
    return b"".join(chunks)


# Standard glyph order from Latin Modern Roman (CTAN lm), including ligatures.
_LM = {i: ord(ch) for i, ch in enumerate(
    'Aa&^~*@Bb\\|{}[]Cc:,Dd$Ee8=!Ff54Gg`>Hh-IiJjKkLl<MmNn9#Oo1Pp()%.+Qq?"\'RrSs;76/ Tt32Uu_VvWwXxYyZz0ﬀﬃﬄﬁﬂ', 27)}
_LM.update({207: 231, 280: 8230, 284: 8211, 501: 8216, 502: 8217})


def _inferred(trace, votes):
    # Hidden OCR is often offset and uses different word spacing. Match individual
    # glyph centres in a small spatial index, then vote across occurrences.
    matches = 0
    grid = defaultdict(list)
    for s in trace:
        if s["type"] != 3:
            continue
        for u, _, _, (l, t, r, b) in s["chars"]:
            if not 32 <= u < 0xfffd:
                continue
            x, y = (l + r) / 2, (t + b) / 2
            grid[int(x // 8), int(y // 8)].append((x, y, r - l, u))
    for s in trace:
        if s["type"] != 0:
            continue
        for u, gid, _, (l, t, r, b) in s["chars"]:
            if u not in (0, -1, 65533) or r <= l or b <= t:
                continue
            x, y = (l + r) / 2, (t + b) / 2
            ix, iy = int(x // 8), int(y // 8)
            nearest = (float("inf"), 0)
            for i in (ix - 1, ix, ix + 1):
                for j in (iy - 1, iy, iy + 1):
                    for a, h, width, v in grid.get((i, j), ()):
                        if abs(y - h) < 0.45 * (b - t) and abs(x - a) < 0.65 * (r - l):
                            nearest = min(nearest, ((x - a)**2 + 0.5 * (y - h)**2 + 0.12 * (r - l - width)**2, v))
            if nearest[1]:
                votes[s["font"], gid][nearest[1]] += 1
                matches += 1
    return matches


def _guess(face, votes):
    result = {}
    for (name, gid), counts in votes.items():
        if not (face == name or (len(name) >= 18 and face.startswith(name))):
            continue
        ch, n = counts.most_common(1)[0]
        if n >= 2 and n >= 0.75 * sum(counts.values()):
            result[gid] = ch
    # Subset font names need not identify their encoding. A strong match across
    # distinct letters can also identify a standard glyph order.
    letters = {k: v for k, v in result.items() if chr(v).isascii() and chr(v).isalpha()}
    if len(letters) >= 8:
        for table in (_TIMES, _LM, {i: i for i in range(32, 127)}):
            if sum(table.get(k) == v for k, v in letters.items()) >= 0.9 * len(letters):
                return {**result, **table}
    return result


# Known CID tables supplement inferred mappings for rare glyphs.
_TIMES = {**{i: i + 29 for i in range(3, 98)}, 171: 8230, 214: 710, 238: 215, 303: 948, 545: 961}
_SYMBOL = {3: 32, 14: 43, 16: 8722, 32: 61}
_CJK = {28595: 32, 258: 8230, 712: 65292}
_MATH = {31: "<", 173: "⎧", 174: "⎨", 14: "+", 116: "≥", 175: "⎩", 152: "⋅",
         94: "{", 96: "}", 100: "≤", 71: "δ", 166: "∑", 32: "=", 117: "×",
         83: "π", 85: "ρ", 70: "χ", 143: "∈", 33: ">"}


def _stream(doc, content):
    ref = doc.get_new_xref()
    doc.update_object(ref, "<<>>")
    doc.update_stream(ref, content)
    return ref


def _restore_fonts(doc, fonts, votes):
    from fontTools.cffLib import CFFFontSet
    from fontTools.pens.boundsPen import BoundsPen

    for ref, ext, kind, name, _, encoding in fonts:
        if not ref or doc.xref_get_key(ref, "ToUnicode")[0] != "null":
            continue
        face = name.split("+")[-1].removesuffix("-Identity-H")
        if ext == "cff" and face == "SymbolMT":
            enc = int(doc.xref_get_key(ref, "Encoding")[1].split()[0])
            match = re.search(r"/Differences\s*\[\s*2((?:\s+/g\d+)+)\s*\]", doc.xref_object(enc))
            if not match or not all(int(g) in _MATH for g in re.findall(r"/g(\d+)", match[1])):
                continue
            pairs = {i: ord(_MATH[int(g)]) for i, g in enumerate(re.findall(r"/g(\d+)", match[1]), 2)}
            width = 2
        elif ext == "cff" and face.startswith("CMEX"):
            enc = int(doc.xref_get_key(ref, "Encoding")[1].split()[0])
            items = re.search(r"/Differences\s*\[\s*(\d+)\s+((?:/\w+\s*)+)\]", doc.xref_object(enc))
            if not items:
                continue
            symbols = {"braceleftBigg": 123, "bracerightBigg": 125, "summationdisplay": 8721}
            pairs = {idx: symbols[key] for idx, key in enumerate(re.findall(r"/(\w+)", items[2]), int(items[1]))
                     if key in symbols}
            width = 2
        elif kind == "Type0" and encoding == "Identity-H" and ext in ("cid", "ttf"):
            source = {"TimesNewRoman": _TIMES, "TimesNewRoman,Italic": _TIMES, "Symbol": _SYMBOL,
                      "DengXian-GBK-EUC-H": _CJK, "SimSun-GBK-EUC-H": _CJK}.get(face, {})
            if re.match(r"LMRoman\d+(-Regular)?(-Identity-H)?$", face):
                source = _LM
            if ext == "cid":
                cff = CFFFontSet()
                cff.decompile(io.BytesIO(doc.extract_font(ref)[3]), None)
                font = cff[cff.fontNames[0]]
                codes = {int(g.removeprefix("cid")) for g in font.charset[1:]}
                # Spacing glyphs have no visible outlines, even when OCR omits spaces.
                source = dict(source)
                for glyph in font.charset:
                    code = 0 if glyph == ".notdef" else int(glyph.removeprefix("cid"))
                    if code not in source:
                        pen = BoundsPen(None)
                        font.CharStrings[glyph].draw(pen)
                        if pen.bounds is None:
                            codes.add(code)
                            source[code] = 32
            else:
                codes = {gid for name, gid in votes if name == face or (len(name) >= 18 and face.startswith(name))}
            table = {**_guess(face, votes), **source}
            pairs = {code: table[code] for code in codes if code in table}
            width = 4
        else:
            continue
        if not pairs:
            continue
        _attach_cmap(doc, ref, pairs, width)


def _attach_cmap(doc, ref, pairs, width):
    rows = [f"<{k:0{width}X}> <{v:04X}>" for k, v in sorted(pairs.items())]
    lines = ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
             "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
             f"/CMapName /Recovered{ref} def", "/CMapType 2 def", "1 begincodespacerange",
             f"<{'0'*width}> <{'F'*width}>", "endcodespacerange"]
    for offset in range(0, len(rows), 100):
        chunk = rows[offset:offset+100]
        lines.extend([f"{len(chunk)} beginbfchar", *chunk, "endbfchar"])
    lines.extend(["endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end"])
    cmap = _stream(doc, "\n".join(lines).encode("ascii"))
    doc.xref_set_key(ref, "ToUnicode", f"{cmap} 0 R")


def _stats(trace, mode):
    codes = [c[0] for s in trace if s["type"] == mode for c in s["chars"]]
    text = unicodedata.normalize("NFKC", "".join(chr(c) for c in codes if 0 < c < 65533)).casefold()
    letters = "".join(c for c in text if c.isalpha())
    grams = {letters[i:i+6] for i in range(len(letters)-5)}
    return len(codes), sum(c in (0, -1, 65533) for c in codes), grams


def _similar(a, b):
    return min(len(a), len(b)) >= 24 and len(a & b) >= 0.70 * max(len(a), len(b))


def _covers_hidden_text(before, after):
    """Do not erase unrelated OCR in figures or numbers absent from the visible layer."""
    def glyphs(trace, mode):
        for span in trace:
            if span["type"] != mode:
                continue
            for u, _, _, (l, t, r, b) in span["chars"]:
                if 0 < u < 0xfffd and chr(u).isalnum():
                    yield chr(u), int((l + r) // 20), int((t + b) // 20)

    occupied = set()
    digits = Counter()
    for char, x, y in glyphs(after, 0):
        occupied.add((x, y))
        if char.isdecimal():
            digits[char] += 1
    for char, x, y in glyphs(before, 3):
        if char.isdecimal():
            digits[char] -= 1
            if digits[char] < 0:
                return False
        if not any((i, j) in occupied for i in (x - 1, x, x + 1) for j in (y - 1, y, y + 1)):
            return False
    return True


def prepare_input(source: Path, working_dir: Path, check_cancelled, *, should_translate=None) -> Path | None:
    """Reject high-confidence duplicates before translation if repair is unsafe."""
    suspects = []
    result = _prepare(source, working_dir, check_cancelled, suspects, should_translate)
    if result is None and suspects:
        raise RuntimeError(f"第 {suspects[0]} 页检测到大面积双层文字，无法安全还原，已在翻译前停止。原文件未变。")
    return result


def _prepare(source, working_dir, check_cancelled, suspects, should_translate):
    try:
        target = Path(working_dir) / "single-layer" / source.name
        with pymupdf.open(source) as doc:
            if not doc.is_pdf or doc.needs_pass:
                return None
            pages = set()
            forms = set()
            fonts = set()
            votes = defaultdict(Counter)
            for page in doc:
                check_cancelled()
                if should_translate is not None and not should_translate(page.number + 1):
                    continue
                tr = page.get_texttrace()
                if not any(s["type"] == 3 and s["chars"] for s in tr):
                    continue
                visible, bad, words = _stats(tr, 0)
                hidden, _, ocr = _stats(tr, 3)
                if min(visible, hidden) < 80 or len(ocr) < 24 or max(page.rect.width, page.rect.height) > 2000:
                    continue
                if bad < visible * 0.3 and not _similar(words, ocr):
                    continue
                if bad:
                    matches = _inferred(tr, votes)
                    if bad >= max(500, visible * 0.5) and matches >= 0.6 * bad:
                        suspects.append(page.number + 1)
                    fonts.update(page.get_fonts())
                filtered = _strip_invisible(page.read_contents())
                if filtered is not None:
                    page.set_contents(_stream(doc, filtered))
                forms.update(item[0] for item in page.get_xobjects())
                pages.add(page.number)

            if not pages:
                return None
            # A shared form must never lose the only OCR layer of another page.
            if forms:
                for page in doc:
                    check_cancelled()
                    if page.number not in pages:
                        forms.difference_update(item[0] for item in page.get_xobjects())
                for ref in forms:
                    content = doc.xref_stream(ref)
                    if content and b"Tr" in content:
                        filtered = _strip_invisible(content)
                        if filtered is not None:
                            doc.update_stream(ref, filtered)
            _restore_fonts(doc, sorted(fonts), votes)
            check_cancelled()
            if target.exists():
                target = Path(tempfile.mkdtemp(dir=working_dir, prefix="single-layer-")) / source.name
            target.parent.mkdir(exist_ok=True)
            doc.save(target, garbage=3, deflate=True, no_new_id=True)
        with pymupdf.open(source) as src, pymupdf.open(target) as fixed:
            if len(src) != len(fixed):
                return None
            for before, after in zip(src, fixed):
                check_cancelled()
                if before.number in pages:
                    tr = before.get_texttrace()
                    expected, old_bad, _ = _stats(tr, 0)
                    ocr = _stats(tr, 3)[2]
                    new = after.get_texttrace()
                    count, bad, words = _stats(new, 0)
                    LOG.info("Page %d: invalid %d -> %d; common text %.3f; chars %d -> %d",
                             after.number + 1, old_bad, bad, len(ocr & words) / max(1, len(ocr), len(words)), expected, count)
                    if (count != expected or any(s["type"] == 3 and s["chars"] for s in new)
                            or bad > min(old_bad, max(3, count * 0.003)) or not _similar(ocr, words)
                            or not _covers_hidden_text(tr, new)):
                        LOG.warning("Double text validation failed on page %d", after.number + 1)
                        return None
                if max(before.rect.width, before.rect.height) > 2000:
                    return None
                if before.get_pixmap(dpi=144).digest != after.get_pixmap(dpi=144).digest:
                    LOG.warning("Double text pixel check failed on page %d", after.number + 1)
                    return None
        LOG.info("Verified %d single-layer pages", len(pages))
        return target
    except Exception as exc:
        LOG.warning("Duplicate text preprocessing skipped (%s)", type(exc).__name__)
        return None


def check_output(path, check_cancelled, *, mode, source, config):
    """Reject dense cross-script collisions, ignoring ordinary math kerning."""
    with pymupdf.open(source) as original:
        widths = []
        for page in original:
            check_cancelled()
            widths.append(page.rect.width)
    with pymupdf.open(path) as pdf:
        layout, split = output_layout(widths, pdf, config, mode)
        for page, number in zip(pdf, layout):
            check_cancelled()
            if number < 0 or not config.should_translate_page(number):
                continue
            boundary = split[page.number] if split else None
            grid = defaultdict(list)
            chinese = []
            for span in page.get_texttrace():
                if span["type"] != 0:
                    continue
                for u, _, _, box in span["chars"]:
                    l, t, r, b = box
                    if r - l < 1 or b - t < 2:
                        continue
                    if boundary is not None:
                        on_left = (l + r) / 2 < abs(boundary)
                        if on_left == (boundary > 0):  # Original-language column.
                            continue
                    key = int((l + r) // 24), int((t + b) // 24)
                    if 0x3400 <= u <= 0x9fff or 0xf900 <= u <= 0xfaff:
                        chinese.append((key, box))
                    elif u in (0, -1, 65533) or (0 < u < 256 and chr(u).isalnum()):
                        grid[key].append(box)
            if len(chinese) < 30:
                continue
            hits = []
            for (ix, iy), (l, t, r, b) in chinese:
                if any(min(r, x1) - max(l, x0) > 0.56 * min(r - l, x1 - x0) and
                       min(b, y1) - max(t, y0) > 0.55 * min(b - t, y1 - y0)
                       for i in (ix - 1, ix, ix + 1) for j in (iy - 1, iy, iy + 1)
                       for x0, y0, x1, y1 in grid.get((i, j), ())):
                    hits.append(int(t // 12))
            if len(hits) >= max(24, len(chinese) * 0.10) and len(set(hits)) >= 4:
                raise RuntimeError(f"第 {number} 页检测到大面积中英文叠印，已拦截异常译文，原文件未变。")
