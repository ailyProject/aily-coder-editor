import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { URL } from 'node:url'
import {
  CoderAgentRpcError,
  createCoderAgentRpcRouter,
} from './agentRpcRouter.js'

const context = {
  actor: 'agent',
  actorId: 'subapp-agent-host',
  workspaceRoot: '/tmp/aily-coder-editor-rpc-project',
  developmentMode: 'coder',
}

test('declares Coder library install, localize and remove as external workspace mutations', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../agent/tools.json', import.meta.url), 'utf8'),
  )

  for (const name of ['coder_library_install', 'coder_library_localize', 'coder_library_remove']) {
    const tool = manifest.tools.find(candidate => candidate.name === name)
    assert.equal(tool?.effects?.executionDomain, 'workspace-external-mutation')
  }
  const search = manifest.tools.find(candidate => candidate.name === 'coder_library_search')
  const install = manifest.tools.find(candidate => candidate.name === 'coder_library_install')
  const remove = manifest.tools.find(candidate => candidate.name === 'coder_library_remove')
  const localize = manifest.tools.find(candidate => candidate.name === 'coder_library_localize')
  assert.match(search?.description ?? '', /installedVersion/u)
  assert.match(search?.description ?? '', /managed/u)
  assert.match(search?.description ?? '', /compatibleAlternatives/u)
  assert.equal(install?.inputSchema?.properties?.allowIncompatible?.default, false)
  assert.match(install?.description ?? '', /times out, is skipped, or is unavailable/u)
  assert.match(remove?.description ?? '', /preserving every copy localized under sketch\/libraries/u)
  assert.match(localize?.description ?? '', /sketch\/libraries/u)
  assert.match(remove?.inputSchema?.properties?.version?.description ?? '', /installedVersion/u)
})

test('rejects a Coder library call outside Coder mode', async () => {
  const router = createCoderAgentRpcRouter({ install: async () => ({}) })
  await assert.rejects(
    router.execute({
      method: 'coder.library.install',
      params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0' },
      context: { ...context, developmentMode: 'blockly' },
    }),
    error => error instanceof CoderAgentRpcError && error.code === 'CODER_MODE_REQUIRED',
  )
})

for (const action of ['install', 'remove']) test(`forwards only the authenticated host receipt for the same Coder ${action} transaction`, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'coder-install-receipt-'))
  const bridge = path.join(home, '.aily-blockly', 'cli-bridge')
  const originalPid = process.env.AILY_LIBRARY_HOST_PID
  await mkdir(bridge, { recursive: true })
  await writeFile(path.join(bridge, '14578.json'), JSON.stringify({ pid: 14578, port: 43980, token: 'fixture' }))
  process.env.AILY_LIBRARY_HOST_PID = '14578'
  t.after(async () => {
    if (originalPid === undefined) delete process.env.AILY_LIBRARY_HOST_PID
    else process.env.AILY_LIBRARY_HOST_PID = originalPid
    await rm(home, { recursive: true, force: true })
  })
  t.mock.method(os, 'homedir', () => home)
  const begun = []
  let tracked
  const beforeHashes = { package: `sha256:${'a'.repeat(64)}`, lock: null, npmrc: null, shrinkwrap: null, yarn: null }
  const hashes = { ...beforeHashes, package: `sha256:${'b'.repeat(64)}` }
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const call = JSON.parse(body)
    assert.equal(call.token, 'fixture')
    if (call.operation === 'begin') {
      assert.equal(call.request.requireClean, true)
      assert.equal(call.request.originalRequest.historyTracking, `coder-${action}`)
      tracked = call.request.originalRequest.requestId
      assert.match(tracked, /^env1-[0-9a-f-]{36}$/u)
      begun.push(tracked)
      return { ok: true, json: async () => ({ ok: true, transaction: `tx-${tracked}` }) }
    }
    if (call.operation === 'end') {
      assert.equal(call.transaction, `tx-${tracked}`)
      return { ok: true, json: async () => ({ ok: true, dependencyEnvironment: {
        version: 1, project: context.workspaceRoot, attachment: { root: context.workspaceRoot }, executor: { hostPid: 14578 },
        requestId: begun[0], status: 'completed', current: true, candidateApplied: false, beforeHashes, hashes,
        contents: 'not public',
      } }) }
    }
    assert.equal(call.operation, 'status')
    return { ok: true, json: async () => ({ ok: true, dirty: false }) }
  })
  const router = createCoderAgentRpcRouter({ [action]: async () => ({ name: 'Example' }) })
  const operation = { method: `coder.library.${action}`, context, params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0' } }
  const installed = await router.execute(operation)
  assert.equal(installed.dependencyEnvironment.requestId, begun[0])
  assert.deepEqual(installed.dependencyEnvironment.beforeHashes, beforeHashes)
  assert.deepEqual(installed.dependencyEnvironment.hashes, hashes)
  assert.equal(Object.hasOwn(installed.dependencyEnvironment, 'contents'), false)
  assert.deepEqual(await router.execute(operation), { ok: true, library: { name: 'Example' } })
  assert.notEqual(begun[0], begun[1])
})

test('a failed host abort blocks fallback and retains the original install error', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'coder-abort-receipt-'))
  const bridge = path.join(home, '.aily-blockly', 'cli-bridge')
  const previousPid = process.env.AILY_LIBRARY_HOST_PID
  await mkdir(bridge, { recursive: true })
  await writeFile(path.join(bridge, '14579.json'), JSON.stringify({ pid: 14579, port: 43981, token: 'fixture' }))
  process.env.AILY_LIBRARY_HOST_PID = '14579'
  t.after(async () => {
    if (previousPid === undefined) delete process.env.AILY_LIBRARY_HOST_PID
    else process.env.AILY_LIBRARY_HOST_PID = previousPid
    await rm(home, { recursive: true, force: true })
  })
  t.mock.method(os, 'homedir', () => home)
  let sawAbort = false
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    const call = JSON.parse(body)
    if (call.operation === 'status') return { ok: true, json: async () => ({ ok: true, dirty: false }) }
    if (call.operation === 'begin') return { ok: true, json: async () => ({ ok: true, transaction: 'tx' }) }
    assert.equal(call.operation, 'abort')
    assert.equal(call.transaction, 'tx')
    sawAbort = true
    return { ok: false, json: async () => ({ ok: false, message: 'could not restore dependency state' }) }
  })
  const packageName = '@aily-project/lib-demo'
  const version = '1.0.0'
  const router = createCoderAgentRpcRouter({ install: async () => {
    throw new CoderAgentRpcError('BLOCKLY_LIBRARY_ARCHIVE_MISSING', 'no Coder source', {
      dependencyFailure: { disposition: 'unavailable', packageName, version },
      recovery: { rollback: 'completed', retryable: false },
    })
  } })
  await assert.rejects(router.execute({ method: 'coder.library.install', context,
    params: { libraryRef: 'blockly:' + packageName, version } }), error => {
    assert.equal(error.code, 'BLOCKLY_LIBRARY_ARCHIVE_MISSING')
    assert.match(error.message, /could not restore dependency state/u)
    assert.deepEqual(error.details.dependencyFailure, { disposition: 'blocked', packageName, version })
    assert.deepEqual(error.details.recovery, { rollback: 'failed', retryable: false })
    return true
  })
  assert.equal(sawAbort, true)
})

test('search validates paging and detail before calling the catalog', async () => {
  let calls = 0
  const router = createCoderAgentRpcRouter({ search: async input => {
    calls++
    assert.equal(input.limit, 8)
    return { libraries: [] }
  } })
  for (const params of [{ limit: 0 }, { limit: 51 }, { limit: '8' }, { offset: -1 }, { offset: 1.5 }, { detail: 'invalid' }]) {
    await assert.rejects(router.execute({ method: 'coder.library.search', context, params: { query: 'sensor', ...params } }),
      { code: 'SUBAPP_TOOL_INPUT_INVALID' })
  }
  assert.equal(calls, 0)
  await router.execute({ method: 'coder.library.search', context, params: { query: 'sensor' } })
  assert.equal(calls, 1)
})

test('routes shared Aily searches and mutations by exact library reference', async () => {
  const calls = []
  const operation = name => async input => {
    calls.push({ name, input })
    return { libraryRef: input.libraryRef, sourcePath: '/private/source' }
  }
  const router = createCoderAgentRpcRouter({
    search: async () => ({
      tier: 'preferred',
      libraries: [{ libraryRef: 'blockly:@aily-project/lib-demo', sourcePath: '/private/index' }],
    }),
    install: operation('install'),
    localize: operation('localize'),
    remove: operation('remove'),
  })

  const search = await router.execute({
    method: 'coder.library.search',
    params: { query: 'json' },
    context,
  })
  const install = await router.execute({
    method: 'coder.library.install',
    params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0' },
    context,
  })
  const remove = await router.execute({
    method: 'coder.library.remove',
    params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0' },
    context,
  })
  await router.execute({
    method: 'coder.library.localize',
    params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0', libraryRoot: 'node_modules/@aily-project/lib-demo/src/Demo' },
    context,
  })

  assert.equal(search.tier, 'preferred')
  assert.equal(search.libraries[0].sourcePath, undefined)
  assert.deepEqual(calls.map(call => call.name), ['install', 'remove', 'localize'])
  assert.equal(calls[0].input.workspaceRoot, context.workspaceRoot)
  assert.equal(calls[0].input.libraryRef, 'blockly:@aily-project/lib-demo')
  assert.equal(calls[0].input.version, '1.0.0')
  assert.equal(calls[0].input.allowIncompatible, false)
  assert.equal(install.library.sourcePath, undefined)
  assert.equal(remove.library.sourcePath, undefined)
})

test('forwards an explicit incompatible-library override only when true', async () => {
  const calls = []
  const router = createCoderAgentRpcRouter({
    install: async input => {
      calls.push(input)
      return { compatibilityOverride: input.allowIncompatible }
    },
  })

  const result = await router.execute({
    method: 'coder.library.install',
    params: {
      libraryRef: 'blockly:@aily-project/lib-demo',
      version: '1.0.0',
      allowIncompatible: true,
    },
    context,
  })

  assert.equal(calls[0].allowIncompatible, true)
  assert.equal(result.library.compatibilityOverride, true)
})

test('requires the authenticated generic host Agent context', async () => {
  const router = createCoderAgentRpcRouter({ install: async () => ({}) })
  await assert.rejects(
    router.execute({
      method: 'coder.library.install',
      params: { libraryRef: 'blockly:@aily-project/lib-demo', version: '1.0.0' },
      context: { ...context, actorId: 'model-supplied' },
    }),
    error => error instanceof CoderAgentRpcError && error.code === 'SUBAPP_AGENT_CONTEXT_REQUIRED',
  )
})
