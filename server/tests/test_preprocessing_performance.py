import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
import pymupdf
from sklearn.cluster import DBSCAN
from threadpoolctl import threadpool_limits

import babeldoc.format.pdf.high_level
from babeldoc.docvision import doclayout
from babeldoc.format.pdf.document_il.frontend.il_creater_active import ActiveILCreater
from babeldoc.format.pdf.document_il.il_version_1 import Box
from babeldoc.format.pdf.document_il.utils import extract_char
from babeldoc.format.pdf.document_il.utils.fontmap import FontMapper


class PreprocessingPerformanceTests(unittest.TestCase):
    def test_coreml_cache_is_scoped_by_model_bytes_and_runtime(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(
            doclayout, "CACHE_FOLDER", Path(directory)
        ), patch.object(doclayout.onnxruntime, "InferenceSession") as session:
            for model in (b"model-A", b"model-A", b"model-B"):
                doclayout._coreml_session(model)
            with patch.object(doclayout.onnxruntime, "__version__", "test-version"):
                doclayout._coreml_session(b"model-A")
            paths = [call.kwargs["providers"][0][1]["ModelCacheDirectory"]
                     for call in session.call_args_list]
            self.assertEqual(paths[0], paths[1])
            self.assertEqual(len(set(paths)), 3)
            self.assertTrue(all(Path(path).is_relative_to(directory) for path in paths))

    def test_coreml_failure_tries_uncached_then_cpu_and_preserves_cpu_error(self):
        for cpu_result in (object(), RuntimeError("invalid model")):
            with tempfile.TemporaryDirectory() as directory, patch.object(
                doclayout, "CACHE_FOLDER", Path(directory)
            ), patch.object(doclayout.onnxruntime, "InferenceSession",
                            side_effect=[OSError(), RuntimeError(), cpu_result]) as session:
                if isinstance(cpu_result, RuntimeError):
                    with self.assertRaisesRegex(RuntimeError, "invalid model"):
                        doclayout._coreml_session(b"model")
                else:
                    self.assertIs(doclayout._coreml_session(b"model"), cpu_result)
                self.assertEqual(session.call_args_list[1].kwargs["providers"][0], "CoreMLExecutionProvider")
                self.assertEqual(session.call_args_list[2].kwargs["providers"], ["CPUExecutionProvider"])

    def test_inference_failure_replays_current_page_once_and_keeps_cpu_for_following_pages(self):
        model = doclayout.OnnxModel.__new__(doclayout.OnnxModel)
        model.model_path = "fixture.onnx"
        model._using_coreml = True
        model._names = {0: "text"}
        model.model = Mock()
        model.model.run.side_effect = RuntimeError("accelerator unavailable")
        cpu = Mock()
        cpu.run.return_value = [np.empty((1, 0, 6))]
        image = np.zeros((16, 16, 3), dtype=np.uint8)
        with patch.object(doclayout.onnxruntime, "InferenceSession", return_value=cpu) as create, \
                patch.object(model, "resize_and_pad_image", return_value=image):
            results = model.predict([image, image])
            self.assertEqual(len(results), 2)
            self.assertEqual(cpu.run.call_count, 2)
            cpu.run.side_effect = RuntimeError("CPU failure")
            with self.assertRaisesRegex(RuntimeError, "CPU failure"):
                model.predict(image)
            create.assert_called_once_with("fixture.onnx", providers=["CPUExecutionProvider"])

    def test_selected_page_count_is_not_filtered_again_as_physical_page_numbers(self):
        creator = ActiveILCreater.__new__(ActiveILCreater)
        creator.docs = SimpleNamespace()
        creator.translation_config = SimpleNamespace(
            should_translate_page=lambda page: page in (4, 9), progress_monitor=Mock(),
        )
        creator.on_total_pages(2)
        creator.translation_config.progress_monitor.stage_start.assert_called_once_with(creator.stage_name, 2)

    def test_tree_clustering_preserves_line_membership_and_order(self):
        rng = np.random.default_rng(17)
        def summarize(chars):
            return [(line.text, [(c[0].x, c[0].y, c[0].x2, c[0].y2, c[1], c[2]) for c in line.chars])
                    for line in extract_char.process_page_chars_to_lines(chars)]
        def brute(*args, **kwargs):
            kwargs['algorithm'] = 'brute'
            return DBSCAN(*args, **kwargs)
        # Explicitly constrain the reference's tiny brute-force jobs in this test.
        with threadpool_limits(limits=1):
            for vertical in (False, True):
                for count in (1, 8, 80, 260):
                    chars = []
                    for index in range(count):
                        x, y = rng.integers(0, 24, 2) * 6
                        chars.append((Box(float(x), float(y), float(x+5), float(y+9)), chr(65+index%26), vertical))
                    with patch.object(extract_char, 'DBSCAN', side_effect=brute):
                        expected = summarize(list(chars))
                    self.assertEqual(summarize(list(chars)), expected)

    def test_fonts_are_loaded_once_per_task_and_not_shared_between_tasks(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'font.ttf'
            font = pymupdf.Font('helv')
            path.write_bytes(font.buffer)
            family = {key: ['font.ttf'] for key in ('normal', 'script', 'fallback', 'base')}
            metadata = dict(ascent=800, descent=-200, encoding_length=2)
            first = SimpleNamespace(primary_font_family=None, lang_out='en')
            second = SimpleNamespace(primary_font_family=None, lang_out='en')
            with patch('babeldoc.assets.assets.get_font_family', return_value=family), patch(
                'babeldoc.assets.assets.get_font_and_metadata', return_value=(path, metadata)
            ) as assets:
                a, b, c = FontMapper(first), FontMapper(first), FontMapper(second)
            self.assertEqual(assets.call_count, 2)
            self.assertIs(a.base_font, b.base_font)
            self.assertIsNot(a.base_font, c.base_font)
            self.assertTrue(b.has_char('A'))
