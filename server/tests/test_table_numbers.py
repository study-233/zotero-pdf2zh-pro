"""Native cells must keep their own measurements through translation and repair."""
import json
import tempfile
import unittest
from contextlib import ExitStack
from unittest.mock import Mock

import test_partial_batch as batches
from babeldoc.format.pdf.document_il.midend.il_translator import ParagraphTranslateTracker
from diagnostics import safe_fields
from pdf2zh_pro.translator.validation import InvalidTranslation


class TableNumberTests(unittest.TestCase):
    def test_check_only_cell_values_not_markup_or_ordinary_prose(self):
        with ExitStack() as stack:
            root = stack.enter_context(tempfile.TemporaryDirectory())
            paragraphs, _, _, batch, _ = batches.PartialBatchTests().fixture(stack, root, Mock())
            translator = batch.il_translator
            p = paragraphs[0]

            def prepare(source, label="wired_table_cell"):
                p.layout_label, p.unicode = label, source
                return translator.pre_translate_paragraph(p, ParagraphTranslateTracker(), {}, {})[1]

            cell = prepare("Change {v7} <style id='2'>−12.5%</style> to 1,234.56")
            translator.validate_paragraph_output(cell, '变化 <style id="2">－１２,５ ％</style> 至 1.234,56 {v7}')
            translator.validate_paragraph_output(cell, '变化 {v7} <style id="2">-12.5\u00a0%</style> 至 1\u202f234,56')
            translator.validate_paragraph_output(cell, '变化 {v7} <style id="2">-١٢٫٥٪</style> 至 ١٬٢٣٤٫٥٦')
            with self.assertRaisesRegex(InvalidTranslation, "placeholder_mismatch"):
                translator.validate_paragraph_output(cell, "变化 -12.5% 至 1,234.56")
            for values in ("12.5% 至 1,234.56", "-12.5 至 1,234.56", "-125% 至 1,234.56",
                           "1,234.56 至 -12.5%", "-12.5%", "-12.5% 至 1,234.56 和 7"):
                with self.subTest(values=values), self.assertRaisesRegex(InvalidTranslation, "table_number_mismatch"):
                    translator.validate_paragraph_output(cell, f"变化 {{v7}} <style id='2'>{values}</style>")
            with self.assertRaisesRegex(InvalidTranslation, "table_number_mismatch"):
                translator.validate_paragraph_output(prepare("Control group"), "对照组 42")
            translator.validate_paragraph_output(prepare("Group 2", "text"), "第二组")

    def test_stale_checkpoint_with_a_changed_exponent_must_be_retranslated(self):
        with ExitStack() as stack:
            root = stack.enter_context(tempfile.TemporaryDirectory())
            paragraphs, recovery, _, batch, _ = batches.PartialBatchTests().fixture(stack, root, Mock())
            p = paragraphs[0]
            p.layout_label, p.unicode = "wired_table_cell", "Error 2.5e-6"
            recovery.record(p, "succeeded", input=p.unicode, translation="误差 2.5e6")
            source, prepared = batch.il_translator.pre_translate_paragraph(p, ParagraphTranslateTracker(), {}, {})
            self.assertEqual(source, "Error 2.5e-6")
            self.assertEqual(p.unicode, source)
            batch.il_translator.validate_paragraph_output(prepared, "误差 2.5E−6")

    def test_only_affected_cell_is_retried_and_bad_values_never_reach_cache(self):
        for repaired in (False, True):
            with self.subTest(repaired=repaired), ExitStack() as stack:
                root = stack.enter_context(tempfile.TemporaryDirectory())

                def respond(text):
                    if text.startswith("["):
                        return json.dumps([
                            {"id": row["id"], "output": "变化 85%" if row["id"] == 1
                             else batches.translated(row["input"])} for row in json.loads(text)
                        ])
                    return "变化 -58%" if repaired else "变化 85%"

                paragraphs, recovery, engine, batch, run = batches.PartialBatchTests().fixture(stack, root, respond)
                paragraphs[1].layout_label = "wired_table_cell"
                paragraphs[1].unicode = "Change -58%"
                run()
                self.assertEqual(batch.fallback_count, 1)
                self.assertEqual(set(engine.requests[1:]), {"Change -58%"})
                self.assertEqual(paragraphs[1].unicode, "变化 -58%" if repaired else "Change -58%")
                self.assertNotIn("85%", str(engine.cache.values))
                summary, failures = recovery.snapshot()
                self.assertEqual(summary["succeeded"], 6 if repaired else 5)
                if repaired:
                    self.assertFalse(failures)
                    self.assertIn(engine.requests[0], engine.cache.values)
                else:
                    self.assertNotIn(engine.requests[0], engine.cache.values)
                    exported = safe_fields({"failedParagraphs": failures})["failedParagraphs"]
                    self.assertEqual(exported[0]["validationCode"], "table_number_mismatch")
                    self.assertNotIn("58%", str(exported))
