"""Exercise the JSON protocol on a private bus, never the desktop session bus."""
import importlib.util
import json
import os
from pathlib import Path
import select
import subprocess
import sys
import tempfile
import threading
import time
import unittest

from gi.repository import Gio, GLib


DESKTOP = 'org.freedesktop.portal.Desktop'
ROOT = '/org/freedesktop/portal/desktop'
SC = 'org.freedesktop.portal.ScreenCast'
RD = 'org.freedesktop.portal.RemoteDesktop'
SESSION = 'org.freedesktop.portal.Session'
REQUEST = 'org.freedesktop.portal.Request'
KWIN = 'org.kde.KWin'
HELPER = Path(__file__).resolve().parents[1] / 'helper'
V = GLib.Variant
SCRIPTING = 'org.kde.kwin.Scripting'
SCRIPT = 'org.kde.kwin.Script'
WINDOW = '11111111-2222-4333-8444-555555555555'
RUN_SCRIPT = '''
const { script, workspace } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
workspace.activeWindow = workspace.stackingOrder.find(w => w.internalId === workspace.activeId) ?? null
workspace.currentDesktopForScreen = screen => screen.desktop
let report
require('node:vm').runInNewContext(script, { workspace, callDBus(...args) { report = args } }, {timeout: 400})
process.stdout.write(JSON.stringify([report, workspace.activeWindow?.internalId]))
'''
SYNTHETIC = '''
import os, portal, gi
gi.require_version('Gst', '1.0')
from gi.repository import Gst
def synthetic(fd, node, serial):
    assert os.fstat(fd).st_rdev == os.stat(os.devnull).st_rdev
    assert (node, serial) == (17, 12345678901)
    if os.environ.get('DSH_TEST_FRACTIONAL_STREAM') == '1':
        return Gst.parse_bin_from_description('videotestsrc is-live=true pattern=black ! '
                                              'capsfilter caps="video/x-raw,width=2160,height=1440,framerate=5/1"', True)
    if 'DSH_TEST_FRAME_MODE' in os.environ:
        from gi.repository import GLib
        from pathlib import Path
        mode = Path(os.environ['DSH_TEST_FRAME_MODE'])
        feed = Gst.ElementFactory.make('appsrc')
        feed.set_property('format', Gst.Format.TIME)
        feed.set_property('is-live', True)
        feed.set_property('caps', Gst.Caps.from_string('video/x-raw,format=RGB,width=320,height=240,framerate=30/1'))
        def push():
            state = mode.read_text()
            if state and state != 'idle':
                frame = Gst.Buffer.new_wrapped(bytes(320*240*3))
                frame.pts = {'live': feed.get_current_running_time(), 'old': 0,
                             'missing': Gst.CLOCK_TIME_NONE, 'future': 3600*Gst.SECOND}[state]
                return feed.emit('push-buffer', frame) == Gst.FlowReturn.OK
            return True
        GLib.timeout_add(20, push)
        return feed
    source = Gst.ElementFactory.make('videotestsrc')
    source.set_property('is-live', True)
    return source
portal.serve(synthetic)
'''


def interface(name):
    fixture = Path(__file__).with_name('portal_interfaces') / (name + '.xml')
    system = Path('/usr/share/dbus-1/interfaces', name + '.xml')
    # Keep CI deterministic across distro portal releases. The repository fixture
    # describes the signatures exercised here and takes precedence over host XML.
    xml = (fixture if fixture.exists() else system).read_text()
    return Gio.DBusNodeInfo.new_for_xml(xml).lookup_interface(name)


class PortalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.bus = Gio.TestDBus.new(Gio.TestDBusFlags.NONE)
        cls.bus.up()
        cls.addClassCleanup(cls.bus.down)
        cls.connection = Gio.DBusConnection.new_for_address_sync(
            cls.bus.get_bus_address(), Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT |
            Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION, None, None)
        cls.addClassCleanup(cls.connection.close_sync, None)
        cls.connection.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
                                 'org.freedesktop.DBus', 'RequestName', V('(su)', (DESKTOP, 0)),
                                 None, Gio.DBusCallFlags.NONE, 1000, None)
        cls.connection.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus',
                                 'org.freedesktop.DBus', 'RequestName', V('(su)', (KWIN, 0)),
                                 None, Gio.DBusCallFlags.NONE, 1000, None)
        loop = GLib.MainLoop()
        worker = threading.Thread(target=loop.run)
        worker.start()
        cls.addClassCleanup(worker.join, 2)
        cls.addClassCleanup(loop.quit)

    def setUp(self):
        self.methods = []
        self.signatures = []
        self.devices = 3
        self.granted = 3
        self.deny = None
        self.fail_on = None
        self.kwin_info = 'KWin version: 6.9.0\n'
        self.pending = False
        self.waiting = threading.Event()
        self.closed = threading.Event()
        self.stop_on_press = False
        self.eof_on_press = False
        self.info = {'size': V('(ii)', (160, 120)), 'pipewire-serial': V('t', 12345678901)}
        self.streams = [(17, self.info)]
        self.registrations = {}
        for name in (SC, RD):
            registration = self.connection.register_object(ROOT, interface(name), self.method, self.prop, None)
            self.registrations[name] = registration
            self.addCleanup(self.unregister, name)
        registration = self.connection.register_object('/KWin', interface(KWIN), self.method, None, None)
        self.addCleanup(self.connection.unregister_object, registration)

    def unregister(self, name):
        if name in self.registrations:
            self.connection.unregister_object(self.registrations.pop(name))

    def launch(self, *args, env=None):
        self.proc = subprocess.Popen(
            [sys.executable, '-B', *args], cwd=HELPER,
            env=dict(os.environ, DBUS_SESSION_BUS_ADDRESS=self.bus.get_bus_address(), **(env or {})),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.finish)

    def finish(self):
        try:
            out, err = self.proc.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.communicate()
            self.fail('helper did not exit at EOF')
        self.assertEqual(self.proc.returncode, 0, err)
        self.assertEqual(out, '')

    def prop(self, connection, sender, path, name, key):
        return V('u', {'AvailableSourceTypes': 3, 'AvailableDeviceTypes': self.devices,
                       'AvailableCursorModes': 1, 'version': 2}[key])

    def method(self, connection, sender, path, name, method, args, invocation):
        self.signatures.append((method, args.get_type_string()))
        values = args.unpack()
        self.methods.append((name, method, values))
        if name == SESSION and method == 'Close':
            self.closed.set()
        if name == KWIN and method == 'supportInformation':
            invocation.return_value(V('(s)', (self.kwin_info,)))
            return
        if self.stop_on_press and method == 'NotifyKeyboardKeysym' and values[-1] == 1:
            self.proc.terminate()
        if self.eof_on_press and method == 'NotifyKeyboardKeysym' and values[-1] == 1:
            self.proc.stdin.close()
        if self.fail_on == (method, values[2:]):
            invocation.return_dbus_error('org.freedesktop.DBus.Error.Failed', 'dispatch failed')
            return
        if method == 'Close' or method.startswith('Notify'):
            invocation.return_value(None)
            return
        if method == 'OpenPipeWireRemote':
            fds = Gio.UnixFDList.new()
            with open(os.devnull, 'rb') as f:
                index = fds.append(f.fileno())
            invocation.return_value_with_unix_fd_list(V('(h)', (index,)), fds)
            return
        options = values[-1]
        result = {}
        if method == 'CreateSession':
            self.session = ROOT + '/session/mock/' + options['session_handle_token']
            registration = connection.register_object(self.session, interface(SESSION), self.method, None, None)
            self.addCleanup(connection.unregister_object, registration)
            result['session_handle'] = V('s', self.session)
        if method == 'Start':
            result['streams'] = V('a(ua{sv})', self.streams)
            if name == RD:
                result['devices'] = V('u', self.granted)
        # Deliberately race the method return and use a server-chosen handle.
        handle = ROOT + '/request/mock/' + options['handle_token']
        if method == 'Start' and self.pending:
            registration = connection.register_object(handle, interface(REQUEST), self.method, None, None)
            self.addCleanup(connection.unregister_object, registration)
            invocation.return_value(V('(o)', (handle,)))
            self.waiting.set()
            return
        code = 1 if method == self.deny else 0
        connection.emit_signal(sender, handle, 'org.freedesktop.portal.Request', 'Response',
                               V('(ua{sv})', (code, result)))
        invocation.return_value(V('(o)', (handle,)))

    def call(self, operation, **kwargs):
        print(json.dumps(dict(operation=operation, **kwargs)), file=self.proc.stdin, flush=True)
        self.assertTrue(select.select([self.proc.stdout], [], [], 4)[0], 'no JSON response')
        line = self.proc.stdout.readline()
        if not line:
            self.fail(self.proc.stderr.read())
        return json.loads(line)

    def test_probe_only_reads_advertised_device_types(self):
        self.launch('portal.py')
        self.devices = 5  # keyboard + touchscreen, no pointer
        self.assertEqual(self.call('probe'), dict(ok=True, result=dict(
            screencast=True, remoteDesktop=True, keyboard=True, pointer=False)))
        self.assertEqual(self.call('status'), dict(ok=True, result=dict(active=False)))
        self.assertFalse(self.call('key', key='a')['ok'])
        self.assertEqual(self.methods, [])

    def test_missing_remote_desktop_preserves_screen_only_mode(self):
        self.unregister(RD)
        self.launch('-c', SYNTHETIC)
        self.assertEqual(self.call('probe'), dict(ok=True, result=dict(
            screencast=True, remoteDesktop=False, keyboard=False, pointer=False)))
        self.assertFalse(self.call('open', input=True)['ok'])
        self.assertEqual(self.methods, [])
        self.assertTrue(self.call('open', input=False)['ok'])
        self.assertTrue(self.call('status')['result']['active'])

    def kwin_service(self):
        self.info['position'] = V('(ii)', (-160, 20))
        self.scripts = []
        self.unloaded = []
        self.after_script = None
        self.workspace = dict(screens=[dict(name='Left', geometry=dict(x=-160, y=20, width=160, height=120), desktop=dict(id='1')),
                                       dict(name='Right', geometry=dict(x=0, y=0, width=160, height=120), desktop=dict(id='2'))],
                              currentDesktop=dict(id='2'), currentActivity='writing', cursorPos=dict(x=-145, y=40), activeId=WINDOW,
                              stackingOrder=[dict(internalId=WINDOW, resourceClass='editor', caption='Test', normalWindow=True,
                                                  desktops=[dict(id='1')], activities=['writing'], pid=15, opacity=1,
                                                  hidden=False, minimized=False, deleted=False, move=False, resize=False,
                                                  frameGeometry=dict(x=-150, y=30, width=80, height=60))])
        xml = f'''<node><interface name="{SCRIPTING}">
          <method name="loadScript"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="i" direction="out"/></method>
          <method name="unloadScript"><arg type="s" direction="in"/><arg type="b" direction="out"/></method>
        </interface><interface name="{SCRIPT}"><method name="run"/></interface></node>'''
        node = Gio.DBusNodeInfo.new_for_xml(xml)
        for name, path in [(SCRIPTING, '/Scripting'), (SCRIPT, '/Scripting/Script37')]:
            registration = self.connection.register_object(path, node.lookup_interface(name), self.kwin_method, None, None)
            self.addCleanup(self.connection.unregister_object, registration)

    def kwin_method(self, bus, sender, path, interface, method, args, invocation):
        if method == 'loadScript':
            filename, plugin = args.unpack()
            self.scripts.append((Path(filename), plugin))
            invocation.return_value(V('(i)', (37,)))
        elif method == 'unloadScript':
            self.unloaded.append(args.unpack()[0])
            if self.after_script:
                self.after_script()
            invocation.return_value(V('(b)', (True,)))
        elif method == 'run':
            try:
                script = self.scripts[-1][0].read_text()
                response = subprocess.run(['node', '-e', RUN_SCRIPT], input=json.dumps(dict(script=script, workspace=self.workspace)),
                                          capture_output=True, text=True, timeout=2, check=True)
                report, self.workspace['activeId'] = json.loads(response.stdout)
                dest, obj, iface, member, payload = report
                if dest != sender:
                    raise ValueError('Expected private D-Bus destination')
                bus.call(dest, obj, iface, member, V('(s)', (payload,)), None, Gio.DBusCallFlags.NONE, 1000, None, None)
                invocation.return_value(None)
            except Exception as exc:
                invocation.return_dbus_error('org.kde.kwin.TestError', str(exc))

    def test_kwin_script_uses_granted_monitor_and_private_bus_after_consent(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('probe')['ok'])
        self.assertEqual(self.call('status', windows=True)['result'], {'active': False})
        self.assertFalse(self.scripts)
        grant = self.call('open', input=False, kdeWindows=True)['result']
        self.assertEqual(grant.get('position'), [-160, 20])
        result = self.call('status', windows=True)['result']
        self.assertEqual(result['kwin']['output']['name'], 'Left')
        self.assertEqual(result['kwin']['desktop'], '1')
        self.assertEqual(result['kwin']['cursor'], dict(x=-145, y=40))
        item, = result['kwin']['windows']
        self.assertEqual(item, dict(uuid=WINDOW, title='Test', appId='editor', active=True, clear=True,
                                    x=-150, y=30, width=80, height=60, pid=15))
        self.assertFalse(self.call('focus', target=item)['ok'])
        self.assertTrue(self.scripts)
        self.assertEqual(self.unloaded, [name for path, name in self.scripts])
        self.assertFalse(any(path.exists() for path, _ in self.scripts))

    def test_kwin_rechecks_stacking_focus_and_crop_at_dispatch(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        stack = self.workspace['stackingOrder']
        self.workspace['activeId'] = None
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertFalse(item['active'])
        self.assertTrue(self.call('focus', target=item)['ok'])
        self.assertEqual(self.workspace['activeId'], WINDOW)
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertTrue(item['active'])
        with tempfile.TemporaryDirectory() as directory:
            frame = Path(directory, 'sample.png')
            request = dict(path=str(frame), target=item, maxBytes=1000000)
            self.assertFalse(self.call('capture', **request)['ok'])
            self.assertFalse(self.call('capture', **request, region=dict(x=9, y=10, width=5, height=5))['ok'])
            self.assertFalse(frame.exists())
            self.assertTrue(self.call('capture', **request, region=dict(x=10, y=10, width=80, height=60))['ok'])
            self.assertEqual(frame.read_bytes()[16:24], bytes.fromhex('000000a000000078'))
        self.assertFalse(self.call('pointer', target=item, kind='drag', x=15, y=15, toX=100, toY=20)['ok'])
        self.assertTrue(self.call('pointer', target=item, kind='move', x=15, y=15)['ok'])
        sent = len(self.methods)
        stack.append(dict(stack[0], normalWindow=False, internalId='00000000-0000-4000-8000-000000000003'))
        self.assertFalse(self.call('type', target=item, text='unexpected')['ok'])
        covered, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertFalse(covered['clear'])
        self.assertFalse(self.call('key', target=covered, key='Return')['ok'])
        stack.pop()
        self.assertEqual(self.call('status', windows=True)['result']['kwin']['windows'], [item])
        self.workspace['activeId'] = None
        self.assertFalse(self.call('pointer', target=item, kind='click', x=15, y=15)['ok'])
        self.assertEqual(len(self.methods), sent)
        self.assertEqual(len(self.scripts), len(self.unloaded))

    def controlled_kwin_stream(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        mode = Path(directory.name, 'mode')
        mode.write_text('live')
        self.launch('-c', SYNTHETIC, env={'DSH_TEST_FRAME_MODE': str(mode)})
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        return mode

    def test_kwin_focus_cannot_relabel_the_previous_monitor_sample(self):
        self.kwin_service()
        self.workspace['activeId'] = None
        mode = self.controlled_kwin_stream()
        mode.write_text('idle')
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertTrue(self.call('focus', target=item)['ok'])
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertTrue(item['active'])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 'window.png')
            result = self.call('capture', target=item, path=str(path), maxBytes=1000000,
                               region=dict(x=10, y=10, width=80, height=60))
            self.assertFalse(result['ok'])
            self.assertIn('fresh', result['error'])
            self.assertFalse(path.exists())
            # A separate, explicit monitor request may still read the idle stream.
            self.assertTrue(self.call('capture', path=str(Path(directory, 'monitor.png')), maxBytes=1000000)['ok'])

    def test_kwin_rejects_late_undated_and_future_frames_then_recovers(self):
        self.kwin_service()
        mode = self.controlled_kwin_stream()
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        request = dict(target=item, maxBytes=1000000, region=dict(x=10, y=10, width=80, height=60))
        for state in ('old', 'missing', 'future'):
            with self.subTest(state=state):
                mode.write_text(state)
                path = mode.with_name(state + '.png')
                result = self.call('capture', path=str(path), **request)
                self.assertFalse(result['ok'])
                self.assertIn('fresh', result['error'])
                self.assertFalse(path.exists())
        mode.write_text('live')
        path = mode.with_name('recovered.png')
        self.assertTrue(self.call('capture', path=str(path), **request)['ok'])
        self.assertTrue(path.exists())

    def test_kwin_idle_frame_is_reusable_only_until_a_change_is_observed(self):
        self.kwin_service()
        mode = self.controlled_kwin_stream()
        stack = self.workspace['stackingOrder']
        item, = self.call('status', windows=True)['result']['kwin']['windows']

        def capture(name):
            return self.call('capture', target=item, path=str(mode.with_name(name)), maxBytes=1000000,
                             region=dict(x=10, y=10, width=80, height=60))

        self.assertTrue(capture('first.png')['ok'])
        mode.write_text('idle')
        self.assertTrue(capture('still.png')['ok'])
        stack.append(dict(stack[0], internalId='00000000-0000-4000-8000-000000000002', normalWindow=False))
        covered, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertFalse(covered['clear'])
        stack.pop()
        self.assertEqual(self.call('status', windows=True)['result']['kwin']['windows'], [item])
        self.assertFalse(capture('stale.png')['ok'])
        self.assertFalse(mode.with_name('stale.png').exists())

    def test_kwin_sticky_window_needs_a_new_frame_on_another_desktop(self):
        self.kwin_service()
        self.workspace['stackingOrder'][0]['desktops'] = []
        mode = self.controlled_kwin_stream()
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        request = dict(target=item, maxBytes=1000000, region=dict(x=10, y=10, width=80, height=60))
        self.assertTrue(self.call('capture', path=str(mode.with_name('first.png')), **request)['ok'])
        mode.write_text('idle')
        self.workspace['screens'][0]['desktop'] = dict(id='2')
        changed = self.call('status', windows=True)['result']['kwin']
        self.assertEqual(changed['windows'], [item])
        self.assertEqual(changed['desktop'], '2')
        path = mode.with_name('stale.png')
        self.assertFalse(self.call('capture', path=str(path), **request)['ok'])
        self.assertFalse(path.exists())

    def test_kwin_rechecks_the_target_after_waiting_for_a_new_sample(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False, kdeWindows=True)['ok'])
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        # The compositor changes focus just after the first check returns its report.
        self.after_script = lambda: self.workspace.update(activeId=None)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 'changed.png')
            result = self.call('capture', target=item, path=str(path), maxBytes=1000000,
                               region=dict(x=10, y=10, width=80, height=60))
            self.assertFalse(result['ok'])
            self.assertIn('target changed', result['error'])
            self.assertFalse(path.exists())

    def test_kwin_revocation_during_frame_wait_stops_before_output(self):
        self.kwin_service()
        mode = self.controlled_kwin_stream()
        mode.write_text('idle')
        item, = self.call('status', windows=True)['result']['kwin']['windows']

        def revoke():
            self.connection.emit_signal(None, self.session, SESSION, 'Closed', V('(a{sv})', ({},)))
            self.connection.flush_sync(None)

        timer = threading.Timer(0.15, revoke)
        self.after_script = timer.start
        path = mode.with_name('revoked.png')
        try:
            result = self.call('capture', target=item, path=str(path), maxBytes=1000000,
                               region=dict(x=10, y=10, width=80, height=60))
            self.assertFalse(result['ok'])
            self.assertIn('session was closed', result['error'])
            self.assertFalse(path.exists())
            self.assertFalse(self.call('status')['result']['active'])
        finally:
            timer.cancel()
            if timer.ident is not None:
                timer.join(2)

    def test_kwin_capture_exclusion_revokes_targets_but_keeps_occlusion(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        stack = self.workspace['stackingOrder']
        stack[0]['excludeFromCapture'] = False
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        stack[0]['excludeFromCapture'] = True
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 'blocked.png')
            result = self.call('capture', target=item, path=str(path), maxBytes=1000000,
                               region=dict(x=10, y=10, width=80, height=60))
            self.assertFalse(result['ok'])
            self.assertFalse(path.exists())
        self.assertFalse(self.call('focus', target=item)['ok'])
        self.assertFalse(self.call('pointer', target=item, kind='move', x=15, y=15)['ok'])
        self.assertEqual(self.call('status', windows=True)['result']['kwin']['windows'], [])
        # Keep excluded windows in the stacking calculation, including nested dialogs.
        stack.append(dict(stack[0], internalId='00000000-0000-4000-8000-000000000002',
                          excludeFromCapture=False, dialog=True, transientFor=dict(transientFor=stack[0])))
        stack.insert(0, dict(stack[0], internalId='00000000-0000-4000-8000-000000000003', excludeFromCapture=False))
        behind, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertEqual(behind['uuid'], stack[0]['internalId'])
        self.assertFalse(behind['clear'])
        stack.pop(1)
        behind, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertFalse(behind['clear'])
        stack.pop()
        behind, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertTrue(behind['clear'])
        self.assertFalse(any(method.startswith('Notify') for _, method, _ in self.methods))

    def test_kwin_excludes_other_screens_desktops_activities_and_unsafe_rectangles(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        stack = self.workspace['stackingOrder']
        original = stack[0]
        self.workspace['cursorPos'] = dict(x=15, y=20)
        for patch in [dict(desktops=[dict(id='2')]), dict(activities=['other']), dict(minimized=True), dict(hidden=True),
                      dict(frameGeometry=dict(x=5, y=10, width=80, height=60)),
                      dict(frameGeometry=dict(x=-10, y=30, width=60, height=20))]:
            stack[0] = dict(original, **patch)
            status = self.call('status', windows=True)['result']['kwin']
            self.assertIsNone(status['cursor'])
            self.assertEqual(status['windows'], [])
        stack[0] = dict(original, desktops=[], activities=[], frameGeometry=dict(x=-150.2, y=30.2, width=40.8, height=32.3))
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        self.assertEqual((item['x'], item['y'], item['width'], item['height']), (-150, 31, 40, 31))
        self.workspace['screens'][0]['name'] = 'Replacement'
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True, kwin=None))
        self.assertFalse(self.call('type', target=item, text='stale')['ok'])
        self.assertTrue(self.call('status')['result']['active'])

    def test_kwin_never_guesses_a_screen_without_a_monitor_origin(self):
        self.kwin_service()
        del self.info['position']
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False, kdeWindows=True)['ok'])
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True, kwin=None))
        self.assertTrue(self.call('status')['result']['active'])

    def test_kwin_is_never_loaded_without_opt_in(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True)['ok'])
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True))
        self.assertFalse(self.call('type', target={}, text='x')['ok'])
        self.assertFalse(self.scripts)
        self.assertFalse(any(method.startswith('Notify') for _, method, _ in self.methods))

    def test_kwin_pins_screen_at_consent_before_any_observation(self):
        self.kwin_service()
        del self.info['position']
        self.workspace['screens'].pop()
        self.launch('-c', SYNTHETIC)
        grant = self.call('open', input=False, kdeWindows=True)['result']
        self.assertEqual(grant.get('position'), [-160, 20])
        self.workspace['screens'][0]['name'] = 'Another'
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True, kwin=None))

    def test_kwin_plasma_fractional_stream_crops_using_both_logical_axes(self):
        self.kwin_service()
        self.info.update(position=V('(ii)', (0, 0)), size=V('(ii)', (1600, 1067)))
        self.workspace['screens'] = [dict(name='Panel', geometry=dict(x=0, y=0, width=1600, height=1067), desktop=dict(id='1'))]
        region = dict(x=200, y=120, width=640, height=507)
        self.workspace['stackingOrder'][0]['frameGeometry'] = region
        self.launch('-c', SYNTHETIC, env={'DSH_TEST_FRACTIONAL_STREAM': '1'})
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        with tempfile.TemporaryDirectory() as directory:
            frame = Path(directory, 'synthetic.png')
            self.assertTrue(self.call('capture', target=item, path=str(frame), region=region, maxBytes=1000000)['ok'])
            # Inward rounding gives [270, 1134) x [162, 846) on this stream.
            self.assertEqual(frame.read_bytes()[16:24], bytes.fromhex('00000360000002ac'))
        self.assertTrue(self.call('pointer', target=item, kind='move', x=520, y=373.5)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerMotionAbsolute', (self.session, {}, 17, 520.0, 373.5)))

    def test_kwin_revocation_disables_focus_and_window_requests(self):
        self.kwin_service()
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True, kdeWindows=True)['ok'])
        item, = self.call('status', windows=True)['result']['kwin']['windows']
        count = len(self.scripts)
        self.connection.emit_signal(None, self.session, SESSION, 'Closed', V('(a{sv})', ({},)))
        self.connection.flush_sync(None)
        for _ in range(20):
            if not self.call('status')['result']['active']:
                break
            time.sleep(.01)
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=False))
        self.assertFalse(self.call('focus', target=item)['ok'])
        self.assertFalse(self.call('key', target=item, key='Return')['ok'])
        self.assertEqual(count, len(self.scripts))

    def test_kwin_missing_logical_size_keeps_only_monitor(self):
        self.kwin_service()
        del self.info['size']
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False, kdeWindows=True)['ok'])
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True))
        self.assertFalse(self.scripts)

    def test_kwin_unsupported_script_keeps_monitor_and_cleans_up(self):
        self.kwin_service()
        self.workspace['stackingOrder'] = None
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False, kdeWindows=True)['ok'])
        self.assertEqual(self.call('status', windows=True)['result'], dict(active=True, kwin=None))
        self.assertTrue(self.scripts)
        self.assertEqual(self.unloaded, [name for path, name in self.scripts])
        self.assertFalse(any(path.exists() for path, _ in self.scripts))

    def test_multiple_streams_fail_before_opening_pipewire(self):
        self.streams.append((18, self.info))
        self.launch('-c', SYNTHETIC)
        self.assertFalse(self.call('open', input=False)['ok'])
        self.assertEqual([method for _, method, _ in self.methods],
                         ['CreateSession', 'SelectSources', 'Start', 'Close'])
        self.assertFalse(self.call('status')['result']['active'])

    def test_single_monitor_read_only_capture_and_revoke(self):
        self.launch('-c', SYNTHETIC)
        self.assertEqual(self.call('open', input=False), dict(ok=True, result=dict(
            width=160, height=120, pointer=False, keyboard=False)))
        self.assertEqual([(i, m) for i, m, _ in self.methods], [
            (SC, 'CreateSession'), (SC, 'SelectSources'), (SC, 'Start'), (SC, 'OpenPipeWireRemote')])
        options = self.methods[1][2][1]
        self.assertEqual((options['types'], options['multiple']), (1, False))
        self.assertFalse(self.call('pointer', kind='move', x=1, y=2)['ok'])
        self.assertFalse(self.call('type', text='x')['ok'])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 'frame.png')
            capture = dict(path=str(path), maxBytes=1000000)
            self.assertFalse(self.call('capture', path=str(path), maxBytes=8)['ok'])
            self.assertFalse(path.exists())
            self.assertEqual(self.call('capture', **capture), dict(ok=True, result=dict(captured=True)))
            data = path.read_bytes()
            self.assertEqual(data[:8], b'\x89PNG\r\n\x1a\n')
            self.assertEqual(data[16:24], bytes.fromhex('00000140000000f0'))  # 320x240 pixels
            self.assertFalse(self.call('capture', **capture)['ok'])
            self.assertEqual(path.read_bytes(), data)
            self.connection.emit_signal(None, self.session, SESSION, 'Closed', V('(a{sv})', ({},)))
            self.connection.flush_sync(None)
            self.assertEqual(self.call('status'), dict(ok=True, result=dict(active=False)))
            self.assertFalse(self.call('capture', path=str(path) + '2', maxBytes=1000000)['ok'])

    def test_synthetic_stream_crops_in_logical_monitor_units(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False)['ok'])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory, 'crop.png')
            capture = dict(path=str(path), maxBytes=1000000)
            region = dict(x=5, y=10, width=40, height=30)
            self.assertFalse(self.call('capture', **capture, region=dict(region, x=150))['ok'])
            self.assertFalse(path.exists())
            self.assertTrue(self.call('capture', **capture, region=region)['ok'])
            self.assertEqual(path.read_bytes()[16:24], bytes.fromhex('000000500000003c'))

    def test_remote_pointer_uses_granted_devices_and_logical_bounds(self):
        self.launch('-c', SYNTHETIC)
        self.granted = 2
        self.assertEqual(self.call('open', input=True), dict(ok=True, result=dict(
            width=160, height=120, pointer=True, keyboard=False)))
        self.assertEqual([(i, m) for i, m, _ in self.methods], [
            (RD, 'CreateSession'), (RD, 'SelectDevices'), (SC, 'SelectSources'),
            (RD, 'Start'), (SC, 'OpenPipeWireRemote')])
        self.assertEqual(self.methods[1][2][1]['types'], 3)
        self.assertFalse(self.call('key', key='a')['ok'])
        self.assertFalse(self.call('pointer', kind='drag', x=0, y=0, toX=160, toY=0)['ok'])
        self.assertEqual(len(self.methods), 5)
        self.assertEqual(self.call('pointer', kind='click', x=15.5, y=12, button='right'),
                         dict(ok=True, result=dict(dispatched=True)))
        self.assertEqual(self.methods[-3:], [
            (RD, 'NotifyPointerMotionAbsolute', (self.session, {}, 17, 15.5, 12.0)),
            (RD, 'NotifyPointerButton', (self.session, {}, 273, 1)),
            (RD, 'NotifyPointerButton', (self.session, {}, 273, 0))])
        self.assertEqual([signature for method, signature in self.signatures if method == 'NotifyPointerButton'],
                         ['(oa{sv}iu)', '(oa{sv}iu)'])
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, axis='horizontal', amount=-2.5)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 1, -1)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=300)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, 3)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=0)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerMotionAbsolute', (self.session, {}, 17, 1.0, 2.0)))
        self.fail_on = ('NotifyPointerAxisDiscrete', (0, 3))
        self.assertFalse(self.call('pointer', kind='scroll', x=1, y=2, amount=300)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, 3)))
        self.fail_on = ('NotifyPointerMotionAbsolute', (17, 55, 66))
        self.assertFalse(self.call('pointer', kind='drag', x=1, y=2, toX=55, toY=66)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerButton', (self.session, {}, 272, 0)))
        self.assertEqual(self.call('close'), dict(ok=True, result=dict(closed=True)))
        self.assertEqual(self.methods[-1], (SESSION, 'Close', ()))

    def test_remote_click_hold_is_bounded_and_released(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True)['ok'])
        call = dict(kind='click', x=10, y=10, button='middle')
        for invalid in (-1, 5001, True, 1.5):
            self.assertFalse(self.call('pointer', **call, holdMs=invalid)['ok'])
        self.assertFalse(any(method.startswith('Notify') for _, method, _ in self.methods))
        start = time.monotonic()
        self.assertTrue(self.call('pointer', **call, holdMs=60)['ok'])
        self.assertGreaterEqual(time.monotonic() - start, 0.055)
        self.assertEqual([args[2:] for _, method, args in self.methods if method == 'NotifyPointerButton'],
                         [(274, 1), (274, 0)])

    def test_scroll_compensates_kwin_fake_input_scale(self):
        self.kwin_info = 'KWin version: 6.8.4\nQt version: 6.8.4\n'
        self.launch('-c', SYNTHETIC, env={'XDG_CURRENT_DESKTOP': 'KDE'})
        self.assertEqual(self.call('open', input=True), dict(ok=True, result=dict(
            width=160, height=120, pointer=True, keyboard=True)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=100)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, 10)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=-300)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, -30)))
        self.assertIn((KWIN, 'supportInformation', ()), self.methods)

    def test_scroll_uses_one_step_per_line_with_kwin_libei(self):
        self.kwin_info = 'KWin version: 6.9.0\n'
        self.launch('-c', SYNTHETIC, env={'XDG_CURRENT_DESKTOP': 'KDE'})
        self.assertEqual(self.call('open', input=True), dict(ok=True, result=dict(
            width=160, height=120, pointer=True, keyboard=True)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=100)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, 1)))
        self.assertTrue(self.call('pointer', kind='scroll', x=1, y=2, amount=-300)['ok'])
        self.assertEqual(self.methods[-1], (RD, 'NotifyPointerAxisDiscrete', (self.session, {}, 0, -3)))

    def test_keyboard_without_logical_size_and_failed_chord_releases(self):
        del self.info['size']
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('probe')['result']['pointer'])
        self.assertEqual(self.call('open', input=True), dict(ok=True, result=dict(
            width=320, height=240, pointer=False, keyboard=True)))
        self.assertFalse(self.call('pointer', kind='move', x=1, y=1)['ok'])
        self.assertFalse(self.call('type', text='x\x00')['ok'])
        self.assertFalse(self.call('key', key='ImpossibleKey', modifiers=['ctrl'])['ok'])
        self.assertEqual(len(self.methods), 5)
        self.assertEqual(self.call('type', text='A中\n'), dict(ok=True, result=dict(dispatched=True)))
        self.assertEqual(self.methods[5:], [(RD, 'NotifyKeyboardKeysym', (self.session, {}, code, state))
                                            for code in (65, 0x1004e2d, 0xff0d) for state in (1, 0)])
        self.assertEqual({signature for method, signature in self.signatures if method == 'NotifyKeyboardKeysym'},
                         {'(oa{sv}iu)'})
        self.assertTrue(self.call('key', key='Return', modifiers=['alt'])['ok'])
        self.assertEqual([args[2:] for _, _, args in self.methods[-4:]],
                         [(0xffe9, 1), (0xff0d, 1), (0xff0d, 0), (0xffe9, 0)])
        self.fail_on = ('NotifyKeyboardKeysym', (97, 1))
        self.assertFalse(self.call('key', key='a', modifiers=['ctrl', 'shift'])['ok'])
        self.assertEqual([args[2:] for _, _, args in self.methods[-6:]],
                         [(0xffe3, 1), (0xffe1, 1), (97, 1), (97, 0), (0xffe1, 0), (0xffe3, 0)])

    def test_termination_closes_idle_session(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False)['ok'])
        self.proc.terminate()
        self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertEqual(self.methods[-1], (SESSION, 'Close', ()))

    def test_eof_closes_idle_session(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=False)['ok'])
        self.proc.stdin.close()
        self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertEqual(self.methods[-1], (SESSION, 'Close', ()))

    def test_eof_cancels_outstanding_dialog(self):
        self.pending = True
        self.launch('-c', SYNTHETIC)
        print('{"operation":"open","input":false}', file=self.proc.stdin, flush=True)
        self.assertTrue(self.waiting.wait(2))
        self.proc.stdin.close()
        self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertFalse(json.loads(self.proc.stdout.readline())['ok'])
        self.assertEqual(self.methods[-2:], [(REQUEST, 'Close', ()), (SESSION, 'Close', ())])

    def test_termination_during_chord_releases_held_modifier(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True)['ok'])
        self.stop_on_press = True
        print('{"operation":"key","key":"a","modifiers":["ctrl"]}', file=self.proc.stdin, flush=True)
        self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertEqual(self.methods[-3:], [
            (RD, 'NotifyKeyboardKeysym', (self.session, {}, 0xffe3, 1)),
            (RD, 'NotifyKeyboardKeysym', (self.session, {}, 0xffe3, 0)),
            (SESSION, 'Close', ())])

    def test_eof_stops_typing_after_releasing_current_key(self):
        self.launch('-c', SYNTHETIC)
        self.assertTrue(self.call('open', input=True)['ok'])
        self.eof_on_press = True
        self.assertFalse(self.call('type', text='abc')['ok'])
        self.assertEqual(self.proc.wait(timeout=2), 0)
        self.assertEqual(self.methods[5:], [
            (RD, 'NotifyKeyboardKeysym', (self.session, {}, 97, 1)),
            (RD, 'NotifyKeyboardKeysym', (self.session, {}, 97, 0)),
            (SESSION, 'Close', ())])

    def test_denial_does_not_open_pipewire_or_permit_input(self):
        self.launch('portal.py')
        self.deny = 'Start'
        reply = self.call('open', input=True)
        self.assertFalse(reply['ok'])
        self.assertIn('denied', reply['error'])
        self.assertFalse(self.call('status')['result']['active'])
        self.assertFalse(self.call('key', key='a')['ok'])
        self.assertEqual([method for _, method, _ in self.methods],
                         ['CreateSession', 'SelectDevices', 'SelectSources', 'Start', 'Close'])

    def test_missing_gi_returns_json_and_can_close(self):
        self.launch('-S', 'portal.py')  # no site packages
        reply = self.call('probe')
        self.assertFalse(reply['ok'])
        self.assertIn('gi', reply['error'])
        self.assertEqual(self.call('status'), dict(ok=True, result=dict(active=False)))
        self.assertEqual(self.call('close'), dict(ok=True, result=dict(closed=True)))

    def test_new_frames_arrive_and_idle_stream_end_closes_session(self):
        finite = SYNTHETIC.replace('    return source',
                                   "    source.set_property('num-buffers', 24)\n    return source")
        self.launch('-c', finite)
        self.assertTrue(self.call('open', input=False)['ok'])
        with tempfile.TemporaryDirectory() as directory:
            def capture(name):
                path = Path(directory, name)
                self.assertTrue(self.call('capture', path=str(path), maxBytes=1000000)['ok'])
                return path.read_bytes()

            first = capture('first.png')
            time.sleep(0.1)  # several synthetic frames at 30 fps
            self.assertNotEqual(first, capture('next.png'), 'stale video frame')
        self.assertTrue(self.closed.wait(2), 'no Session.Close after stream ended')
        self.assertFalse(self.call('status')['result']['active'])


class ScrollStepTests(unittest.TestCase):
    def test_scroll_units_round_to_discrete_wheel_steps(self):
        spec = importlib.util.spec_from_file_location('portal_helper', HELPER / 'portal.py')
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        expected = {0: 0, 1: 1, 49: 1, 50: 1, 100: 1, 149: 1, 150: 2, 250: 3, 300: 3,
                    -300: -3, 1000: 10, -1000: -10}
        legacy = {0: 0, 1: 10, 49: 10, 100: 10, 149: 10, 150: 20, 250: 30, -300: -30, 1000: 100}
        for amount, steps in expected.items():
            with self.subTest(amount=amount):
                self.assertEqual(helper.scroll_steps(amount), steps)
        for amount, steps in legacy.items():
            with self.subTest(amount=amount, legacy=True):
                self.assertEqual(helper.scroll_steps(amount, True), steps)

    def test_kwin_version_selects_legacy_scale(self):
        spec = importlib.util.spec_from_file_location('portal_helper', HELPER / 'portal.py')
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        versions = {
            'KWin version: 6.8.4\nQt version: 6.8.4\n': (6, 8, 4),
            'KWin version: 6.8.4-git\n': (6, 8, 4),
            'KWin version: 6.9.0\n': (6, 9, 0),
            'KWin version: six.eight\n': None,
            'nothing here\n': None,
        }
        for info, version in versions.items():
            with self.subTest(info=info):
                self.assertEqual(helper.kwin_version(info), version)
        self.assertTrue(helper.kwin_legacy_portal((6, 8, 4)))
        self.assertFalse(helper.kwin_legacy_portal((6, 8, 80)))
        self.assertFalse(helper.kwin_legacy_portal((6, 9, 0)))
        self.assertFalse(helper.kwin_legacy_portal(None))
