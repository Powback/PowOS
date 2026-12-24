#!/usr/bin/env python3
"""Device-free native-widget GPU identity and attribution regression."""
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('desktop_gpu', ROOT / 'lib/desktop_gpu.py')
gpu = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gpu)


class DesktopGpu(unittest.TestCase):
    def setUp(self):
        # Identical cards; driver indices and /dev minor ordinals are reversed.
        self.csv = '0, GPU-a, 00000000:03:00.0, RTX 3090, 10, 100, 24576, 40, 50, 900, 1000\n1, GPU-b, 00000000:04:00.0, RTX 3090, 20, 200, 24576, 45, 60, 950, 1050'
        self.minors = [dict(uuid='GPU-a', pci='0000:03:00.0', minor='1'),
                       dict(uuid='GPU-b', pci='0000:04:00.0', minor='0')]
        self.cards = gpu.parse_gpus(self.csv, self.minors)
        self.info = {'Id': 'abc123', 'HostConfig': {}, 'Config': {}}
        self.sample = {'gpus': self.cards, 'available': True, 'processes': []}

    def test_identical_cards_keep_distinct_identity_and_metrics(self):
        self.assertEqual([c['uuid'] for c in self.cards], ['GPU-a', 'GPU-b'])
        self.assertEqual([c['values'][1] for c in self.cards], [100, 200])
        self.assertNotEqual(gpu.identity(self.cards[0]), gpu.identity(self.cards[1]))

    def test_device_minor_is_not_driver_index(self):
        self.info['HostConfig']['Devices'] = [{'PathOnHost': '/dev/nvidia0'}]
        self.assertIn('04:00.0', gpu.access(self.info, self.cards))
        self.assertNotIn('03:00.0', gpu.access(self.info, self.cards))
        self.info['HostConfig']['Devices'] = ['nvidia.com/gpu=0']
        self.assertIn('03:00.0', gpu.access(self.info, self.cards))

    def test_uuid_cdi(self):
        self.info['HostConfig']['CDIDevices'] = ['nvidia.com/gpu=GPU-b']
        self.assertIn('04:00.0', gpu.access(self.info, self.cards))

    def test_both_permitted_only_one_observed(self):
        self.info['HostConfig']['CDIDevices'] = ['nvidia.com/gpu=all']
        self.sample['processes'] = [{'uuid': 'GPU-b', 'pid': '12', 'mib': 200, 'cgroup': '/libpod-abc123.scope'}]
        self.assertIn('all GPUs (permission only)', gpu.access(self.info, self.cards))
        live = gpu.observed(self.info, self.sample)
        self.assertIn('04:00.0', live)
        self.assertNotIn('03:00.0', live)
        self.assertIn('200 MiB', live)

    def test_cdi_devices_beside_the_image_default_env(self):
        # As podman reports voice-stt on gpu-195: one CDI card with its extra nodes, and the image's own env saying all.
        self.info['HostConfig']['Devices'] = [{'PathOnHost': p} for p in
            ('/dev/nvidia-modeset', '/dev/nvidia0', '/dev/nvidiactl', '/dev/dri/card0', '/dev/dri/renderD128')]
        self.info['Config']['Env'] = ['NVIDIA_VISIBLE_DEVICES=all']
        self.assertEqual(gpu.access(self.info, self.cards), gpu.identity(self.cards[1]))
        self.info['HostConfig']['Devices'] = []
        self.assertIn('all GPUs', gpu.access(self.info, self.cards))
        self.info['Config']['Env'] = []
        self.info['HostConfig']['Devices'] = [{'PathOnHost': '/dev/dri/card0'}]
        self.assertIn('identity unavailable', gpu.access(self.info, self.cards))

    def test_cpu_only(self):
        self.assertEqual(gpu.access(self.info, self.cards), 'none configured (CPU-only)')
        self.assertIn('no compute processes', gpu.observed(self.info, self.sample))

    def test_unknown_is_not_zero_or_cpu_only(self):
        self.assertIn('unknown', gpu.access(None, self.cards))
        self.sample['available'] = False
        self.assertEqual(gpu.observed(self.info, self.sample), 'unavailable')
        self.sample['available'] = True
        self.sample['processes'] = [{'uuid': 'GPU-a', 'pid': '4', 'mib': None, 'cgroup': None}]
        self.assertIn('unknown', gpu.observed(self.info, self.sample))

    def test_collect_uses_supported_query_fields(self):
        def driver(args):
            if any('minor_number' in arg for arg in args):
                # Real driver rejects this field, returning nonzero (run -> None).
                return None
            return self.csv if args[1].startswith('--query-gpu=') else ''
        with patch.object(gpu, 'run', side_effect=driver), patch.object(gpu, 'device_minors', return_value=self.minors):
            sample = gpu.collect()
        self.assertEqual(len(sample['gpus']), 2)
        self.assertTrue(sample['available'])
        self.assertEqual(sample['gpus'][1]['minor'], '0')

    def test_failed_inventory_is_explicit(self):
        with patch.object(gpu, 'run', return_value=None), patch.object(gpu, 'device_minors', return_value=[]):
            sample = gpu.collect()
        self.assertFalse(sample['available'])
        self.assertIn('inventory unavailable', sample['error'])

    def test_missing_minor_preserves_metrics_without_guessing(self):
        cards = gpu.parse_gpus(self.csv)
        self.assertEqual(len(cards), 2)
        self.assertIsNone(cards[0]['minor'])
        self.assertEqual(cards[1]['values'][1], 200)
        self.info['HostConfig']['Devices'] = ['/dev/nvidia0']
        self.assertIn('identity unavailable', gpu.access(self.info, cards))
        self.assertNotIn('03:00.0', gpu.access(self.info, cards))

    def test_pci_fallback_normalizes_domain_and_rejects_uuid_mismatch(self):
        cards = gpu.parse_gpus(self.csv, [dict(uuid=None, pci='0000:03:00.0', minor='1')])
        self.assertEqual(cards[0]['minor'], '1')
        cards = gpu.parse_gpus(self.csv, [dict(uuid='GPU-wrong', pci='0000:03:00.0', minor='1')])
        self.assertIsNone(cards[0]['minor'])

    def test_proc_information_parser(self):
        root = unittest.mock.Mock()
        path = unittest.mock.Mock()
        path.read_text.return_value = 'Model: RTX 3090\nGPU UUID: GPU-b\nBus Location: 0000:04:00.0\nDevice Minor: 0\n'
        root.glob.return_value = [path]
        self.assertEqual(gpu.device_minors(root), [dict(uuid='GPU-b', pci='0000:04:00.0', minor='0')])

    def test_no_nvidia_prints_nothing(self):
        # The monitor reads the first line: an empty one here hid the AMD and Adreno readings that follow it.
        with tempfile.TemporaryDirectory() as d:
            out = subprocess.run([sys.executable, str(ROOT / 'lib/desktop_gpu.py')], capture_output=True, text=True,
                                 env={'PATH': d, 'XDG_RUNTIME_DIR': d})
        self.assertEqual((out.returncode, out.stdout), (0, ''))

    def test_monitor_has_no_first_nvidia_only_query(self):
        qml = (ROOT / 'desktop/plasmoid/com.powos.monitor/contents/ui/main.qml').read_text()
        self.assertNotIn('nvidia-smi --query-gpu=', qml)
        self.assertIn('model: root.gpus', qml)
        self.assertIn('gpuHistory[gpu.uuid]', qml)


if __name__ == '__main__':
    unittest.main()
