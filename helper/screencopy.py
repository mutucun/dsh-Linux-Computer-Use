"""One private, read-only Wayland worker. Each request copies exactly one region."""
from contextlib import ExitStack
import hashlib
import io
import json
import math
import mmap
import os
import re
import socket
import struct
import sys
import time

import desktop
import foreign

BUFFER_BUDGET = 128 * 1024 * 1024


class Unsupported(Exception):
    """Fall back to grim on a compositor or format we cannot represent."""


class Limit(Exception):
    """A local size bound was exceeded. Do not retry via another backend."""


class Identity(Exception):
    """The selected display or its owner changed."""


def validate(req):
    if not isinstance(req, dict) or req.get('area') not in ('window', 'output'):
        raise ValueError('Invalid capture area')
    if 'guard' in req and (req['guard'] is not True or req.get('live') is not True or
                           'previous' in req or 'damage' in req):
        raise ValueError('Invalid guard options')
    if 'compare' in req and any(key in req for key in ('previous', 'damage', 'guard')):
        raise ValueError('Invalid foreground comparison')
    if 'trackChanges' in req and (req['trackChanges'] is not True or req.get('live') is not True or 'guard' in req):
        raise ValueError('Invalid change tracking options')
    if 'live' in req or 'previous' in req or 'damage' in req or 'compare' in req:
        if req.get('live') is not True or req.get('damage', True) is not True:
            raise ValueError('Invalid live options')
        for key in ('previous', 'compare'):
            if key in req and (not isinstance(req[key], str) or not re.fullmatch('[0-9a-f]{64}', req[key])):
                raise ValueError('Invalid previous digest')
    if req.get('transform', 'Normal') not in ('Normal', 'Flipped180'):
        raise Unsupported
    name = req.get('output')
    if not isinstance(name, str) or not name or '\0' in name or len(name) > 512:
        raise ValueError('Invalid output')
    keys = ('x', 'y', 'width', 'height', 'outputWidth', 'outputHeight', 'maxBytes')
    if any(type(req.get(k)) is not int for k in keys):
        raise ValueError('Expected integer geometry')
    x, y, w, h, ow, oh, limit = (req[k] for k in keys)
    scale = req.get('scale')
    if (type(scale) not in (int, float) or not math.isfinite(scale) or not 0 < scale <= 16 or
            min(x, y) < 0 or min(w, h, limit) <= 0 or max(ow, oh) > 65535 or x+w > ow or y+h > oh or
            (req['area'] == 'output' and (x, y, w, h) != (0, 0, ow, oh))):
        raise ValueError('Invalid capture geometry')
    if w*h > 32_000_000:
        raise Limit


def check_buffer(req, fmt, width, height, stride):
    # wl_shm ARGB/XRGB and ABGR/XBGR on little-endian Linux.
    if sys.byteorder != 'little' or fmt not in (0, 1, 0x34324241, 0x34324258):
        raise Unsupported
    if min(width, height) < 1 or max(width, height) > 32767 or stride < width*4 or stride % 4 or stride*height > BUFFER_BUDGET:
        raise Limit
    # Each edge of a fractional-scale region can round by one pixel.
    if any(abs(measured - req[key]*req['scale']) > 2 for key, measured in [('width', width), ('height', height)]):
        raise Unsupported


def capture_key(req, layout):
    return (req['output'], req['area'], req['x'], req['y'], req['width'], req['height'],
            req['outputWidth'], req['outputHeight'], req.get('transform', 'Normal'), float(req['scale']), *layout)


def tile_signatures(pixels, width, height, stride, invert):
    # Store only small per-tile summaries. Full-frame equality still uses rawDigest.
    with memoryview(pixels) as data:
        tiles = []
        for row in range(4):
            for col in range(4):
                digest = hashlib.sha256()
                left, right = col*width//4*4, (col+1)*width//4*4
                for y in range(row*height//4, (row+1)*height//4):
                    offset = (height-1-y if invert else y)*stride
                    digest.update(data[offset+left:offset+right])
                tiles.append(digest.digest())
        return tiles


def elapsed_ms(start):
    return (time.monotonic_ns() - start) // 1_000_000


def encode(req, pixels, fmt, width, height, stride, invert):
    import cairo

    # niri's winit output flips the Y axis. A second flip from the
    # screencopy buffer's Y_INVERT flag cancels the first one.
    invert = bool(invert) ^ (req.get('transform') == 'Flipped180')

    class Output(io.BytesIO):
        exceeded = False

        def write(self, data):
            if self.tell() + len(data) > req['maxBytes']:
                self.exceeded = True
                raise Limit
            return super().write(data)

    if fmt in (0x34324241, 0x34324258):
        pixels[0::4], pixels[2::4] = pixels[2::4], pixels[0::4]
    w, h = req['width'], req['height']
    source = cairo.ImageSurface.create_for_data(pixels, cairo.FORMAT_RGB24, width, height, stride)
    if invert or (width, height) != (w, h):
        target = cairo.ImageSurface(cairo.FORMAT_RGB24, w, h)
        context = cairo.Context(target)
        if invert:
            context.translate(0, h)
        context.scale(w / width, (-h if invert else h) / height)
        context.set_source_surface(source, 0, 0)
        context.get_source().set_extend(cairo.EXTEND_PAD)
        context.paint()
    else:
        target = source
    output = Output()
    try:
        target.write_to_png(output)
        return output.getvalue()
    except Exception as exc:
        # Some pycairo releases wrap writer exceptions as a generic IOError.
        if output.exceeded:
            raise Limit from exc
        raise
    finally:
        if target is not source:
            target.finish()
        source.finish()


class Source:
    def __init__(self, connection, wayland):
        self.peer = struct.unpack('3i', connection._socket._socket.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        self.registry = foreign.protocol_registry(connection, wayland)
        self.globals = self.registry.advertised.copy()
        self.outputs = {}
        for obj in self.registry.bind('wl_output', 4):
            obj.events.name += lambda name, obj=obj: self.outputs.update({name: obj})
        advertised = self.registry.advertised
        supported = next((version for kind, version in advertised.values()
                          if kind == 'zwlr_screencopy_manager_v1'), 1)
        self.version = min(3, supported)
        managers = self.registry.bind('zwlr_screencopy_manager_v1', 3)
        pools = self.registry.bind('wl_shm', 1)
        if len(managers) != 1 or len(pools) != 1:
            raise Unsupported
        self.manager, self.shm = managers[0], pools[0]
        self.cache = None
        self.spare = None
        self.last_copy = None
        self.tiles = {}
        self.registry.sync()

    def close(self):
        for slot in ('cache', 'spare'):
            record = getattr(self, slot, None)
            setattr(self, slot, None)
            self.drop(record)
        self.last_copy = None
        self.tiles = {}

    @staticmethod
    def drop(record):
        if record is None or record.get('closed'):
            return
        record['closed'] = True
        for item in (record['buffer'], record['pool']):
            try:
                item.destroy()
            except Exception:
                pass
        try:
            record['pixels'].close()
        finally:
            os.close(record['fd'])

    def create_buffer(self, fmt, width, height, stride):
        size = stride * height
        fd = os.memfd_create('dsh-wayland', os.MFD_CLOEXEC)
        try:
            os.ftruncate(fd, size)
            pixels = mmap.mmap(fd, size)
        except BaseException:
            os.close(fd)
            raise
        pool = buffer = None
        try:
            pool = self.shm.create_pool(fd, size)
            buffer = pool.create_buffer(0, width, height, stride, fmt)
            record = {'key': (fmt, width, height, stride), 'fd': fd, 'pixels': pixels,
                      'pool': pool, 'buffer': buffer, 'released': False, 'closed': False}
            try:
                buffer.events.release += lambda: record.__setitem__('released', True)
            except (AttributeError, TypeError):
                # Some test doubles and older bindings do not expose release events.
                pass
            return record
        except BaseException:
            if buffer is not None:
                buffer.destroy()
            if pool is not None:
                pool.destroy()
            pixels.close()
            os.close(fd)
            raise

    def acquire(self, fmt, width, height, stride, live):
        key = (fmt, width, height, stride)
        # ready ends this copy. wl_buffer.release may arrive in a later sync.
        # Retain at most one other mapping while a new frame is being written.
        reusable = None
        records = (getattr(self, 'cache', None), getattr(self, 'spare', None))
        self.cache = self.spare = None
        for old in records:
            if not old or old['closed']:
                continue
            if not live or old['key'] != key:
                self.drop(old)
            elif old['released'] and reusable is None:
                reusable = old
            elif self.spare is None and 2 * stride * height <= BUFFER_BUDGET:
                self.spare = old
            else:
                self.drop(old)
        if reusable is not None:
            reusable['released'] = False
            return reusable, True
        return self.create_buffer(fmt, width, height, stride), False

    def capture(self, req):
        start = time.monotonic_ns()
        self.registry.sync()
        if self.globals != self.registry.advertised:
            raise Identity
        output = self.outputs.get(req['output'])
        if output is None:
            raise Unsupported
        if req['area'] == 'output':
            frame = self.manager.capture_output(0, output)
        else:
            frame = self.manager.capture_output_region(0, output, req['x'], req['y'], req['width'], req['height'])
        with ExitStack() as cleanup:
            cleanup.callback(frame.destroy)
            layout, flags, done = [], [], []
            frame.events.buffer += lambda format, width, height, stride: layout.append((int(format), width, height, stride))
            frame.events.flags += lambda flags, values=flags: values.append(int(flags))
            frame.events.ready += lambda **_: done.append(True)
            frame.events.failed += lambda: done.append(False)
            self.registry.wait(lambda: layout or done)
            if done or len(layout) != 1:
                raise Unsupported
            fmt, width, height, stride = layout[0]
            check_buffer(req, fmt, width, height, stride)
            live = req.get('live') is True
            key = capture_key(req, layout[0])
            record, reused = self.acquire(fmt, width, height, stride, live)
            completed = False
            try:
                # The host checks manager continuity. Also check the actual SHM layout,
                # which is only known after this frame's buffer event.
                damage = (live and req.get('damage') is True and bool(req.get('previous')) and self.version >= 2
                          and self.last_copy in (None, (key, req['previous'])))
                if damage:
                    frame.copy_with_damage(record['buffer'])
                    try:
                        self.registry.wait(lambda: done, 0.05)
                    except TimeoutError:
                        if self.globals != self.registry.advertised:
                            raise Identity
                        header = {'idle': True, 'captureMs': elapsed_ms(start), 'encodeMs': 0}
                        if reused:
                            header['bufferReused'] = True
                        return header, b''
                else:
                    frame.copy(record['buffer'])
                    self.registry.wait(lambda: done)
                if self.globals != self.registry.advertised:
                    raise Identity
                if done != [True] or flags not in ([0], [1]):
                    raise Unsupported
                completed = True
                self.last_copy = None
                if not live:
                    return encode(req, record['pixels'], fmt, width, height, stride, flags[0])
                if req.get('guard') is True:
                    # Intermediate steps never produce an image or a digest baseline.
                    return dict(guard=True, width=req['width'], height=req['height'], captureMs=elapsed_ms(start),
                                bufferReused=reused, encodeMs=0), b''
                digest = hashlib.sha256(json.dumps([key, flags[0]]).encode())
                digest.update(record['pixels'])
                header = dict(rawDigest=digest.hexdigest(), captureMs=elapsed_ms(start), encodeMs=0)
                self.last_copy = (key, header['rawDigest'])
                if reused:
                    header['bufferReused'] = True
                previous = req.get('compare', req.get('previous'))
                if header['rawDigest'] == previous:
                    header['unchanged'] = True
                    return header, b''
                if req.get('trackChanges') and min(width, height) >= 4:
                    inverted = bool(flags[0]) ^ (req.get('transform') == 'Flipped180')
                    old = self.tiles.get(previous)
                    tiles = tile_signatures(record['pixels'], width, height, stride, inverted)
                    if old and old[:2] == (key, inverted):
                        mask = sum(1 << i for i, pair in enumerate(zip(old[2], tiles)) if pair[0] != pair[1])
                        if mask:
                            header['changeMask'] = mask
                    self.tiles[header['rawDigest']] = (key, inverted, tiles)
                    if len(self.tiles) > 8:
                        del self.tiles[next(iter(self.tiles))]
                    header['captureMs'] = elapsed_ms(start)
                encoding = time.monotonic_ns()
                data = encode(req, record['pixels'], fmt, width, height, stride, flags[0])
                header.update(bytes=len(data), encodeMs=elapsed_ms(encoding))
                return header, data
            except BaseException:
                completed = False
                raise
            finally:
                if completed and live and not record['closed']:
                    self.cache = record
                else:
                    self.drop(record)
                    self.drop(self.spare)
                    self.spare = None


def serve(reader, writer):
    source = None
    with ExitStack() as stack:
        while line := reader.readline(8193):
            try:
                if len(line) > 8192 or not line.endswith(b'\n'):
                    raise Limit
                req = json.loads(line)
                validate(req)
                try:
                    expected = desktop.same_compositor()
                except (KeyError, OSError, RuntimeError) as exc:
                    raise Identity from exc
                if source is None:
                    import cairo  # Optional. Do not start a capture if the encoder is unavailable.
                    source = Source(*stack.enter_context(foreign.wayland_connection()))
                    stack.callback(source.close)
                if source.peer != expected:
                    raise Identity
                if req.get('live'):
                    header, data = source.capture(req)
                else:
                    data = source.capture(req)
                    header = {'bytes': len(data)}
                reply = json.dumps(header).encode() + b'\n'
                if len(reply) > 256 or len(data) > req['maxBytes']:
                    raise Limit
            except (ImportError, Unsupported):
                error = 'unsupported'
            except (ValueError, Identity):
                error = 'identity'
            except Limit:
                error = 'limit'
            except Exception:
                # End this connection after a transport failure. No partial frame
                # or compositor-specific diagnostic goes on the protocol stream.
                error = 'failed'
            else:
                writer.write(reply)
                if data:
                    writer.write(data)
                writer.flush()
                del data
                continue
            writer.write(json.dumps({'error': error}).encode() + b'\n')
            writer.flush()
            return


if __name__ == '__main__':
    serve(sys.stdin.buffer, sys.stdout.buffer)
