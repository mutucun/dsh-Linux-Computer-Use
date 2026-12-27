/** Validated desktop input operations shared by the backend and live sessions. */
import { z } from 'zod'
import { checkPoint } from './state.ts'

/** Scroll distance in Input.amount that corresponds to one wheel line. */
export const SCROLL_UNITS_PER_LINE = 100

/**
 * Convert a signed scroll amount in scroll pixels into whole wheel steps.
 * @param amount - scroll distance; positive reveals content below or to the right.
 * @returns signed wheel steps, zero only for a zero amount, and at least one step for any other amount.
 */
export function scrollSteps(amount: number): number {
  if (amount === 0) return 0
  return Math.max(1, Math.round(Math.abs(amount) / SCROLL_UNITS_PER_LINE)) * Math.sign(amount)
}

/** One validated input operation; no raw shell or compositor command is accepted. */
export const Input = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string().min(1) }),
  z.object({ kind: z.literal('key'), key: z.string().regex(/^[A-Za-z0-9_]+$/u).max(64), modifiers: z.array(z.enum(['ctrl', 'alt', 'shift', 'logo', 'altgr'])).max(5).default([]) }),
  ...(['move', 'click', 'drag', 'scroll'] as const).map(kind => z.object({ kind: z.literal(kind), x: z.number().finite(), y: z.number().finite(),
    button: z.enum(['left', 'right', 'middle']).default('left'), toX: z.number().finite().optional(), toY: z.number().finite().optional(),
    axis: z.enum(['vertical', 'horizontal']).default('vertical'),
    amount: z.number().min(-1000).max(1000).describe('Scroll distance in scroll pixels (100 units = one wheel line); positive scrolls down or right.').optional() })),
])

/** Validate all constraints known from the supplied image before any side effects. */
export function checkInput(action: z.infer<typeof Input>, image: { width: number; height: number }, maxTextLength: number) {
  if (action.kind === 'text' && (action.text.length > maxTextLength || action.text.includes('\0'))) throw new Error('Text is too long or contains NUL')
  if (!('x' in action)) return
  checkPoint(image, action.x, action.y)
  if (action.kind === 'scroll' && action.amount === undefined) throw new Error('Scroll requires amount')
  if (action.kind === 'drag') {
    if (action.toX === undefined || action.toY === undefined) throw new Error('Drag requires toX and toY')
    checkPoint(image, action.toX, action.toY)
  }
}
