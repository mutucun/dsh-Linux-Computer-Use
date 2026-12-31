/** Compositor selection, session environment and provider activation. */
import { createRequire } from 'node:module'
import { isAbsolute } from 'node:path'
import type { Context, Fiber } from '@deepseek-ai/cordis'
import LocalSubprocess from '@deepseek-ai/dsh-subprocess-local'
import type {} from '@deepseek-ai/dsh-computer-use'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-tools'
import { Config } from './config.ts'

import { LocalCommands } from './commands.ts'
import { DesktopBackend } from './backend.ts'
import { makeHelper, type DisposableHelper } from './helper.ts'
import { makeInputHelper } from './input-worker.ts'
import { createTools } from './tools.ts'
import { resolvePython } from './python.ts'
import { WaylandDesktop } from './desktops/wayland.ts'
import { ScreencopyWorker } from './desktops/screencopy.ts'
import { PortalConnection, PortalDesktop } from './desktops/portal.ts'
import { X11Desktop } from './desktops/x11.ts'
import { GenericWindows } from './windows/generic.ts'
import type { Desktop } from './desktop.ts'
import { HyprlandWindows } from './windows/hyprland.ts'
import { NiriWindows } from './windows/niri.ts'
import { SwayWindows } from './windows/sway.ts'
import type { Compositor, WindowLayer } from './windows.ts'

export { Config } from './config.ts'
/** Cordis plugin identity. */
export const name = 'niri'
/** Screenshots are durable from the first activation, not optional base64 fallbacks. */
export const inject = ['computerUse', 'tools', 'attachments', 'systemPrompt']

// Only declared peers may be visible from the profile. Check for the preset plugin
// alongside the resolved Host CUA peer, without loading or mounting it globally.
function cuaMode(ctx: Context): 'preset' | 'raw' | undefined {
  if (ctx.get('agents') === undefined || ctx.get('userQuestions') === undefined) return
  let entry: string | undefined
  try {
    entry = import.meta.resolve('@deepseek-ai/dsh-cua')
    createRequire(entry).resolve('@deepseek-ai/dsh-tool-cua')
    return 'preset'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') throw error
    return entry && ctx.get('ptcRuntime') !== undefined ? 'raw' : undefined
  }
}

/** Explicit deployment settings take precedence over a nested display. */
export function detectDesktop(config: Config, env: NodeJS.ProcessEnv): 'wayland' | 'x11' {
  if (config.desktop !== 'auto') return config.desktop
  // Explicit configuration wins: a session started outside the desktop shell may
  // have neither variable exported even though the target is known.
  if (config.waylandDisplay || config.compositor !== 'auto' || config.socketPath) return 'wayland'
  if (config.display) return 'x11'
  if (env.WAYLAND_DISPLAY) return 'wayland'
  if (env.XDG_SESSION_TYPE === 'wayland' && env.DBUS_SESSION_BUS_ADDRESS) return 'wayland'
  if (env.DISPLAY) return 'x11'
  throw new Error('Cannot detect the display server; set desktop to wayland or x11, or provide WAYLAND_DISPLAY or DISPLAY')
}

export function detectCompositor(config: Config, env: NodeJS.ProcessEnv): Compositor {
  if (config.compositor !== 'auto') return config.compositor
  if (config.socketPath ?? env.NIRI_SOCKET) return 'niri'
  if (env.SWAYSOCK) return 'sway'
  if (env.HYPRLAND_INSTANCE_SIGNATURE) return 'hyprland'
  if (env.XDG_CURRENT_DESKTOP?.split(':').some(value => /^(gnome|kde|plasma)$/iu.test(value))) return 'portal'
  if (config.waylandDisplay || env.WAYLAND_DISPLAY) return 'generic'
  if (env.XDG_SESSION_TYPE === 'wayland' && env.DBUS_SESSION_BUS_ADDRESS) return 'portal'
  throw new Error('Cannot detect the compositor; provide WAYLAND_DISPLAY or choose compositor: portal')
}

/** Resolve the session variables the helper and window layer need.
 * @param config - validated plugin settings.
 * @param env - launch environment, supplied explicitly by tests.
 * @param compositor - window layer selected for this deployment.
 * @returns local session environment passed through the subprocess scrubber.
 */
export function sessionEnvironment(config: Config, env: NodeJS.ProcessEnv, compositor: Compositor, desktop: 'wayland' | 'x11' = 'wayland'): Record<string, string> {
  const display = config.waylandDisplay ?? env.WAYLAND_DISPLAY
  const runtime = config.runtimeDir ?? env.XDG_RUNTIME_DIR
  const bus = config.dbusAddress ?? env.DBUS_SESSION_BUS_ADDRESS
  const session: Record<string, string> = {}
  if (bus) session.DBUS_SESSION_BUS_ADDRESS = bus
  if (runtime && isAbsolute(runtime)) session.XDG_RUNTIME_DIR = runtime
  if (env.AT_SPI_BUS_ADDRESS && !config.dbusAddress) session.AT_SPI_BUS_ADDRESS = env.AT_SPI_BUS_ADDRESS
  // wtype decodes text with the process locale: without a UTF-8 locale non-ASCII input fails silently.
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE'] as const) {
    const value = env[key]
    if (value) session[key] = value
  }
  if (session.LANG === undefined && session.LC_ALL === undefined && session.LC_CTYPE === undefined) session.LC_CTYPE = 'C.UTF-8'
  if (desktop === 'x11') {
    const screen = config.display ?? env.DISPLAY
    if (!screen) throw new Error('Set display or DISPLAY for the target X11 session')
    session.DISPLAY = screen
    if (env.XAUTHORITY) session.XAUTHORITY = env.XAUTHORITY
    return session
  }
  if (compositor === 'portal') return session
  if (!display || !runtime || !isAbsolute(runtime)) throw new Error('Set waylandDisplay/WAYLAND_DISPLAY and absolute runtimeDir/XDG_RUNTIME_DIR')
  session.WAYLAND_DISPLAY = display
  if (compositor === 'niri') {
    const socket = config.socketPath ?? env.NIRI_SOCKET
    if (!socket || !isAbsolute(socket)) throw new Error('Set an absolute socketPath or NIRI_SOCKET for the target niri session')
    session.NIRI_SOCKET = socket
  }
  if (compositor === 'sway' && env.SWAYSOCK) session.SWAYSOCK = env.SWAYSOCK
  if (compositor === 'hyprland' && env.HYPRLAND_INSTANCE_SIGNATURE) session.HYPRLAND_INSTANCE_SIGNATURE = env.HYPRLAND_INSTANCE_SIGNATURE
  return session
}

function windowLayer(compositor: Exclude<Compositor, 'portal'>, commands: LocalCommands, config: Config, helper: ReturnType<typeof makeHelper>, socketPath?: string): WindowLayer {
  if (compositor === 'niri') return new NiriWindows(commands, config, helper, socketPath, config.niriEvents !== false)
  if (compositor === 'sway') return new SwayWindows(commands, config)
  if (compositor === 'generic') return new GenericWindows(helper)
  return new HyprlandWindows(commands, config)
}

/** X11 and portal deployments never provision Python Wayland bindings. */
async function createDesktop(kind: 'wayland' | 'x11', compositor: Compositor, config: Config, commands: LocalCommands, signal: AbortSignal, socketPath?: string): Promise<Desktop> {
  const system = config.pythonCommand === 'auto' ? 'python3' : config.pythonCommand
  if (kind === 'x11') return new X11Desktop(commands, config, makeHelper(commands, system))
  const portal = () => new PortalDesktop(config, () => new PortalConnection(commands, system, config.maxOutputBytes), makeHelper(commands, system))
  if (compositor === 'portal') return portal()
  let python
  try {
    python = await resolvePython({ config, commands, env: process.env, signal, optionalAccessibility: true })
  } catch (error) {
    if (compositor === 'generic' && config.compositor === 'auto') return portal()
    throw error
  }
  const baseHelper = makeHelper(commands, python.command)
  const inputHelper = makeInputHelper(commands, python.command, config)
  let inputWorker = false
  const helper: DisposableHelper = Object.assign(async (request: object, signal: AbortSignal) => {
    if ((request as { operation?: unknown }).operation === 'probe') {
      const result = await baseHelper(request, signal)
      inputWorker = (result as { inputWorker?: unknown } | null)?.inputWorker === true
      return result
    }
    return inputWorker ? inputHelper(request, signal) : baseHelper(request, signal)
  }, { dispose: () => inputHelper.dispose() })
  if (compositor === 'generic' && config.compositor === 'auto' && config.allowedAppIds.length === 0) {
    const result = await helper({ operation: 'probe', accessibility: false }, AbortSignal.any([signal, AbortSignal.timeout(config.commandTimeoutMs)]))
    if (!(result as { protocols?: Record<string, number> }).protocols?.zwlr_screencopy_manager_v1) return portal()
  }
  return new WaylandDesktop(commands, config, helper, windowLayer(compositor, commands, config, helper, socketPath),
    () => new ScreencopyWorker(commands, python.command, config.maxImageBytes))
}

/** Activate a local provider; unloading cancels and joins queued and active work before releasing ownership.
 * @param ctx - Harness composition context.
 * @param config - paths, budgets and live input/exposure settings.
 * @returns after protocol discovery and all tool registrations succeed.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (process.platform !== 'linux') throw new Error('This plugin requires a Linux graphical session')
  const desktopKind = detectDesktop(config, process.env)
  const compositor: Compositor = desktopKind === 'x11' ? 'generic' : detectCompositor(config, process.env)
  const env = sessionEnvironment(config, process.env, compositor, desktopKind)
  const lifetime = new AbortController()
  let child: Fiber | undefined
  // Startup may still be awaiting a child when Cordis begins parent disposal.
  // oxlint-disable-next-line typescript/no-misused-promises -- Cordis contains observer errors; the ordered effect joins disposal.
  ctx.on('internal/plugin', fiber => {
    if (fiber !== ctx.fiber || fiber.uid !== null) return
    lifetime.abort(new Error('Computer-use provider unloaded'))
    return child?.dispose()
  }, { global: true })
  // Modern CUA owns a private runtime. A shared ptcRuntime is only required by older hosts.
  const mode = cuaMode(ctx)
  if (!mode && !config.legacyTools) {
    throw new Error('Official CUA is unavailable. Enable legacyTools or load the required Host services.')
  }
  ctx.effect(function* () {
    if (!mode) yield ctx.computerUse.register((desktopKind === 'x11' ? 'x11' : compositor) as Parameters<Context['computerUse']['register']>[0])
    child = ctx.plugin({ name: 'computer-use-session', inject, async apply(inner: Context) {
      inner.on('internal/plugin', fiber => {
        if (fiber === inner.fiber && fiber.uid === null) lifetime.abort(new Error('Computer-use provider unloaded'))
      }, { global: true })
      const local = inner.isolate('subprocess')
      const subprocess = local.plugin(LocalSubprocess)
      let backend: DesktopBackend | undefined
      inner.effect(function* () {
        yield subprocess.dispose
        yield async () => { await backend?.dispose() }
      }, 'computer-use.local-runtime')
      try {
        await subprocess.await()
        const runtime = local.get('subprocess')
        if (runtime === undefined) throw new Error('Local subprocess provider did not activate')
        const commands = new LocalCommands(runtime, config, env)
        const desktop = await createDesktop(desktopKind, compositor, config, commands, lifetime.signal, env.NIRI_SOCKET)
        backend = new DesktopBackend(commands, config, inner.attachments, desktop)
        const activeBackend = backend
        const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(config.commandTimeoutMs)])
        await backend.initialize(signal)
        signal.throwIfAborted()
        // The official CUA surface exists only in DSH 0.3+. Keep the legacy
        // provider usable on older DSH releases by loading it lazily.
        if (mode) {
          const { installLinuxCua } = await import('./cua-linux.ts')
          // DSH 0.4 CUA reads ctx.agents from its callbacks. Keep the outer
          // inject list compatible with older hosts that have no agents
          // service by installing CUA in a child that injects agents.
          const cua = inner.inject(['agents', 'userQuestions'], async cuaContext => {
            await installLinuxCua(cuaContext, { backend: activeBackend, config, presetTools: mode === 'preset' })
          })
          await cua.await()
        }
        if (config.legacyTools) {
          for (const definition of createTools(backend)) inner.effect(() => inner.tools.register(definition))
        }
      } catch (error) {
        if (!lifetime.signal.aborted) throw error
      }
    } })
    yield child.dispose
  }, 'computer-use.session')
  await child?.await()
}
