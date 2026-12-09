/** Apply server-owned defaults before admitting the first prompt to a blank session. */
export function installInitialAgentSelection(runtime, controller) {
  // The gateway registers the decorated controller method during its startup.
  // Hook its command so HTTP prompts, including attachment receipts, use the
  // same admission path even after the gateway captured the decorated method.
  const commands = controller.commands ?? controller
  const prompt = commands.prompt
  if (typeof prompt !== 'function') return
  const wrapper = async function (request, ...args) {
    if (request.content?.length) {
      if (runtime.ensureInitialSelection) {
        const { agent, error } = await controller.resolveAgent(request.sessionId)
        if (error) throw error
        await runtime.ensureInitialSelection(agent)
      } else if (runtime.profiles?.usesSharedRegistry) {
        throw new Error('Kode Agent 配置服务尚未就绪，请稍后重试。')
      }
    }
    return prompt.call(this, request, ...args)
  }
  commands.prompt = wrapper
  runtime.initialSelectionInstalled = true
  return () => {
    if (commands.prompt === wrapper) commands.prompt = prompt
    runtime.initialSelectionInstalled = false
  }
}
