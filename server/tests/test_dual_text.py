"""Reproduce a missing CID map and duplicate hidden text without a publisher PDF."""
import asyncio
import io
import tempfile
import unittest
from pathlib import Path

import pymupdf
from fontTools.cffLib import FDArrayIndex, FDSelect, FontDict
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen

from babeldoc.pdfminer.high_level import extract_text
from pdf2zh_pro.dual_text import prepare_input


LINE = "A quick fox reads six different books while waiting for the train."


def cid_font(unknown):
    # Draw synthetic marks, never embed a system font. The subset uses
    # the same ASCII CID offsets as the affected Identity-H documents.
    glyphs = {}
    codes = {ord(c) - 29 for c in LINE}
    if unknown:
        codes.add(999)
    for code in [0, *sorted(codes)]:
        pen = T2CharStringPen(500, None)
        if code > 3:
            pen.moveTo((50, 0))
            pen.lineTo((50, 650))
            pen.lineTo((50 + code * 4, 0))
            pen.closePath()
        glyphs[f"cid{code:05d}" if code else ".notdef"] = pen.getCharString()
    builder = FontBuilder(1000, isTTF=False)
    builder.setupGlyphOrder(list(glyphs))
    builder.setupCFF("Synthetic", {"ROS": ("Adobe", "Identity", 0)}, glyphs, {})
    cff = builder.font["CFF "].cff
    top = cff["Synthetic"]
    fd = FontDict()
    fd.Private = top.Private
    fd.FontName = "Synthetic"
    del top.Private
    top.FDArray = FDArrayIndex()
    top.FDArray.append(fd)
    top.FDSelect = FDSelect(format=3)
    top.FDSelect.gidArray = [0] * len(glyphs)
    data = io.BytesIO()
    cff.compile(data, builder.font)
    return data.getvalue()


def paper(path, *, form=False, hidden=LINE, scan=False, mixed=False, drawing=False, unknown=False):
    def obj(spec, data=None):
        ref = doc.get_new_xref()
        doc.update_object(ref, f"<< {spec} >>")
        if data is not None:
            doc.update_stream(ref, data)
        return ref

    with pymupdf.open() as doc:
        page = doc.new_page(width=420, height=300)
        latin = page.insert_font(fontname="helv")
        stream = obj("/Subtype /CIDFontType0C", cid_font(unknown))
        descriptor = obj(f"/Type/FontDescriptor /FontName/TimesNewRoman /Flags 4 "
                         f"/FontBBox [0 0 500 700] /Ascent 700 /Descent -200 /CapHeight 650 "
                         f"/ItalicAngle 0 /StemV 80 /FontFile3 {stream} 0 R")
        child = obj(f"/Type/Font /Subtype/CIDFontType0 /BaseFont/TimesNewRoman "
                    f"/CIDSystemInfo <</Registry(Adobe)/Ordering(Identity)/Supplement 0>> "
                    f"/FontDescriptor {descriptor} 0 R /DW 500")
        font = obj(f"/Type/Font /Subtype/Type0 /BaseFont/TimesNewRoman "
                   f"/Encoding/Identity-H /DescendantFonts [{child} 0 R]")
        resources = f"/Font << /V {font} 0 R /F1 {latin} 0 R >>"
        codes = "".join(f"{ord(c)-29:04X}" for c in LINE)
        body = f"BT /V 10 Tf 12 TL 20 245 Td " + f"<{codes}> Tj T* " * 6 + "ET\n"
        if scan:
            body = "20 190 300 60 re f\n"
        if form:
            ref = obj(f"/Type/XObject /Subtype/Form /BBox [0 0 420 300] /Resources <<{resources}>>",
                      body.encode())
            resources += f" /XObject << /Fm0 {ref} 0 R >>"
            body = "/Fm0 Do\nQ\nBT\n/F1 1 Tf\n3 Tr\n"
            end = " Q\n"
        else:
            body += "1 0 0 1 0 0 cm\nBT\n3 Tr\n"
            end = "Q\n Q\n"
        overlay = "/F1 10 Tf 12 TL 20 245 Td " + f"({hidden}) Tj T* " * 6 + "ET\n"
        if drawing:
            overlay += "20 35 120 10 re f\nBT\nET\n"
        footer = "BT\n/F1 7 Tf\n20 15 Td (Footer) Tj ET\n"
        doc.xref_set_key(page.xref, "Resources", f"<< {resources} >>")
        page.set_contents(obj("", ("q\n q\n" + body + overlay + end + footer).encode()))
        if mixed:
            doc.new_page().insert_text((24, 40), "Ordinary page")
        doc.save(path)


class DuplicateTextTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "synthetic.pdf"

    def test_visible_text_is_recovered_once_with_identical_rendering(self):
        for form in (False, True):
            with self.subTest(form=form):
                paper(self.source, form=form)
                contents = self.source.read_bytes()
                self.assertIn("(cid:", extract_text(str(self.source)))
                job = self.root / str(form)
                job.mkdir()
                result = prepare_input(self.source, job, lambda: None)
                self.assertIsNotNone(result)
                self.assertEqual(self.source.read_bytes(), contents)
                self.assertEqual(result.name, self.source.name)
                self.assertNotEqual(result, self.source)
                text = extract_text(str(result))
                self.assertNotIn("(cid:", text)
                self.assertEqual(text.count("quick"), 6)
                self.assertEqual(text.count("Footer"), 1)
                with pymupdf.open(self.source) as before, pymupdf.open(result) as after:
                    self.assertEqual(before[0].get_pixmap().digest, after[0].get_pixmap().digest)
                    self.assertFalse(any(s["type"] == 3 for s in after[0].get_texttrace()))
                self.assertIsNone(prepare_input(result, self.root, lambda: None))

    def test_keep_original_if_any_page_is_unsafe(self):
        cases = [
            {"scan": True},
            {"unknown": True},
            {"mixed": True},
            {"hidden": LINE[::-1]},
            {"drawing": True},
        ]
        for index, case in enumerate(cases):
            with self.subTest(**case):
                paper(self.source, **case)
                contents = self.source.read_bytes()
                job = self.root / str(index)
                job.mkdir()
                self.assertIsNone(prepare_input(self.source, job, lambda: None))
                self.assertEqual(self.source.read_bytes(), contents)

    def test_ordinary_document_does_not_create_a_copy(self):
        with pymupdf.open() as doc:
            doc.new_page().insert_text((24, 40), "Already readable")
            doc.save(self.source)
        self.assertIsNone(prepare_input(self.source, self.root, lambda: None))
        self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_cancellation_propagates(self):
        def cancel():
            raise asyncio.CancelledError

        paper(self.source)
        with self.assertRaises(asyncio.CancelledError):
            prepare_input(self.source, self.root, cancel)
