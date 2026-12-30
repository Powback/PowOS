#!/usr/bin/env python3
"""Transport failures must not look like a busy phone or poison the state cache."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]


class TransportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        docker = self.directory / 'docker'
        docker.write_text('''#!/bin/sh
case "$1" in
 inspect) echo "$MOCK_RUNNING" ;;
 run) printf '%s\\n' "$@" ;;
 create) printf '%s\\n' "$@" > "$MOCK_CREATE_ARGS"; echo mock-container ;;
 start|rm) exit 0 ;;
 exec)
   case "$*" in
     *get-state*) echo offline; exit 1 ;;
     *disconnect*) exit 0 ;;
     *wireguard*) exit 0 ;;
     *) echo unexpected-command >&2; exit 99 ;;
   esac ;;
 *) exit 99 ;;
esac
''')
        docker.chmod(0o755)
        self.env = dict(os.environ, PATH=f'{self.directory}:' + os.environ['PATH'],
                        POWOS_DEVICE='phone', MOCK_RUNNING='false',
                        POWOS_ADB_STATE_FILE=str(self.directory / 'state'),
                        MOCK_CREATE_ARGS=str(self.directory / 'create-args'))

    def run_script(self, name, *args):
        return subprocess.run(['bash', str(ROOT / 'tools/phone' / name), *args],
                              env=self.env, capture_output=True, text=True, timeout=5)

    def test_stopped_container_fails_even_with_cached_device(self):
        import time
        (self.directory / 'state').write_text(f'{int(time.time())} ok\n')
        result = self.run_script('adb.sh', 'shell', 'true')
        self.assertEqual(result.returncode, 70, result.stderr)
        self.assertIn('transport unavailable', result.stderr)

    def test_idle_wait_returns_transport_error_immediately(self):
        result = self.run_script('idle.sh', '--wait', '60', '240')
        self.assertEqual(result.returncode, 70, result.stderr)
        self.assertEqual(result.stdout.strip(), 'transport-error')

    def test_failed_reconnect_does_not_cache_success(self):
        self.env['MOCK_RUNNING'] = 'true'
        result = self.run_script('adb.sh', 'shell', 'true')
        self.assertEqual(result.returncode, 69, result.stderr)
        self.assertFalse((self.directory / 'state').exists())

    def test_cached_package_symlink_mounts_its_target(self):
        import time
        with tempfile.TemporaryDirectory(dir=Path.home()) as fixture:
            root = Path(fixture)
            (root / 'pkgs').mkdir()
            (root / 'blobs').mkdir()
            blob = root / 'blobs' / 'digest'
            blob.write_bytes(b'package')
            link = root / 'pkgs' / 'steam.pkg.tar.xz'
            link.symlink_to(blob)
            self.env['MOCK_RUNNING'] = 'true'
            (self.directory / 'state').write_text(f'{int(time.time())} ok\n')
            result = self.run_script('adb.sh', 'push', str(link), '/data/local/tmp/steam.pkg.tar.xz')
            self.assertEqual(result.returncode, 0, result.stderr)
            # File transfers run as an owned `docker create` + `start -ai` + `rm -f` (bounded, cancellable):
            # the transfer container's argv is what `create` received.
            arguments = (self.directory / 'create-args').read_text().splitlines()
            # adb.sh resolves every local path to its PHYSICAL location (a mount of an unresolved path made adb say
            # "cannot stat", 2026-10-23), so that is what the container gets. On a bootc box, where /home is a symlink
            # to /var/home, that differs from the path we handed it - comparing the logical one made this assertion
            # fail on PowOS itself while passing anywhere /home is a real directory.
            real = blob.resolve()
            self.assertIn(str(real), arguments)
            self.assertIn(f'{real.parent}:{real.parent}', arguments)
            self.assertNotIn(str(link), arguments)
            self.assertNotIn(str(link.resolve().parent / link.name), arguments)


if __name__ == '__main__':
    unittest.main()
