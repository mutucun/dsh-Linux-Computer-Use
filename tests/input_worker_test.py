"""Exercise the private input protocol with in-memory streams and no desktop."""
from contextlib import nullcontext
import io
import json
from pathlib import Path
import struct
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

with patch.object(sys, 'path', [str(Path(__file__).parents[1] / 'helper'), *sys.path]):
    import input_worker as worker


def exchange(*requests):
    reader = io.BytesIO(b''.join(json.dumps(dict(req, id=i)).encode() + b'\n'
                                for i, req in enumerate(requests, 1)))
    writer = io.BytesIO()
    worker.serve(reader, writer)
    return [json.loads(line) for line in writer.getvalue().splitlines()]


def pointer(**changes):
    return dict(dict(operation='pointer', kind='click', output='fixture', width=100, height=80,
                     x=25, y=40, transform='Flipped180'), **changes)


class NameEvent:
    def __iadd__(self, listener):
        self.listener = listener
        return self


class InputWorkerTests(unittest.TestCase):
    def setUp(self):
        self.owner = (17, 23, 23)
        self.check = self.enterContext(patch.object(worker.desktop, 'same_compositor', return_value=self.owner))
        self.connection = Mock()
        self.connection._socket._socket.getsockopt.return_value = struct.pack('3i', *self.owner)
        self.connect = self.enterContext(patch.object(worker.foreign, 'wayland_connection',
                                                     return_value=nullcontext((self.connection, None))))
        self.output = SimpleNamespace(events=SimpleNamespace(name=NameEvent()))
        self.manager, self.seat = Mock(), object()
        objects = {'wl_output': self.output, 'wl_seat': self.seat, 'zwlr_virtual_pointer_manager_v1': self.manager}
        self.registry = SimpleNamespace(advertised={1: ('wl_output', 4), 2: ('wl_seat', 1),
                                                    3: ('zwlr_virtual_pointer_manager_v1', 2)},
                                        bind=lambda name, version: [objects[name]], sync=self.notify)
        self.discover = self.enterContext(patch.object(worker.foreign, 'protocol_registry', return_value=self.registry))

    def notify(self):
        if not hasattr(self.output, 'named'):
            self.output.named = True
            self.output.events.name.listener(name='fixture')

    def test_checks_pin_the_first_owner_without_opening_a_pointer_session(self):
        self.check.side_effect = [self.owner, self.owner, (18, 23, 23)]
        self.assertEqual(exchange(*[{'operation': 'check'}] * 4), [
            {'ready': 1}, {'id': 1, 'matched': True}, {'id': 2, 'matched': True}, {'error': 'identity'}])
        self.assertEqual(self.check.call_count, 3)
        self.connect.assert_not_called()

    def test_keyboard_dispatch_requires_the_immediately_preceding_preparation_and_owner(self):
        prepare = dict(operation='prepare_keyboard', kind='key', key='Return', modifiers=[], settleMs=150)
        send = dict(operation='keyboard', preparedId=1)
        for scenario in ('ready', 'owner', 'stale', 'skipped', 'failed'):
            with self.subTest(scenario=scenario), patch.object(worker, 'prepare_keyboard') as init:
                self.check.side_effect = None
                dispatch = Mock()
                init.return_value = dispatch
                if scenario == 'owner':
                    self.check.side_effect = [self.owner, (1, 2, 3)]
                if scenario == 'failed':
                    dispatch.side_effect = RuntimeError('uncertain')
                if scenario == 'skipped':
                    init.return_value = None
                replies = exchange(prepare, dict(send, preparedId=10) if scenario == 'stale' else send, send)
                self.assertEqual(replies[1], {'id': 1, 'prepared': scenario != 'skipped'})
                if scenario == 'ready':
                    self.assertEqual(replies[2], {'id': 2, 'dispatched': True})
                self.assertEqual(replies[-1], {'error': 'identity' if scenario == 'owner' else 'failed'})
                self.assertEqual(dispatch.call_count, int(scenario in ('ready', 'failed')))

    def test_probe_advertises_the_worker_without_requiring_input_permissions(self):
        with patch.object(worker.desktop, 'wayland_session', return_value=({}, {}, None)):
            self.assertEqual(worker.desktop.main({'operation': 'probe', 'accessibility': False}),
                             dict(protocols={}, outputs=[], accessibility=False, inputWorker=True))
        self.check.assert_called_once()
        self.connect.assert_not_called()

    def test_click_hold_releases_the_button_even_if_interrupted(self):
        for interrupted in (False, True):
            # Each exchange binds a new output listener and needs its own name event.
            if hasattr(self.output, 'named'):
                del self.output.named
            device = Mock()
            self.manager.create_virtual_pointer_with_output.return_value = device
            with self.subTest(interrupted=interrupted), patch.object(worker.desktop.time, 'sleep') as wait:
                if interrupted:
                    wait.side_effect = InterruptedError('cancelled')
                result = exchange(pointer(holdMs=450))[-1]
                self.assertEqual(result, {'error': 'failed'} if interrupted else {'id': 1, 'dispatched': True})
                wait.assert_called_once_with(0.45)
                self.assertEqual([call.args[1:] for call in device.button.call_args_list], [(272, 1), (272, 0)])
                device.destroy.assert_called_once()

    def test_reuses_the_registry_but_releases_each_output_bound_device(self):
        click, scroll = Mock(), Mock()
        create = self.manager.create_virtual_pointer_with_output
        create.side_effect = [click, scroll]
        with patch.object(worker.desktop, 'wayland_session', side_effect=AssertionError('unexpected new display')):
            self.assertEqual(exchange(pointer(), {'operation': 'check'},
                                      pointer(kind='scroll', axis='horizontal', amount=-5)), [
                {'ready': 1}, {'id': 1, 'dispatched': True}, {'id': 2, 'matched': True}, {'id': 3, 'dispatched': True}])
        self.assertEqual(self.check.call_count, 3)
        self.connect.assert_called_once()
        self.discover.assert_called_once()
        self.assertEqual([call.args for call in create.call_args_list], [(self.seat, self.output)] * 2)
        self.assertEqual(click.motion_absolute.call_args.args[1:], (250000, 500000, 1000000, 1000000))
        self.assertEqual([call.args[1:] for call in click.button.call_args_list], [(272, 1), (272, 0)])
        click.destroy.assert_called_once()
        self.assertEqual(scroll.axis.call_args.args[1:], (1, -5))
        scroll.destroy.assert_called_once()
