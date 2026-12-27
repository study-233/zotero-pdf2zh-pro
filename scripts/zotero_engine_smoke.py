"""Cold-install the universal XPI engine in a real disposable Zotero profile."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import tempfile
import zipfile

from managed_engine import health, interpreter, request, locked, version_folder
from workspace import ROOT, Workspace
from zotero_acceptance import ZOTERO, bundle_module, check_windows_zotero, read_smoke_receipt, smoke_manifest, write_profile

HARNESS = r"""
function install() {}
function uninstall() {}
function shutdown() {}
function startup({rootURI}) { void run(rootURI); }
async function run(uri) {
    const publish = result => IOUtils.writeUTF8(RECEIPT, JSON.stringify(result), {tmpPath: RECEIPT + ".tmp"});
    try {
        await Zotero.uiReadyPromise;
        for (let n = 0; !Zotero.pdf2zhpro?.data.locale && n < 200; n++)
            await Zotero.Promise.delay(100);
        const sandbox = { Zotero, ChromeUtils, Services, Ci, Cc, IOUtils, PathUtils };
        Services.scriptloader.loadSubScriptWithOptions(uri + 'test.js', { target: sandbox, allowUnsafeURL: true });
        const state = await sandbox.smokeModule.runEngineManager(ROOT_PATH, PORT);
        if (state !== 'ready') throw Error(state);
        await publish({version: Zotero.version, abi: Services.appinfo.XPCOMABI, state});
    } catch (e) {
        await publish({error: String(e), stack: e.stack});
    } finally { Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit); }
}
"""


def stop_owned(root, port):
    owner_file = root / 'owner'
    if owner_file.is_file() and (root / 'data/.control-token').exists():
        live = health(port)
        if live and live.get('managedOwner') == owner_file.read_text().strip():
            request(port, '/internal/managed-replace', (root / 'data/.control-token').read_text().strip())
            with locked(root / 'serving.lock'):
                pass


def migration_python(version):
    # Match the plugin's interpreter request even on native ARM64 Zotero.
    return f'cpython-{version}-windows-x86_64-none' if os.name == 'nt' else version


def check_windows_engine(folder):
    platform = subprocess.check_output(
        [interpreter(folder), '-c', 'import sysconfig; print(sysconfig.get_platform())'],
        text=True).strip()
    if platform != 'win-amd64':
        raise RuntimeError(f'Expected x64 engine wheels, got {platform}')
    return platform


def verify_update(root, port, work, migration_parent):
    # Seed real legacy-format data only while the owned server has stopped.
    stop_owned(root, port)
    old = (root / 'active').read_text().strip()
    folder = version_folder(root, old)
    python = interpreter(folder)
    manager = folder / 'manager.py'
    fixture = ROOT / 'scripts/release-data-fixtures.py'
    data = root / 'data'
    env = {**os.environ, 'PYTHONPATH': str(folder), 'UV_OFFLINE': '1',
           'PDF2ZH_BABELDOC_CACHE_DIR': str(data / 'cache/babeldoc')}
    def run(*args):
        return subprocess.check_output([str(python), *map(str, args)], cwd=folder, env=env,
                                       text=True, encoding='utf-8', timeout=600).strip()
    run(fixture, 'seed', data)
    assert run(manager, 'restart', root, port).endswith('ready')
    assert any(task['taskId'] == 'release-compatibility-task' for task in request(port, '/tasks')['tasks'])
    staged = work / 'update'
    staged.mkdir()
    with zipfile.ZipFile(ROOT / 'plugin/build/zotero-pdf2zh-pro.xpi') as z:
        for name in ('manager.py', 'manifest.json', 'service.zip'):
            (staged / name).write_bytes(z.read('content/engine/' + name))
    spec = json.loads((staged / 'manifest.json').read_bytes())
    # Exercise a distinct engine revision from the same frozen dependency set.
    new = hashlib.sha256((old + '-acceptance').encode()).hexdigest()
    spec['id'] = new
    (staged / 'manifest.json').write_text(json.dumps(spec))
    uv = root / (spec['uv'] + ('-uv.exe' if os.name == 'nt' else '-uv'))
    def install():
        return run(staged / 'manager.py', root, staged, uv, '--port', port).splitlines()[-1]
    # Hold a real in-flight request before its body has finished arriving.
    with socket.create_connection(('127.0.0.1', port)) as upload:
        upload.sendall(b'POST /translate-text HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 3\r\n\r\n{')
        deadline = time.monotonic() + 5
        while not health(port)['maintenance']['busy']:
            if time.monotonic() > deadline:
                raise RuntimeError('Test request did not hold the maintenance gate')
            time.sleep(.05)
        assert install() == 'deferred'
        assert health(port)['managedRevision'] == old
        upload.sendall(b'} ')
    deadline = time.monotonic() + 10
    while health(port)['maintenance']['busy']:
        if time.monotonic() > deadline:
            raise RuntimeError('Test request did not release the maintenance gate')
        time.sleep(.05)
    def await_idle():
        deadline = time.monotonic() + 75
        while health(port)['maintenance']['idleSeconds'] < 60:
            if time.monotonic() > deadline:
                raise RuntimeError('Managed engine did not reach update idle period')
            time.sleep(1)
    await_idle()
    assert install() == 'ready' and health(port)['managedRevision'] == new
    assert (root / 'previous').read_text().strip() == old
    assert any(t['taskId'] == 'release-compatibility-task' for t in request(port, '/tasks')['tasks'])
    # An older installed dictionary stays usable even when the catalog advertises an update.
    expected = json.loads((data / 'compatibility-fixture.json').read_bytes())['glossaryPack']['sha256']
    pack = next(p for p in request(port, '/glossaries')['packs'] if p['id'] == 'computing')
    assert any(row['sha256'] == expected for row in pack['installedVersions'])
    # Corrupt an unpublished candidate: the live service and its data must survive.
    spec['id'] = '0' * 64
    (staged / 'manifest.json').write_text(json.dumps(spec))
    (staged / 'service.zip').write_bytes(b'damaged')
    await_idle()
    assert install() == 'fallback' and health(port)['managedRevision'] == new
    stop_owned(root, port)
    candidate = version_folder(root, new)
    subprocess.run([interpreter(candidate), fixture, 'verify', data], cwd=candidate,
                   env={**env, 'PYTHONPATH': str(candidate)}, check=True, timeout=120)


    if sys.platform == 'darwin':
        # Older tasks may use a symlinked parent, as with /var and /private/var.
        alias = work / 'historical-data'
        alias.symlink_to(data, target_is_directory=True)
        for name in ('tasks.json', 'tasks.json.bak'):
            path = data / name
            records = json.loads(path.read_bytes())
            task = next(t for t in records['tasks'] if t['task_id'] == 'release-compatibility-task')
            task['workspace_dir'] = str(alias / Path(task['workspace_dir']).relative_to(data.resolve()))
            path.write_text(json.dumps(records, ensure_ascii=False), encoding='utf-8')

    # Relocate the stopped fixture using a separate interpreter installed at the final path.
    destination = migration_parent / '迁移 new'
    destination.mkdir()
    spec['id'] = new
    (staged / 'manifest.json').write_text(json.dumps(spec))
    with zipfile.ZipFile(ROOT / 'plugin/build/zotero-pdf2zh-pro.xpi') as xpi:
        (staged / 'service.zip').write_bytes(xpi.read('content/engine/service.zip'))
    binding = root.parent / 'pdf2zh-engine-location.json'
    move_env = {**os.environ, 'UV_NO_CONFIG':'1', 'UV_PYTHON_INSTALL_DIR':str(destination / 'python'),
                'UV_CACHE_DIR':str(destination / 'cache'), 'PYTHONUTF8':'1', 'PYTHONNOUSERSITE':'1'}
    subprocess.run([uv,'run','--no-project','--managed-python','--python',migration_python(spec['python']),'--','python',
                    staged / 'manager.py',destination,staged,uv,'--port',str(port),'--relocate-from',root,
                    '--binding',binding],cwd=staged,env=move_env,check=True,timeout=900)
    assert Path(json.loads(binding.read_bytes())['root']) == destination
    assert health(port) is None
    moved = version_folder(destination, new)
    try:
        if os.name == 'nt':
            check_windows_engine(moved)
        subprocess.run([interpreter(moved),moved / 'manager.py','restart',destination,str(port)],check=True,timeout=150)
        assert Path(health(port)['workspace']['path']).resolve() == (destination / 'data').resolve()
        assert any(t['taskId']=='release-compatibility-task' for t in request(port,'/tasks')['tasks'])
    finally:
        stop_owned(destination,port)
    subprocess.run([interpreter(moved),fixture,'verify',destination / 'data'],cwd=moved,
                   env={**env,'PYTHONPATH':str(moved)},check=True,timeout=120)


def run(work, report):
    profile = work / 'profile'
    library = work / 'library'
    extensions = profile / 'extensions'
    extensions.mkdir(parents=True)
    library.mkdir()
    root = profile / 'pdf2zh-engine'
    write_profile(profile, library, {'extensions.zotero.pdf2zhpro.new_serverip': 'http://127.0.0.1:1'})
    shutil.copyfile(ROOT / 'plugin/build/zotero-pdf2zh-pro.xpi', extensions / 'zotero-pdf2zh-pro@study-233.xpi')
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    receipt = report / 'engine-smoke.json'
    manifest = smoke_manifest('Engine acceptance', 'engine-smoke@pdf2zh.invalid',
                              version='1', update_url='https://example.invalid/updates.json')
    with zipfile.ZipFile(extensions / 'engine-smoke@pdf2zh.invalid.xpi', 'w') as z:
        z.writestr('manifest.json', json.dumps(manifest))
        z.writestr('test.js', bundle_module('export {runEngineManager} from "./src/modules/managedEngine"'))
        z.writestr('bootstrap.js', HARNESS.replace('ROOT_PATH', json.dumps(str(root))).replace('PORT', str(port))
                   .replace('RECEIPT', json.dumps(str(receipt))))
    command = [os.environ.get('ZOTERO_BIN') or ZOTERO]
    if os.name == 'nt':
        check_windows_zotero(command[0], extensions)
        # The Windows launcher otherwise exits while Zotero still owns the profile.
        command.append('-wait-for-browser')
    command.extend(['-no-remote', '-profile', profile, '--dataDir', library])
    try:
        with (report / 'zotero.log').open('w') as f:
            timeout = 1200
            deadline = time.monotonic() + timeout
            subprocess.run(command,
                           env={**os.environ, 'MOZ_NO_REMOTE': '1'}, stdout=f, stderr=subprocess.STDOUT,
                           timeout=timeout, check=True)
        result = read_smoke_receipt(receipt, deadline if os.name == 'nt' else 0)
        if result.get('state') != 'ready':
            raise RuntimeError(result)
        expected_abi = os.environ.get('ZOTERO_EXPECTED_ABI')
        if expected_abi and result['abi'].split('-', 1)[0] != expected_abi:
            raise RuntimeError(f"Expected {expected_abi} Zotero, got {result['abi']}")
        if os.name == 'nt':
            active = version_folder(root, (root / 'active').read_text().strip())
            result['enginePlatform'] = check_windows_engine(active)
        live = health(port)
        assert live['status'] == 'ok' and live['capabilities']['managedEngine']
        assert live['managedOwner'] == (root / 'owner').read_text().strip()
        other_volume = os.environ.get('PDF2ZH_TEST_MIGRATION_PARENT')
        if other_volume:
            parent = Path(other_volume).resolve(strict=True)
            if os.stat(parent).st_dev == os.stat(work).st_dev:
                raise ValueError('Cross-volume acceptance requires another volume')
            with tempfile.TemporaryDirectory(dir=parent, prefix='pdf2zh-move-') as secondary:
                verify_update(root, port, work, Path(secondary))
            result['crossVolume'] = [work.anchor, parent.anchor]
        else:
            verify_update(root, port, work, work)
        result['checks'] = ['cold install', 'detached process', 'offline restart', 'active request deferred',
                            'idle update', 'damaged update fallback', 'persistent release fixtures', 'relocated runtime, tasks and offline restart']
        receipt.write_text(json.dumps(result, indent=2), 'utf-8')
        print('Verified managed engine in Zotero', result['version'], result['checks'], flush=True)
    finally:
        stop_owned(root, port)


if __name__ == '__main__':
    with Workspace().run('zotero-engine-smoke') as (work, report):
        print(report, flush=True)
        run(work, report)
