#!/usr/bin/env python3
"""Builds the Nostra release archives from this repository and checks that they are the published ones.

    python3 release/build.py

It needs Python 3.8 or later and nothing else. It writes nostra-<version>.tar.gz and .zip into release/out/ and compares
their SHA-256 with SHA256SUMS-mainnet in the top folder: the sums the installer uses, also at
https://nostra.sh/releases/SHA256SUMS-mainnet. Run it on a fresh copy of the release's commit, with no changes.

How the same files give the same bytes every time: the files go in by name, with no owner, with mode 755 for the
launcher and save-copy.sh and 644 for the rest, and all with one date, midnight UTC of the day before the mainnet's start.
"""
import calendar, datetime, gzip, hashlib, io, json, os, re, sys, tarfile, zipfile

TOP = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
def read(path):
    with open(os.path.join(TOP, path), 'rb') as file: return file.read()
def sha256(data): return hashlib.sha256(data).hexdigest()

# 1. The files: the node, wallet and miner, the signature code, the launchers and the licences. No tests, no docs.
files = {name: read(name) for name in ('LICENSE', 'THIRD-PARTY-NOTICES.md', 'nostra', 'nostra.cmd')}
files['README.md'] = read('release/README.md')  # the archive has a short README and package.json of its own
files['package.json'] = read('release/package.json')
for name in os.listdir(os.path.join(TOP, 'chain')):
    if (name.endswith('.js') and name != 'measure.js') or name in ('package.json', 'save-copy.sh'): files[f'chain/{name}'] = read(f'chain/{name}')
for top in ('vendor', 'chain/vendor', 'chain/native'):
    for folder, _, names in os.walk(os.path.join(TOP, top)):
        for name in names:
            path = os.path.relpath(os.path.join(folder, name), TOP).replace(os.sep, '/')
            if not name.startswith('.'): files[path] = read(path)

version = json.loads(files['package.json'])['version']
start = re.search(rb'^const MAINNET_START = .*// (\S+)$', files['chain/rules.js'], re.M).group(1).decode()
day = (datetime.datetime.strptime(start, '%Y-%m-%dT%H:%M:%SZ') - datetime.timedelta(days=1)).timetuple()[:3] + (0, 0, 0)
stamp = calendar.timegm(day)
name = f'nostra-{version}'
def mode(path): return 0o755 if path == 'nostra' or path.endswith('.sh') else 0o644

# 2. The tar.gz
raw = io.BytesIO()
with tarfile.open(fileobj=raw, mode='w', format=tarfile.PAX_FORMAT) as tar:
    folders = {'/'.join(path.split('/')[:depth]) for path in files for depth in range(1, path.count('/') + 1)}
    for path in sorted({''} | folders | set(files)):
        info = tarfile.TarInfo(f'{name}/{path}'.rstrip('/'))
        info.mtime, info.uid, info.gid, info.uname, info.gname = stamp, 0, 0, '', ''
        if path in files:
            info.size, info.mode = len(files[path]), mode(path)
            tar.addfile(info, io.BytesIO(files[path]))
        else:
            info.type, info.mode = tarfile.DIRTYPE, 0o755
            tar.addfile(info)
packed = io.BytesIO()
with gzip.GzipFile(filename='', mode='wb', fileobj=packed, mtime=stamp, compresslevel=9) as gz: gz.write(raw.getvalue())

# 3. The zip
zipped = io.BytesIO()
with zipfile.ZipFile(zipped, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for path in sorted(files):
        info = zipfile.ZipInfo(f'{name}/{path}', date_time=day)
        info.create_system, info.external_attr, info.compress_type = 3, (0o100000 | mode(path)) << 16, zipfile.ZIP_DEFLATED
        z.writestr(info, files[path])

# 4. Write them and compare
out = os.path.join(TOP, 'release', 'out')
os.makedirs(out, exist_ok=True)
published = {line.split()[1]: line.split()[0] for line in read('SHA256SUMS-mainnet').decode().splitlines()}
same = True
for archive, data in ((f'{name}.tar.gz', packed.getvalue()), (f'{name}.zip', zipped.getvalue())):
    with open(os.path.join(out, archive), 'wb') as file: file.write(data)
    ok = sha256(data) == published.get(archive)
    same = same and ok
    print(f'{archive}  {len(data):,} bytes  {sha256(data)}  {"the published one, byte for byte" if ok else "NOT the published one"}')
if not same:
    # Another compression library can pack the same files into other bytes. The tar before compression tells them apart.
    ok = sha256(raw.getvalue()) == read('release/tar-sha256.txt').decode().split()[0]
    print('The files inside are the published ones, byte for byte: only the compression library differs.' if ok else 'The files inside differ from the published release.')
    sys.exit(0 if ok else 1)
