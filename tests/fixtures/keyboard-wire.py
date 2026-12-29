"""Check the real helper and XKB map against only a private Unix protocol fixture."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile

WORKER = Path(__file__).resolve().parents[2] / 'helper/input_worker.py'


def string(value):
    data = value.encode() + b'\0'
    return struct.pack('I', len(data)) + data.ljust((len(data)+3) & ~3, b'\0')


def peer(listener, hotplug):
    with listener.accept()[0] as probe:
        probe.settimeout(4)
        assert probe.recv(1) == b''
    with listener.accept()[0] as conn:
        conn.settimeout(4)
        objects = {1: 'display'}
        events = []
        registry = None
        maps = 0
        globals_ = [('wl_seat', 1), ('zwp_virtual_keyboard_manager_v1', 1)]

        def send(obj, opcode, *parts):
            body = b''.join(struct.pack('I', i) if type(i) is int else i for i in parts)
            conn.sendall(struct.pack('IHH', obj, opcode, len(body)+8) + body)

        while True:
            head, fds, _, _ = conn.recvmsg(8, socket.CMSG_SPACE(4), socket.MSG_WAITALL)
            if not head:
                break
            obj, opcode, length = struct.unpack('IHH', head)
            data = conn.recv(length - 8, socket.MSG_WAITALL) if length > 8 else b''
            args = struct.unpack(f'{len(data)//4}I', data)
            kind = objects[obj]
            if kind == 'display' and opcode == 1:
                registry = args[0]
                objects[registry] = 'registry'
                for i, (name, version) in enumerate(globals_, 1):
                    send(registry, 0, i, string(name), version)
            elif kind == 'display' and opcode == 0:
                if hotplug and maps:
                    send(registry, 1, 1)
                    hotplug = False
                send(args[0], 0, 1)
                send(1, 1, args[0])
            elif kind == 'registry':
                objects[args[-1]] = globals_[args[0] - 1][0]
            elif kind == 'zwp_virtual_keyboard_manager_v1' and opcode == 0:
                assert objects[args[0]] == 'wl_seat'
                objects[args[1]] = 'keyboard'
            elif kind == 'keyboard' and opcode == 0:
                assert args[0] == 1 and len(fds) == 1 and fds[0][1] == socket.SCM_RIGHTS
                fd, = struct.unpack('i', fds[0][2])
                with os.fdopen(fd, 'rb') as file:
                    keymap = file.read()
                assert len(keymap) == args[1] and keymap.startswith(b'xkb_keymap') and keymap.endswith(b'\0')
                maps += 1
            elif kind == 'keyboard' and opcode == 1:
                assert maps == 1
                events.append(('key', *args[1:]))
            elif kind == 'keyboard' and opcode == 2:
                assert maps == 1 and args[1:] == (0, 0, 0)
                events.append(('mods', args[0]))
            elif kind == 'keyboard' and opcode == 3:
                events.append(('destroy',))
            else:
                raise AssertionError((kind, opcode))
        return maps, events


def check(hotplug=False):
    with tempfile.TemporaryDirectory() as root, socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(Path(root) / 'test-display'))
        listener.listen(16)
        listener.settimeout(5)
        env = dict(HOME=root, XDG_RUNTIME_DIR=root, WAYLAND_DISPLAY='test-display', PATH=os.environ['PATH'], LANG='C.UTF-8')
        batch = [dict(kind='text', text='Ab3'), dict(kind='key', key='a', modifiers=['ctrl']),
                 dict(kind='key', key='Return', modifiers=[])]
        rows = []
        for key in batch:
            i = len(rows) + 1
            rows.extend([dict(operation='prepare_keyboard', id=i, settleMs=1, **key),
                         dict(operation='keyboard', preparedId=i, id=i+1)])
        with ThreadPoolExecutor(1) as pool:
            future = pool.submit(peer, listener, hotplug)
            child = subprocess.run([sys.executable, '-B', '-u', str(WORKER)], cwd=root, env=env, capture_output=True,
                                   text=True, timeout=12, input=''.join(json.dumps(r)+'\n' for r in rows))
            maps, events = future.result()
        assert child.returncode == 0, child.stderr[-200:]
        replies = [json.loads(line) for line in child.stdout.splitlines()]
        assert replies[0] == {'ready': 1} and maps == 1, replies
        if hotplug:
            assert replies[1:] == [{'error': 'identity'}] and events == [('destroy',)], (replies, events)
            print('OK: hotplug invalidates preparation before any key is sent')
            return
        assert replies[1:] == [dict(id=i, **({'prepared': True} if i % 2 else {'dispatched': True})) for i in range(1, 7)]
        assert events == [('mods', 1), ('key', 30, 1), ('key', 30, 0), ('mods', 0),
                          ('key', 48, 1), ('key', 48, 0), ('key', 4, 1), ('key', 4, 0),
                          ('mods', 4), ('key', 30, 1), ('key', 30, 0), ('mods', 0),
                          ('key', 28, 1), ('key', 28, 0), ('destroy',)], events
        print('OK: one connection and keymap for three synthetic requests, five releases, modifiers reset')


if __name__ == '__main__':
    check()
    check(True)
