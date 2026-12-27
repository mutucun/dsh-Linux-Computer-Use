"""Headless tests of the read-only capture worker, independent of desktop packages."""
from contextlib import nullcontext
import io
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

with patch.object(sys, 'path', [str(Path(__file__).parents[1] / 'helper'), *sys.path]):
    import screencopy as sc


def request(**overrides):
    return dict(dict(output='fixture', area='window', x=2, y=4, width=16, height=8,
                     outputWidth=80, outputHeight=60, scale=1.25, maxBytes=1024), **overrides)


class Event:
    def __iadd__(self, callback):
        self.emit = callback
        return self


class ScreencopyTests(unittest.TestCase):
    def test_rejects_invalid_regions_and_noninteger_extents(self):
        sc.validate(request())
        for change in [dict(x=-1), dict(output=''), dict(width=79), dict(area='output'),
                       dict(height=True), dict(scale=float('nan')), dict(maxBytes=0), dict(area='other')]:
            with self.subTest(fields=change), self.assertRaises(ValueError):
                sc.validate(request(**change))

    def test_validates_format_stride_and_memory_before_allocation(self):
        sc.check_buffer(request(), 1, 20, 10, 96)
        for args in [(1, 20, 10, 79), (1, 20, 10, 0), (1, 20, 10, 2**30)]:
            with self.assertRaises(sc.Limit):
                sc.check_buffer(request(), *args)
        for args in [(999, 20, 10, 80), (1, 80, 60, 320)]:
            with self.assertRaises(sc.Unsupported):
                sc.check_buffer(request(), *args)

    def test_accepts_only_supported_output_transforms(self):
        for transform in ('Normal', 'Flipped180'):
            sc.validate(request(transform=transform))
        for transform in ('90', 'Flipped', 'unknown', None, True):
            with self.subTest(transform=transform), self.assertRaises(sc.Unsupported):
                sc.validate(request(transform=transform))

    def test_output_and_protocol_y_flips_compose_before_scaling(self):
        # A 20x10 SHM region becomes 16x8 logical units. Check the transform
        # sent to the encoder without requiring a running Wayland display.
        for transform, flag, scale_y, offset_y in [('Normal', 0, 0.8, 0), ('Normal', 1, -0.8, 8),
                                                   ('Flipped180', 0, -0.8, 8), ('Flipped180', 1, 0.8, 0)]:
            cairo = Mock()
            with self.subTest(transform=transform, flag=flag), patch.dict(sys.modules, {'cairo': cairo}):
                sc.encode(request(transform=transform), bytearray(800), 1, 20, 10, 80, flag)
                context = cairo.Context.return_value
                context.scale.assert_called_once_with(0.8, scale_y)
                if offset_y:
                    context.translate.assert_called_once_with(0, offset_y)
                else:
                    context.translate.assert_not_called()

    def test_buffer_lifetime_and_failed_frame(self):
        for failed in (False, True):
            events = SimpleNamespace(**{k: Event() for k in ('buffer', 'flags', 'ready', 'failed')})
            frame, manager, shm = Mock(events=events), Mock(), Mock()
            manager.capture_output_region.return_value = frame
            source = sc.Source.__new__(sc.Source)
            source.outputs = {'fixture': object()}
            source.manager, source.shm, source.globals = manager, shm, {}

            def wait(done):
                if not frame.copy.called:
                    events.buffer.emit(format=1, width=20, height=10, stride=80)
                elif failed:
                    events.failed.emit()
                else:
                    events.flags.emit(flags=1)
                    events.ready.emit(tv_sec_hi=0, tv_sec_lo=0, tv_nsec=0)
                self.assertTrue(done())

            source.registry = SimpleNamespace(sync=Mock(), wait=wait, advertised={})
            with patch.object(sc, 'encode', return_value=b'fixture') as encode:
                if failed:
                    with self.assertRaises(sc.Unsupported):
                        source.capture(request())
                    encode.assert_not_called()
                else:
                    self.assertEqual(source.capture(request()), b'fixture')
                    self.assertTrue(encode.call_args.args[1].closed)
                    self.assertEqual(encode.call_args.args[-1], 1)
            manager.capture_output_region.assert_called_once_with(0, source.outputs['fixture'], 2, 4, 16, 8)
            pool = shm.create_pool.return_value
            frame.copy.assert_called_once_with(pool.create_buffer.return_value)
            for item in [frame, pool, pool.create_buffer.return_value]:
                item.destroy.assert_called_once()
            with self.assertRaises(OSError):
                os.fstat(shm.create_pool.call_args.args[0])

    def test_one_connection_rechecks_owner_and_frames_binary_replies(self):
        output = io.BytesIO()
        line = json.dumps(request()).encode() + b'\n'
        with patch.dict(sys.modules, {'cairo': Mock()}), \
                patch.object(sc.desktop, 'same_compositor', side_effect=[1, 1, 2]), \
                patch.object(sc.foreign, 'wayland_connection', return_value=nullcontext((None, None))) as connect, \
                patch.object(sc, 'Source') as source:
            source.return_value.peer = 1
            source.return_value.capture.return_value = b'a\nb'
            sc.serve(io.BytesIO(line*3), output)
            connect.assert_called_once()
            self.assertEqual(source.return_value.capture.call_count, 2)
        output.seek(0)
        for _ in range(2):
            self.assertEqual(json.loads(output.readline()), {'bytes': 3})
            self.assertEqual(output.read(3), b'a\nb')
        self.assertEqual(json.loads(output.readline()), {'error': 'identity'})

    def test_invalid_input_never_connects_to_the_display(self):
        for data, reason in [(b'x'*8193, 'limit'), (b'{}\n', 'identity'), (b'!\n', 'identity')]:
            out = io.BytesIO()
            with patch.object(sc.desktop, 'same_compositor') as check:
                sc.serve(io.BytesIO(data), out)
                check.assert_not_called()
            self.assertEqual(json.loads(out.getvalue()), {'error': reason})
