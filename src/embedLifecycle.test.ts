import assert from 'node:assert/strict'
import test from 'node:test'
import {
  announceAilyCoderReadyProtocol,
  announceAilyCoderWorkbenchReady
} from './embedLifecycle.js'

test('only local editor readiness adds source capabilities to the v1 handshake', async () => {
  const messages: unknown[] = []
  Object.assign(globalThis, {
    window: { parent: { postMessage: (value: unknown) => messages.push(value) } },
    requestAnimationFrame: (callback: FrameRequestCallback) => callback(0)
  })
  try {
    announceAilyCoderReadyProtocol()
    await announceAilyCoderWorkbenchReady(false)
    await announceAilyCoderWorkbenchReady(true)
    assert.deepEqual(messages, [
      { channel: 'aily-coder-editor-ready-protocol', version: 1 },
      { channel: 'aily-coder-editor-ready', version: 1 },
      { channel: 'aily-coder-editor-ready', version: 1, sourceCapabilities: { fileProbe: 1, bufferEdit: 1 } }
    ])
  } finally {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
  }
})
