/** Native notifications whose content is already committed by the DSH turn. */
export function isNativeStreamingDelta(method) {
  return method === 'item/agentMessage/delta'
    || method === 'item/reasoning/summaryTextDelta'
    || method === 'item/reasoning/textDelta'
}
