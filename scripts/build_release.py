#!/usr/bin/env python3
"""Package tracked runtime files only; exclude local configuration, documents and test data."""
import argparse
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]
FILES = {'index.php', 'LICENSE', 'FRAMEWORK.md', 'database/schema.sql', 'database/default_data.sql',
    'database/manifest.json', 'scripts/create_admin.py', 'scripts/maintenance.py', 'scripts/deployment_check.py',
    'docs/operations.md', 'docs/option-b-implementation.md'}
PREFIXES = ('public/', 'system/', 'application/', 'database/migrations/', 'deploy/')


def included(path):
    if path == 'application/config/local.php' or path.startswith(('application/logs/', 'application/sessions/', 'application/cache/')):
        return path.endswith(('/index.html', '/.htaccess'))
    return path in FILES or path.startswith(PREFIXES)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    output = Path(args.output).resolve()
    if ROOT / 'public' == output or ROOT / 'public' in output.parents:
        parser.error('Release archives must be outside the document root.')
    subprocess.run([sys.executable, 'scripts/sync_offline_shell.py', '--check'], cwd=ROOT, check=True, stdout=subprocess.DEVNULL)
    for command in (['git', 'diff', '--quiet'], ['git', 'diff', '--cached', '--quiet']):
        if subprocess.run(command, cwd=ROOT).returncode:
            parser.error('Commit the complete release before packaging so its manifest identifies the exact source.')
    paths = subprocess.check_output(['git', 'ls-files', '-z'], cwd=ROOT).decode().split('\0')
    selected = sorted(path for path in paths if path and included(path))
    untracked = subprocess.check_output(['git', 'ls-files', '--others', '--exclude-standard', '-z'], cwd=ROOT).decode().split('\0')
    shell_assets = [p.relative_to(ROOT).as_posix() for p in (ROOT / 'public/assets/ppms').glob('*') if p.is_file()]
    if any(path and included(path) for path in untracked) or not set(shell_assets).issubset(selected):
        parser.error('Track every runtime file and offline shell asset before packaging; untracked assets would be omitted.')
    if any((ROOT / path).is_symlink() or ROOT not in (ROOT / path).resolve().parents for path in selected):
        parser.error('Runtime release entries must be regular files inside the repository.')
    checksums = {path: hashlib.sha256((ROOT / path).read_bytes()).hexdigest() for path in selected}
    metadata = {'format': 'ppms-release-v1', 'commit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT).decode().strip(),
        'createdAt': datetime.now(timezone.utc).isoformat(), 'files': checksums,
        'documentRoot': 'public/', 'excluded': ['local configuration', 'untracked files', 'source archives', 'office documents', 'tests', 'credentials', 'backups']}
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open('xb') as file, tarfile.open(fileobj=file, mode='w:gz') as archive:
        for path in selected:
            data = (ROOT / path).read_bytes()
            if hashlib.sha256(data).hexdigest() != checksums[path]:
                raise RuntimeError('Source changed during packaging; discard the incomplete archive.')
            info = tarfile.TarInfo(path); info.size = len(data); info.mode = 0o644
            archive.addfile(info, io.BytesIO(data))
        data = json.dumps(metadata, indent=2).encode()
        info = tarfile.TarInfo('release-manifest.json'); info.size = len(data); info.mode = 0o644
        archive.addfile(info, io.BytesIO(data))
    digest = hashlib.sha256(output.read_bytes()).hexdigest()
    print(json.dumps({'archive': str(output), 'sha256': digest, 'files': len(selected), 'documentRoot': 'public/'}))


if __name__ == '__main__':
    main()
