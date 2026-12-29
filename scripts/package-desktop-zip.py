"""Give the unpacked Windows distribution its public folder name and verify
every member against the input archive before promoting it to a release ZIP.
"""
from pathlib import Path, PurePosixPath
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
import argparse
import hashlib

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('target', type=Path)
    args = parser.parse_args()
    if args.target.exists():
        raise FileExistsError(args.target.name)
    temp = args.target.with_suffix('.partial.zip')
    root = 'HrenOvium-windows-x64'
    hashes = {}
    seen = set()
    with ZipFile(args.source) as old, ZipFile(temp, 'x', ZIP_DEFLATED) as new:
        parents = {PurePosixPath(a.filename).parts[0] for a in old.infolist()}
        if len(parents) != 1:
            raise ValueError('Expected one application folder')
        for member in old.infolist():
            name = member.filename
            parts = PurePosixPath(name).parts
            if (name.startswith('/') or ':' in name or '\\' in name or '..' in parts
                    or (member.external_attr >> 28) == 10):
                raise ValueError('Unexpected archive member')
            if member.is_dir():
                continue
            dst = '/'.join([root, *parts[1:]])
            if len(parts) < 2 or dst.casefold() in seen:
                raise ValueError('Ambiguous archive member')
            seen.add(dst.casefold())
            info = ZipInfo(dst, date_time=member.date_time)
            info.external_attr = member.external_attr
            info.compress_type = ZIP_DEFLATED
            h = hashlib.sha256()
            with old.open(member) as src, new.open(info, 'w') as stream:
                for chunk in iter(lambda: src.read(1048576), b''):
                    h.update(chunk)
                    stream.write(chunk)
            hashes[dst] = h.digest()
    if any(root+'/'+n not in hashes for n in ('chrome.exe','chrome.dll','resources.pak','locales/ru.pak')):
        raise ValueError('Incomplete payload')
    with ZipFile(temp) as check:
        if set(check.namelist()) != hashes.keys():
            raise ValueError('Unexpected ZIP file list')
        for key, expected in hashes.items():
            with check.open(key) as data:
                if hashlib.file_digest(data,'sha256').digest() != expected:
                    raise ValueError(key)
    temp.rename(args.target)
    print('PASS', len(hashes), 'archive members checked')

if __name__ == '__main__':
    main()
