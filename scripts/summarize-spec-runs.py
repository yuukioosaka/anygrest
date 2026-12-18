#!/usr/bin/env python3
"""Summarises the saved spec-run logs in `docs/development/spec-runs/`.

The logs come from `test/postgrest-spec/run-spec.ps1` (oracle's spec binary,
`--match Feature.Query.QuerySpec` or the full suite). Each failure block is
numbered `N) pipeline mode = off, Feature.Query.QuerySpec, <describe>,
<example>, <status/body>`; this groups them by spec family and by their
`describe` path so the subcategories behind a total are visible.

Usage:
  python scripts/summarize-spec-runs.py [--family Feature.Query.QuerySpec]
  python scripts/summarize-spec-runs.py docs/development/spec-runs/mysql-QuerySpec-2026-12-16.log
"""
import collections
import re
import sys
from pathlib import Path

HEADER = re.compile(
    r'^(?:pipeline mode = \w+,\s*)?(Feature\.[\w.]+)\s*,\s*(.*)$'
)
RESULT = re.compile(r'(\d+) examples,\s+(\d+) failures(?:,\s+(\d+) pending)?')


def parse(path: Path):
    text = path.read_text(encoding='utf-8', errors='replace')
    result = RESULT.search(text)
    # Failure blocks start at a numbered header and end before the next one.
    blocks = re.split(r'\n\s*\d+\)\s+', text)
    families = collections.Counter()
    describes = collections.Counter()
    for block in blocks[1:]:
        first = block.split('\n', 1)[0]
        m = HEADER.match(first.strip())
        if not m:
            continue
        fam = m.group(1)
        families[fam] += 1
        # The fields after the feature are the describe path, comma-separated:
        # `QuerySpec, Shaping response with select parameter, <example...>`.
        fields = [p.strip() for p in m.group(2).split(',') if p.strip()]
        if 'QuerySpec' in fam and fields:
            describes[fields[0]] += 1
    return result, families, describes


def main():
    args = sys.argv[1:]
    family = None
    if '--family' in args:
        i = args.index('--family')
        family = args[i + 1]
        del args[i:i + 2]
    root = Path(__file__).resolve().parent.parent / 'docs' / 'development' / 'spec-runs'
    paths = [Path(a) for a in args] or sorted(root.glob('*.log'))
    if not paths:
        print('no logs in', root)
        return 1
    for path in paths:
        result, families, describes = parse(path)
        total = f'{result.group(1)} examples, {result.group(2)} failures' if result else 'no result line'
        print(f'\n=== {path.name}  ({total})')
        if family:
            print(f'  subcategories of {family}:')
            for d, c in describes.most_common():
                print(f'    {c:5d}  {d}')
            continue
        for f, c in families.most_common(15):
            print(f'  {c:5d}  {f}')
    return 0


if __name__ == '__main__':
    sys.exit(main())