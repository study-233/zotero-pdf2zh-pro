import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

from prepare_windows_skia_dependencies import prepare, REQUIRED
from prepare_windows_skia_source import unpack


class SourceTests(unittest.TestCase):
    def test_dependency_checkouts_support_long_paths_and_reject_missing_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            deps = {'third_party/externals/' + name: 'example.invalid@revision' for name in REQUIRED}
            (root / 'DEPS').write_text('deps = ' + repr(deps), encoding='utf-8')
            with patch.dict(os.environ, {'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'core.autocrlf',
                                         'GIT_CONFIG_VALUE_0': 'false'}), \
                 patch('prepare_windows_skia_dependencies.subprocess.run') as run, \
                 patch('prepare_windows_skia_dependencies.subprocess.check_output',
                       side_effect=['revision\n', b'long-shader-name\n']):
                with self.assertRaisesRegex(ValueError, 'Incomplete Skia dependency'):
                    prepare(root)
                env = run.call_args.kwargs['env']
                self.assertEqual(env['GIT_CONFIG_COUNT'], '2')
                self.assertEqual(env['GIT_CONFIG_KEY_0'], 'core.autocrlf')
                self.assertEqual(env['GIT_CONFIG_KEY_1'], 'core.longpaths')
                self.assertEqual(env['GIT_CONFIG_VALUE_1'], 'true')
                self.assertEqual(os.environ['GIT_CONFIG_COUNT'], '1')

    def archive(self, directory, entries):
        path = Path(directory) / 'source.tar.gz'
        with tarfile.open(path, 'w:gz') as archive:
            for name, contents, link in entries:
                item = tarfile.TarInfo(name)
                if link:
                    item.type = tarfile.SYMTYPE
                    item.linkname = link
                    archive.addfile(item)
                else:
                    item.size = len(contents)
                    archive.addfile(item, io.BytesIO(contents))
        return path

    def test_source_links_become_file_copies_without_symlink_privileges(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.archive(directory, [('skia/link/file', b'', '../target'), ('skia/target', b'source', None)])
            root = unpack(path, Path(directory) / 'output')
            self.assertEqual((root / 'link/file').read_bytes(), b'source')
            self.assertFalse((root / 'link/file').is_symlink())

    def test_escaping_paths_are_rejected_before_any_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.archive(directory, [('skia/../outside', b'bad', None)])
            output = Path(directory) / 'output'
            with self.assertRaises(ValueError):
                unpack(path, output)
            self.assertFalse(output.exists())

    def test_escaping_link_targets_are_rejected_before_any_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.archive(directory, [('skia/link', b'', '../outside')])
            output = Path(directory) / 'output'
            with self.assertRaises(ValueError):
                unpack(path, output)
            self.assertFalse(output.exists())


if __name__ == '__main__':
    unittest.main()
