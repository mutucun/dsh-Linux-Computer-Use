"""Exercise the installed Python binding with a private, synthetic Unix socket.

No compositor, display connection, interaction or desktop pixels are involved.
Run with the project's python-wayland and pycairo enabled interpreter.
"""
import io
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

WORKER = Path(__file__).resolve().parents[2] / 'helper/screencopy.py'


def string(name):
    data = name.encode() + b'\0'
    return struct.pack('I', len(data)) + data.ljust((len(data)+3) & ~3, b'\0')


def serve_peer(listener, output, size, transform):
    # same_compositor first opens a credential-only connection.
    with listener.accept()[0] as probe:
        probe.settimeout(3)
        assert probe.recv(1) == b''
    with listener.accept()[0] as conn:
        conn.settimeout(5)

        def send(obj, opcode, *parts):
            data = b''.join(struct.pack('I', x) if isinstance(x, int) else x for x in parts)
            conn.sendall(struct.pack('IHH', obj, opcode, len(data)+8) + data)

        globals_ = [('wl_output', 4), ('wl_shm', 1), ('zwlr_screencopy_manager_v1', 3)]
        objects = {1: 'display'}
        areas = []
        while True:
            header, ancillary, _, _ = conn.recvmsg(8, socket.CMSG_SPACE(4), socket.MSG_WAITALL)
            if not header:
                return areas
            obj, opcode, length = struct.unpack('IHH', header)
            data = conn.recv(length-8, socket.MSG_WAITALL) if length > 8 else b''
            args = struct.unpack(f'{len(data)//4}I', data)
            kind = objects[obj]
            if kind == 'display' and opcode == 1:
                objects[args[0]] = 'registry'
                for n, (name, version) in enumerate(globals_, 1):
                    send(args[0], 0, n, string(name), version)
            elif kind == 'display' and opcode == 0:
                send(args[0], 0, 1)
                send(1, 1, args[0])
            elif kind == 'registry':
                name, _ = globals_[args[0]-1]
                objects[args[-1]] = name
                if name == 'wl_output':
                    send(args[-1], 0, 0, 0, 0, 0, 0, string('fixture'), string('display'), transform)
                    send(args[-1], 4, string(output))
                    send(args[-1], 2)
            elif kind == 'zwlr_screencopy_manager_v1':
                frame, cursor, output_id = args[:3]
                assert cursor == 0 and objects[output_id] == 'wl_output'
                areas.append(args[3:])
                assert opcode in (0, 1)
                objects[frame] = 'frame'
                w, h = args[-2:] if opcode == 1 else size
                send(frame, 0, 1, w, h, w*4)
            elif kind == 'wl_shm':
                assert len(ancillary) == 1 and ancillary[0][1] == socket.SCM_RIGHTS
                fd, = struct.unpack('i', ancillary[0][2])
                try:
                    assert os.fstat(fd).st_size == args[1] == w*h*4
                finally:
                    os.close(fd)
                objects[args[0]] = 'pool'
            elif kind == 'pool' and opcode == 0:
                assert args[1:] == (0, w, h, w*4, 1)
                objects[args[0]] = 'buffer'
            elif kind == 'frame' and opcode == 0:
                assert objects[args[0]] == 'buffer'
                send(obj, 1, (len(areas) - 1) % 2)
                send(obj, 2, 0, 1, 0)
            elif (kind, opcode) in [('pool', 1), ('buffer', 0), ('frame', 1)]:
                del objects[obj]
                if len(areas) < 2:
                    send(1, 1, obj)
            else:
                raise AssertionError((kind, opcode))


def check(output, size, transform, region):
    with tempfile.TemporaryDirectory() as root, socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(Path(root) / 'mock-socket'))
        listener.listen(8)
        listener.settimeout(5)
        env = dict(XDG_RUNTIME_DIR=root, WAYLAND_DISPLAY='mock-socket', LANG='C.UTF-8', PATH=os.environ['PATH'])
        x, y, w, h = region
        ow, oh = size
        requests = [dict(area='window', x=x, y=y, width=w, height=h), dict(area='output', x=0, y=0, width=ow, height=oh)]
        options = dict(output=output, outputWidth=ow, outputHeight=oh, scale=1, maxBytes=65536)
        if transform == 6:
            options['transform'] = 'Flipped180'
        data = b''.join(json.dumps(dict(r, **options)).encode() + b'\n' for r in requests)
        with ThreadPoolExecutor(max_workers=1) as pool:
            peer = pool.submit(serve_peer, listener, output, size, transform)
            p = subprocess.run([sys.executable, '-B', '-u', str(WORKER)], input=data, env=env, capture_output=True, timeout=12)
            areas = peer.result()
        assert p.returncode == 0, p.stderr[-250:]
        responses = io.BytesIO(p.stdout)
        for req in requests:
            header = json.loads(responses.readline())
            assert 'bytes' in header, header
            png = responses.read(header['bytes'])
            assert png.startswith(b'\x89PNG\r\n\x1a\n') and len(png) == header['bytes']
            assert struct.unpack('>II', png[16:24]) == (req['width'], req['height'])
        assert responses.read() == b'' and areas == [region, ()]
        print(f'OK: {output} {w}x{h} region and {ow}x{oh} output on one synthetic connection, two SHM descriptors')


if __name__ == '__main__':
    check('virtual', (80, 60), 0, (2, 3, 16, 8))
    check('winit', (1920, 1053), 6, (19, 16, 934, 1019))
