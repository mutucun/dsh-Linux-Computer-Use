"""Run Sway, nested niri or generic Wayland on a disposable headless Sway."""
import argparse

from acceptance import isolated

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--install-only', action='store_true', help='prepare and verify a temporary DSH profile without starting a display')
parser.add_argument('directory', help='empty directory for the verdict and logs')
parser.add_argument('--compositor', choices=('sway', 'niri', 'generic'), default='sway')
parser.add_argument('--capture', choices=('auto', 'grim', 'screencopy'), default='auto')
args = parser.parse_args()

with isolated(args.directory) as session:
    session.install_profile(args.compositor)
    if args.install_only:
        raise SystemExit(0)
    # The sole borderless client fills the scale-1 output. Its button coordinates
    # are therefore also output pixels when the generic provider lacks geometry.
    generic = args.compositor == 'generic'
    env = session.niri() if args.compositor == 'niri' else session.sway(borderless=generic)
    if generic:
        env.pop('SWAYSOCK')
    env['SWAY_ACCEPTANCE_CAPTURE'] = args.capture
    config = {'waylandCapture': args.capture}
    if generic:
        config['compositor'] = 'generic'
    session.run(env, args.compositor, config)
