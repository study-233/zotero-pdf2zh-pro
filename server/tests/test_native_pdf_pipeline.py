"""Exercise the real native parser, paragraph processing, typesetting and renderer.

Only external layout inference, model requests and downloadable fonts are replaced.
The PDF fixture and embedded Chinese font are generated locally by PyMuPDF.
"""
import hashlib
import json
import tempfile
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from unittest.mock import patch

import numpy as np
import pymupdf

from babeldoc.docvision.base_doclayout import YoloBox, YoloResult
from babeldoc.format.pdf.high_level import translate
from babeldoc.format.pdf.translation_config import TranslationConfig, WatermarkOutputMode
from babeldoc.format.pdf.translation_recovery import TranslationRecovery
from pdf2zh_pro.config import create_model_settings
from pdf2zh_pro.translator.base import BaseTranslator
from pdf2zh_pro.translator.rate_limit import QPSRateLimiter


class FixtureTranslator(BaseTranslator):
    name = 'native-fixture'

    def __init__(self):
        super().__init__(create_model_settings({'service': 'openai', 'llm_api': {'apiKey': 'fixture'}}), QPSRateLimiter(100))
        self.ignore_cache = True
        self.requests = []

    def do_translate(self, text, rate_limit_params=None):
        self.requests.append(text)
        return '论文的翻译结果。'


class FixtureLayout:
    def handle_document(self, pages, document, config, save_debug_image):
        for page in pages:
            rect = document[page.page_number].rect
            yield page, YoloResult(names={0: 'plain text'}, boxes=[YoloBox(
                xyxy=np.array([0, 0, rect.width, rect.height]), conf=np.float32(1), cls=0)])


@contextmanager
def fixture_fonts(root):
    font = pymupdf.Font('china-s')
    font_path = root / 'fixture.ttf'
    font_path.write_bytes(font.buffer)
    metadata = {'ascent': font.ascender * 1000, 'descent': font.descender * 1000, 'encoding_length': 2}
    families = {key: ['fixture.ttf'] for key in ('normal', 'script', 'fallback', 'base')}
    with patch('babeldoc.assets.assets.get_font_family', return_value=families), patch(
            'babeldoc.assets.assets.get_font_and_metadata', return_value=(font_path, metadata)):
        yield


class NativePipelineTests(unittest.TestCase):
    def test_duplicate_ocr_renders_only_translation_in_target_column(self):
        from pdf2zh_pro.dual_text import check_output, prepare_input
        from test_dual_text import paper

        for form in (False, True):
            with self.subTest(form=form), tempfile.TemporaryDirectory() as directory, ExitStack() as cleanup:
                root = Path(directory)
                source = root / 'input.pdf'
                paper(source, form=form)
                original = source.read_bytes()
                translator = FixtureTranslator()
                config = TranslationConfig(translator, source, 'en', 'zh-CN', FixtureLayout(),
                    working_dir=root / 'work', output_dir=root / 'out', auto_extract_glossary=False,
                    pool_max_workers=1, use_rich_pbar=False, watermark_output_mode=WatermarkOutputMode.NoWatermark)
                prepared = prepare_input(source, config.working_dir, lambda: None,
                                         should_translate=config.should_translate_page)
                self.assertIsNotNone(prepared)
                config.input_file = prepared
                config.recovery = TranslationRecovery(root / 'recovery.sqlite3', 'duplicate-ocr')
                cleanup.callback(config.recovery.close)
                with fixture_fonts(root):
                    result = translate(config)

                self.assertEqual(source.read_bytes(), original)
                for mode, path in [('mono', result.mono_pdf_path), ('dual', result.dual_pdf_path)]:
                    check_output(path, lambda: None, mode=mode, source=source, config=config)
                    with pymupdf.open(path) as doc:
                        target = doc[0].rect
                        if mode == 'dual':
                            target.x0 = target.width / 2
                        content = doc[0].get_text(clip=target)
                        self.assertIn('论文的翻译结果', content)
                        self.assertNotIn('quick', content)

    def test_page_trial_keeps_physical_page_order_and_translates_only_selected_text(self):
        from pdf2zh_pro.pdf import build_settings_input
        with tempfile.TemporaryDirectory() as directory, ExitStack() as cleanup:
            root = Path(directory)
            source = root / 'trial.pdf'
            sentences = ['Leave the opening paragraph alone.', 'Translate the middle paragraph only.',
                         'Preserve the final paragraph verbatim.']
            with pymupdf.open() as doc:
                for sentence in sentences:
                    doc.new_page().insert_text((72, 72), sentence)
                doc.save(source)
            pdf = build_settings_input(dict(input_path=str(source), output_dir=str(root), output_modes=['mono', 'dual'],
                source_lang='en', target_lang='zh-CN', service='openai', trial_pages='2', skip_last_pages=2))['pdf']
            translator = FixtureTranslator()
            config = TranslationConfig(translator, source, 'en', 'zh-CN', FixtureLayout(),
                working_dir=root / 'work', output_dir=root / 'output', pages=pdf['pages'],
                only_include_translated_page=pdf['only_include_translated_page'], auto_extract_glossary=False,
                pool_max_workers=1, use_rich_pbar=False, watermark_output_mode=WatermarkOutputMode.NoWatermark)
            config.recovery = TranslationRecovery(root / "checkpoint.sqlite3", "source-map-test")
            cleanup.callback(config.recovery.close)
            with fixture_fonts(root):
                result = translate(config)
            from pdf2zh_pro.pdf import collect_output_files
            from pdf2zh_pro.source_map import write_source_maps
            outputs = collect_output_files(result, root / "output", ["mono", "dual"], source.name)
            source_hash = hashlib.sha256(source.read_bytes()).hexdigest()
            for mode, output in write_source_maps(outputs, source, source_hash, config, "zh-CN").items():
                raw = (output.output_path.parent / (output.source_map + ".source.json")).read_bytes()
                self.assertEqual(output.source_map, hashlib.sha256(raw).hexdigest())
                index = json.loads(raw)
                self.assertEqual(index["sourceHash"], source_hash)
                self.assertEqual(index["outputHash"], hashlib.sha256(output.output_path.read_bytes()).hexdigest())
                self.assertEqual(index["pages"], [1, 2, 3])
                self.assertEqual(set(index["paragraphs"]), {"2"})
                self.assertEqual(index["paragraphs"]["2"], [[sentences[1], "论文的翻译结果。"]])
            calls = ' '.join(translator.requests)
            self.assertIn(sentences[1], calls)
            for original in (sentences[0], sentences[2]):
                self.assertNotIn(original, calls)
            for path in (result.mono_pdf_path, result.dual_pdf_path):
                with pymupdf.open(path) as doc:
                    self.assertEqual(len(doc), 3)
                    self.assertIn(sentences[0], doc[0].get_text())
                    self.assertIn('论文的翻译结果', doc[1].get_text())
                    self.assertIn(sentences[2], doc[2].get_text())
                    self.assertNotIn('论文的翻译结果', doc[0].get_text() + doc[2].get_text())
                    if path == result.dual_pdf_path:
                        self.assertIn(sentences[1], doc[1].get_text())

    def test_native_translation_rendering_page_filter_ocr_and_recovery(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'input.pdf'
            with pymupdf.open() as document:
                document.new_page().insert_text((72, 72), 'This paper presents a novel translation method.')
                document.new_page().insert_text((72, 72), 'This page is excluded from translation.')
                document.save(source)
            with fixture_fonts(root):
                for attempt in (1, 2):
                    translator = FixtureTranslator()
                    watermark = WatermarkOutputMode.Both if attempt == 1 else WatermarkOutputMode.NoWatermark
                    config = TranslationConfig(translator, source, 'en', 'zh-CN', FixtureLayout(),
                        working_dir=root / f'work-{attempt}', output_dir=root / f'out-{attempt}',
                        pages='1', only_include_translated_page=True, auto_extract_glossary=False,
                        ocr_workaround=True, pool_max_workers=1, use_rich_pbar=False,
                        watermark_output_mode=watermark)
                    config.recovery = TranslationRecovery(root / 'recovery.json', 'native-pipeline-fixture')
                    try:
                        with ExitStack() as checks:
                            if attempt == 2:
                                for target in (
                                    'babeldoc.format.pdf.new_parser.native_parse.parse_prepared_pdf_with_new_parser_to_legacy_ir',
                                    'babeldoc.format.pdf.high_level.LayoutParser.process',
                                    'babeldoc.format.pdf.high_level.ParagraphFinder.process',
                                    'babeldoc.format.pdf.high_level.StylesAndFormulas.process',
                                ):
                                    checks.enter_context(patch(target, side_effect=AssertionError('Repair must reuse preprocessing')))
                            result = translate(config)
                        self.assertEqual(config.watermark_output_mode, watermark, 'watermark generation must not silently fall back')
                        if watermark == WatermarkOutputMode.Both:
                            self.assertNotEqual(result.mono_pdf_path, result.no_watermark_mono_pdf_path)
                            self.assertTrue(result.no_watermark_mono_pdf_path.is_file())
                        if attempt == 1:
                            self.assertGreater(len(translator.requests), 0)
                        else:
                            self.assertEqual(translator.requests, [], 'recovery must reuse completed paragraphs')
                        self.assertEqual(config.recovery.snapshot()[0]['failed'], 0)
                        for path in (result.mono_pdf_path, result.dual_pdf_path):
                            with pymupdf.open(path) as document:
                                self.assertEqual(len(document), 1)
                                self.assertIn('论文的翻译结果', ''.join(page.get_text() for page in document))
                                self.assertGreater(len(set(document[0].get_pixmap().samples)), 1)
                    finally:
                        config.recovery.close()
