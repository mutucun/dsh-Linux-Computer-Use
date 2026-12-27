"""Check the shared verdict without starting a display or a GTK application."""
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from fixtures.acceptance import Session, accepted


class AcceptanceTests(unittest.TestCase):
    def test_requires_all_three_inputs(self):
        for provider in ('sway', 'generic', 'hyprland', 'x11', 'niri'):
            with self.subTest(provider=provider):
                outcome = {'ok': True, 'provider': provider}
                final = {'text': '你好 sway', 'count': 3}
                self.assertTrue(accepted(provider, outcome, final))
                self.assertFalse(accepted(provider, outcome, dict(final, count=2)))
                self.assertFalse(accepted(provider, outcome, dict(final, count=4)))
                self.assertFalse(accepted(provider, outcome, dict(final, text='')))
                self.assertFalse(accepted(provider, dict(outcome, ok=False), final))
                self.assertFalse(accepted(provider, dict(outcome, provider='other'), final))

    def test_nested_niri_selects_only_private_sockets(self):
        with tempfile.TemporaryDirectory() as path, socket.socket(socket.AF_UNIX) as ipc, socket.socket(socket.AF_UNIX) as display:
            root = Path(path)
            session = Session.__new__(Session)
            session.root = session.runtime = root
            session.procs = []
            session.sway = Mock(return_value=dict(WAYLAND_DISPLAY='wayland-outer', SWAYSOCK='outer', XDG_RUNTIME_DIR=path))

            def launch(argv, env, log):
                self.assertEqual(argv[0], 'niri')
                self.assertEqual(env['WAYLAND_DISPLAY'], str(root / 'wayland-outer'))
                self.assertNotIn('SWAYSOCK', env)
                ipc.bind(str(root / 'n/niri.test.sock'))
                display.bind(str(root / 'n/wayland-7'))

            session.start = launch
            self.assertEqual(session.niri(), dict(WAYLAND_DISPLAY='wayland-7', XDG_RUNTIME_DIR=str(root / 'n'),
                                                  NIRI_SOCKET=str(root / 'n/niri.test.sock')))
