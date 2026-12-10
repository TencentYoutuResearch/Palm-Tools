/** Protocol data becomes tool presentation, never a second tool execution. */
export function nativeToolDescriptor(item) {
  let input = item.input ?? item.rawInput ?? {}
  if (typeof input === 'string') { try { input = JSON.parse(input) } catch { input = { command: input } } }
  const command = item.command ?? input.command ?? input.cmd
  if (item.type === 'commandExecution' && typeof command === 'string') return { name: 'exec_command', args: { cmd: command, ...((item.cwd ?? input.cwd) ? { cwd: item.cwd ?? input.cwd } : {}) } }
  if (item.type === 'fileChange') {
    const paths = [...new Set([input.file_path ?? input.path, ...(item.changes ?? []).map(change => change.path)].filter(path => typeof path === 'string' && path))]
    return { name: 'apply_patch', args: { patch: (item.changes ?? []).map(change => change.diff ?? '').join('\n') || input.patch || input.content || input.new_string || '', ...(paths.length ? { path: paths[0], paths } : {}), title: item.title } }
  }
  if (item.type === 'webSearch') return { name: 'web_search', args: item }
  return { name: `kode_native_${item.type}`, args: { ...item, ...(input.file_path || input.path ? { path: input.file_path ?? input.path } : {}), ...(item.kind ? { kind: item.kind } : {}) } }
}

export function acpToolItem(old, update) {
  const kind = update.kind ?? old.kind
  const contents = update.content
  const changes = contents?.filter(c => c.type === 'diff').map(c => ({ path: c.path, diff: `--- ${c.path}\n+++ ${c.path}\n${c.oldText ?? ''}\n${c.newText ?? ''}` }))
  return { ...old, ...(kind ? { kind, type: kind === 'edit' ? 'fileChange' : 'commandExecution' } : {}),
    ...(update.title ? { title: update.title } : {}), ...(update.rawInput !== undefined ? { input: update.rawInput } : {}),
    ...(update.status ? { status: update.status } : {}), ...(changes?.length ? { changes } : {}),
    ...(contents ? { aggregatedOutput: contents.map(c => c.type === 'content' && c.content.type === 'text' ? c.content.text : c.type === 'diff' ? `${c.path}\n${c.newText ?? ''}` : c.type === 'terminal' ? '' : JSON.stringify(c)).filter(Boolean).join('\n') } : {}),
    ...(update.rawOutput !== undefined && !contents ? { aggregatedOutput: typeof update.rawOutput === 'string' ? update.rawOutput : JSON.stringify(update.rawOutput) } : {}),
  }
}

/** Capture the scoped root once per native turn. Only JSON schema fields enter the session log. */
export async function captureNativeTools(tools, agent) {
  if (typeof tools.schemas === 'function') return { schemas: tools.schemas(agent) }
  const { ToolStep } = await import('@deepseek-ai/dsh-tools/pipeline')
  const step = ToolStep.capture(tools, agent)
  const schemas = step.declarations.map(({ name, description, parameters, deferLoading }) => ({
    name, description, parameters: structuredClone(parameters), ...(deferLoading === true ? { deferLoading } : {}),
  }))
  return { schemas, step }
}

/** Keep native Agent calls on the host's policy/executor path across DSH APIs.
 * 0.2.2 delegates raw call batches to scoped executors; older hosts accept one
 * parsed invocation. Omit batch logging because the native adapter owns it. */
export async function executeNativeTool(tools, input) {
  if (typeof tools.selectExecutor !== 'function' && typeof tools.getAll !== 'function') return tools.execute(input)
  const batch = await tools.execute({
    agent: input.agent, signal: input.signal,
    ...(input.agent?.nativeToolStep ? { toolStep: input.agent.nativeToolStep } : {}),
    calls: [{ id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }],
  })
  const result = batch.results?.find(row => row.callId === input.callId)?.result
  if (!result) throw new Error('DSH tool executor returned no result for the native call')
  return result
}

/** Read durable DSH image blocks only when serializing a result for the CLI. */
export async function nativeToolContent(content, attachments, signal) {
  const items = []
  for (const part of content) {
    signal.throwIfAborted()
    if (part.type === 'text') items.push({ type: 'inputText', text: part.text })
    if (part.type === 'image' && !part.offloaded) {
      if (!attachments) throw new Error('图片附件服务尚未就绪，请重试。')
      const image = await attachments.readImage(part.attachment, signal)
      signal.throwIfAborted()
      const data = Buffer.from(image.data).toString('base64')
      items.push({ type: 'inputImage', imageUrl: `data:${image.ref.mediaType};base64,${data}` })
    }
  }
  return items
}
