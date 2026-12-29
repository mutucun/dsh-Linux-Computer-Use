"""Run Sway, nested niri or generic Wayland on a disposable headless Sway."""
import argparse

from acceptance import isolated

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--install-only', action='store_true', help='prepare and verify a temporary DSH profile without starting a display')
parser.add_argument('directory', help='empty directory for the verdict and logs')
parser.add_argument('--compositor', choices=('sway', 'niri', 'generic'), default='sway')
parser.add_argument('--capture', choices=('auto', 'grim', 'screencopy'), default='auto')
parser.add_argument('--batch-check', action='store_true', help='also check three live pointer moves and capture statistics')
parser.add_argument('--observe-check', action='store_true', help='check cropped capture, window and element waits and stable frames')
parser.add_argument('--keyboard-check', action='store_true', help='also check opt-in persistent virtual keyboard input')
args = parser.parse_args()
if args.observe_check and args.compositor == 'generic':
    parser.error('The element check requires a window with an AT-SPI identity')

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
    if args.batch_check:
        env['SWAY_ACCEPTANCE_BATCH'] = '1'
    if args.observe_check:
        env['SWAY_ACCEPTANCE_OBSERVE'] = '1'
    if args.keyboard_check:
        env['SWAY_ACCEPTANCE_KEYBOARD'] = '1'
    config = {'waylandCapture': args.capture}
    if args.keyboard_check:
        config['waylandKeyboard'] = 'persistent'
    if generic:
        config['compositor'] = 'generic'
    session.run(env, args.compositor, config)
