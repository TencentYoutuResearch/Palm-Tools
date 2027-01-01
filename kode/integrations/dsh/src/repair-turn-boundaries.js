/** Insert missing boundaries before a later turn starts, preserving the original events. */
export function repairTurnBoundaries(events) {
  const rows = [], changes = [], sequences = []
  let turn = null, step = null, nextTurn = 1, nextStep, turnTail
  function insert(type, data, time) {
    const seq = rows.length
    changes.push({ type, seq, turn: data.turn })
    rows.push({ inserted: { type, seq, time, data } })
  }
  for (const [seq, event] of events.entries()) {
    if (event.seq !== seq) throw new Error('Discontinuous session sequence')
    const { type, data } = event
    if (type === 'turn/start') {
      if (turn !== null) {
        const trailing = rows.splice(turnTail + 1)
        let time = events[rows.at(-1).original].time + 1
        if (step !== null) insert('step/end', { turn, step }, time++)
        insert('turn/end', { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } }, time)
        rows.push(...trailing)
        nextTurn++
      }
      if (data.turn !== nextTurn) throw new Error('Unexpected turn number')
      turn = data.turn
      step = null
      nextStep = 1
    } else if (type === 'step/start') {
      if (turn === null || turn !== data.turn || step !== null || data.step !== nextStep) throw new Error('Unexpected step start')
      step = data.step
    } else if (type === 'step/end') {
      if (step === null || turn !== data.turn || step !== data.step) throw new Error('Unexpected step end')
      step = null
      nextStep++
    } else if (type === 'turn/end') {
      if (turn === null || turn !== data.turn || step !== null) throw new Error('Unexpected turn end')
      turn = null
      nextTurn++
    }
    rows.push({ original: seq })
    // A queued next-turn input belongs after the repaired turn.
    if (type !== 'agent/inbox/spliced' || data.target !== 'next-turn') turnTail = rows.length - 1
  }
  if (!changes.length) return { events, changes }
  for (const [seq, row] of rows.entries()) {
    if (row.original !== undefined) sequences[row.original] = seq
  }
  const reference = seq => {
    if (!Number.isInteger(seq) || sequences[seq] === undefined) throw new Error('Invalid session sequence reference')
    return sequences[seq]
  }
  return { changes, events: rows.map(({ original, inserted }, seq) => {
    if (inserted) return inserted
    const event = structuredClone(events[original])
    event.seq = seq
    if (seq === original) return event
    const { type, data, surfaceOp } = event
    if (event.sourceEventSeqs) event.sourceEventSeqs = event.sourceEventSeqs.map(reference)
    if (surfaceOp && typeof surfaceOp === 'object') {
      surfaceOp.startSeq = reference(surfaceOp.startSeq)
      surfaceOp.endSeq = reference(surfaceOp.endSeq)
    }
    if (type === 'command/done' && data.sourceEventSeq !== undefined) data.sourceEventSeq = reference(data.sourceEventSeq)
    if (type === 'session/title' || type === 'session/title-llm-request') data.messageSeqs = data.messageSeqs.map(reference)
    if (type === 'compaction/summary' || type === 'compaction/prune') {
      data.shadowedRange.start = reference(data.shadowedRange.start)
      data.shadowedRange.end = reference(data.shadowedRange.end)
      data.shadowedSeqs = data.shadowedSeqs.map(reference)
    }
    if (type === 'image/offload') for (const target of data.targets) target.seq = reference(target.seq)
    return event
  }) }
}
