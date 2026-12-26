import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const manualRequests = new AsyncLocalStorage()

export function hasHostLibrarySession() {
  return /^\d+$/u.test(process.env.AILY_LIBRARY_HOST_PID ?? '')
}

export function isManualLibraryRequest() {
  return hasHostLibrarySession() && !!manualRequests.getStore() && !manualRequests.getStore()?.persisted
}

// Only the editor HTTP API opts in. Agent RPC keeps its persisted/history semantics.
export function withManualLibraryRequest(task) {
  return manualRequests.run(true, task)
}

export async function hostLibraryRequest(operation, projectPath, request) {
  const pid = process.env.AILY_LIBRARY_HOST_PID
  if (!hasHostLibrarySession()) throw new Error('Aily library host is unavailable')
  const bridge = JSON.parse(await readFile(path.join(os.homedir(), '.aily-blockly', 'cli-bridge', `${pid}.json`), 'utf8'))
  if (bridge.pid !== Number(pid) || !Number.isInteger(bridge.port) || !bridge.token) throw new Error('Invalid Aily library host')
  const response = await globalThis.fetch(`http://127.0.0.1:${bridge.port}/command`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: bridge.token, action: 'library-dependencies', operation, projectPath, request,
      transaction: manualRequests.getStore()?.transaction }),
  })
  const result = await response.json()
  if (!response.ok || !result.ok) {
    throw Object.assign(new Error(result.message || 'Aily library operation failed'), {
      code: result.errorCode ?? result.code,
      details: result.details,
    })
  }
  return result
}

export async function withHostLibraryTransaction(projectRoot, task, persisted = false, recover) {
  return (await runHostLibraryTransaction(projectRoot, task, persisted, recover)).result
}

export function withHostLibraryChange(projectRoot, action, task) {
  return runHostLibraryTransaction(projectRoot, task, true, undefined, {
    requestId: `env1-${randomUUID()}`,
    historyTracking: `coder-${action}`,
  })
}

async function runHostLibraryTransaction(projectRoot, task, persisted, recover, originalRequest) {
  if (!hasHostLibrarySession()) return { result: await task() }
  if (persisted) await assertSavedLibrarySession(projectRoot)
  let transaction
  try {
    ({ transaction } = await hostLibraryRequest('begin', projectRoot, {
      requireClean: persisted,
      ...(originalRequest ? { originalRequest } : {}),
    }))
  }
  catch (error) {
    if (error.message.includes('LIBRARY_CHANGES_UNSAVED')) error.code = 'LIBRARY_CHANGES_UNSAVED'
    throw error
  }
  return manualRequests.run({ transaction, persisted }, async () => {
    try {
      const result = await task()
      const { dependencyEnvironment } = await hostLibraryRequest('end', projectRoot)
      if (!originalRequest || dependencyEnvironment?.requestId !== originalRequest.requestId
        || dependencyEnvironment.status !== 'completed' || dependencyEnvironment.current !== true) return { result }

      const { version, project, attachment, executor, requestId, status, current, candidateApplied, beforeHashes, hashes }
        = dependencyEnvironment
      return { result, dependencyEnvironment: { version, project, attachment, executor, requestId, status, current,
        candidateApplied, beforeHashes, hashes } }
    } catch (error) {
      try {
        await hostLibraryRequest('abort', projectRoot)
        await recover?.()
      }
      catch (rollback) {
        const details = error.details
        throw Object.assign(new AggregateError([error, rollback], `${error.message}; 库还原失败: ${rollback.message}`), {
          code: error.code ?? 'CODER_LIBRARY_ROLLBACK_FAILED',
          details: {
            ...details,
            ...(details?.dependencyFailure ? { dependencyFailure: { ...details.dependencyFailure, disposition: 'blocked' } } : {}),
            recovery: { ...details?.recovery, rollback: 'failed', retryable: false },
          },
        })
      }
      throw error
    }
  })
}

export async function readProjectManifest(projectRoot) {
  if (hasHostLibrarySession()) return (await hostLibraryRequest('status', projectRoot)).manifest
  return JSON.parse(await readFile(path.join(projectRoot, 'package.json'), 'utf8'))
}

export async function assertSavedLibrarySession(projectRoot) {
  if (!hasHostLibrarySession() || isManualLibraryRequest() || manualRequests.getStore()?.persisted) return
  const status = await hostLibraryRequest('status', projectRoot)
  if (status.dirty || status.busy) {
    const error = new Error('请先保存或放弃手动库变更，再使用 Aily Chat 修改项目库。')
    error.code = 'LIBRARY_CHANGES_UNSAVED'
    throw error
  }
}
