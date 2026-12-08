import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collapseNativeFsWatchPaths,
  isCaseSensitiveNativeFsRoot,
  isWorkspaceHistoryTemporaryFile,
  NativeFsWatchEchoSuppressor,
  resolveNativeFsWatchRefreshPaths,
  resolveNativeFsWatchTargetPath
} from './nativeFsWatchEvent.js'

test('keeps nested recursive watcher paths relative to the workspace root', () => {
  assert.equal(
    resolveNativeFsWatchTargetPath('/workspace/demo', {
      eventType: 'change',
      filename: '.log/app/latest.log'
    }),
    '/workspace/demo/.log/app/latest.log'
  )
})

test('normalizes the macOS synthetic workspace-name event back to the root', () => {
  assert.equal(
    resolveNativeFsWatchTargetPath('/workspace/demo', {
      eventType: 'change',
      filename: 'demo'
    }),
    '/workspace/demo'
  )
})

test('preserves a possible same-named child on rename events', () => {
  assert.equal(
    resolveNativeFsWatchTargetPath('/workspace/demo', {
      eventType: 'rename',
      filename: 'demo'
    }),
    '/workspace/demo/demo'
  )
})

test('refreshes both an atomically replaced file and its parent directory', () => {
  assert.deepEqual(
    resolveNativeFsWatchRefreshPaths('C:\\work\\device-a', {
      eventType: 'rename',
      filename: 'sketch\\src\\main.cpp'
    }),
    ['C:/work/device-a/sketch/src/main.cpp', 'C:/work/device-a/sketch/src']
  )
})

test('filters only History staging names and retains the final source rename', () => {
  const root = '/workspace/demo'
  for (const filename of ['sketch/src/main.cpp.aily-vfs-14759-708b013d', 'sketch/src/.aily-vfs-14759-708b013d.tmp']) {
    assert.equal(isWorkspaceHistoryTemporaryFile(filename), true)
    assert.deepEqual(resolveNativeFsWatchRefreshPaths(root, { eventType: 'rename', filename }), [])
  }
  for (const name of ['notes.aily-vfs-backup', 'main.cpp.aily-vfs-14759-708b013d.txt', 'main.cpp']) {
    assert.equal(isWorkspaceHistoryTemporaryFile(name), false)
  }
  assert.deepEqual(resolveNativeFsWatchRefreshPaths(root, { eventType: 'rename', filename: 'sketch/src/main.cpp' }), [
    root + '/sketch/src/main.cpp',
    root + '/sketch/src'
  ])
})

test('does not advertise case-sensitive paths for Windows drive roots', () => {
  assert.equal(isCaseSensitiveNativeFsRoot('C:\\work\\device-a'), false)
  assert.equal(isCaseSensitiveNativeFsRoot('/workspace/device-a'), true)
})

test('maps missing filenames to the watch root and ignores watcher errors', () => {
  assert.equal(
    resolveNativeFsWatchTargetPath('/workspace/demo/', { eventType: 'change' }),
    '/workspace/demo'
  )
  assert.equal(
    resolveNativeFsWatchTargetPath('/workspace/demo', { eventType: 'error' }),
    undefined
  )
})

test('suppresses native echoes of local writes without hiding later changes', () => {
  let now = 1000
  const suppressor = new NativeFsWatchEchoSuppressor(500, () => now)

  suppressor.mark('/workspace/demo/sketch/src/main.cpp')
  assert.equal(suppressor.shouldSuppress('/workspace/demo/sketch/src/main.cpp'), true)
  now += 499
  assert.equal(suppressor.shouldSuppress('/workspace/demo/sketch/src/main.cpp'), true)
  now += 1
  assert.equal(suppressor.shouldSuppress('/workspace/demo/sketch/src/main.cpp'), false)
})

test('collapses an extraction burst to the shallowest new folders', () => {
  assert.deepEqual(
    collapseNativeFsWatchPaths([
      '/workspace/demo/node_modules/@aily-project/lib-servo/src/Servo.h',
      '/workspace/demo/node_modules/@aily-project/lib-servo',
      '/workspace/demo/node_modules/@aily-project/lib-servo/package.json',
      '/workspace/demo/node_modules/@aily-project/lib-servo',
      '/workspace/demo/sketch/libraries/Wire/Wire.h'
    ]),
    [
      '/workspace/demo/node_modules/@aily-project/lib-servo',
      '/workspace/demo/sketch/libraries/Wire/Wire.h'
    ]
  )
  assert.deepEqual(
    collapseNativeFsWatchPaths(['C:\\work\\demo\\node_modules\\a\\x.h', 'C:\\work\\demo\\node_modules\\a']),
    ['C:/work/demo/node_modules/a']
  )
  assert.equal(collapseNativeFsWatchPaths(Array.from({ length: 500 }, (_, i) => `/w/f${i}`), 64).length, 64)
})

test('forgets suppression when a local write fails', () => {
  const suppressor = new NativeFsWatchEchoSuppressor()
  suppressor.mark('/workspace/demo/package.json')
  suppressor.forget('/workspace/demo/package.json')
  assert.equal(suppressor.shouldSuppress('/workspace/demo/package.json'), false)
})
