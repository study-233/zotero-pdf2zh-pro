"""Normalize verified duplicate OCR overlays in the job's private working copy."""
import io
import logging
import re
from pathlib import Path

import pymupdf

LOG = logging.getLogger("zotero_pdf2zh_server.translate")

# The visible text is either in the page itself or in a form. In both
# layouts the publisher footer is outside the invisible text block.
_OVERLAYS = (
    re.compile(rb"1 0 0 1 [-\d.]+ [-\d.]+ cm\nBT\n3 Tr\b.*?ET\n(?=Q\n\s*Q\nBT\n/F\d+ 7 Tf)", re.S),
    re.compile(rb"(?<=/Fm0 Do\nQ\n)BT\n/\S+ 1 Tf\n(?:[\d.]+ Tc )?3 Tr\b.*?ET\n(?=\s*Q\nBT\n/F\d+ 7 Tf)", re.S),
)
# These are subset-specific CID / SymbolMT glyph numbers, not Unicode.
# Do not extrapolate beyond the observed glyphs. Missing entries abort the copy.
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


def _restore_fonts(doc, fonts):
    from fontTools.cffLib import CFFFontSet

    for ref, ext, kind, name, _, encoding in fonts:
        if doc.xref_get_key(ref, "ToUnicode")[0] != "null":
            continue
        face = name.split("+")[-1].removesuffix("-Identity-H")
        if ext == "cff" and face == "SymbolMT":
            enc = int(doc.xref_get_key(ref, "Encoding")[1].split()[0])
            match = re.search(r"/Differences\s*\[\s*2((?:\s+/g\d+)+)\s*\]", doc.xref_object(enc))
            if not match:
                raise ValueError("unsupported symbol encoding")
            pairs = {i: ord(_MATH[int(g)]) for i, g in enumerate(re.findall(r"/g(\d+)", match[1]), 2)}
            width = 2
        elif (ext, kind, encoding) == ("cid", "Type0", "Identity-H"):
            table = {"TimesNewRoman": _TIMES, "TimesNewRoman,Italic": _TIMES, "Symbol": _SYMBOL,
                     "DengXian-GBK-EUC-H": _CJK, "SimSun-GBK-EUC-H": _CJK}[face]
            cff = CFFFontSet()
            cff.decompile(io.BytesIO(doc.extract_font(ref)[3]), None)
            codes = [int(g.removeprefix("cid")) for g in cff[cff.fontNames[0]].charset[1:]]
            pairs = {code: table[code] for code in codes}
            width = 4
        else:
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


def _inspect(page, *, use_ocr):
    spans = page.get_texttrace()
    visible = [c[0] for s in spans if s["type"] == 0 for c in s["chars"]]
    hidden = [c[0] for s in spans if s["type"] == 3 for c in s["chars"]]
    invalid = sum(v in (-1, 0, 65533) for v in visible)
    # Compare runs of six letters. OCR word spacing and punctuation can
    # differ even when both layers represent the same paragraph.
    letters = "".join(chr(v).lower() for v in (hidden if use_ocr else visible)
                      if 65 <= v <= 90 or 97 <= v <= 122)
    grams = {letters[i:i+6] for i in range(len(letters) - 5)}
    return len(visible), len(hidden), invalid, grams


def _build_copy(doc, target, check_cancelled):
    fonts = set()
    for page in doc:
        check_cancelled()
        page_fonts = page.get_fonts()
        if not any(ext == "cid" and "TimesNewRoman" in name for _, ext, _, name, _, _ in page_fonts):
            return False
        data = page.read_contents()
        if data.count(b"3 Tr") != 1 or max(page.rect.width, page.rect.height) > 2000:
            return False
        block = _OVERLAYS[0].search(data) or _OVERLAYS[1].search(data)
        if not block:
            return False
        fonts.update(page_fonts)
        page.set_contents(_stream(doc, data[:block.start()] + data[block.end():]))
    _restore_fonts(doc, sorted(fonts))
    check_cancelled()
    target.parent.mkdir()
    doc.save(target, garbage=3, deflate=True, no_new_id=True)
    return True


def _matches(original, fixed):
    expected, hidden, bad, ocr = _inspect(original, use_ocr=True)
    # Require dense, predominantly unmapped visible text on every page.
    if hidden < 100 or bad < max(300, expected / 2) or len(ocr) < 50:
        return False
    count, hidden, bad, words = _inspect(fixed, use_ocr=False)
    if hidden or bad or count != expected:
        return False
    if len(ocr & words) < 0.75 * max(len(ocr), len(words)):
        return False
    return original.get_pixmap(dpi=144).digest == fixed.get_pixmap(dpi=144).digest


def prepare_input(source: Path, working_dir: Path, check_cancelled) -> Path | None:
    """Use a job-local copy only if every page passes text and raster checks."""
    try:
        target = Path(working_dir) / "single-layer" / source.name
        if target.parent.exists():
            return None
        with pymupdf.open(source) as doc:
            if not doc.is_pdf or doc.needs_pass or not len(doc):
                return None
            if not _build_copy(doc, target, check_cancelled):
                return None
        # Reopen after saving so cached page or font data cannot hide a bad map.
        with pymupdf.open(source) as original, pymupdf.open(target) as fixed:
            if len(fixed) != len(original):
                return None
            for before, after in zip(original, fixed):
                check_cancelled()
                if not _matches(before, after):
                    LOG.info("Duplicate text check failed on page %d, using original", before.number + 1)
                    return None
        LOG.info("Using verified single-layer translation input")
        return target
    except Exception as exc:
        LOG.warning("Duplicate text normalization skipped (%s), using original", type(exc).__name__)
        return None
