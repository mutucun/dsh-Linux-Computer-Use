"""Grant-scoped adaptation of zhdzh-good's KWin D-Bus bridge (PR #5)."""
import json
import tempfile
import time
import uuid

from gi.repository import Gio, GLib

SERVICE = 'org.kde.KWin'
SCRIPTING = 'org.kde.kwin.Scripting'
BRIDGE = 'org.dsh.KWinProbe'
PROBE_ERRORS = (GLib.Error, RuntimeError, OSError, ValueError, KeyError, TypeError)
SCRIPT_XML = f'''<node><interface name="{BRIDGE}">
    <method name="Report"><arg type="s" direction="in"/></method>
</interface></node>'''

# A single KWin event-loop turn supplies focus, stacking and geometry together.
# Filter on the compositor side so other displays' titles never cross the bus.
SCRIPT_JS = r'''
(function (options) {
    function report(value) {
        callDBus(options.receiver, options.path, 'org.dsh.KWinProbe', 'Report', JSON.stringify(value));
    }
    function id(w) { return String(w.internalId).replace(/[{}]/g, '').toLowerCase(); }
    function excluded(w) {
        // Older KWin versions omit the flag. Bound malformed or cyclic transient chains.
        for (let depth = 0; w; ++depth) {
            if (depth >= 64 || w.excludeFromCapture) return true;
            w = w.transientFor;
        }
        return false;
    }
    function rectangle(r) {
        if (!r || ![r.x, r.y, r.width, r.height].every(Number.isFinite) || r.width <= 0 || r.height <= 0)
            throw Error('Missing geometry');
        return {x:r.x, y:r.y, width:r.width, height:r.height};
    }
    function inspect() {
        const displays = workspace.screens;
        const origin = options.position;
        if (options.single && displays.length !== 1) return null;
        let screen = null;
        for (let i = 0; i < displays.length; i++) {
            const r = rectangle(displays[i].geometry);
            if (r.width !== options.width || r.height !== options.height ||
                (origin && (r.x !== origin[0] || r.y !== origin[1]))) continue;
            if (screen) return null;
            screen = displays[i];
        }
        if (!screen || !screen.name || (options.screen && screen.name !== options.screen)) return null;
        const output = rectangle(screen.geometry);
        output.name = screen.name;
        if (options.bind) return output;
        const desktop = (typeof workspace.currentDesktopForScreen === 'function'
            ? workspace.currentDesktopForScreen(screen) : workspace.currentDesktop).id;
        const activity = workspace.currentActivity;
        if (!desktop || typeof activity !== 'string') return null;
        const inside = (x, y, width, height) => x >= output.x && y >= output.y &&
            x + width <= output.x + output.width && y + height <= output.y + output.height;
        const cursor = workspace.cursorPos;
        const result = {output, desktop, activity, windows:[],
            cursor: cursor && inside(cursor.x, cursor.y, 1, 1) ? {x:Math.floor(cursor.x), y:Math.floor(cursor.y)} : null};
        const stack = workspace.stackingOrder;
        const active = workspace.activeWindow;
        const above = [];
        let focus = null;
        if (!stack || stack.length > 2048) return null;
        for (let i = stack.length - 1; i >= 0; --i) {
            const w = stack[i];
            if (w.hidden || w.minimized || w.hiddenByShowDesktop) continue;
            const desktops = w.desktops, activities = w.activities;
            if (!desktops || !activities) return null;
            let here = desktops.length === 0;
            for (let j = 0; j < desktops.length; ++j) if (desktops[j].id === desktop) here = true;
            if (!here || (activities.length && activities.indexOf(activity) < 0)) continue;
            const r = rectangle(w.frameGeometry);
            const overlaps = b => b.x < r.x+r.width && b.y < r.y+r.height && r.x < b.x+b.width && r.y < b.y+b.height;
            const app = w.resourceClass || w.desktopFileName;
            if ((w.normalWindow || w.dialog) && !w.specialWindow && w.deleted === false && w.hidden === false &&
                w.minimized === false && app && String(app).length <= 512 && w.pid > 0 &&
                inside(r.x, r.y, r.width, r.height) && !excluded(w)) {
                const x = Math.ceil(r.x), y = Math.ceil(r.y);
                const item = {uuid:id(w), pid:w.pid, appId:String(app), title:String(w.caption || '').slice(0,512),
                    x, y, width:Math.floor(r.x + r.width) - x, height:Math.floor(r.y + r.height) - y,
                    active:!!active && id(active) === id(w),
                    clear:w.opacity === 1 && !w.move && !w.resize && !w.shade && !above.some(overlaps)};
                if (item.width > 0 && item.height > 0) {
                    result.windows.push(item);
                    if (options.focus === item.uuid && options.pid === item.pid) focus = w;
                }
            }
            // Excluded windows, panels and partly off-monitor surfaces still occlude the target.
            above.push(r);
            if (w.bufferGeometry) above.push(rectangle(w.bufferGeometry));
        }
        if (options.focus) {
            if (!focus || desktop !== options.desktop || activity !== options.activity) return null;
            workspace.activeWindow = focus;
            return {dispatched:true};
        }
        return result;
    }
    let result = null;
    try { result = inspect(); } catch (error) { result = null; }
    report(result);
})(%s);
'''


def call(bus, dest, path, interface, method, args, reply):
    values = bus.call_sync(dest, path, interface, method, args, GLib.VariantType.new(reply),
                           Gio.DBusCallFlags.NO_AUTO_START, 1000, None).unpack()
    return values[0] if values else None


def kwin_owner(bus):
    return call(bus, 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                'GetNameOwner', GLib.Variant('(s)', (SERVICE,)), '(s)')


def scripted_probe(portal, owner, options):
    bus = portal.bus
    plugin = 'dsh-kwin-' + uuid.uuid4().hex
    path = '/org/dsh/Probe' + uuid.uuid4().hex
    result = []

    def on_report(connection, sender, obj, interface, method, params, invocation):
        if sender != owner or result:
            invocation.return_dbus_error('org.dsh.KWinProbe.Rejected', 'Unexpected sender or duplicate report')
            return
        payload, = params.unpack()
        result.append(payload if len(payload) <= 262144 else 'null')
        invocation.return_value(None)

    node = Gio.DBusNodeInfo.new_for_xml(SCRIPT_XML)
    registration = bus.register_object(path, node.interfaces[0], on_report, None, None)
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', suffix='.js', prefix='dsh-kwin-') as script:
            script.write(SCRIPT_JS % json.dumps(dict(options, receiver=bus.get_unique_name(), path=path)))
            script.flush()
            loaded = call(bus, owner, '/Scripting', SCRIPTING, 'loadScript', GLib.Variant('(ss)', (script.name, plugin)), '(i)')
            if loaded < 0:
                raise RuntimeError('KWin did not load the probe')
            try:
                portal.check_disconnect()
                portal.check()
                # Only run the temporary script we loaded. Scripting.start() starts unrelated scripts too.
                call(bus, owner, f'/Scripting/Script{loaded}', 'org.kde.kwin.Script', 'run', None, '()')
                deadline = time.monotonic() + 1
                while not result:
                    portal.check()
                    if time.monotonic() >= deadline:
                        raise TimeoutError('KWin report timed out')
                    portal.check_disconnect(5)
            finally:
                if not call(bus, owner, '/Scripting', SCRIPTING, 'unloadScript', GLib.Variant('(s)', (plugin,)), '(b)'):
                    raise RuntimeError('KWin did not unload the probe')
    finally:
        bus.unregister_object(registration)
    portal.check()
    if kwin_owner(bus) != owner:
        raise RuntimeError('KWin changed during observation')
    return json.loads(result[0])


class KWin:
    def __init__(self, portal, position):
        self.portal = portal
        self.owner = self.screen = self.last = None
        self.verified_frame = None
        self.options = dict(position=position, single=position is None, width=portal.width, height=portal.height)

    def bind(self):
        # Pin the compositor and display at consent, before a later layout change
        # can put a different monitor at the same coordinates. No window query here.
        try:
            owner = kwin_owner(self.portal.bus)
            output = scripted_probe(self.portal, owner, dict(self.options, bind=True))
            if (not isinstance(output, dict) or not isinstance(output.get('name'), str) or not output['name'] or
                    any(type(output[k]) is not int for k in ('x', 'y'))):
                return None
            self.options['position'] = [output['x'], output['y']]
            self.owner, self.screen = owner, output['name']
            return self.options['position']
        except PROBE_ERRORS:
            # A missing KWin API leaves the explicitly selected monitor usable.
            return None

    @staticmethod
    def same_scope(before, after):
        return all(before[k] == after[k] for k in ('output', 'desktop', 'activity'))

    def snapshot(self):
        previous, self.last = self.last, None
        if not self.owner or kwin_owner(self.portal.bus) != self.owner:
            raise RuntimeError('KWin owner changed')
        report = scripted_probe(self.portal, self.owner, dict(self.options, screen=self.screen))
        if not isinstance(report, dict) or not isinstance(report.get('windows'), list):
            raise RuntimeError('Cannot match KWin to the shared monitor')
        # Even a temporary loss of focus or visibility invalidates the idle frame.
        if self.verified_frame and (not previous or not self.same_scope(previous, report) or
                                    self.verified_frame[0] not in report['windows']):
            self.verified_frame = None
        self.last = report
        return report

    def inventory(self):
        try:
            return self.snapshot()
        except PROBE_ERRORS:
            return None

    def guard(self, request):
        target = request.get('target')
        last = self.last
        if not last or not isinstance(target, dict) or target not in last['windows']:
            raise PermissionError('Unknown KWin target')
        # The last observation identifies the intended window, never authorizes a dispatch.
        fresh = self.snapshot()
        if not self.same_scope(last, fresh) or target not in fresh['windows']:
            raise PermissionError('KWin target changed')
        self.portal.check_disconnect()
        self.portal.check()
        if request['operation'] == 'focus':
            if not (self.portal.pointer or self.portal.keyboard):
                raise PermissionError('Portal input not granted')
            self.last = self.verified_frame = None
            options = dict(self.options, screen=self.screen, focus=str(uuid.UUID(target['uuid'])),
                           pid=target['pid'], desktop=fresh['desktop'], activity=fresh['activity'])
            if scripted_probe(self.portal, self.owner, options) != {'dispatched': True}:
                raise RuntimeError('KWin focus request failed')
            return
        if target.get('active') is not True or target.get('clear') is not True:
            raise PermissionError('KWin target must be focused and unobstructed')
        left = target['x'] - fresh['output']['x']
        top = target['y'] - fresh['output']['y']
        right, bottom = left + target['width'], top + target['height']

        def contains(x, y):
            return left <= x < right and top <= y < bottom

        if request['operation'] == 'capture':
            region = request.get('region')
            if (not region or not contains(region['x'], region['y']) or
                    region['x'] + region['width'] > right or region['y'] + region['height'] > bottom):
                raise ValueError('Crop exceeds KWin window')
        if request['operation'] == 'pointer':
            if not contains(request['x'], request['y']) or (request['kind'] == 'drag' and
                    not contains(request['toX'], request['toY'])):
                raise ValueError('Pointer exceeds KWin window')

    def capture_sample(self, request):
        """The caller has just checked the target. A wait requires another check before cropping."""
        target = request['target']
        previous, self.verified_frame = self.verified_frame, None
        stamp = previous[1] if previous and previous[0] == target else None
        sample, timestamp, waited = self.portal.window_sample(stamp)
        if waited:
            self.guard(request)
        self.verified_frame = (target, timestamp)
        return sample
