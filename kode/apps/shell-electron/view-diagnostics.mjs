import { createHash } from 'node:crypto'
import { appendFile, rename, stat } from 'node:fs/promises'

const maximumBytes = 1024 * 1024
export const diagnosticId = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)

/** Keep only hashed node/session ids; an empty scope clears the stale one. */
export function remoteScope(record, params) {
  const scope = Object.fromEntries(['nodeId', 'sessionId'].flatMap(field => {
    const value = params?.[field]
    return typeof value === 'string' || Number.isSafeInteger(value) ? [[field, diagnosticId(value)]] : []
  }))
  if (Object.keys(scope).length) record.remoteScope = scope
  else delete record.remoteScope
  return scope
}

// Renderers can log arbitrary user content. Keep only error classes and source
// coordinates, dropping message text, URL queries, paths and credentials.
export function rendererError(message) {
  const text = String(message ?? '').slice(0, 16000)
  return {
    errorClass: text.match(/\b(?:TypeError|RangeError|ReferenceError|SyntaxError|Error)\b/)?.[0],
    // DSH combo URLs carry `?…&rev=` between the filename and :line:column.
    // The query is dropped from the recorded frame just like any other URL.
    frames: [...text.matchAll(/(?:^|[/ (?&])([\w.-]+\.(?:js|mjs|cjs|jsx|ts|tsx))(?:\?[^\s)]*?)?:(\d+):(\d+)(?=\)?(?:\s|$))/gm)]
      .slice(0, 24).map(([, source, line, column]) => ({ source: diagnosticId(source), line: Number(line), column: Number(column) })),
  }
}

export function createViewDiagnostics(file, metadata) {
  let pending = Promise.resolve()
  return (event, record, details = {}) => {
    const line = JSON.stringify({
      time: new Date().toISOString(), ...metadata(), event, bootId: record.bootId,
      view: diagnosticId([record.extension, record.name]),
      ...(record.fragment ? { route: diagnosticId(record.fragment) } : {}),
      ...record.remoteScope, ...details,
    }) + '\n'
    pending = pending.then(async () => {
      const info = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (info && info.size + Buffer.byteLength(line) > maximumBytes) await rename(file, file + '.1')
      await appendFile(file, line, { mode: 0o600 })
    }).catch(error => console.warn('View diagnostics could not be written', error.code))
    return pending
  }
}
