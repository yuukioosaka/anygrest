#!/usr/bin/env python3
"""Summarises the saved spec-run logs in `docs/spec-runs/`.

The logs come from `test/postgrest-spec/run-spec.ps1` (oracle's spec binary,
`--match Feature.Query.QuerySpec` or the full suite). Each failure block is
numbered `N) pipeline mode = off, Feature.Query.QuerySpec, <describe>,
<example>, <status/body>`; this groups them by spec family and by their
`describe` path so the subcategories behind a total are visible.

Usage:
  python scripts/summarize-spec-runs.py [--family Feature.Query.QuerySpec]
  python scripts/summarize-spec-runs.py docs/spec-runs/mysql-QuerySpec-2026-12-16.log
"""
import collections
import re
import sys
from pathlib import Path

HEADER = re.compile(r'^\s*\d+\)\s+(?:pipeline mode = \w+,\s*)?(Feature\.[\w.]+)?(.*)$')
RESULT = re.compile(r'(\d+) examples,\s+(\d+) failures(?:,\s+(\d+) pending)?')


def parse(path: Path):
    text = path.read_text(encoding='utf-8', errors='replace')
    result = RESULT.search(text)
    # Failure blocks start at a numbered header and end before the next one.
    blocks = re.split(r'\n\s*\d+\)\s+', text)
    families = collections.Counter()
    describes = collections.Counter()
    for block in blocks[1:]:
        first, _, rest = block.partition('\n')
        if 'pipeline mode' not in first and 'Feature.' not in first:
            continue
        m = HEADER.match(first)
        if not m:
            continue
        fam = m.group(1) or 'unknown'
        families[fam] += 1
        # For a QuerySpec failure the second field is the describe path:
        # `QuerySpec, Shaping response with select parameter, <example...>`.
        parts = [p.strip() for p in tuple([fam] + [x for x in m.group(2).split(',') if x.strip()])]
        if 'QuerySpec' in fam and len(parts) > 1:
            describes[parts[1]] += 1
    return result, families, describes


def main():
    args = sys.argv[1:]
    family = None
    if '--family' in args:
        i = args.index('--family')
        family = args[i + 1]
        del args[i:i + 2]
    root = Path(__file__).resolve().parent.parent / 'docs' / 'spec-runs'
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