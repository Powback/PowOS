#!/usr/bin/env python3
"""tools/agents/context-audit.py: what PowOS agents did BEFORE their first edit (the context-gathering phase).

  tools/agents/context-audit.py [--days 5] [--json]          aggregate table (docs/research/agent-context-gathering.md)
  tools/agents/context-audit.py --agents [--days 5]          one line per agent: brief head, pre-edit calls/tokens, edited files
  tools/agents/context-audit.py --replay N [--days 5]        run the N most recent agents' briefs through
                                                             tools/agents/context --brief and score recall of the
                                                             files each agent actually edited (pack size in tokens)
  tools/agents/context-audit.py --replay 0 --agents FIXTURE  the same over a pinned set of agent ids (a JSON list,
                                                             test/tier1/fixtures/context/agents-1201.json = the 10
                                                             agents of 12-01), so before/after compare exactly;
                                                             --tool DIR replays another copy of context (+ where)

Transcripts: subagent sessions under ~/.claude/projects/*/<session>/subagents/agent-*.jsonl (what the coordinator's
/private/tmp/claude-501/.../tasks/*.output symlinks point at), filtered to PowOS briefs. Reuses retro.py's load()
(tool_use joined to its tool_result + per-call model/tool seconds). Token counts are result chars / 4.
"""
import argparse, collections, glob, json, os, re, statistics, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import importlib.util
_spec = importlib.util.spec_from_file_location('retro', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'retro.py'))
retro = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(retro)
import transcripts  # shared loader + on-disk per-file cache (efficiency.py, retro.py)

ROOT = os.path.expanduser('~/.claude/projects')
# ~/pw/<wt>/, ~/Projects/PowOS[/.claude/worktrees/<wt>]/, /tmp copies -> repo-relative
PREFIX = re.compile(r'^(?:~|/Users/[^/]+)/(?:pw/[^/]+|Projects/PowOS(?:/\.claude/worktrees/[^/]+)?)/')
PATHTOK = re.compile(r'(?:~|/Users/[^/\s]+)?[\w./-]*[\w-]+\.(?:md|ts|tsx|mjs|js|kt|sh|py|json|css|toml|xml|service|rs|c|h|yaml|yml)\b')
BASH_EDIT = re.compile(r"cat > |cat >> |sed -i|perl -pi|tee |python3? - <<|open\([^)]*'w'|git apply")


def rel(p):
    p = (p or '').strip().strip('"\'')
    p = PREFIX.sub('', p)
    p = re.sub(r'^(\./)+', '', p)
    return p


def expand(cmd):
    """Agents write `cd ~/pw/x && A=targets/.../omalauncher; sed -n 1,9p $A/shell/X.kt`: inline the simple
    VAR=path assignments so the paths are visible, and drop the leading cd."""
    env = dict(re.findall(r'(?:^|[;&\s])([A-Za-z_]\w*)=([^\s;&|$()`]+)', cmd))
    for k in sorted(env, key=len, reverse=True):
        cmd = re.sub(r'\$\{?' + k + r'\}?(?!\w)', lambda _m, v=env[k]: v, cmd)
    return cmd


def segments(cmd):
    for seg in re.split(r'&&|;|\|\||\n|\|', expand(cmd)):
        s = seg.strip()
        if not s or re.match(r'cd\s|[A-Za-z_]\w*=\S*$|echo\b|f=|export\s', s):
            continue
        yield s


def is_powos(brief):
    return bool(re.search(r'PowOS agent|Projects/PowOS|tools/agents/worktree\.sh', brief[:3000]))


def first_prompt(path):
    with open(path, errors='replace') as f:
        for line in f:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if e.get('type') == 'user':
                c = (e.get('message') or {}).get('content')
                return with_brief_file(c if isinstance(c, str) else retro.text_of(c))
    return ''


def with_brief_file(prompt):
    """The coordinator's short prompt 'Your full brief is in <path>.prompt - Read it first' (12-02): the brief itself
    is that file, so append it - without it is_powos() saw no PowOS brief and every such agent was skipped."""
    m = re.search(r'brief is in (\S+\.prompt)\b', prompt[:500])
    if m:
        try:
            with open(os.path.expanduser(m.group(1)), errors='replace') as f:
                return prompt + '\n\n' + f.read()
        except OSError:
            pass
    return prompt


def bash_kind(cmd):
    segs = list(segments(cmd))
    c1 = segs[0] if segs else cmd.strip()
    if re.search(r'tools/agents/where', cmd):
        return 'where'
    for name, pat in [
        ('phone probe', r'tools/phone/(adb|cdp|shot|root|user)\.sh|^adb\b'),
        ('ssh/remote', r'^ssh\b'),
        ('where', r'tools/agents/where|(^|\s)where "'),
        ('worktree new', r'worktree\.sh new'),
        ('board', r'powos (agents|comms)|bin/powos (board|agents)|/board'),
        ('queue help/verify', r'queue\.sh|tools/phone/verify'),
        ('git log/show', r'git (log|show|blame)'),
        ('git diff/status', r'git (diff|status|fetch|rev-parse|branch)'),
        ('grep/rg', r'^(grep|rg|git grep)\b|\| *grep'),
        ('cat/sed/head', r'^(cat|sed -n|head|tail|nl|awk)\b'),
        ('ls/find', r'^(ls|find|tree|wc)\b'),
    ]:
        if re.search(pat, c1, re.M):
            return name
    return 'bash other'


def call_kind(c):
    n = c['name']
    if n in ('Read', 'Grep', 'Glob', 'Skill', 'ToolSearch'):
        return n
    if n == 'Bash':
        return bash_kind(c['input'].get('command', ''))
    return n


def reads_of(c):
    """Repo-relative files this call read (Read, cat/sed/head over paths, Skill -> its SKILL.md)."""
    n, i = c['name'], c['input']
    if n == 'Read':
        return [rel(i.get('file_path'))]
    if n == 'Skill':
        return [f".claude/skills/{i.get('skill', '?')}/SKILL.md"]
    if n == 'Bash':
        out = []
        for s in segments(i.get('command', '')):
            if re.match(r'(cat|sed -n|head|tail|nl|less|awk|grep|rg|git grep|git show \S+:|git log|wc)\b', s):
                out += [rel(m) for m in PATHTOK.findall(s) if not m.startswith('*')]
            m = re.match(r'git show \S+?:(\S+)', s)
            if m:
                out.append(rel(m.group(1)))
        return [o for o in out if o]
    return []


def edits_of(c):
    n, i = c['name'], c['input']
    if n in ('Edit', 'Write', 'NotebookEdit', 'MultiEdit'):
        return [rel(i.get('file_path') or i.get('notebook_path'))]
    if n == 'Bash' and re.search(r'land\.sh|git (commit|add)\b', i.get('command', '')):
        # the paths an agent commits are what it changed (python/perl edits the regexes below miss)
        m = re.search(r'(?:land\.sh|git commit|git add)\b.*?(?:\s--\s|git add\s)([^;&|\n]+)', expand(i['command']))
        if m:
            return [rel(t) for t in m.group(1).split() if not t.startswith('-') and ('/' in t or '.' in t)]
    if n == 'Bash' and BASH_EDIT.search(i.get('command', '')):
        cmd = i.get('command', '')
        tg = [t for t in re.findall(r'(?:cat >>?|tee(?: -a)?) *(\S+\.\w+)', expand(cmd)) if '/' in t or '.' in t]
        tg += [t for t in re.findall(r"sed -i(?: '')? .*? (\S+\.(?:tsx?|kt|sh|py|md|css|json|mjs|js))\b", expand(cmd))]
        return [rel(t) for t in tg] or ['(bash edit)']
    return []


def agents(days):
    cut = time.time() - days * 86400
    out = []
    for f in glob.glob(os.path.join(ROOT, '*', '*', 'subagents', 'agent-*.jsonl')):
        if os.path.getmtime(f) < cut:
            continue
        d = transcripts.cached('context-audit', f, _one)
        if d is not None:
            out.append(d)
    out.sort(key=lambda a: a['mtime'])
    return out


def _one(f):
    """One transcript's digest, or None (not a PowOS brief / unreadable / no calls) - a pure function of the file,
    so transcripts.cached() keeps it on disk by (path, size, mtime)."""
    brief = first_prompt(f)
    if not is_powos(brief):
        return None
    try:
        calls, texts = retro.load(f)
    except Exception:
        return None
    if not calls:
        return None
    return digest(f, brief, calls, texts)


def digest(f, brief, calls, texts):
    first_edit = next((k for k, c in enumerate(calls) if edits_of(c)), None)
    pre = calls[:first_edit] if first_edit is not None else calls
    edited = []
    for c in calls:
        for e in edits_of(c):
            if e not in edited and e != '(bash edit)' and not e.startswith('/'):
                edited.append(e)
    final = ' '.join(texts[-3:]) + ' '.join(json.dumps(c['input']) for c in calls if c['name'] == 'SubagentHandback')
    pcalls = []
    for c in pre:
        res = c.get('result') or ''
        pcalls.append({'kind': call_kind(c), 'reads': reads_of(c), 'tok': len(res) // 4,
                       's': round(c.get('model_s', 0) + c.get('tool_s', 0), 1), 'empty': not res.strip() or bool(
                           re.match(r'(No matches found|No files found|\(Bash completed with no output\)|Exit code 1\s*$)', res.strip())),
                       'arg': (c['input'].get('command') or c['input'].get('pattern') or c['input'].get('file_path')
                               or c['input'].get('skill') or json.dumps(c['input']))[:200]})
    return {'path': f, 'mtime': os.path.getmtime(f), 'brief': brief, 'edited': edited, 'final': final,
            'n_calls': len(calls), 'first_edit': first_edit, 'pre': pcalls,
            'pre_tok': sum(p['tok'] for p in pcalls), 'pre_s': sum(p['s'] for p in pcalls)}


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * len(xs)))] if xs else 0


def aggregate(ags):
    edit_ags = [a for a in ags if a['first_edit'] is not None]
    kinds = collections.Counter(); kind_tok = collections.Counter(); kind_empty = collections.Counter()
    files = collections.Counter(); file_tok = collections.Counter(); file_agents = collections.defaultdict(set)
    wasted = collections.Counter(); wasted_tok = 0; total_read_tok = 0
    where_n = grep_n = 0; where_hit = where_q = 0
    empty_q = []
    for a in edit_ags:
        seen = set()
        for p in a['pre']:
            kinds[p['kind']] += 1; kind_tok[p['kind']] += p['tok']
            if p['empty'] and p['kind'] in ('Grep', 'Glob', 'grep/rg', 'where', 'ls/find'):
                kind_empty[p['kind']] += 1; empty_q.append(p['arg'][:90])
            for r in p['reads']:
                files[r] += 1; file_tok[r] += p['tok'] // max(1, len(p['reads']))
                file_agents[r].add(a['path'])
                total_read_tok += p['tok'] // max(1, len(p['reads']))
                if r not in seen:
                    seen.add(r)
                    if r not in a['edited'] and os.path.basename(r) not in a['final'] and not r.endswith('SKILL.md'):
                        wasted[r] += 1; wasted_tok += p['tok'] // max(1, len(p['reads']))
        w = [p for p in a['pre'] if p['kind'] == 'where']
        where_n += len(w); grep_n += sum(1 for p in a['pre'] if p['kind'] in ('Grep', 'grep/rg'))
        # where hit quality: did any edited file appear in a where result's text? (needs the raw result -
        # approximated by whether an edited file's basename shows in the where arg's agent's later reads)
        if w:
            where_q += 1
    return {'agents': len(ags), 'agents_with_edit': len(edit_ags),
            'pre_calls': [len(a['pre']) for a in edit_ags], 'pre_tok': [a['pre_tok'] for a in edit_ags],
            'pre_s': [a['pre_s'] for a in edit_ags], 'kinds': kinds, 'kind_tok': kind_tok, 'kind_empty': kind_empty,
            'files': files, 'file_agents': {k: len(v) for k, v in file_agents.items()}, 'file_tok': file_tok,
            'wasted': wasted, 'wasted_tok': wasted_tok, 'total_read_tok': total_read_tok, 'where_n': where_n,
            'grep_n': grep_n, 'agents_using_where': where_q, 'empty_q': empty_q}


def where_quality(ags):
    """For agents that ran `where`: fraction whose eventually-edited files appeared in a where output."""
    hit = tot = 0
    for a in ags:
        if not a['edited']:
            continue
        calls, _ = retro.load(a['path'])
        wout = ' '.join(c.get('result') or '' for c in calls if c['name'] == 'Bash'
                        and 'tools/agents/where' in c['input'].get('command', ''))
        if not wout:
            continue
        code = [e for e in a['edited'] if not e.startswith('docs/')]
        if not code:
            continue
        tot += len(code); hit += sum(1 for e in code if e in wout)
    return hit, tot


def report(ags):
    g = aggregate(ags)
    md = lambda xs: (statistics.median(xs) if xs else 0)
    print(f"agents: {g['agents']} PowOS subagents, {g['agents_with_edit']} made an edit")
    print(f"pre-edit calls  median {md(g['pre_calls'])}  p90 {pct(g['pre_calls'], .9)}")
    print(f"pre-edit tokens median {md(g['pre_tok'])}  p90 {pct(g['pre_tok'], .9)}  (result tokens)")
    print(f"pre-edit secs   median {md(g['pre_s']):.0f}  p90 {pct(g['pre_s'], .9):.0f}")
    print(f"where calls {g['where_n']} vs raw grep {g['grep_n']}; agents using where {g['agents_using_where']}")
    h, t = where_quality(ags)
    print(f"where hit quality: {h}/{t} edited code files appeared in that agent's where output")
    print('\nkind: calls / tokens / empty')
    for k, n in g['kinds'].most_common():
        print(f"  {k:20} {n:5} {g['kind_tok'][k]:8} {g['kind_empty'][k]}")
    print('\nmost-read files: reads / agents / tokens')
    for f, n in g['files'].most_common(30):
        print(f"  {f:70} {n:4} {g['file_agents'][f]:3} {g['file_tok'][f]:7}")
    print(f"\nwasted reads (read pre-edit, never edited nor cited): {sum(g['wasted'].values())} file-reads, "
          f"{g['wasted_tok']} of {g['total_read_tok']} read tokens")
    for f, n in g['wasted'].most_common(15):
        print(f"  {f:70} {n}")
    print('\nempty searches (sample):')
    for q in g['empty_q'][:15]:
        print('  ', q.replace('\n', ' '))


def start_ts(path):
    with open(path, errors='replace') as f:
        for line in f:
            try:
                ts = json.loads(line).get('timestamp')
            except ValueError:
                continue
            if ts:
                return ts


def git(*a):
    return subprocess.run(['git', *a], capture_output=True, text=True).stdout.strip()


def replay(ags, n, skip=0, tool=None):
    """Each agent's brief through `context --rev <origin/main when it started>` (no peeking at its own fix): recall
    of the files it edited that existed at that rev (new files can't be in any pack), and the pack's size."""
    tool = os.path.join(tool or os.path.dirname(os.path.abspath(__file__)), 'context')
    picks = []
    for a in reversed(ags):
        rev = git('rev-list', '-1', '--before=' + start_ts(a['path']), 'origin/main')
        if not rev:
            continue
        have = set(git('ls-tree', '-r', '--name-only', rev).split('\n'))
        tgt = [e for e in a['edited'] if e in have and not e.startswith('docs/research/')]
        if tgt:
            picks.append((a, rev, tgt))
    def one(p):
        a, rev, tgt = p
        t0 = time.time()
        r = subprocess.run([tool, '--rev', rev, '--no-cache', '-'], input=a['brief'], capture_output=True, text=True)
        pack = r.stdout
        hit = [e for e in tgt if e in pack]
        return {'agent': os.path.basename(a['path'])[6:16], 'rev': rev[:8], 'edited': tgt, 'hit': hit,
                'recall': len(hit) / len(tgt), 'tokens': len(pack) // 4, 'head': first_ask(a['brief']),
                's': time.time() - t0}
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(4) as ex:  # one pack is ~1 CPU; 4 at once keeps the Mac usable
        rows = list(ex.map(one, picks[skip:skip + n]))
    for r in rows:
        print(f"{r['agent']} @{r['rev']}  recall {len(r['hit'])}/{len(r['edited'])} = {r['recall']:.0%}  "
              f"pack {r['tokens']} tok  {r['s']:.1f} s  | {r['head'][:80]}")
        for e in r['edited']:
            print(f"    {'+' if e in r['hit'] else '-'} {e}")
    if rows:
        print(f"mean recall {statistics.mean(r['recall'] for r in rows):.0%} (file-weighted "
              f"{sum(len(r['hit']) for r in rows)}/{sum(len(r['edited']) for r in rows)}), "
              f"max pack {max(r['tokens'] for r in rows)} tok, mean {statistics.mean(r['s'] for r in rows):.1f} s/pack")
    return rows


def first_ask(brief):
    m = re.search(r'(USER ASK[^\n]*|Task[^\n]*|TASK[^\n]*)', brief)
    return (m.group(1) if m else brief.split('\n')[0])[:100]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--days', type=float, default=5)
    ap.add_argument('--agents', nargs='?', const=True, help='list agents; with --replay: a JSON fixture of agent ids')
    ap.add_argument('--tool', help='replay this directory\'s context/where (e.g. an old copy, for before/after)')
    ap.add_argument('--replay', type=int)
    ap.add_argument('--skip', type=int, default=0)
    ap.add_argument('--json', action='store_true')
    a = ap.parse_args()
    if isinstance(a.agents, str):  # pinned set: every transcript, matched by id prefix, in the fixture's order
        ids = json.load(open(a.agents))
        ids = [i['id'] if isinstance(i, dict) else i for i in ids]
        pool = {os.path.basename(x['path'])[6:]: x for x in agents(a.days if a.days != 5 else 60)}
        ags = []
        for i in ids:
            hit = [x for k, x in pool.items() if k.startswith(i)]
            if not hit:
                print(f"{i}: transcript gone", file=sys.stderr)
            ags += hit[:1]
        replay(list(reversed(ags)), len(ags), 0, a.tool); return
    ags = agents(a.days)
    if a.replay:
        replay(ags, a.replay, a.skip, a.tool); return
    if a.agents:
        for x in ags:
            print(f"{os.path.basename(x['path'])[6:16]} calls {x['n_calls']:3} pre {len(x['pre']):3} "
                  f"tok {x['pre_tok']:6} s {x['pre_s']:5.0f} edits {len(x['edited'])} | {first_ask(x['brief'])[:70]}")
        return
    if a.json:
        g = aggregate(ags); print(json.dumps({k: (dict(v) if isinstance(v, collections.Counter) else v) for k, v in g.items()}, default=str)); return
    report(ags)


if __name__ == '__main__':
    main()
