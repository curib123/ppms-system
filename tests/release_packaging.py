"""Verify deployable package content and overwrite/public-root guards."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class ReleasePackaging(unittest.TestCase):
    def test_runtime_allowlist_checksums_and_refuse_overwrite(self):
        with tempfile.TemporaryDirectory(prefix='ppms-release-test-') as directory:
            target = Path(directory) / 'release.tar.gz'
            command = [sys.executable, 'scripts/build_release.py', '--output', str(target)]
            result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)['sha256'], hashlib.sha256(target.read_bytes()).hexdigest())
            with tarfile.open(target) as archive:
                names = set(archive.getnames())
                for required in ('public/index.php', 'public/sw.js', 'application/config/shell_release.php', 'database/default_data.sql', 'release-manifest.json'):
                    self.assertIn(required, names)
                self.assertFalse(any(name.startswith(('tests/', 'database/source/', '.git/', 'node_modules/')) for name in names))
                self.assertFalse(any(name.endswith(('.zip', '.env', '/local.php')) for name in names))
                manifest = json.load(archive.extractfile('release-manifest.json'))
                for path, digest in manifest['files'].items():
                    self.assertEqual(hashlib.sha256(archive.extractfile(path).read()).hexdigest(), digest)
            digest = hashlib.sha256(target.read_bytes()).hexdigest()
            self.assertNotEqual(subprocess.run(command, cwd=ROOT, capture_output=True).returncode, 0)
            self.assertEqual(hashlib.sha256(target.read_bytes()).hexdigest(), digest)

    def test_public_root_destination_refused(self):
        target = ROOT / 'public/must-not-exist.tar.gz'
        result = subprocess.run([sys.executable, 'scripts/build_release.py', '--output', str(target)], cwd=ROOT, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(target.exists())


if __name__ == '__main__':
    unittest.main(verbosity=2)
