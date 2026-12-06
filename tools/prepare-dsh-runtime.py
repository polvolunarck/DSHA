#!/usr/bin/env python3
"""按仓库锁文件安装 Linux arm64 依赖，并生成已适配的离线覆盖层。"""
from source_text import write_text as write_source_text, matches_text
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
OPENCODE_LOCK = ROOT / 'tools/opencode-runtime/lock.json'


def _sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1048576), b''):
            digest.update(chunk)
    return digest.hexdigest()


def _valid_lock(lock):
    if not isinstance(lock, dict) or lock.get('schema') != 1:
        raise ValueError('OPENCODE_LOCK_INVALID')
    version = lock.get('version')
    if not isinstance(version, str) or not version.count('.') == 2:
        raise ValueError('OPENCODE_LOCK_INVALID')
    if not isinstance(lock.get('url'), str) or not lock['url'].startswith('https://'):
        raise ValueError('OPENCODE_LOCK_INVALID')
    for name in ('archiveSha256', 'binarySha256'):
        value = lock.get(name)
        if not isinstance(value, str) or len(value) != 64 or any(c not in '0123456789abcdef' for c in value):
            raise ValueError('OPENCODE_LOCK_INVALID')
    for name in ('archiveBytes', 'binaryBytes'):
        if type(lock.get(name)) is not int or lock[name] <= 0:
            raise ValueError('OPENCODE_LOCK_INVALID')
    if lock.get('member') != 'opencode':
        raise ValueError('OPENCODE_LOCK_INVALID')
    return lock


def _download(url, target):
    partial = target.with_suffix(target.suffix + '.part')
    request = urllib.request.Request(url, headers={'User-Agent': 'DSHA-locked-opencode-runtime'})
    try:
        with urllib.request.urlopen(request, timeout=120) as response, partial.open('wb') as out:
            shutil.copyfileobj(response, out, 1048576)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def _extract_member(archive, member, target, expected_sha, expected_bytes):
    partial = target.with_suffix(target.suffix + '.part')
    digest = hashlib.sha256()
    size = 0
    try:
        with tarfile.open(archive, 'r:gz') as tar:
            matches = [item for item in tar.getmembers() if item.name == member]
            if len(matches) != 1 or not matches[0].isfile() or matches[0].size != expected_bytes:
                raise ValueError('OPENCODE_ARCHIVE_MEMBER_INVALID')
            with tar.extractfile(matches[0]) as stream, partial.open('wb') as out:
                for chunk in iter(lambda: stream.read(1048576), b''):
                    digest.update(chunk)
                    size += len(chunk)
                    out.write(chunk)
        if size != expected_bytes or digest.hexdigest() != expected_sha:
            raise ValueError('OPENCODE_BINARY_DIGEST_MISMATCH')
        partial.chmod(0o755)
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


def acquire_opencode(work, archive_option, offline):
    """Return the pinned OpenCode arm64 binary, downloading the release once if needed."""
    lock = _valid_lock(json.loads(OPENCODE_LOCK.read_text(encoding='utf-8')))
    directory = work / 'opencode-runtime'
    directory.mkdir(parents=True, exist_ok=True)
    binary = directory / lock['member']
    if binary.is_file() and binary.stat().st_size == lock['binaryBytes'] \
            and _sha256(binary) == lock['binarySha256']:
        return binary
    binary.unlink(missing_ok=True)
    archive = directory / 'opencode-linux-arm64.tar.gz'
    if archive_option:
        source = Path(archive_option).resolve()
        if not source.is_file():
            raise SystemExit('OpenCode 归档不存在：' + str(source))
        if source != archive:
            shutil.copyfile(source, archive)
    if not archive.is_file() or archive.stat().st_size != lock['archiveBytes'] \
            or _sha256(archive) != lock['archiveSha256']:
        archive.unlink(missing_ok=True)
        if offline:
            raise SystemExit('离线构建缺少已锁定的 OpenCode 归档')
        print('下载 OpenCode %s：%s' % (lock['version'], lock['url']), flush=True)
        _download(lock['url'], archive)
        if archive.stat().st_size != lock['archiveBytes'] \
                or _sha256(archive) != lock['archiveSha256']:
            raise SystemExit('OpenCode 归档摘要不匹配')
    _extract_member(archive, lock['member'], binary, lock['binarySha256'], lock['binaryBytes'])
    print('OpenCode 运行时已就绪：%s' % lock['version'], flush=True)
    return binary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--work', type=Path, default=ROOT / 'app/build/locked-dsh-runtime')
    parser.add_argument('--cache', type=Path)
    parser.add_argument('--opencode-archive', type=Path,
                        help='已下载的 opencode-linux-arm64.tar.gz（可选，默认按锁下载）')
    parser.add_argument('--offline', action='store_true', help='仅使用已填充的 npm/OpenCode 缓存，缺包直接失败')
    args = parser.parse_args()
    work = args.work.resolve()
    if ROOT / 'app/build' not in work.parents:
        parser.error('npm 安装目录必须位于本项目 app/build 下')
    work.mkdir(parents=True, exist_ok=True)
    for name in ('package.json', 'package-lock.json'):
        shutil.copyfile(ROOT / 'tools/dsh-runtime' / name, work / name)
    npm = shutil.which('npm.cmd') or shutil.which('npm')
    if not npm:
        parser.error('需要 Node 24 和 npm 11')
    command = [npm, 'ci', '--prefix', str(work), '--os=linux', '--cpu=arm64', '--libc=glibc',
               '--ignore-scripts', '--no-audit', '--no-fund']
    if args.cache:
        command += ['--cache', str(args.cache.resolve())]
    if args.offline:
        command.append('--offline')
    subprocess.run(command, check=True)
    opencode = acquire_opencode(work, args.opencode_archive, args.offline)
    spec = importlib.util.spec_from_file_location('builder', ROOT / 'tools/build-dsh-runtime.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    version = json.loads((ROOT / 'tools/dsh-runtime/package.json').read_text(encoding='utf-8'))['dependencies']['@deepseek-ai/dsh']
    report = builder.build(work / 'node_modules', ROOT / 'app/src/main/assets/dsh-runtime.bin',
                           version, opencode=opencode)
    write_source_text(work / 'build-report.json',json.dumps(report, indent=2, ensure_ascii=False) + '\n',encoding='utf-8')
    print('新版离线覆盖层已生成：', report['sha256'])


if __name__ == '__main__':
    main()
