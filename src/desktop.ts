/** Desktop operations behind one seam, so a new display server is a new implementation. */
import type { DesktopState, Frame } from './state.ts'
import type { WindowRequest } from './windows.ts'

/** One resolved pointer operation, in output-local logical coordinates. */
export interface PointerEvent {
  kind: 'move' | 'click' | 'drag' | 'scroll'
  button: 'left' | 'right' | 'middle'
  axis: 'vertical' | 'horizontal'
  point: { x: number; y: number }
  target?: { x: number; y: number } | undefined
  amount?: number | undefined
  /** Requested delay between a CUA press and its matching release. */
  holdMs?: number
}

/** Optional native transport hints for a live capture. Never used for input authority. */
export interface CaptureHint {
  live?: boolean
  previous?: string
  /** Always copy the frame before comparing. An idle reply is invalid. */
  compare?: string
  damage?: boolean
  guard?: true
  trackChanges?: boolean
}

export interface CaptureMetadata {
  changeMask?: number
  rawDigest?: string
  captureMs?: number
  encodeMs?: number
  bufferReused?: boolean
}

/** Only a completed copy can renew an observation. Idle does not carry an image. */
export type LiveSample = CaptureMetadata & (
  | { kind: 'png'; data: Buffer }
  | { kind: 'unchanged'; rawDigest: string }
  | { kind: 'idle' }
  | { kind: 'guard' }
)

/** Everything the shared tool layer needs from a display server. */
export interface Desktop {
  /** Display server reported in observations and errors. */
  readonly name: string
  /** Actual path used for a completed observation. */
  transport?(): { capture: string; inventory: string }
  /** Optional change hint for live refreshes. Never grants input or bypasses checks. */
  watchChanges?(notify: () => void, windowId?: number): () => void
  /** Verify prerequisites once at startup; returns the capability record to publish. */
  initialize(signal: AbortSignal): Promise<unknown>
  /** A live refresh may only reuse the grant selected on its first capture. */
  prepareCapture?(windowId: number, area: Frame['area'], owner: object | undefined, signal: AbortSignal, grantId?: string): Promise<void>
  ownsGrant?(id: string, owner: object | undefined): boolean
  releaseOwner?(owner: object): Promise<void>
  dispose?(): Promise<void>
  /** Read windows, workspaces and logical outputs. */
  state(signal: AbortSignal, owner?: object, windowId?: number): Promise<DesktopState>
  /** Dispatch one semantic window action; identity has already been rechecked. */
  windowAction(request: WindowRequest, signal: AbortSignal, owner?: object): Promise<void>
  /** Capture exactly this frame and return PNG bytes. */
  capture(frame: Frame, signal: AbortSignal, hint?: CaptureHint): Promise<Buffer>
  /** Private live-session path for backends with native change detection. */
  captureLive?(frame: Frame, signal: AbortSignal, hint: CaptureHint): Promise<LiveSample>
  /** Optional metadata from the most recent native capture. */
  captureMeta?(): CaptureMetadata
  /** Move and press at an already-mapped logical point. */
  pointer(event: PointerEvent, frame: Frame, signal: AbortSignal): Promise<void>
  /** Prepare without dispatching. The backend rechecks focus and read-only after setup. */
  prepareKeyboard?(action: { kind: 'text'; text: string } | { kind: 'key'; key: string; modifiers: string[] },
    signal: AbortSignal): Promise<(() => Promise<void>) | undefined> | undefined
  /** Type literal text into the focused surface. */
  type(text: string, signal: AbortSignal, frame: Frame): Promise<void>
  /** Press one key with modifiers. */
  key(key: string, modifiers: string[], signal: AbortSignal, frame: Frame): Promise<void>
  /** Read a bounded accessibility tree; the caller validates the payload. */
  tree(request: object, signal: AbortSignal): Promise<unknown>
  /** Invoke one advertised accessibility action; the caller validates the payload. */
  activate(request: object, signal: AbortSignal): Promise<unknown>
}
