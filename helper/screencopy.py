"""One private, read-only Wayland worker. Each request copies exactly one region."""
from contextlib import ExitStack
import io
import json
import math
import mmap
import os
import socket
import struct
import sys

import desktop
import foreign


class Unsupported(Exception):
    """Fall back to grim on a compositor or format we cannot represent."""


class Limit(Exception):
    """A local size bound was exceeded. Do not retry via another backend."""


class Identity(Exception):
    """The selected display or its owner changed."""


def validate(req):
    if not isinstance(req, dict) or req.get('area') not in ('window', 'output'):
        raise ValueError('Invalid capture area')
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
    if min(width, height) < 1 or max(width, height) > 32767 or stride < width*4 or stride % 4 or stride*height > 128*1024*1024:
        raise Limit
    # Each edge of a fractional-scale region can round by one pixel.
    if any(abs(measured - req[key]*req['scale']) > 2 for key, measured in [('width', width), ('height', height)]):
        raise Unsupported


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
        # v1 always offers wl_shm and needs no DMA-BUF negotiation.
        managers = self.registry.bind('zwlr_screencopy_manager_v1', 1)
        pools = self.registry.bind('wl_shm', 1)
        if len(managers) != 1 or len(pools) != 1:
            raise Unsupported
        self.manager, self.shm = managers[0], pools[0]
        self.registry.sync()

    def capture(self, req):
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
            size = stride * height
            fd = os.memfd_create('dsh-wayland', os.MFD_CLOEXEC)
            cleanup.callback(os.close, fd)
            os.ftruncate(fd, size)
            pixels = cleanup.enter_context(mmap.mmap(fd, size))
            pool = self.shm.create_pool(fd, size)
            cleanup.callback(pool.destroy)
            buffer = pool.create_buffer(0, width, height, stride, fmt)
            cleanup.callback(buffer.destroy)
            frame.copy(buffer)
            self.registry.wait(lambda: done)
            if self.globals != self.registry.advertised:
                raise Identity
            if done != [True] or flags not in ([0], [1]):
                raise Unsupported
            return encode(req, pixels, fmt, width, height, stride, flags[0])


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
                if source.peer != expected:
                    raise Identity
                data = source.capture(req)
                if len(data) > req['maxBytes']:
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
                writer.write(json.dumps({'bytes': len(data)}).encode() + b'\n')
                writer.write(data)
                writer.flush()
                del data
                continue
            writer.write(json.dumps({'error': error}).encode() + b'\n')
            writer.flush()
            return


if __name__ == '__main__':
    serve(sys.stdin.buffer, sys.stdout.buffer)
