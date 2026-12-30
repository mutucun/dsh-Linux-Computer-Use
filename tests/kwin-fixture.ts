/** A private Portal transport. Keep the real backend, snapshots, queue and live sessions. */
import { writeFile } from 'node:fs/promises'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { DesktopBackend } from '../src/backend.ts'
import { Config } from '../src/config.ts'
import { PortalDesktop } from '../src/desktops/portal.ts'

export function portalFixture(enabled = true, shell = 'KDE') {
  const requests: Record<string, any>[] = []
  const window = { uuid: '11111111-2222-4333-8444-555555555555', title: 'Editor', appId: 'org.test.Editor',
    pid: 42, active: true, clear: true, x: -1260, y: 75, width: 640, height: 420 }
  const inventory = { output: { name: 'Left', x: -1280, y: 45, width: 1280, height: 720 },
    desktop: 'first', activity: '', cursor: { x: -1200, y: 115 }, windows: [window] }
  const fixture = { active: true, readOnly: false, closed: 0, bound: true, inventory: inventory as unknown,
    onCapture: () => {}, onFocus: () => {} }
  const config = { ...Config({ kdeWindows: enabled, accessibility: false }), readOnly: { get: () => fixture.readOnly } }
  const connect = () => ({
    async request(message: Record<string, any>) {
      requests.push(message)
      switch (message.operation) {
        case 'probe': return { screencast: true, remoteDesktop: true, pointer: true, keyboard: true }
        case 'open': return { width: 1280, height: 720, pointer: message.input, keyboard: message.input,
          ...(message.kdeWindows && fixture.bound ? { position: [-1280, 45] } : {}) }
        case 'status': return { active: fixture.active, ...(message.windows ? { kwin: structuredClone(fixture.inventory) } : {}) }
        case 'capture': {
          const header = Buffer.alloc(24)
          header.write('89504e470d0a1a0a0000000d49484452', 'hex')
          header.writeUInt32BE((message.region?.width ?? 1280) * 2, 16)
          header.writeUInt32BE((message.region?.height ?? 720) * 2, 20)
          await writeFile(message.path, header)
          fixture.onCapture()
          return { captured: true }
        }
        case 'focus': fixture.onFocus(); return { dispatched: true }
        case 'pointer': case 'type': case 'key': return { dispatched: true }
        default: throw new Error('Unexpected portal operation')
      }
    },
    async close() { fixture.closed++ },
  })
  const portal = new PortalDesktop(config, connect, async () => { throw new Error('Unexpected AT-SPI call') }, shell)
  const store = { saveImage: async ({ data }: { data: Buffer }) => ({ attachmentId: 'fixture', bytes: data.length,
    mediaType: 'image/png', width: data.readUInt32BE(16), height: data.readUInt32BE(20) }) } as unknown as AttachmentStore
  const backend = new DesktopBackend({ run: async () => { throw new Error('No commands expected') } }, config, store, portal)
  const signal = AbortSignal.timeout(5000), owner = {}
  const share = (agent = owner) => backend.capture(0, agent, signal, 'output')
  const state = (agent = owner) => backend.state(signal, agent)
  return { backend, config, owner, signal, share, state, requests, fixture, inventory, window }
}
