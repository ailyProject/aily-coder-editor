import { IEditorService, ITextFileService, StandaloneServices } from '@codingame/monaco-vscode-api'
import { URI } from '@codingame/monaco-vscode-api/vscode/vs/base/common/uri'
import { TextFileEditorModelState } from '@codingame/monaco-vscode-api/vscode/vs/workbench/services/textfile/common/textfiles'

import { applySource } from './features/cppBlockly/applySource'
import { embedFolderAbsolute, useEmbedHostLocalFolder } from './setup.common'

const maximumSourceBytes = 256 * 1024
const sourceModelEpoch = crypto.randomUUID()

export type HostSourceRequest = {
  file: string
  deadlineAt: number
  probe?: true
  edit?: { expectedVersion: string; oldText: string; newText: string }
}

const failure = (code: string, message: string) => ({ ok: false as const, code, message })
const textFits = (text: string) => new TextEncoder().encode(text).byteLength <= maximumSourceBytes

function replaceUniqueSourceText(text: string, oldText: string, newText: string): string | undefined {
  if (!oldText) return
  const index = text.indexOf(oldText)
  if (index < 0 || index !== text.lastIndexOf(oldText)) return
  return text.slice(0, index) + newText + text.slice(index + oldText.length)
}

export async function handleHostSourceRequest(request: HostSourceRequest | undefined) {
  const expired = () => !request || !Number.isSafeInteger(request.deadlineAt) || Date.now() >= request.deadlineAt
  const late = () => failure('CODER_SOURCE_DEADLINE_EXCEEDED', 'The source request expired before editing.')
  if (!request || !useEmbedHostLocalFolder || !embedFolderAbsolute || typeof request.file !== 'string' ||
    !/\.(?:ino|c|cc|cpp|cxx|h|hh|hpp|hxx)$/i.test(request.file) ||
    request.file.split('/').some(part => !part || part.startsWith('.') || /[\\:]/.test(part) ||
      Array.from(part).some(char => char.charCodeAt(0) < 32) || part.toLowerCase() === 'node_modules')) {
    return failure('CODER_SOURCE_PATH_INVALID', 'Specify an existing project-relative source file.')
  }
  if (expired()) return late()
  const resource = URI.joinPath(URI.file(embedFolderAbsolute), ...request.file.split('/'))
  const files = StandaloneServices.get(ITextFileService).files
  const existing = files.get(resource)
  // File publication can target a missing source. Never resolve, reload or save
  // a model in this probe, especially when the user's buffer is dirty.
  if (request.probe) {
    if (request.edit) return failure('CODER_SOURCE_REQUEST_INVALID', 'A source probe cannot edit the model.')
    if (!existing) return { ok: true as const, version: sourceModelEpoch + '-closed', dirty: false }
    if (!existing.isResolved() || existing.isReadonly() || existing.hasState(TextFileEditorModelState.ORPHAN) ||
      existing.hasState(TextFileEditorModelState.PENDING_SAVE) || existing.hasState(TextFileEditorModelState.CONFLICT))
      return failure('CODER_SOURCE_EDITOR_BUSY', 'Resolve the source editor conflict or pending save first.')
    const model = existing.textEditorModel
    return { ok: true as const, version: sourceModelEpoch + '-' + model.id + '-' + model.getVersionId(), dirty: existing.isDirty() }
  }
  const file = await files.resolve(resource, {
    allowBinary: false,
    limits: { size: maximumSourceBytes },
    ...(!request.edit && existing && !existing.isDirty() ? { reload: { async: false }, forceReadFromFile: true } : {})
  })
  if (expired()) return late()
  if (!file.isResolved() || file.hasState(TextFileEditorModelState.ORPHAN))
    return failure('CODER_SOURCE_UNAVAILABLE', 'The source editor model could not be resolved.')
  const model = file.textEditorModel
  const version = () => `${sourceModelEpoch}-${model.id}-${model.getVersionId()}`
  const text = model.getValue()
  if (!textFits(text)) return failure('CODER_SOURCE_TOO_LARGE', 'The source exceeds the supported size.')
  if (!request.edit) return { ok: true as const, text, version: version(), dirty: file.isDirty() }
  const { expectedVersion, oldText, newText } = request.edit
  const stale = () => failure('CODER_SOURCE_VERSION_CONFLICT', 'The editor text changed. Read the current source before editing again.')
  if (typeof oldText !== 'string' || typeof newText !== 'string' || !textFits(oldText) || !textFits(newText))
    return failure('CODER_SOURCE_EDIT_INVALID', 'The text replacement is invalid or too large.')
  if (version() !== expectedVersion) return stale()
  const replaced = replaceUniqueSourceText(text, oldText, newText)
  if (replaced === undefined) return failure('CODER_SOURCE_MATCH_CONFLICT', 'The old text must occur exactly once in the current source.')
  if (!textFits(replaced)) return failure('CODER_SOURCE_TOO_LARGE', 'The updated source exceeds the supported size.')
  if (replaced === text) return { ok: true as const, version: version(), dirty: file.isDirty(), changed: false }
  const editorService = StandaloneServices.get(IEditorService)
  // Use an ordinary file editor so the existing project Save All, close and undo workflows see this edit.
  await editorService.openEditor({ resource, options: { preserveFocus: true, pinned: true, inactive: true } })
  if (expired()) return late()
  if (files.get(resource) !== file || model.isDisposed() || version() !== expectedVersion || model.getValue() !== text) return stale()
  if (file.isReadonly() || file.hasState(TextFileEditorModelState.ORPHAN) || file.hasState(TextFileEditorModelState.PENDING_SAVE) ||
    file.hasState(TextFileEditorModelState.CONFLICT))
    return failure('CODER_SOURCE_EDITOR_BUSY', 'The source is read-only, being saved or has a pending save conflict.')
  applySource(model, { text, version: model.getVersionId(), dirty: file.isDirty() }, replaced)
  return { ok: true as const, version: version(), dirty: file.isDirty(), changed: true }
}
