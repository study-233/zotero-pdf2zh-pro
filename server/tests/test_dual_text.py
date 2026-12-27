"""Reproduce a missing CID map and duplicate hidden text without a publisher PDF."""
import asyncio
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pymupdf
from fontTools.cffLib import FDArrayIndex, FDSelect, FontDict
from fontTools.fontBuilder import FontBuilder
from fontTools.pens.t2CharStringPen import T2CharStringPen

from babeldoc.pdfminer.high_level import extract_text
from pdf2zh_pro import dual_text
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


def paper(path, *, form=False, hidden=LINE, scan=False, mixed=False, drawing=False,
          unknown=False, anonymous=False, rows=6):
    def obj(spec, data=None):
        ref = doc.get_new_xref()
        doc.update_object(ref, f"<< {spec} >>")
        if data is not None:
            doc.update_stream(ref, data)
        return ref

    with pymupdf.open() as doc:
        page = doc.new_page(width=420, height=300)
        # Courier at 10 pt has the same advance as a 600-unit CID.
        latin = page.insert_font(fontname="cour" if anonymous else "helv")
        face = "ExampleSubset" if anonymous else "TimesNewRoman"
        stream = obj("/Subtype /CIDFontType0C", cid_font(unknown))
        descriptor = obj(f"/Type/FontDescriptor /FontName/{face} /Flags 4 "
                         f"/FontBBox [0 0 500 700] /Ascent 700 /Descent -200 /CapHeight 650 "
                         f"/ItalicAngle 0 /StemV 80 /FontFile3 {stream} 0 R")
        child = obj(f"/Type/Font /Subtype/CIDFontType0 /BaseFont/{face} "
                    f"/CIDSystemInfo <</Registry(Adobe)/Ordering(Identity)/Supplement 0>> "
                    f"/FontDescriptor {descriptor} 0 R /DW {600 if anonymous else 500}")
        font = obj(f"/Type/Font /Subtype/Type0 /BaseFont/{face} "
                   f"/Encoding/Identity-H /DescendantFonts [{child} 0 R]")
        resources = f"/Font << /V {font} 0 R /F1 {latin} 0 R >>"
        codes = "".join(f"{ord(c)-29:04X}" for c in LINE)
        body = f"BT /V 10 Tf 12 TL 20 245 Td " + f"<{codes}> Tj T* " * rows + "ET\n"
        if scan:
            body = "20 190 300 60 re f\n"
        if anonymous:
            body += "BT 3.0   Tr "
            end = "Q\n"
        elif form:
            ref = obj(f"/Type/XObject /Subtype/Form /BBox [0 0 420 300] /Resources <<{resources}>>",
                      body.encode())
            resources += f" /XObject << /Fm0 {ref} 0 R >>"
            body = "/Fm0 Do\nQ\nBT\n/F1 1 Tf\n3 Tr\n"
            end = " Q\n"
        else:
            body += "1 0 0 1 0 0 cm\nBT\n3 Tr\n"
            end = "Q\n Q\n"
        overlay = "/F1 10 Tf 12 TL 20 245 Td " + f"({hidden}) Tj T* " * rows + "ET\n"
        if drawing:
            overlay += "20 35 120 10 re f\nBT\nET\n"
        footer = "BT\n/F1 7 Tf\n20 15 Td (Footer) Tj ET\n"
        doc.xref_set_key(page.xref, "Resources", f"<< {resources} >>")
        page.set_contents(obj("", (("q\n" if anonymous else "q\n q\n") + body + overlay + end + footer).encode()))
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

    def test_keep_original_for_scans_and_unrelated_text(self):
        cases = [
            {"scan": True},
            {"hidden": LINE[::-1]},
        ]
        for index, case in enumerate(cases):
            with self.subTest(**case):
                paper(self.source, **case)
                contents = self.source.read_bytes()
                job = self.root / str(index)
                job.mkdir()
                self.assertIsNone(prepare_input(self.source, job, lambda: None))
                self.assertEqual(self.source.read_bytes(), contents)

    def test_single_restore_and_anonymous_subset(self):
        paper(self.source, anonymous=True)
        result = prepare_input(self.source, self.root, lambda: None)
        self.assertIsNotNone(result)
        text = extract_text(str(result))
        self.assertNotIn("(cid:", text)
        self.assertEqual(text.count("quick"), 6)
        self.assertEqual(text.count("Footer"), 1)

    def test_repair_preserves_drawings_and_unaffected_pages(self):
        # An unused CID in the font must not invalidate the decoded text.
        paper(self.source, mixed=True, drawing=True, unknown=True)
        original = self.source.read_bytes()
        result = prepare_input(self.source, self.root, lambda: None)
        self.assertIsNotNone(result)
        self.assertEqual(self.source.read_bytes(), original)
        with pymupdf.open(self.source) as before, pymupdf.open(result) as after:
            self.assertEqual(len(after), 2)
            self.assertEqual(after[0].get_text().count("quick"), 6)
            self.assertEqual(after[1].get_text(), before[1].get_text())
            for left, right in zip(before, after):
                self.assertEqual(left.get_pixmap().digest, right.get_pixmap().digest)

    def test_nested_form_overlay(self):
        paper(self.source)
        wrapped = self.root / "wrapped.pdf"
        with pymupdf.open(self.source) as inner, pymupdf.open() as outer:
            page = outer.new_page(width=420, height=300)
            page.show_pdf_page(page.rect, inner, 0)
            outer.save(wrapped)
        result = prepare_input(wrapped, self.root, lambda: None)
        self.assertIsNotNone(result)
        self.assertEqual(extract_text(str(result)).count("quick"), 6)

    def test_high_confidence_overlay_stops_before_translation_if_mapping_fails(self):
        paper(self.source, anonymous=True, rows=9)
        original = self.source.read_bytes()
        with patch.object(dual_text, "_restore_fonts", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "翻译前停止"):
                prepare_input(self.source, self.root, lambda: None)
        self.assertEqual(self.source.read_bytes(), original)

    def test_output_guard_distinguishes_parallel_columns_from_overprinting(self):
        from pdf2zh_pro.pdf import collect_output_files

        out = self.root / "out"
        out.mkdir()
        for offset in (180, 0):
            with pymupdf.open() as doc:
                page = doc.new_page()
                for y in range(50, 150, 20):
                    page.insert_text((40, y), "中文译文测试内容", fontname="china-s")
                    page.insert_text((40 + offset, y), "Original text here")
                doc.save(self.source)
            result = SimpleNamespace(mono_pdf_path=self.source)

            def collect():
                def validate(path, mode):
                    dual_text.check_output(path, lambda: None, mode=mode, source=self.source,
                                           config=SimpleNamespace(should_translate_page=lambda n: True))
                return collect_output_files(result, out, ["mono"], "input.pdf", validate)

            if offset:
                self.assertTrue(collect()["mono"].output_path.is_file())
            else:
                with self.assertRaisesRegex(RuntimeError, "第 1 页"):
                    collect()
                self.assertTrue(self.source.exists())

    def test_keep_independent_hidden_text_on_a_page_with_duplicate_body(self):
        for text, point in (("Figure note", (20, 200)), ("1974", (20, 55))):
            with self.subTest(text=text):
                paper(self.source)
                combined = self.root / (text + ".pdf")
                with pymupdf.open(self.source) as doc:
                    doc[0].insert_text(point, text, render_mode=3)
                    doc.save(combined)
                self.assertIsNone(prepare_input(combined, self.root, lambda: None))

    def test_all_requested_outputs_pass_validation_before_any_move(self):
        from pdf2zh_pro.pdf import collect_output_files

        out = self.root / "out"
        out.mkdir()
        mono, dual = self.root / "mono.pdf", self.root / "dual.pdf"
        mono.touch()
        dual.touch()

        def validate(path, mode):
            if mode == "dual":
                raise RuntimeError("bad result")

        result = SimpleNamespace(mono_pdf_path=mono, dual_pdf_path=dual)
        with self.assertRaisesRegex(RuntimeError, "bad result"):
            collect_output_files(result, out, ["mono", "dual"], "input.pdf", validate)
        self.assertTrue(mono.is_file() and dual.is_file())
        self.assertEqual(list(out.iterdir()), [])

    def test_trial_ignores_unrecoverable_overlay_on_an_unselected_page(self):
        paper(self.source, anonymous=True, rows=9, mixed=True)
        with patch.object(dual_text, "_restore_fonts", return_value=None):
            result = prepare_input(self.source, self.root, lambda: None, should_translate=lambda n: n == 2)
        self.assertIsNone(result)

    def test_output_guard_checks_only_translated_pages_and_columns(self):
        # Make an overlapping source and a clean translation, then swap them.
        with pymupdf.open() as pdf:
            for _ in range(2):
                pdf.new_page(width=240, height=200)
            pdf.save(self.source)
        out = self.root / "result.pdf"
        for layout in ("mono", "parallel", "alternating"):
            for first in (True, False):
                for bad_translation in (True, False):
                    with self.subTest(layout=layout, first=first, bad_translation=bad_translation):
                        config = SimpleNamespace(should_translate_page=lambda n: n == 2,
                                                 dual_translate_first=first,
                                                 use_alternating_pages_dual=layout == "alternating")
                        mode = "mono" if layout == "mono" else "dual"
                        with pymupdf.open() as pdf:
                            for source_page in (1, 2):
                                page = pdf.new_page(width=480 if layout == "parallel" else 240, height=200)
                                for i in range(1 if layout == "mono" else 2):
                                    if i and layout == "alternating":
                                        page = pdf.new_page(width=240, height=200)
                                    translated = layout == "mono" or (i == 0) == first
                                    if source_page == 1 or translated == bad_translation:
                                        x = 40 + (240 * i if layout == "parallel" else 0)
                                        for y in range(50, 150, 20):
                                            page.insert_text((x, y), "中文译文测试内容", fontname="china-s")
                                            page.insert_text((x, y), "Original text here")
                            pdf.save(out)

                        def validate():
                            dual_text.check_output(out, lambda: None, mode=mode, source=self.source, config=config)
                        if bad_translation:
                            with self.assertRaisesRegex(RuntimeError, "第 2 页"):
                                validate()
                        else:
                            validate()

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
