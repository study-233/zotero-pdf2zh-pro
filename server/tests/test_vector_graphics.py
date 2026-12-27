"""Exercise dense vector plots without a publisher PDF or a translation service."""
import unittest

import pymupdf
from bitstring import BitStream

import babeldoc.format.pdf.high_level  # Initialize the existing parser import cycle.
from babeldoc.format.pdf.document_il import il_version_1 as il
from babeldoc.format.pdf.document_il.backend.pdf_creater import CurveRenderUnit, PDFCreater
from babeldoc.format.pdf.document_il.frontend.il_creater_active_support import (
    CtmAwarePassthroughArg, LazyPassthroughInstruction, PassthroughSnapshot,
    append_passthrough_instruction, render_passthrough_snapshot,
    replace_first_passthrough_operator,
)


IDENTITY = (1, 0, 0, 1, 0, 0)
SHIFT = (1, 0, 0, 1, 4, 2)


def mark(index, state="/Alpha gs 0 0 1 rg", **kwargs):
    curve = il.PdfCurve(
        graphic_state=il.GraphicState(passthrough_per_char_instruction=state),
        pdf_original_path_primitive=il.PdfOriginalPathPrimitive(
            op="re", args=[10 + index % 5, 12, 20, 20],
        ),
        fill_background=True, **kwargs,
    )
    return CurveRenderUnit(curve, index)


def streams(units):
    page = BitStream()
    form = BitStream()
    writer = PDFCreater.__new__(PDFCreater)
    writer.render_units_to_stream(units, None, page, {1: form})
    return page.tobytes(), form.tobytes()


def pixels(content):
    with pymupdf.open() as pdf:
        page = pdf.new_page(width=60, height=60)
        pdf.xref_set_key(page.xref, "Resources",
                         "<< /ExtGState << /Alpha << /Type/ExtGState /ca .3 /CA .6 >> >> >>")
        xref = pdf.get_new_xref()
        pdf.update_object(xref, "<<>>")
        pdf.update_stream(xref, content)
        page.set_contents(xref)
        return page.get_pixmap(matrix=pymupdf.Matrix(2, 2)).samples


class VectorGraphicsTests(unittest.TestCase):
    def test_replacing_colors_does_not_replay_the_entire_gs_history(self):
        snapshot = PassthroughSnapshot()
        for i in range(1000):
            gs = CtmAwarePassthroughArg("/Alpha", IDENTITY)
            snapshot = append_passthrough_instruction(snapshot, ("gs", gs))
            snapshot = replace_first_passthrough_operator(snapshot, "g", ("g", str(i % 2)))
        self.assertEqual(snapshot.render(), "/Alpha gs 1 g")
        lazy = LazyPassthroughInstruction(snapshot, suffix_parts=["/Shade sh"])
        self.assertEqual(lazy.encode(), b"/Alpha gs 1 g /Shade sh")

    def test_extgstate_depends_on_name_matrix_and_intervening_operations(self):
        a = ("gs", CtmAwarePassthroughArg("/A", IDENTITY))
        b = ("gs", CtmAwarePassthroughArg("/B", IDENTITY))
        shifted = ("gs", CtmAwarePassthroughArg("/A", SHIFT))
        for boundary in [b, shifted, ("w", "2"), ("W n", "0 0 1 1 re")]:
            with self.subTest(boundary=boundary):
                expected = (a, boundary, a)
                options = dict(include_clipping=True, target_ctm_for_extgstate=IDENTITY)
                result = render_passthrough_snapshot((a, a, boundary, a, a), **options)
                self.assertEqual(result, render_passthrough_snapshot(expected, **options))
                self.assertEqual(result.count("/A gs"), 3 if boundary == shifted else 2)

    def test_dense_marks_share_state_but_keep_independent_fills(self):
        content, _ = streams([mark(i) for i in range(1000)])
        self.assertEqual(content.count(b"/Alpha gs"), 1)
        self.assertEqual(content.split().count(b"f"), 1000)

    def test_clipping_at_a_token_boundary_is_not_grouped(self):
        for state in ("W n", "W* n", "0 0 4 5 re\nW n"):
            with self.subTest(state=state):
                content, _ = streams([mark(0, state), mark(1, state)])
                self.assertEqual(content.count(state.encode()), 2)

    def test_paint_order_transparency_and_stream_boundaries(self):
        clip = "0 0 17 17 re W n 1 0 0 rg"
        paint = "0 1 0 rg 10 10 8 8 re f"
        units = [
            mark(0), mark(1, stroke_path=True), mark(2, ctm=list(SHIFT)),
            mark(3, relocation_transform=list(SHIFT)), mark(4), mark(5, xobj_id=1),
            mark(6, xobj_id=1), mark(7), mark(8, clip), mark(9, clip),
            mark(10, paint, passthrough_paint=True), mark(11, paint, passthrough_paint=True),
            mark(12, "1 0 0 rg"), mark(13),
        ]
        page, form = streams(list(reversed(units)))
        self.assertEqual(page.count(b"/Alpha gs"), 6)
        self.assertEqual(form.count(b"/Alpha gs"), 1)
        self.assertEqual(page.count(b"W n"), 2)
        self.assertEqual(page.count(paint.encode()), 2)
        for xobj_id, content in [(None, page), (1, form)]:
            reference = BitStream()
            for unit in units:
                if unit.xobj_id == xobj_id:
                    unit.render(reference, None)
            self.assertEqual(pixels(content), pixels(reference.tobytes()))
