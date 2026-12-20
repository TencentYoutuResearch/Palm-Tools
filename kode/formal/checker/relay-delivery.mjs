const requests = ['r1', 'r2']

export default {
  initial: { online: false, epoch: 0, staleAccepted: false, durable: [0, 0], receipts: [0, 0], effects: [0, 0], peerInterrupt: false },
  *next(s, mutation) {
    if (!s.online && s.epoch < 3) yield ['connect', { online: true, epoch: s.epoch + 1 }]
    if (s.online) yield ['disconnect', { online: false }]
    if (s.epoch > 0 && s.epoch < 3) yield ['recover', { online: false, epoch: s.epoch + 1, receipts: s.durable }]
    if (s.online && s.epoch > 1) {
      yield ['old-epoch-write', mutation === 'stale-write' ? { epoch: s.epoch - 1, staleAccepted: true } : {}]
    }
    for (const [index, id] of requests.entries()) {
      const update = (values, value) => values.map((old, i) => index === i ? value : old)
      if (s.online) {
        yield [`deliver:${id}`, s.durable[index] ? {} : {
          durable: update(s.durable, 1), receipts: update(s.receipts, 1), effects: update(s.effects, s.effects[index] + 1),
        }]
      }
      if (s.durable[index] === 1) yield [`settle:${id}`, { durable: update(s.durable, 2), receipts: update(s.receipts, 2) }]
    }
    yield ['peer-default', { peerInterrupt: false }]
  },
  invariants: {
    MonotonicEpoch: (s, previous) => !previous || s.epoch >= previous.epoch,
    StaleEpochRejected: s => !s.staleAccepted,
    NoDuplicateSideEffect: s => s.effects.every(count => count <= 1),
    RecoveryPreservesReceipts: s => s.durable.every((status, i) => status === s.receipts[i]),
    PeerMessageDefaultsQueued: s => !s.peerInterrupt,
  },
}
