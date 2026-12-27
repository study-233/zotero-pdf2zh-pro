"""Check compatibility before waiting for a receipt from an unloaded smoke XPI."""
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from zotero_acceptance import check_windows_zotero, read_smoke_receipt, smoke_manifest
from zotero_backend_pane_smoke import read_pane_result
from zotero_engine_smoke import check_windows_engine, migration_python


class WindowsZoteroTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.binary = root / 'Zotero Win' / 'zotero.exe'
        self.ini = self.binary.parent / 'app' / 'application.ini'
        self.ini.parent.mkdir(parents=True)
        self.extensions = root / 'extensions'
        self.extensions.mkdir()
        self.install('plugin', '10.0.*')
        self.install('smoke', '10.0.*')

    def install(self, name, maximum):
        limits = {'strict_min_version': '8.0', 'strict_max_version': maximum}
        with zipfile.ZipFile(self.extensions / f'{name}.xpi', 'w') as archive:
            archive.writestr('manifest.json', json.dumps({'applications': {'zotero': limits}}))

    def check(self, version):
        self.ini.write_text(f'[App]\nVersion={version}\n', encoding='utf-8')
        check_windows_zotero(self.binary, self.extensions)

    def test_supported_stable_clients(self):
        for version in ('8.0', '9.0.11', '10.0.10'):
            self.check(version)

    def test_current_harness_and_plugin_accept_zotero_11(self):
        manifest = smoke_manifest("Smoke", "test@example.invalid")
        limits = manifest["applications"]["zotero"]
        self.install("plugin", limits["strict_max_version"])
        with zipfile.ZipFile(self.extensions / "smoke.xpi", "w") as archive:
            archive.writestr("manifest.json", json.dumps(manifest))
        for version in ("10.0.10", "11.0", "11.0.1"):
            self.check(version)
        with self.assertRaisesRegex(RuntimeError, "12.0"):
            self.check("12.0")

    def test_rejects_unloadable_plugin_before_launch(self):
        self.install('smoke', '11.*')
        with self.assertRaisesRegex(RuntimeError, r'11\.0.*plugin\.xpi'):
            self.check('11.0')

    def test_rejects_unloadable_harness_even_if_plugin_supports_host(self):
        self.install('plugin', '11.*')
        with self.assertRaisesRegex(RuntimeError, r'11\.0.*smoke\.xpi'):
            self.check('11.0')
        self.install('smoke', '11.*')
        self.check('11.0')

    def test_respects_minor_and_lower_bounds(self):
        for version in ('10.1', '7.0.12'):
            with self.assertRaises(RuntimeError):
                self.check(version)


class WindowsEngineTests(unittest.TestCase):
    def test_migration_requests_windows_x64_python_only_on_windows(self):
        with patch('zotero_engine_smoke.os.name', 'nt'):
            self.assertEqual(migration_python('3.13.15'), 'cpython-3.13.15-windows-x86_64-none')
        with patch('zotero_engine_smoke.os.name', 'posix'):
            self.assertEqual(migration_python('3.13.15'), '3.13.15')

    def test_migration_must_keep_the_x64_engine(self):
        with patch('zotero_engine_smoke.subprocess.check_output',
                   side_effect=['win-amd64\n', 'win-arm64\n']):
            self.assertEqual(check_windows_engine(Path('before')), 'win-amd64')
            with self.assertRaisesRegex(RuntimeError, 'win-arm64'):
                check_windows_engine(Path('after'))

    def test_late_engine_receipt_uses_remaining_launch_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            receipt = Path(tmp) / 'engine-smoke.json'
            def publish(_):
                staging = receipt.with_suffix('.json.tmp')
                staging.write_text('{"state":"ready"}')
                staging.replace(receipt)

            with patch('time.monotonic', return_value=1199.875), patch('time.sleep', side_effect=publish) as wait:
                self.assertEqual(read_smoke_receipt(receipt, 1200)['state'], 'ready')
                wait.assert_called_once_with(0.125)


class PaneReceiptTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.receipt = Path(tmp.name) / 'zh-CN.json'

    def read(self):
        return read_pane_result(self.receipt, deadline=105)

    def test_receipt_can_arrive_after_launcher_exit(self):
        def publish(_):
            self.receipt.write_text('{"passed": true, "checks": ["layout"]}')

        with patch('time.monotonic', return_value=104), patch('time.sleep', side_effect=publish):
            self.assertEqual(self.read()['checks'], ['layout'])

    def test_no_receipt_fails_at_original_deadline(self):
        with patch('time.monotonic', return_value=105):
            with self.assertRaisesRegex(TimeoutError, 'zh-CN'):
                self.read()

    def test_failed_or_malformed_receipt_is_not_retried(self):
        self.receipt.write_text('{"passed":false,"error":"layout"}')
        with self.assertRaisesRegex(RuntimeError, 'layout'):
            self.read()
        self.receipt.write_text('invalid')
        with self.assertRaises(json.JSONDecodeError):
            self.read()
