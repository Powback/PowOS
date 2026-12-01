#!/usr/bin/env python3
"""tools/agents/transcripts.py: the windowed loader returns exactly the lines a full parse + `timestamp >= since` keeps -
through the raw-bytes pre-filter, a nested (larger) timestamp, the block index, and a file that grows after indexing."""
import json, os, sys, tempfile
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tools', 'agents'))
import transcripts as T

tmp = tempfile.mkdtemp()
T.CACHE, T.BLOCK, T.INDEX_MIN = os.path.join(tmp, 'cache'), 512, 0
p = os.path.join(tmp, 't.jsonl')
def line(i, ts, extra=None):
    e = {'type': 'assistant', 'n': i, 'message': {'content': [{'type': 'text', 'text': 'x' * 50}]}}
    if ts: e['timestamp'] = ts
    if extra: e['toolUseResult'] = {'timestamp': extra}
    return json.dumps(e) + '\n'
L = [line(i, f'2026-11-{1 + i // 10:02d}T{i % 10:02d}:00:00Z') for i in range(100)]
L[20] = line(20, '', None)                                       # no timestamp
L[30] = line(30, '2026-11-04T00:00:00Z', '2026-11-09T00:00:00Z')  # nested larger ts: pre-filter keeps it, caller filters
L[40] = 'not json\n'
open(p, 'w').write(''.join(L))
def want(since):
    out = []
    for l in open(p):
        try: e = json.loads(l)
        except ValueError: continue
        if (e.get('timestamp') or '') >= since: out.append(e['n'])
    return out
def got(since):
    T._memo.clear()
    return [e['n'] for e in T.events(p, since) if (e.get('timestamp') or '') >= since]
bad = 0
for since in ('2026-11-01', '2026-11-05T03:00', '2026-11-09T09', '2026-11-11', ''):
    if got(since) != want(since): print('FAIL', since, got(since), want(since)); bad += 1
with open(p, 'a') as f: f.write(line(100, '2026-11-12T00:00:00Z'))   # grows after indexing
if got('2026-11-11') != want('2026-11-11'): print('FAIL grown'); bad += 1
os.utime(p, (0, 0))
if T.window_files([p], '2026-11-11T00:00') != []: print('FAIL window_files kept an old file'); bad += 1
sys.exit(1 if bad else print('ok   transcripts: windowed events == full parse (pre-filter, block index, growth, mtime)'))
