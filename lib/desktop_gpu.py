#!/usr/bin/env python3
"""Shared, bounded NVIDIA sample for native desktop widgets (not resource policy)."""
import csv
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


def run(args):
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, timeout=4)
    except (OSError, subprocess.SubprocessError):
        return None


def number(value):
    try:
        return float(value)
    except (ValueError, TypeError):
        return None


def pci_key(value):
    # NVML uses eight domain digits; procfs usually uses four.
    parts = value.strip().lower().split(':')
    try:
        return (int(parts[0], 16), int(parts[1], 16), parts[2]) if len(parts) == 3 else None
    except ValueError:
        return None


def device_minors(root=Path('/proc/driver/nvidia/gpus')):
    """Read driver identity, never infer /dev minor from enumeration order."""
    result = []
    for path in root.glob('*/information'):
        try:
            fields = dict(line.split(':', 1) for line in path.read_text().splitlines() if ':' in line)
        except OSError:
            continue
        fields = {k.strip(): v.strip() for k, v in fields.items()}
        minor = fields.get('Device Minor', '')
        if minor.isdigit():
            result.append(dict(uuid=fields.get('GPU UUID'), pci=fields.get('Bus Location', path.parent.name), minor=minor))
    return result


def parse_gpus(text, minors=()):
    result = []
    for row in csv.reader((text or '').splitlines(), skipinitialspace=True):
        if len(row) != 11:
            continue
        index, uuid, pci, name = row[:4]
        # UUID is authoritative. PCI fallback is allowed only if procfs omits UUID.
        matches = [m for m in minors if m.get('uuid') == uuid or
                   (not m.get('uuid') and pci_key(pci) is not None and pci_key(m['pci']) == pci_key(pci))]
        minor = matches[0]['minor'] if len(matches) == 1 else None
        result.append(dict(index=index, uuid=uuid, pci=pci, minor=minor, name=name,
                           values=[number(v) for v in row[4:]]))
    return sorted(result, key=lambda g: (g['pci'], g['uuid']))


def collect():
    text = run(['nvidia-smi', '--query-gpu=index,uuid,pci.bus_id,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,clocks.gr,clocks.mem', '--format=csv,noheader,nounits'])
    apps = run(['nvidia-smi', '--query-compute-apps=gpu_uuid,pid,used_gpu_memory', '--format=csv,noheader,nounits']) if text is not None else None
    processes = []
    for row in csv.reader((apps or '').splitlines(), skipinitialspace=True):
        if len(row) != 3 or not row[1].isdigit():
            continue
        try:
            cgroup = Path('/proc', row[1], 'cgroup').read_text()
        except OSError:
            cgroup = None
        processes.append(dict(uuid=row[0], pid=row[1], mib=number(row[2]), cgroup=cgroup))
    gpus = parse_gpus(text, device_minors())
    error = None if gpus else 'NVIDIA inventory unavailable: driver query failed or returned no valid GPU rows'
    return dict(gpus=gpus, processes=processes, available=apps is not None and bool(gpus),
                error=error, time=time.time())


def snapshot():
    # Both widgets share one driver query per 3 seconds, serialized across callers.
    directory = Path(os.environ.get('XDG_RUNTIME_DIR', '/tmp')) / ('powos-desktop-gpu-' + str(os.getuid()))
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or directory.stat().st_uid != os.getuid():
        return collect()
    with (directory / 'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        cache = directory / 'sample.json'
        try:
            data = json.loads(cache.read_text())
            if 0 <= time.time() - data['time'] < 3:
                return data
        except (OSError, ValueError, KeyError):
            pass
        data = collect()
        cache.write_text(json.dumps(data))
        return data


def identity(g):
    return 'GPU ' + g['index'] + ' (' + g['pci'].split(':', 1)[-1] + ')'


def access(info, gpus):
    if info is None:
        return 'unknown (inspect unavailable)'
    host = info.get('HostConfig') or {}
    selectors = []
    # CDI ordinals are driver indices, /dev/nvidiaN is the MINOR, never the index.
    for dev in host.get('Devices') or []:
        selectors.append(dev if isinstance(dev, str) else dev.get('PathOnHost', ''))
    for dev in host.get('CDIDevices') or []:
        selectors.append(dev if isinstance(dev, str) else dev.get('Name', ''))
    for req in host.get('DeviceRequests') or []:
        selectors.extend(req.get('DeviceIDs') or (['all'] if req.get('Count') == -1 else ['unknown']))
    for arg in (info.get('Config') or {}).get('CreateCommand') or []:
        if 'nvidia.com/gpu=' in arg:
            selectors.append(arg.split('nvidia.com/gpu=', 1)[1])
    # NVIDIA images set NVIDIA_VISIBLE_DEVICES=all themselves: it says something only when no device was named.
    for env in ((info.get('Config') or {}).get('Env') or []) if not any('nvidia' in s for s in selectors) else []:
        if env.startswith('NVIDIA_VISIBLE_DEVICES='):
            selectors.extend(env.split('=', 1)[1].split(','))
    resolved = []
    for raw in selectors:
        selector = raw.split('nvidia.com/gpu=')[-1]
        if selector in ('', 'none', 'void') or selector in ('/dev/nvidiactl', '/dev/nvidia-uvm', '/dev/nvidia-uvm-tools', '/dev/nvidia-modeset'):
            continue
        if selector == 'all':
            resolved.append('all GPUs (permission only)')
            continue
        minor = re.fullmatch(r'/dev/nvidia(\d+)', selector)
        matches = [g for g in gpus if (g['minor'] == minor[1] if minor else selector in (g['uuid'], g['index']))]
        if matches:
            resolved.extend(identity(g) for g in matches)
        elif 'nvidia' in raw or selector.startswith(('GPU-', 'MIG-', '/dev/dri', '/dev/kfd')) or selector.isdigit() or selector == 'unknown':
            resolved.append(raw + ' (identity unavailable)')
    # The card's own /dev/dri nodes come with its CDI device: news only when no GPU was recognised.
    known = [r for r in resolved if not r.startswith('/dev/dri/')]
    resolved = known or resolved
    if host.get('Privileged'):
        resolved.append('privileged: potentially all GPUs')
    return ', '.join(dict.fromkeys(resolved)) or 'none configured (CPU-only)'


def observed(info, sample):
    if info is None or not sample['available']:
        return 'unavailable'
    cid = info.get('Id') or info.get('ID')
    if not cid:
        return 'unknown (container identity unavailable)'
    matches = [p for p in sample['processes'] if p['cgroup'] and cid in p['cgroup']]
    parts = []
    for uuid in sorted({p['uuid'] for p in matches}):
        group = [p for p in matches if p['uuid'] == uuid]
        gpu = next((g for g in sample['gpus'] if g['uuid'] == uuid), None)
        memory = 'VRAM unavailable' if any(p['mib'] is None for p in group) else str(round(sum(p['mib'] for p in group))) + ' MiB'
        parts.append((identity(gpu) if gpu else uuid) + ': ' + str(len(group)) + ' compute process(es), ' + memory)
    if parts:
        return '; '.join(parts)
    if any(p['cgroup'] is None for p in sample['processes']):
        return 'unknown (process attribution unavailable)'
    return 'no compute processes observed (graphics not sampled)'


def enrich(rows, sample):
    for scope in ('user', 'system'):
        members = [r for r in rows if r.get('scope', 'user') == scope]
        if not members:
            continue
        text = run((['sudo', '-n'] if scope == 'system' else []) + ['podman', 'inspect', '--type', 'container'] + [r['name'] for r in members])
        try:
            infos = json.loads(text or '[]')
        except ValueError:
            infos = []
        by_name = {i.get('Name', '').lstrip('/'): i for i in infos}
        for row in members:
            info = by_name.get(row['name'])
            row['gpu_access'] = access(info, sample['gpus'])
            row['gpu_observed'] = observed(info, sample) if row.get('running') else 'not running'
    return rows


if __name__ == '__main__':
    if sys.argv[1:] == ['containers']:
        print(json.dumps(enrich(json.load(sys.stdin), snapshot())))
    else:
        sample = snapshot()
        if sample.get('error'):
            print(sample['error'], file=sys.stderr)
        # Nothing at all without an NVIDIA GPU: the monitor takes the first line, which must then be the AMD/Adreno one.
        if sample['gpus']:
            print(json.dumps(sample['gpus']))
