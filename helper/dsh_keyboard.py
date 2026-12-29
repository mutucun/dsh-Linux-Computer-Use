"""Optional output-only virtual keyboard for the existing private input worker."""
import ctypes as c
from functools import lru_cache
import os
import re
import time

import desktop
import foreign


class Unavailable(Exception):
    """No key request was sent and the caller can use the configured CLI."""


MANAGER = 'zwp_virtual_keyboard_manager_v1'
DEVICE = 'zwp_virtual_keyboard_v1'


def request(name, opcode, **fields):
    return dict(name=name, opcode=opcode, args=[dict(name=k, type=v) for k, v in fields.items()])


# virtual-keyboard-unstable-v1, version 1. The installed binding lacks these
# client requests. Its normal object IDs, sync, fd transport and registry apply.
PROTOCOLS = {
    MANAGER: dict(events=[], requests=[dict(name='create_virtual_keyboard', opcode=0, args=[
        dict(name='seat', type='object', interface='wl_seat'), dict(name='id', type='new_id', interface=DEVICE)])]),
    DEVICE: dict(events=[], requests=[
        request('keymap', 0, format='uint', fd='fd', size='uint'),
        request('key', 1, time='uint', key='uint', state='uint'),
        request('modifiers', 2, depressed='uint', latched='uint', locked='uint', group='uint'),
        request('destroy', 3),
    ]),
}


@lru_cache(maxsize=1)
def keymap():
    """Compile a fixed virtual US layout and derive keycodes from that exact map."""
    try:
        lib = c.CDLL('libxkbcommon.so.0')
    except OSError as exc:
        raise Unavailable from exc
    ptr, uint = c.c_void_p, c.c_uint32

    def api(name, result, *args):
        fn = getattr(lib, 'xkb_' + name)
        fn.argtypes, fn.restype = args, result
        return fn

    names = (c.c_char_p * 5)(b'evdev', b'pc105', b'us', b'', b'')
    context = api('context_new', ptr, c.c_int)(2)  # NO_ENVIRONMENT_NAMES
    if not context:
        raise Unavailable
    mapping = None
    try:
        mapping = api('keymap_new_from_names', ptr, ptr, ptr, c.c_int)(context, names, 0)
        if not mapping:
            raise Unavailable
        raw = api('keymap_get_as_string', ptr, ptr, c.c_int)(mapping, 1)
        if not raw:
            raise Unavailable
        try:
            data = c.string_at(raw) + b'\0'
        finally:
            free = c.CDLL(None).free
            free.argtypes, free.restype = (ptr,), None
            free(raw)
        get_index = api('keymap_mod_get_index', uint, ptr, c.c_char_p)
        modifiers = {}
        for name, modifier in [('shift', b'Shift'), ('ctrl', b'Control'), ('alt', b'Mod1'), ('logo', b'Mod4')]:
            index = get_index(mapping, modifier)
            if index >= 32:
                raise Unavailable
            modifiers[name] = 1 << index
        lookup = api('keymap_key_get_syms_by_level', c.c_int, ptr, uint, uint, uint, c.POINTER(c.POINTER(uint)))
        levels = api('keymap_num_levels_for_key', uint, ptr, uint, uint)
        low = api('keymap_min_keycode', uint, ptr)(mapping)
        high = api('keymap_max_keycode', uint, ptr)(mapping)
        symbols = {}
        for code in range(max(8, low), min(high, 255) + 1):
            for level in range(min(levels(mapping, code, 0), 2)):
                syms = c.POINTER(uint)()
                if lookup(mapping, code, 0, level, c.byref(syms)) == 1:
                    symbols.setdefault(syms[0], (code - 8, modifiers['shift'] if level else 0))
        return data, symbols, modifiers, api('keysym_from_name', uint, c.c_char_p, c.c_int)
    finally:
        if mapping:
            api('keymap_unref', None, ptr)(mapping)
        api('context_unref', None, ptr)(context)


def plan(req):
    if req.get('kind') == 'text':
        text = req.get('text')
        if not isinstance(text, str) or not re.fullmatch(r'[ -~]{1,256}', text):
            raise Unavailable
        _, symbols, _, _ = keymap()
        if not all(ord(char) in symbols for char in text):
            raise Unavailable
        return [symbols[ord(char)] for char in text]
    key, mods = req.get('key'), req.get('modifiers')
    if (req.get('kind') != 'key' or not isinstance(key, str) or not re.fullmatch('[a-zA-Z0-9_]{1,64}', key)
            or not isinstance(mods, list) or len(mods) > 5):
        raise ValueError('Invalid key request')
    _, symbols, modifiers, named = keymap()
    if any(not isinstance(mod, str) or mod not in modifiers for mod in mods):
        raise Unavailable
    code = named(key.encode('ascii'), 0)
    if not code or code not in symbols:
        raise Unavailable
    physical, mask = symbols[code]
    for modifier in mods:
        mask |= modifiers[modifier]
    return [(physical, mask)]


class Keyboard:
    def __init__(self, stack, identity):
        self.stack = stack
        self.identity = identity
        self.registry = self.device = None

    def check(self):
        self.registry.sync()
        if self.advertised != self.registry.advertised:
            raise self.identity

    def prepare(self, req, owner):
        settle = req.get('settleMs')
        if type(settle) is not int or not 1 <= settle <= 2_147_483_647:
            raise ValueError('Invalid keyboard settle time')
        keys = plan(req)
        if self.registry is None:
            connection, wayland = self.stack.enter_context(foreign.wayland_connection(PROTOCOLS))
            if desktop.peer_credentials(connection._socket._socket) != owner:
                raise self.identity
            self.registry = foreign.protocol_registry(connection, wayland)
            self.advertised = self.registry.advertised.copy()
        if self.device is None:
            kinds = [kind for kind, version in self.advertised.values() if version >= 1]
            if kinds.count(MANAGER) != 1 or kinds.count('wl_seat') != 1:
                raise Unavailable
            manager, = self.registry.bind(MANAGER, 1)
            seat, = self.registry.bind('wl_seat', 1)
            self.device = manager.create_virtual_keyboard(seat)
            self.stack.callback(self.device.destroy)
            data = keymap()[0]
            fd = os.memfd_create('dsh-keymap', os.MFD_CLOEXEC)
            try:
                if os.write(fd, data) != len(data):
                    raise OSError('Incomplete keyboard map')
                os.lseek(fd, 0, os.SEEK_SET)
                self.device.keymap(1, fd, len(data))
                self.check()
            finally:
                os.close(fd)
            time.sleep(settle / 1000)
        self.check()
        return lambda: self.dispatch(keys)

    def dispatch(self, keys):
        self.check()
        device = self.device
        stamp = lambda: int(time.monotonic() * 1000) & 0xffffffff
        mask = 0
        try:
            for code, modifiers in keys:
                if modifiers != mask:
                    mask = modifiers
                    device.modifiers(mask, 0, 0, 0)
                try:
                    device.key(stamp(), code, 1)
                finally:
                    device.key(stamp(), code, 0)
        finally:
            if mask:
                device.modifiers(0, 0, 0, 0)
        self.check()
