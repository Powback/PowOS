#!/usr/bin/env python3
"""tools/agents/transcripts.py: the one transcript loader behind efficiency.py, retro.py and context-audit.py.

12-01: `efficiency.py --hours 2` took > 2 min (timed out at 120 s in the coordinator's round) because every tool
json-decoded every line of every transcript, ~4 GB including a 1 GB coordinator session, mostly far older than
the window. This module makes the window cheap, with output identical to the old full parse:

  window_files(files, since)  drop files whose mtime is older than the window (a line is written no later than its
                              file's mtime, so such a file has no line at or after `since`).
  events(path, since)         decoded events whose top-level `timestamp` >= since (all events when since is '').
                              Lines are pre-filtered on the raw bytes: the largest `"timestamp":"..."` in a line is
                              >= its top-level one, so a line whose largest is < since (or that has none) is skipped
                              without json-decoding - every caller skipped those lines anyway. Big files keep a block
                              index in ~/.cache/powos-efficiency/ (max timestamp per ~8 MB block, extended as the
                              file grows), so only blocks that reach the window are read at all. Memoised in-process
                              per (path, since), so efficiency.py's four per-file passes share one parse.
  cached(kind, path, fn)      fn(path) memoised on disk keyed by (path, size, mtime, this tool's code), for results
                              that depend only on the file's content (context-audit's digest, retro's analysis).
"""
import hashlib, json, os, pickle, re

CACHE = os.path.expanduser('~/.cache/powos-efficiency')
TS_RE = re.compile(rb'"timestamp"\s*:\s*"([^"\\]{10,40})"')
BLOCK = 8 << 20          # index granularity
INDEX_MIN = 32 << 20     # files smaller than this are just read (the pre-filter is fast enough)
MARGIN_S = 300           # mtime slack for window_files (clock skew, minute-truncated `since`)
HERE = os.path.dirname(os.path.abspath(__file__))
_memo = {}


def _code_tag():
    h = hashlib.sha1()
    for n in ('transcripts.py', 'efficiency.py', 'retro.py', 'context-audit.py'):
        try:
            with open(os.path.join(HERE, n), 'rb') as f:
                h.update(f.read())
        except OSError:
            pass
    return h.hexdigest()[:12]


CODE = _code_tag()


def _since_epoch(since):
    import datetime as dt
    try:
        d = dt.datetime.fromisoformat(since.replace('Z', '+00:00'))
    except ValueError:
        return None
    if d.tzinfo is None:
        d = d.replace(tzinfo=dt.timezone.utc)   # efficiency/retro build `since` from UTC now
    return d.timestamp()


def window_files(files, since):
    """The files that can hold a line at or after `since` (all of them when since is empty/unparseable)."""
    cut = _since_epoch(since) if since else None
    if cut is None:
        return list(files)
    out = []
    for f in files:
        try:
            if os.path.getmtime(f) >= cut - MARGIN_S:
                out.append(f)
        except OSError:
            pass
    return out


def _load_json(p, default):
    try:
        with open(p) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _index(path, st):
    """[(block_start, block_end, max_ts_bytes_or_empty)] for the file's complete lines, extending the cached index."""
    os.makedirs(CACHE, exist_ok=True)
    ip = os.path.join(CACHE, 'index-' + hashlib.sha1(path.encode()).hexdigest()[:16] + '.json')
    idx = _load_json(ip, {})
    blocks = idx.get('blocks') if idx.get('ino') == st.st_ino and idx.get('path') == path else None
    if not blocks or blocks[-1][1] > st.st_size:
        blocks = []
    pos = blocks[-1][1] if blocks else 0
    grew = False
    with open(path, 'rb') as f:
        f.seek(pos)
        while pos < st.st_size:
            buf = f.read(BLOCK)
            if not buf:
                break
            cut = buf.rfind(b'\n')
            if cut < 0:   # one line longer than a block: take it whole
                rest = f.readline()
                buf += rest
                if not buf.endswith(b'\n'):
                    break  # incomplete last line: index it next time
                cut = len(buf) - 1
            elif cut + 1 < len(buf):
                f.seek(pos + cut + 1)
            buf = buf[:cut + 1]
            ts = TS_RE.findall(buf)
            blocks.append([pos, pos + len(buf), max(ts).decode('ascii', 'replace') if ts else ''])
            pos += len(buf)
            grew = True
    if grew:
        tmp = ip + '.%d.tmp' % os.getpid()
        with open(tmp, 'w') as f:
            json.dump({'path': path, 'ino': st.st_ino, 'blocks': blocks}, f)
        os.replace(tmp, ip)
    return blocks


def _start_offset(path, since):
    """Byte offset of the first block that can hold a line at or after `since` (0 when not indexed)."""
    try:
        st = os.stat(path)
    except OSError:
        return 0
    if st.st_size < INDEX_MIN:
        return 0
    try:
        blocks = _index(path, st)
    except OSError:
        return 0
    for start, end, mx in blocks:
        if mx >= since:
            return start
    return blocks[-1][1] if blocks else 0


def events(path, since=''):
    """Decoded transcript events in file order; with `since`, only lines whose top-level timestamp can be >= since
    (callers still apply their own `timestamp >= since` check, exactly as before). Undecodable lines are skipped."""
    key = (path, since)
    if since and key in _memo:
        return _memo[key]
    sb = since.encode() if since else b''
    out = []
    with open(path, 'rb') as f:
        if since:
            f.seek(_start_offset(path, since))
        for line in f:
            if sb:
                ts = TS_RE.findall(line)
                if not ts or max(ts) < sb:
                    continue
            try:
                out.append(json.loads(line.decode('utf-8', 'replace')))
            except ValueError:
                continue
    if since:
        _memo[key] = out
    return out


def cached(kind, path, fn):
    """fn(path), memoised on disk by (path, size, mtime_ns, code). Never fails because of the cache."""
    try:
        st = os.stat(path)
    except OSError:
        return fn(path)
    d = os.path.join(CACHE, kind)
    p = os.path.join(d, hashlib.sha1(path.encode()).hexdigest()[:20] + '.pkl')
    key = (path, st.st_size, st.st_mtime_ns, CODE)
    try:
        with open(p, 'rb') as f:
            k, v = pickle.load(f)
        if k == key:
            return v
    except Exception:
        pass
    v = fn(path)
    try:
        os.makedirs(d, exist_ok=True)
        tmp = p + '.%d.tmp' % os.getpid()
        with open(tmp, 'wb') as f:
            pickle.dump((key, v), f, protocol=pickle.HIGHEST_PROTOCOL)
        os.replace(tmp, p)
    except Exception:
        pass
    return v
