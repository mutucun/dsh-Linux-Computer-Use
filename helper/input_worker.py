"""Private, sequential Wayland input channel owned by one desktop provider."""
from contextlib import ExitStack
import json
import signal
import sys

import desktop
import foreign
from dsh_keyboard import Keyboard, Unavailable


class Identity(Exception):
    """The selected display or its owner changed."""


def bind_pointer(connection, wayland, owner):
    if desktop.peer_credentials(connection._socket._socket) != owner:
        raise Identity
    registry = foreign.protocol_registry(connection, wayland)
    advertised = registry.advertised.copy()
    protocol = 'zwlr_virtual_pointer_manager_v1'
    version, = (v for name, v in advertised.values() if name == protocol)
    manager, = registry.bind(protocol, 2)
    seat, = registry.bind('wl_seat', 1)
    objects = {protocol: (manager, version), 'wl_seat': (seat, 1)}
    outputs = {}
    for obj in registry.bind('wl_output', 4):
        obj.events.name += lambda name, obj=obj: outputs.update({name: obj})

    def dispatch(request):
        # Drain name events on first use, then hotplug events before each action.
        registry.sync()
        if advertised != registry.advertised:
            raise Identity
        return desktop.pointer(request, session=(objects, outputs, registry.sync))

    return dispatch


def prepare_keyboard(keyboard, request, owner):
    try:
        return keyboard.prepare(request, owner)
    except Unavailable:
        # Preparation never sends keys. Only this explicit outcome permits fallback.
        return None


def serve(reader, writer):
    def reply(message):
        writer.write(json.dumps(message).encode() + b'\n')
        writer.flush()

    # The parent must recognize this protocol before it sends any operation.
    reply({'ready': 1})
    owner = dispatch = None
    keyboard = pending = None
    sequence = 0
    with ExitStack() as stack:
        while line := reader.readline(8193):
            try:
                sequence += 1
                if len(line) > 8192 or not line.endswith(b'\n'):
                    raise ValueError
                request = json.loads(line)
                if not isinstance(request, dict) or type(request.get('id')) is not int or request['id'] != sequence:
                    raise ValueError
                if request.get('operation') not in ('check', 'pointer', 'prepare_keyboard', 'keyboard'):
                    raise ValueError
                try:
                    current = desktop.same_compositor()
                except (KeyError, OSError, RuntimeError) as exc:
                    raise Identity from exc
                if owner is not None and current != owner:
                    raise Identity
                owner = current
                prepared, pending = pending, None
                if request['operation'] == 'check':
                    result = {'matched': True}
                elif request['operation'] == 'prepare_keyboard':
                    if keyboard is None:
                        keyboard = Keyboard(stack, Identity)
                    pending = prepare_keyboard(keyboard, request, owner)
                    result = {'prepared': pending is not None}
                elif request['operation'] == 'keyboard':
                    if (prepared is None or type(request.get('preparedId')) is not int or
                            request['preparedId'] != sequence - 1):
                        raise ValueError('Stale keyboard preparation')
                    prepared()
                    result = {'dispatched': True}
                else:
                    if dispatch is None:
                        dispatch = bind_pointer(*stack.enter_context(foreign.wayland_connection()), owner)
                    result = dispatch(request)
            except Identity:
                reply({'error': 'identity'})
                return
            except Exception:
                reply({'error': 'failed'})
                return
            reply(dict(result, id=sequence))
            del prepared, request, line


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, desktop.cancel)
    serve(sys.stdin.buffer, sys.stdout.buffer)
