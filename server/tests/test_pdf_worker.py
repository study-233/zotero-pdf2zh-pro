import asyncio
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pymupdf

from babeldoc.format.pdf import high_level
from babeldoc.format.pdf.document_il.backend import pdf_creater as writer


class PDFWorkerTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="PDF 导出 ")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.output = self.root / "译文.pdf"
        self.pdf = pymupdf.open()
        self.addCleanup(self.pdf.close)
        self.pdf.new_page().insert_text((72, 72), "Test content")
        self.config = SimpleNamespace(
            get_working_file_path=self.root.joinpath, raise_if_cancelled=Mock(), metadata_extra_data=None,
        )

    def save(self):
        return writer.PDFCreater.save_pdf_with_timeout(self.pdf, self.output, self.config)

    def test_real_worker_saves_and_replaces_only_final_file(self):
        self.output.write_bytes(b"previous")
        self.assertTrue(self.save())
        with pymupdf.open(self.output) as saved:
            self.assertIn("Test content", saved[0].get_text())
        self.assertEqual(list(self.root.iterdir()), [self.output])

    def test_crashed_or_incomplete_save_retries_without_cleaning(self):
        def broken(source, target, *_):
            target.write_bytes(b"truncated")
            return True

        for error in (broken, OSError("could not start process")):
            with self.subTest(error=error), patch.object(writer, "_run_pdf_worker", side_effect=error):
                self.assertFalse(self.save())
                with pymupdf.open(self.output) as saved:
                    self.assertIn("Test content", saved[0].get_text())
                self.assertEqual(list(self.root.iterdir()), [self.output])

    def test_incorrect_page_count_rejects_subset_and_retains_original(self):
        def incomplete(source, target, *_):
            with pymupdf.open() as pdf:
                pdf.new_page()
                pdf.new_page()
                pdf.save(target)
            return True

        with patch.object(writer, "_run_pdf_worker", side_effect=incomplete):
            result = writer.PDFCreater.subset_fonts_in_subprocess(self.pdf, self.config, "test")
        self.assertIs(result, self.pdf)
        self.assertIn("Test content", result[0].get_text())

    def test_cancel_mid_save_preserves_destination_and_does_not_fall_back(self):
        self.output.write_bytes(b"previous")
        with patch.object(writer, "_run_pdf_worker", side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                self.save()
        self.assertEqual(self.output.read_bytes(), b"previous")
        self.assertEqual(list(self.root.iterdir()), [self.output])

    def test_timeout_and_cancellation_reap_an_unresponsive_child(self):
        for cancelled in (True, False):
            process = Mock()
            process.poll.return_value = None
            process.wait.side_effect = [subprocess.TimeoutExpired("worker", 1), -9]
            self.config.raise_if_cancelled.side_effect = [None, asyncio.CancelledError] if cancelled else None
            with self.subTest(cancelled=cancelled), patch.object(writer.subprocess, "Popen", return_value=process):
                args = ("in.pdf", "out.pdf", None, 0, self.config)
                if cancelled:
                    with self.assertRaises(asyncio.CancelledError):
                        writer._run_pdf_worker(*args)
                else:
                    self.assertFalse(writer._run_pdf_worker(*args))
                process.terminate.assert_called_once()
                process.kill.assert_called_once()
                self.assertEqual(process.wait.call_count, 2)

    def test_cancellation_survives_exit_race_and_locked_temp_file(self):
        process = Mock()
        process.poll.return_value = None
        process.terminate.side_effect = ProcessLookupError
        self.config.raise_if_cancelled.side_effect = [None, None, asyncio.CancelledError]
        self.output.write_bytes(b"previous")
        with patch.object(writer.subprocess, "Popen", return_value=process), \
                patch.object(Path, "unlink", side_effect=PermissionError):
            with self.assertRaises(asyncio.CancelledError):
                self.save()
        process.wait.assert_called_once()
        self.assertEqual(self.output.read_bytes(), b"previous")

    def test_metadata_and_font_repair_share_a_single_atomic_save(self):
        self.pdf.set_metadata({"creator": "original", "producer": "source"})
        self.pdf.save(self.output)
        result = SimpleNamespace(mono_pdf_path=self.output, no_watermark_mono_pdf_path=self.output,
                                 dual_pdf_path=None, no_watermark_dual_pdf_path=None)
        with patch.object(high_level, "safe_save", wraps=high_level.safe_save) as save:
            high_level._finalize_outputs(result, self.config)
            save.assert_called_once()
        with pymupdf.open(self.output) as doc:
            self.assertEqual(doc.metadata["creator"], "original, source")
            self.assertIn("BabelDOC", doc.metadata["producer"])
        before = self.output.read_bytes()
        with patch.object(high_level, "safe_save", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                high_level._finalize_outputs(result, self.config)
        with patch.object(high_level, "safe_save", side_effect=lambda _, path: path.write_bytes(b"truncated")):
            with self.assertRaises(pymupdf.FileDataError):
                high_level._finalize_outputs(result, self.config)
        self.assertEqual(self.output.read_bytes(), before)
        self.assertEqual(list(self.root.iterdir()), [self.output])
