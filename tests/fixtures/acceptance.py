"""Shared runner for private, headless DSH acceptance sessions on Linux."""
import json
import os
import signal
import subprocess
import tarfile
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

FIXTURES = Path(__file__).resolve().parent
PROJECT = FIXTURES.parents[1]


def helper_python():
    override = os.environ.get('DSH_ACCEPTANCE_PYTHON')
    candidates = [Path(override).absolute()] if override else []
    candidates += [PROJECT / '.venv/bin/python', PROJECT / '.venv-host/bin/python']
    for candidate in candidates:
        if candidate.is_file() and subprocess.run([candidate, '-c', 'import wayland, gi'],
                                                 capture_output=True, timeout=10).returncode == 0:
            return str(candidate)
    raise SystemExit('Set DSH_ACCEPTANCE_PYTHON to a Python that can import wayland and gi')


def wayland_socket(directory):
    return next((p.name for p in directory.glob('wayland-*') if p.is_socket()), None)


def read_json(path):
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def accepted(provider, outcome, final):
    # Legacy reports only had the desktop-specific registration. CUA must report its observed backend.
    registered = outcome.get('provider')
    backend = outcome.get('backend', registered if registered != 'dsh-cua' else None)
    # One pointer click, one AT-SPI activation, one live-session click.
    return (outcome.get('ok') is True and registered in (provider, 'dsh-cua') and backend == provider and
            final['text'] == '你好 sway' and final['count'] == 3)


class Session:
    def __init__(self, root, runtime):
        self.root = root
        self.runtime = runtime
        self.procs = []
        self.package = PROJECT
        if 'DSH_ACCEPTANCE_PACKAGE' in os.environ:
            self.package = Path(os.environ['DSH_ACCEPTANCE_PACKAGE']).resolve()
            if self.package.suffix != '.tgz' or not self.package.is_file():
                raise SystemExit(f'Expected a local .tgz package: {self.package}')
        self.python = helper_python()
        self.installed_profile = None
        self.launching = False
        self.pending_signal = None

    def terminate(self, signum, _frame):
        if self.launching:
            # Let Popen return and register the process group before unwinding.
            self.pending_signal = signum
        else:
            raise SystemExit(128 + signum)

    def start(self, argv, env, log, **kwargs):
        with (self.root / log).open('w') as handle:
            self.launching = True
            try:
                proc = subprocess.Popen(argv, env=env, cwd=self.root, stdout=handle,
                                        stderr=subprocess.STDOUT, start_new_session=True, **kwargs)
                self.procs.append((proc, log))
            finally:
                self.launching = False
            if self.pending_signal:
                raise SystemExit(128 + self.pending_signal)
            return proc

    def stop_all(self):
        # A leader can exit before its helpers. Address only groups created here.
        for sig in (signal.SIGTERM, signal.SIGKILL):
            for proc, _ in reversed(self.procs):
                try:
                    os.killpg(proc.pid, sig)
                except ProcessLookupError:
                    pass
            for proc, _ in self.procs:
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    if sig == signal.SIGKILL:
                        raise

    def wait_for(self, predicate, timeout, what):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            for proc, log in self.procs:
                if proc.poll() is not None:
                    raise SystemExit(f'{proc.args[0]} exited with {proc.returncode} waiting for {what}, see {self.root / log}')
            value = predicate()
            if value:
                return value
            time.sleep(0.1)
        raise SystemExit(f'timed out waiting for {what}, see logs in {self.root}')

    def sway(self, borderless=False, managed=False):
        home = self.runtime / 'home'
        home.mkdir(mode=0o700)
        bus = self.runtime / 'bus'
        # Deliberately omit the locale to exercise the plugin's UTF-8 fallback.
        base = dict(PATH=os.environ['PATH'], HOME=str(home), XDG_RUNTIME_DIR=str(self.runtime),
                    DBUS_SESSION_BUS_ADDRESS=f'unix:path={bus}', LIBGL_ALWAYS_SOFTWARE='1',
                    WLR_RENDERER_ALLOW_SOFTWARE='1', GSETTINGS_BACKEND='memory',
                    ATSPI_DBUS_IMPLEMENTATION='dbus-daemon', GIO_USE_VFS='local')
        self.start(['dbus-daemon', '--session', '--nofork', '--address=' + base['DBUS_SESSION_BUS_ADDRESS']],
                   base, 'bus.log')
        self.wait_for(bus.is_socket, 10, 'session bus')
        config = self.root / 'sway.conf'
        # Only this headless Sway process can supply DISPLAY, never the caller.
        xwayland = (f'xwayland enable\nexec /usr/bin/printenv DISPLAY > {self.runtime}/display\n'
                    if managed else 'xwayland disable\n')
        config.write_text(xwayland + 'output HEADLESS-1 resolution 1920x1080 scale 1\n'
                          + ('default_border none\n' if borderless else ''))
        self.start(['sway', '-c', str(config)], dict(base, WLR_BACKENDS='headless',
                   WLR_LIBINPUT_NO_DEVICES='1', WLR_HEADLESS_OUTPUTS='1'), 'sway.log')
        sock = self.wait_for(lambda: next((p for p in self.runtime.glob('sway-ipc.*.sock') if p.is_socket()), None),
                             20, 'Sway IPC socket')
        display = self.wait_for(lambda: wayland_socket(self.runtime), 10, 'Sway display')
        return dict(base, WAYLAND_DISPLAY=display, SWAYSOCK=str(sock))

    def niri(self):
        """Start niri on the private Sway display and select only its own sockets."""
        outer = self.sway()
        outer.pop('SWAYSOCK')
        runtime = self.runtime / 'n'
        runtime.mkdir(mode=0o700)
        display = str(self.runtime / outer['WAYLAND_DISPLAY'])
        # The default niri config launches waybar and can activate another AT-SPI bus.
        config = self.root / 'niri.kdl'
        config.write_text('animations { off; }\n')
        self.start(['niri', '-c', str(config)], dict(outer, XDG_RUNTIME_DIR=str(runtime),
                   WAYLAND_DISPLAY=display), 'niri.log')
        ipc = self.wait_for(lambda: next((p for p in runtime.glob('niri*.sock') if p.is_socket()), None),
                            40, 'nested niri IPC socket')
        name = self.wait_for(lambda: wayland_socket(runtime), 10, 'nested niri display')
        return dict(outer, XDG_RUNTIME_DIR=str(runtime), WAYLAND_DISPLAY=name, NIRI_SOCKET=str(ipc))

    def accessibility(self, env):
        self.start(['/usr/lib/at-spi-bus-launcher', '--launch-immediately'], env, 'atspi.log')

        # Calling GetAddress before ownership can activate a competing launcher.
        subprocess.run(['gdbus', 'wait', '--session', 'org.a11y.Bus'], env=env, check=True, timeout=15)
        address = subprocess.run(['gdbus', 'call', '--session', '--dest', 'org.a11y.Bus',
                                  '--object-path', '/org/a11y/bus', '--method', 'org.a11y.Bus.GetAddress'],
                                 env=env, capture_output=True, text=True, timeout=5, check=True)
        bus = address.stdout.strip().strip('()').strip("',")
        # No systemd user manager exists on our private bus to activate the registry.
        self.start(['/usr/lib/at-spi2-registryd'], dict(env, AT_SPI_BUS_ADDRESS=bus), 'registryd.log')
        self.wait_for(lambda: subprocess.run(['gdbus', 'call', '--address', bus, '--dest', 'org.a11y.atspi.Registry',
                                             '--object-path', '/org/a11y/atspi/registry',
                                             '--method', 'org.freedesktop.DBus.Peer.Ping'], env=env,
                                            capture_output=True, timeout=5).returncode == 0, 15, 'accessibility registry')

    def install_profile(self, provider):
        """Run the real DSH installer once per fresh session, independently of the display."""
        profile = provider + '-check'
        if self.installed_profile == profile:
            return profile
        home = self.runtime / 'installer'
        home.mkdir(mode=0o700)
        env = dict(PATH=os.environ['PATH'], HOME=str(home), DSH_HOME=str(self.root / 'dsh'), CI='true')
        args = ['dsh', 'plugin', '--profile', profile, 'add', '--ignore-scripts']
        cache = os.environ.get('DSH_ACCEPTANCE_PNPM_CACHE')
        if cache:
            cache = Path(cache).resolve()
            store = cache / 'data/pnpm/store'
            if not store.is_dir() or not (cache / 'cache/pnpm').is_dir():
                raise SystemExit(f'Missing offline pnpm cache at {cache}')
            env['XDG_CACHE_HOME'] = str(cache / 'cache')
            args.extend(['--config.offline=true', '--config.update-notifier=false', '--config.fetch-retries=0',
                         f'--store-dir={store}', '--config.package-import-method=copy'])
        print('acceptance package:', self.package, flush=True)
        log = self.root / 'plugin.log'
        started = time.monotonic()
        plugin = self.start([*args, str(self.package)], env, log.name, stdin=subprocess.DEVNULL)
        try:
            status = plugin.wait(timeout=60)
        except subprocess.TimeoutExpired:
            raise SystemExit(f'DSH profile setup timed out after 60 s, see {log}') from None
        if status != 0:
            raise SystemExit(f'DSH profile setup exited with {status}, see {log}')
        self.procs.remove((plugin, log.name))
        if self.package.is_file():
            installed = self.root / 'dsh/profiles' / profile / 'node_modules/dsh-linux-computer-use'
            with tarfile.open(self.package, 'r:gz') as archive:
                files = [item for item in archive if item.isfile()]
                for item in files:
                    path = (installed / item.name.removeprefix('package/')).resolve()
                    if (not item.name.startswith('package/') or not path.is_relative_to(installed) or
                            not path.is_file() or path.read_bytes() != archive.extractfile(item).read()):
                        raise SystemExit(f'Installed plugin differs from package at {item.name}, see {log}')
                print(f'Verified {len(files)} installed package files', flush=True)
        self.installed_profile = profile
        print(f'DSH profile ready in {time.monotonic() - started:.2f} s', flush=True)
        return profile

    def run(self, env, provider, config):
        profile = self.install_profile(provider)
        self.accessibility(env)
        app = self.root / 'app'
        app.mkdir()
        backend = 'x11' if provider == 'x11' else 'wayland'
        proc = self.start([self.python, str(FIXTURES / 'desktop.py'), str(app)],
                          dict(env, GDK_BACKEND=backend), 'app.log')
        state = self.wait_for(lambda: read_json(app / 'state.json'), 30, 'fixture window')
        if state['pid'] != proc.pid:
            raise SystemExit('unexpected fixture PID')

        patch = self.root / 'patch.yml'
        patch.write_text(json.dumps([
            {'id': 'computer-use-archlinux', 'config': dict(config, pythonCommand=self.python,
                                                           readOnly=False, autoProvision=False)},
            {'insert': [{'id': 'sway-acceptance', 'name': str(FIXTURES / 'sway-acceptance.mjs')}]},
        ]))
        dsh_env = dict(env, DSH_HOME=str(self.root / 'dsh'), SWAY_ACCEPTANCE_ROOT=str(self.root),
                       SWAY_ACCEPTANCE_PROVIDER=provider)
        self.start(['dsh', '--profile', profile, '--patch', str(patch), '--no-open',
                    '--host', '127.0.0.1', '--port', '0'], dsh_env, 'dsh.log')
        outcome = self.wait_for(lambda: read_json(self.root / 'acceptance.json'), 120, 'acceptance result')
        print(json.dumps(outcome, ensure_ascii=False, indent=2))
        final = read_json(app / 'state.json')
        print('final app state:', json.dumps({k: final[k] for k in ('text', 'count')}, ensure_ascii=False))
        if not accepted(provider, outcome, final):
            raise SystemExit(f'{provider} acceptance failed, see {self.root}')


@contextmanager
def isolated(directory):
    root = Path(directory).resolve()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if any(root.iterdir()):
        raise SystemExit('Use an empty result directory, e.g. "$(mktemp -d)"')
    print('acceptance logs:', root, flush=True)

    # Keep AF_UNIX paths short even when the requested log directory is deep.
    with tempfile.TemporaryDirectory(prefix='cu-', dir='/tmp') as runtime:
        session = Session(root, Path(runtime))
        signals = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        previous = {sig: signal.signal(sig, session.terminate) for sig in signals}
        try:
            yield session
        finally:
            for sig in signals:
                signal.signal(sig, signal.SIG_IGN)
            try:
                session.stop_all()
            finally:
                for sig, handler in previous.items():
                    signal.signal(sig, handler)
