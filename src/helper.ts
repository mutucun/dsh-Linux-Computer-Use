/** One helper invocation against the selected Wayland session. */
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Commands } from './commands.ts'

/** Shipped helper path, resolved from the built entry point. */
export const helperPath = fileURLToPath(new URL('../helper/desktop.py', import.meta.url))

/** Only counters travel with the current operation. Shared workers retain no Agent or frame. */
export class TransportCounts {
  inputWorkerStarts = 0
  keyboardDispatches = 0
  wtypeStarts = 0
  fallbackCount = 0
  ipcRequests = 0
  screencopyRequests = 0
  bufferReuses = 0
  skippedEncodes = 0
  idleProbes = 0
}

export const liveOperations = new AsyncLocalStorage<TransportCounts>()

export function countTransport(key: keyof TransportCounts) {
  const counters = liveOperations.getStore()
  if (counters) counters[key]++
}

/** Run the helper over stdin so no request text reaches a shell command line. */
export type Helper = (request: object, signal: AbortSignal) => Promise<unknown>
export type DisposableHelper = Helper & { dispose(): Promise<void> }

/** Bind one interpreter and command runner into the shared helper interface. */
export function makeHelper(commands: Commands, python: string): Helper {
  return async (request, signal) => JSON.parse(await commands.run([python, helperPath], signal, JSON.stringify(request)))
}
