/** Read-only bounded sampling. Only individual observations take the desktop queue. */
import { z } from 'zod'
import type { DesktopBackend } from './backend.ts'
import { windowVisibility } from './state.ts'
import { liveOperations } from './helper.ts'

const timing = {
  timeoutMs: z.number().int().min(50).max(20_000).default(3_000),
  intervalMs: z.number().int().min(50).max(2_000).default(150),
}
const label = z.string().trim().min(1).max(512)
export const WindowWait = z.strictObject({ ...timing, kind: z.literal('windowVisible'), appId: label.optional(),
  title: label.optional(), windowId: z.number().int().nonnegative().optional(), focused: z.boolean().optional() })
  .refine(value => value.appId !== undefined || value.title !== undefined || value.windowId !== undefined,
    'Provide appId, title or windowId')
export const WaitCondition = z.discriminatedUnion('kind', [WindowWait,
  z.strictObject({ ...timing, kind: z.literal('elementVisible'), name: label.optional(), role: label.optional() })
    .refine(value => Boolean(value.name || value.role), 'Provide name or role'),
  z.strictObject({ ...timing, kind: z.literal('stable'), stableMs: z.number().int().min(50).max(10_000).default(300) })
    .refine(value => value.stableMs < value.timeoutMs && value.intervalMs < value.timeoutMs, 'Allow time for two stability samples'),
  z.strictObject({ ...timing, kind: z.literal('changed') }),
])
type Condition = z.infer<typeof WaitCondition>

function pause(ms: number, signal: AbortSignal) {
  signal.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve() }, ms)
    const cancel = () => { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function waitFor(backend: DesktopBackend, owner: object | undefined, signal: AbortSignal,
  condition: Condition, sessionId?: string, previousMarker?: string) {
  if (!sessionId && condition.kind !== 'windowVisible') throw new Error('This condition requires sessionId')
  const initial = sessionId ? backend.live.observation(sessionId, owner) : undefined
  const lifetime = AbortSignal.any([signal, backend.queue.signal, ...(initial ? [initial.signal] : [])])
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('Observation deadline reached')), condition.timeoutMs)
  const budget = AbortSignal.any([lifetime, deadline.signal])
  const start = performance.now()
  let attempts = 0, stableSince = 0, last: string | undefined, windowId: number | undefined
  let truncated = false
  const report = (matched: boolean) => ({ kind: condition.kind, matched, timedOut: !matched, attempts,
    elapsedMs: Math.round(performance.now() - start), ...(windowId !== undefined && matched ? { windowId } : {}),
    ...(truncated ? { truncated: true } : {}) })
  try {
    while (performance.now() - start < condition.timeoutMs) {
      const matched = await backend.queue.run(budget, async current => {
        if (sessionId && backend.live.observation(sessionId, owner).actions !== initial?.actions) {
          throw new Error('Another batch changed this session during the wait')
        }
        attempts++
        if (condition.kind === 'windowVisible') {
          const state = await (initial ? liveOperations.run(initial.counters, () => backend.state(current, owner)) : backend.state(current, owner))
          const matches = state.windows.filter(w => (condition.windowId === undefined || w.id === condition.windowId) &&
            (condition.appId === undefined || w.app_id === condition.appId) && (condition.title === undefined || w.title === condition.title) &&
            (condition.focused === undefined || w.is_focused === condition.focused) && windowVisibility(state, w).isOnScreen)
          if (matches.length === 1) windowId = matches[0]!.id
          if (matches.length && sessionId) await backend.live.frame(sessionId, owner, current, true)
          return matches.length > 0
        }
        if (condition.kind === 'elementVisible') {
          const tree = await liveOperations.run(initial!.counters, () => backend.visibleElements(initial!.windowId, current))
          truncated ||= tree.truncated
          const found = tree.nodes.some(node => (!condition.name || node.name === condition.name) &&
            (!condition.role || node.role === condition.role))
          if (found) await backend.live.frame(sessionId!, owner, current, true)
          return found
        }
        if (attempts === 1 && condition.kind === 'changed' && previousMarker && initial!.marker !== previousMarker &&
            backend.live.currentFrame(sessionId!, owner)) return true
        await backend.live.frame(sessionId!, owner, current, true)
        const { marker } = backend.live.observation(sessionId!, owner)
        if (condition.kind === 'changed') return marker !== (previousMarker ?? initial!.marker)
        const now = performance.now()
        if (last !== marker) { last = marker; stableSince = now }
        return now - stableSince >= condition.stableMs
      })
      budget.throwIfAborted()
      if (performance.now() - start >= condition.timeoutMs) break
      if (matched) return report(true)
      await pause(condition.intervalMs, budget)
    }
  } catch (error) {
    lifetime.throwIfAborted()
    if (!deadline.signal.aborted) throw error
  } finally { clearTimeout(timer) }
  return report(false)
}
