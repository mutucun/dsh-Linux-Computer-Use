/** KDE window projection, adapted from zhdzh-good's PR #5. No cached observations. */
import { z } from 'zod'
import { windowOnOutput } from '../windows.ts'
import { targetId } from './generic.ts'
import type { DesktopState } from '../state.ts'

const coordinate = z.number().int().min(-2147483648).max(2147483647)
const size = z.number().int().positive().max(2147483647)
const point = { x: coordinate, y: coordinate }
const rect = { ...point, width: size, height: size }
const text = z.string().max(512)
const Item = z.object({ ...rect, uuid: z.guid(), appId: text.min(1), title: text, pid: size,
  active: z.boolean(), clear: z.boolean() })
const Inventory = z.object({ output: z.object({ ...rect, name: text.min(1) }), desktop: text.min(1), activity: text,
  windows: z.array(Item).max(512), cursor: z.object(point).nullable() })
export type KWinTarget = z.infer<typeof Item>

/** Only publish the current desktop on the one monitor selected in this grant. */
export function projectKWin(raw: unknown, grant: { sessionId: string; width: number; height: number; position?: number[] | undefined }) {
  const parsed = Inventory.safeParse(raw)
  if (!parsed.success) return
  const { output, desktop, activity, windows: items, cursor } = parsed.data
  if (!grant.position || output.width !== grant.width || output.height !== grant.height ||
      output.x !== grant.position[0] || output.y !== grant.position[1]) return
  const targets = new Map<number, KWinTarget>()
  const windows: DesktopState['windows'] = []
  const scope = JSON.stringify([grant.sessionId, output.name, output.x, output.y, desktop, activity])
  const workspaceId = targetId('kwin-desktop', scope)
  const inside = (x: number, y: number, w = 1, h = 1) => x >= output.x && y >= output.y &&
    x + w <= output.x + grant.width && y + h <= output.y + grant.height
  if (items.filter(item => item.active).length > 1) return
  for (const item of items) {
    const id = targetId('kwin', scope + item.uuid.toLowerCase())
    if (targets.has(id) || !inside(item.x, item.y, item.width, item.height)) return
    targets.set(id, item)
    windows.push({ ...windowOnOutput({ id, title: item.title, appId: item.appId, pid: item.pid, workspaceId,
      focused: item.active, output, rect: item }), targetKind: 'kwin', sessionId: grant.sessionId, visible: item.clear })
  }
  const pointer = cursor && inside(cursor.x, cursor.y) ? ` cursor=(${cursor.x - output.x},${cursor.y - output.y})` : ''
  return { targets, windows, workspace: { id: workspaceId, idx: 1, name: null, output: 'Shared monitor', is_active: true },
    notice: `KWin: ${windows.length} window(s) on the selected monitor.${pointer} Focus an unobstructed window before capture.` }
}
