"""Headless tests of the read-only capture worker, independent of desktop packages."""
from contextlib import nullcontext
import io
import json
import os
from pathlib import Path
import struct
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


class Display:
    """Deliver a fresh synthetic layout, copy and completion for each frame."""

    def __init__(self):
        self.layout = (1, 20, 10, 80)
        self.invert = 0
        self.release = False
        self.frames = []
        self.pools = []
        output = SimpleNamespace(events=SimpleNamespace(name=Event()))
        manager = Mock()
        manager.capture_output_region.side_effect = manager.capture_output.side_effect = self.start
        shm = Mock()
        shm.create_pool.side_effect = self.pool
        objects = {'wl_output': output, 'wl_shm': shm, 'zwlr_screencopy_manager_v1': manager}
        self.registry = SimpleNamespace(bind=lambda kind, version: [objects[kind]], advertised={}, wait=self.wait,
                                        sync=lambda: (output.events.name.emit('fixture'), output.events.name.emit('other')))
        connection = Mock()
        connection._socket._socket.getsockopt.return_value = struct.pack('3i', 1, 2, 3)
        with patch.object(sc.foreign, 'protocol_registry', return_value=self.registry):
            self.source = sc.Source(connection, None)

    def start(self, *args):
        events = SimpleNamespace(**{k: Event() for k in ('buffer', 'flags', 'ready', 'failed')})
        self.frames.append(Mock(events=events))
        return self.frames[-1]

    def pool(self, fd, size):
        pool = Mock(fd=fd)
        pool.create_buffer.return_value.events = SimpleNamespace(release=Event())
        self.pools.append(pool)
        return pool

    def wait(self, done, timeout=None):
        frame = self.frames[-1]
        if not (frame.copy.called or frame.copy_with_damage.called):
            frame.events.buffer.emit(*self.layout)
        else:
            if getattr(self, 'damage_timeout', False):
                raise TimeoutError('no damage ready')
            if self.release:
                frame.copy.call_args.args[0].events.release.emit()
            frame.events.flags.emit(self.invert)
            frame.events.ready.emit()
        assert done()


class ScreencopyTests(unittest.TestCase):
    def test_rejects_invalid_regions_and_noninteger_extents(self):
        sc.validate(request())
        for change in [dict(x=-1), dict(output=''), dict(width=79), dict(area='output'),
                       dict(height=True), dict(scale=float('nan')), dict(maxBytes=0), dict(area='other')]:
            with self.subTest(fields=change), self.assertRaises(ValueError):
                sc.validate(request(**change))

    def test_live_options_require_explicit_opt_in_and_a_strict_digest(self):
        digest = 'a3' * 32
        sc.validate(request(live=True, previous=digest, damage=True))
        sc.validate(request(live=True, damage=True))  # No baseline, use a regular copy.
        invalid = [dict(live=1), dict(live=False), dict(previous=digest), dict(damage=True),
                   dict(live=True, damage=1), dict(live=True, damage='true')]
        for previous in (None, 42, [], '', digest[:-1], digest + '\n', digest.upper(), 'z' * 64):
            invalid.append(dict(live=True, previous=previous))
        for options in invalid:
            with self.subTest(options=options), self.assertRaises(ValueError):
                sc.validate(request(**options))

    def test_unchanged_live_frame_still_copies_but_skips_encoding(self):
        display = Display()
        with patch.object(sc, 'encode', return_value=b'fixture') as encode:
            header, data = display.source.capture(request(live=True))
            self.assertEqual(data, b'fixture')
            digest = header['rawDigest']
            self.assertRegex(digest, r'^[0-9a-f]{64}$')
            self.assertGreaterEqual(header['captureMs'], 0)
            self.assertGreaterEqual(header['encodeMs'], 0)
            same, data = display.source.capture(request(live=True, previous=digest))
            self.assertIs(same['unchanged'], True)
            self.assertEqual((same['rawDigest'], same['encodeMs'], data), (digest, 0, b''))
            encode.assert_called_once()
            self.assertEqual(len(display.frames), 2)
            for frame in display.frames:
                frame.copy.assert_called_once()
                frame.destroy.assert_called_once()
            # Without an explicit previous digest, a fresh PNG is required.
            self.assertEqual(display.source.capture(request(live=True))[1], b'fixture')
            self.assertEqual(encode.call_count, 2)

    def test_foreground_compare_requires_a_fresh_copy_and_no_damage_or_guard(self):
        display = Display()
        display.source.version = 3
        with patch.object(sc, 'encode', return_value=b'fixture') as encode:
            digest = display.source.capture(request(live=True))[0]['rawDigest']
            options = request(live=True, compare=digest)
            sc.validate(options)
            header, data = display.source.capture(options)
            self.assertEqual((header.get('unchanged'), data), (True, b''))
            display.frames[-1].copy.assert_called_once()
            display.frames[-1].copy_with_damage.assert_not_called()
            encode.assert_called_once()
            display.invert = 1
            self.assertEqual(display.source.capture(options)[1], b'fixture')
            for change in [dict(live=False), dict(damage=True), dict(guard=True), dict(previous=digest),
                           dict(compare=None), dict(compare='a'*63), dict(compare='A'*64)]:
                with self.subTest(fields=change), self.assertRaises(ValueError):
                    sc.validate(dict(options, **change))

    def test_live_digest_binds_geometry_format_and_direction(self):
        display = Display()
        with patch.object(sc, 'encode', return_value=b'fixture'):
            capture = display.source.capture
            header, _ = capture(request(live=True))
            baseline = request(live=True, previous=header['rawDigest'])
            self.assertTrue(capture(dict(baseline, transform='Normal'))[0]['unchanged'])
            for change in [dict(output='other'), dict(x=1), dict(y=5), dict(width=15), dict(height=9),
                           dict(outputWidth=81), dict(outputHeight=61), dict(scale=1.2), dict(transform='Flipped180')]:
                with self.subTest(change=change):
                    self.assertEqual(capture(dict(baseline, **change))[1], b'fixture')
            for layout, flag in [((1, 20, 10, 80), 1), ((0, 20, 10, 80), 0), ((1, 19, 10, 80), 0)]:
                display.layout, display.invert = layout, flag
                with self.subTest(layout=layout, flag=flag):
                    self.assertEqual(capture(baseline)[1], b'fixture')

    def test_change_tracking_is_opt_in_and_bound_to_the_requested_digest(self):
        display = Display()
        display.release = True
        try:
            with patch.object(sc, 'encode', return_value=b'fixture'):
                first, _ = display.source.capture(request(live=True, trackChanges=True))
                self.assertNotIn('changeMask', first)
                display.source.cache['pixels'][0] = 1
                second, _ = display.source.capture(request(live=True, compare=first['rawDigest'], trackChanges=True))
                self.assertEqual(second.get('changeMask'), 1)
                display.source.cache['pixels'][0] = 2
                other, _ = display.source.capture(request(live=True, compare='0'*64, trackChanges=True))
                self.assertNotIn('changeMask', other)
                display.invert = 1
                reverse, _ = display.source.capture(request(live=True, compare=other['rawDigest'], trackChanges=True))
                self.assertNotIn('changeMask', reverse)
                display.source.cache['pixels'][0] = 3
                flipped, _ = display.source.capture(request(live=True, compare=reverse['rawDigest'], trackChanges=True))
                self.assertEqual(flipped.get('changeMask'), 1 << 12)
                for options in [dict(trackChanges=True), dict(live=True, trackChanges=1), dict(live=True, trackChanges=True, guard=True)]:
                    with self.subTest(options=options), self.assertRaises(ValueError):
                        sc.validate(request(**options))
        finally:
            display.source.close()

    def test_live_and_old_replies_can_share_a_channel(self):
        display = Display()
        output = io.BytesIO()
        with patch.dict(sys.modules, {'cairo': Mock()}), patch.object(sc, 'encode', return_value=b'a\nb'), \
                patch.object(sc.desktop, 'same_compositor', return_value=display.source.peer), \
                patch.object(sc.foreign, 'wayland_connection', return_value=nullcontext((None, None))), \
                patch.object(sc, 'Source', return_value=display.source):
            header, _ = display.source.capture(request(live=True))
            rows = [request(live=True), request(live=True, previous=header['rawDigest']), request()]
            sc.serve(io.BytesIO(b''.join(json.dumps(row).encode() + b'\n' for row in rows)), output)
        output.seek(0)
        line = output.readline()
        self.assertLessEqual(len(line), 256)
        self.assertEqual(set(json.loads(line)), {'bytes', 'rawDigest', 'captureMs', 'encodeMs'})
        self.assertEqual(output.read(3), b'a\nb')
        line = output.readline()
        self.assertLessEqual(len(line), 256)
        self.assertEqual(set(json.loads(line)), {'unchanged', 'rawDigest', 'captureMs', 'encodeMs'})
        self.assertEqual(json.loads(output.readline()), {'bytes': 3})
        self.assertEqual(output.read(), b'a\nb')

    def test_only_one_released_matching_buffer_is_kept_until_close(self):
        display = Display()
        display.release = True
        with patch.object(sc, 'encode', return_value=b'fixture') as encode:
            capture = display.source.capture
            capture(request(live=True))
            first = encode.call_args.args[1]
            header, _ = capture(request(live=True))
            self.assertIs(header['bufferReused'], True)
            self.assertIs(encode.call_args.args[1], first)
            self.assertFalse(first.closed)
            self.assertEqual(len(display.pools), 1)
            display.layout = (1, 20, 10, 96)
            header, _ = capture(request(live=True))
            self.assertNotIn('bufferReused', header)
            self.assertTrue(first.closed)
            self.assertEqual(len(display.pools), 2)
            display.source.close()
            display.source.close()
            self.assertTrue(encode.call_args.args[1].closed)
        for pool in display.pools:
            pool.destroy.assert_called_once()
            pool.create_buffer.return_value.destroy.assert_called_once()
            with self.assertRaises(OSError):
                os.fstat(pool.fd)

    def test_late_release_reuses_the_buffer_only_after_sync(self):
        for lag in (1, 2):
            display = Display()
            sync = display.registry.sync

            def flush():
                sync()
                if len(display.frames) >= lag:
                    buffer = display.frames[-lag].copy.call_args.args[0]
                    buffer.destroy.assert_not_called()
                    buffer.events.release.emit()

            display.registry.sync = flush
            try:
                replies = [display.source.capture(request(live=True, guard=True))[0] for _ in range(20)]
                self.assertEqual(len(display.pools), lag)
                self.assertEqual(sum(bool(r.get('bufferReused')) for r in replies), 20 - lag)
            finally:
                display.source.close()
            for pool in display.pools:
                pool.destroy.assert_called_once()
                pool.create_buffer.return_value.destroy.assert_called_once()
                with self.assertRaises(OSError):
                    os.fstat(pool.fd)

    def test_never_reuses_a_busy_buffer_and_bounds_all_retained_mappings(self):
        for budget, retained in [(1600, 2), (1000, 1)]:
            display = Display()
            try:
                with patch.object(sc, 'BUFFER_BUDGET', budget):
                    for _ in range(8):
                        header, _ = display.source.capture(request(live=True, guard=True))
                        self.assertFalse(header['bufferReused'])
                        pending = [pool for pool in display.pools if not pool.destroy.called]
                        self.assertLessEqual(len(pending), retained)
                        self.assertLessEqual(sum(os.fstat(pool.fd).st_size for pool in pending), budget)
                    self.assertEqual(len(pending), retained)
            finally:
                display.source.close()
            for pool in display.pools:
                pool.destroy.assert_called_once()

    def test_damage_timeout_returns_idle_without_encoding(self):
        display = Display()
        display.damage_timeout = True
        display.source.version = 3
        with patch.object(sc, 'encode', return_value=b'fixture') as encode:
            header, data = display.source.capture(request(live=True, previous='a' * 64, damage=True))
            self.assertEqual(header['idle'], True)
            self.assertEqual(data, b'')
            encode.assert_not_called()
        self.assertTrue(display.frames[0].copy_with_damage.called)

    def test_guard_requires_an_exclusive_live_request(self):
        sc.validate(request(live=True, guard=True))
        for fields in [dict(guard=True), dict(guard=1, live=True), dict(guard=False, live=True),
                       dict(guard=True, live=True, previous='a'*64), dict(guard=True, live=True, damage=True)]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                sc.validate(request(**fields))

    def test_guard_waits_for_ready_and_releases_without_encoding_or_hashing(self):
        display = Display()
        display.release = True
        with patch.object(sc, 'encode', return_value=b'fixture') as encode, patch.object(sc.hashlib, 'sha256') as digest:
            try:
                for reused in [False, True]:
                    header, data = display.source.capture(request(live=True, guard=True))
                    self.assertEqual((header.get('guard'), header.get('width'), header.get('height')), (True, 16, 8))
                    self.assertEqual((header['encodeMs'], data), (0, b''))
                    self.assertEqual(header.get('bufferReused', False), reused)
                    self.assertNotIn('rawDigest', header)
                    display.frames[-1].copy.assert_called_once()
                    display.frames[-1].destroy.assert_called_once()
                display.invert = 2
                with self.assertRaises(sc.Unsupported):
                    display.source.capture(request(live=True, guard=True))
                encode.assert_not_called()
                digest.assert_not_called()
            finally:
                display.source.close()

    def test_changed_layout_disables_damage_and_idle_discards_in_flight_buffers(self):
        display = Display()
        display.source.version = 3
        with patch.object(sc, 'encode', return_value=b'fixture'):
            header, _ = display.source.capture(request(live=True))
            display.layout = (1, 20, 10, 96)
            changed, _ = display.source.capture(request(live=True, previous=header['rawDigest'], damage=True))
            display.frames[-1].copy.assert_called_once()
            display.frames[-1].copy_with_damage.assert_not_called()
            display.damage_timeout = True
            idle, _ = display.source.capture(request(live=True, previous=changed['rawDigest'], damage=True))
            self.assertTrue(idle['idle'])
            self.assertIsNone(display.source.cache)
            display.frames[-1].destroy.assert_called_once()
            display.pools[-1].create_buffer.return_value.destroy.assert_called_once()

    def test_hotplug_during_damage_wait_is_not_reported_as_idle(self):
        display = Display()
        display.source.version = 3
        original = display.registry.wait

        def wait(done, timeout=None):
            if timeout is not None:
                display.registry.advertised[1] = ('wl_output', 4)
                raise TimeoutError
            return original(done)

        with patch.object(sc, 'encode', return_value=b'fixture'):
            header, _ = display.source.capture(request(live=True))
            display.registry.wait = wait
            with self.assertRaises(sc.Identity):
                display.source.capture(request(live=True, previous=header['rawDigest'], damage=True))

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
