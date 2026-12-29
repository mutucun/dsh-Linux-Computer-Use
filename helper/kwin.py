#!/usr/bin/env python3
"""KDE/KWin window inventory, active window and cursor probe for the portal adapter.

Uses only session D-Bus and python-gobject (already required by the portal
helper).  Prints one JSON object on stdout:

    {"windows": [...], "active": "<uuid>"|null, "cursor": {"x":..,"y":..}|null}

`focus <uuid>` activates a window through the KWin Windows runner.
"""
import json
import os
import re
import sys
import tempfile
import uuid

try:
    import gi
    from gi.repository import Gio, GLib
    GI_ERROR = None
except ImportError as exc:  # pragma: no cover - reported as JSON to the caller
    GI_ERROR = str(exc)


UUID_RE = re.compile(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}')


def norm_uuid(value):
    if not isinstance(value, str):
        return None
    match = UUID_RE.search(value)
    return match.group(0).lower() if match else None


def call(bus, dest, path, interface, method, args, reply, timeout=2500):
    return bus.call_sync(dest, path, interface, method, args,
                         GLib.VariantType.new(reply) if reply else None,
                         Gio.DBusCallFlags.NONE, timeout, None).unpack()


def list_matches(bus):
    reply = call(bus, 'org.kde.KWin', '/WindowsRunner', 'org.kde.krunner1', 'Match',
                 GLib.Variant('(s)', ('',)), None)
    return reply[0] if reply else []


def window_infos(bus):
    matches = list_matches(bus)
    seen = []
    for match in matches:
        value = norm_uuid(match[0])
        if value and value not in seen:
            seen.append(value)
    windows = []
    for value in seen:
        try:
            info = call(bus, 'org.kde.KWin', '/KWin', 'org.kde.KWin', 'getWindowInfo',
                        GLib.Variant('(s)', ('{' + value + '}',)), '(a{sv})')[0]
        except GLib.Error:
            continue
        if not isinstance(info, dict) or not info:
            continue
        pid = info.get('pid')
        windows.append({
            'uuid': value,
            'title': info.get('caption') or None,
            'appId': info.get('resourceClass') or info.get('desktopFile') or None,
            'pid': int(pid) if isinstance(pid, (int, float)) else None,
            'x': float(info.get('x', 0)),
            'y': float(info.get('y', 0)),
            'width': float(info.get('width', 0)),
            'height': float(info.get('height', 0)),
            'minimized': bool(info.get('minimized', False)),
            'layer': info.get('layer'),
            'desktops': info.get('desktops') or '',
            'onAllDesktops': bool(info.get('onAllDesktops', False)),
        })
    return windows


SCRIPT_XML = ('<node><interface name="{iface}">'
              '<method name="Report"><arg type="s" direction="in"/></method>'
              '</interface></node>')
SCRIPT_JS = """
const a = workspace.activeWindow;
let id = '';
if (a) id = a.internalId ? String(a.internalId) : (a.uuid ? String(a.uuid) : '');
const c = workspace.cursorPos;
callDBus(%s, '/Bridge', %s, 'Report', JSON.stringify({active: id, cursor: c ? {x: c.x, y: c.y} : null}));
"""


def scripted_probe(bus):
    """Ask a short-lived KWin script for the active window and cursor position."""
    iface = 'org.dsh.KwinProbe' + uuid.uuid4().hex
    result = {}
    try:
        bus.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                      'RequestName', GLib.Variant('(su)', (iface, 4)),
                      GLib.VariantType.new('(u)'), Gio.DBusCallFlags.NONE, 2000, None)
    except GLib.Error:
        return {'active': None, 'cursor': None}
    loop = GLib.MainLoop()

    def on_report(connection, sender, path, interface, method, params, invocation):
        try:
            data = json.loads(params.unpack()[0])
            if isinstance(data, dict):
                result.update(data)
        except Exception as exc:  # noqa: BLE001 - report malformed script output
            result['probeError'] = str(exc)
        invocation.return_value(None)
        loop.quit()

    registration = bus.register_object(
        '/Bridge', Gio.DBusNodeInfo.new_for_xml(SCRIPT_XML.replace('{iface}', iface)).interfaces[0],
        on_report, None, None)
    fd, path = tempfile.mkstemp(suffix='.js', prefix='dsh-kwin-')
    os.close(fd)
    plugin = 'dsh-kwin-' + uuid.uuid4().hex[:12]
    by_name = json.dumps(iface)
    try:
        with open(path, 'w', encoding='utf-8') as handle:
            handle.write(SCRIPT_JS % (by_name, by_name))
        bus.call_sync('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting', 'loadScript',
                      GLib.Variant('(ss)', (path, plugin)), GLib.VariantType.new('(i)'),
                      Gio.DBusCallFlags.NONE, 2000, None)
        bus.call_sync('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting', 'start',
                      None, None, Gio.DBusCallFlags.NONE, 2000, None)
        GLib.timeout_add(2000, lambda: (loop.quit(), False)[1])
        loop.run()
    except GLib.Error:
        pass
    finally:
        try:
            bus.call_sync('org.kde.KWin', '/Scripting', 'org.kde.kwin.Scripting', 'unloadScript',
                          GLib.Variant('(s)', (plugin,)), GLib.VariantType.new('(b)'),
                          Gio.DBusCallFlags.NONE, 2000, None)
        except GLib.Error:
            pass
        if registration:
            bus.unregister_object(registration)
        try:
            os.unlink(path)
        except OSError:
            pass
    cursor = result.get('cursor')
    return {'active': norm_uuid(result.get('active') or ''),
            'cursor': cursor if isinstance(cursor, dict) else None}


def focus(bus, value):
    wanted = norm_uuid(value)
    if not wanted:
        raise ValueError('Invalid KWin window id')
    match_id = None
    for match in list_matches(bus):
        if norm_uuid(match[0]) == wanted:
            match_id = match[0]
            break
    if not match_id:
        raise RuntimeError('Window no longer exists')
    bus.call_sync('org.kde.KWin', '/WindowsRunner', 'org.kde.krunner1', 'Run',
                  GLib.Variant('(ss)', (match_id, '')), None,
                  Gio.DBusCallFlags.NONE, 3000, None)
    return {'dispatched': True}


def main(argv):
    if GI_ERROR:
        print(json.dumps({'error': 'KWin probe requires python-gobject (gi): ' + GI_ERROR}))
        return 1
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        if len(argv) >= 3 and argv[1] == 'focus':
            print(json.dumps(focus(bus, argv[2])))
            return 0
        windows = window_infos(bus)
        probe = scripted_probe(bus)
        active = probe.get('active')
        for window in windows:
            window['active'] = window['uuid'] == active
        print(json.dumps({'windows': windows, 'active': active, 'cursor': probe.get('cursor')}))
        return 0
    except Exception as exc:  # noqa: BLE001 - command result carries the diagnostic
        print(json.dumps({'error': str(exc)}))
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
