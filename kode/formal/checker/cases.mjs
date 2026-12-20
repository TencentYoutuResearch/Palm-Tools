import sessionTree from './session-tree.mjs'
import runtimeSwitch from './runtime-switch.mjs'
import relayDelivery from './relay-delivery.mjs'
import atomicUpgrade from './atomic-upgrade.mjs'

export const cases = {
  'session-tree': {
    model: sessionTree, mutation: 'downgrade-main', invariant: 'MainNeverDowngraded',
    shortest: ['reparent-main'],
    normal: ['workspace:registered', 'spawn:0:helper', 'spawn:1:subtask'],
    boundary: ['spawn:0:watch', 'complete:1', 'spawn:0:watch', 'workspace:dismissed'],
  },
  'runtime-switch': {
    model: runtimeSwitch, mutation: 'eager-pty', invariant: 'AtMostOnePtyOnSwitch',
    shortest: ['switch'],
    normal: ['switch', 'select:background-b', 'exit:2999ms:1:background-b'],
    boundary: ['switch', 'exit:2999ms:0:foreground', 'select:background-a', 'exit:3000ms:0:background-a'],
  },
  'relay-delivery': {
    model: relayDelivery, mutation: 'stale-write', invariant: 'StaleEpochRejected',
    shortest: ['connect', 'disconnect', 'connect', 'old-epoch-write'],
    normal: ['connect', 'deliver:r1', 'settle:r1', 'peer-default'],
    boundary: ['connect', 'deliver:r2', 'settle:r2', 'recover', 'connect', 'old-epoch-write', 'deliver:r2'],
  },
  'atomic-upgrade': {
    model: atomicUpgrade, mutation: 'restart-twice', invariant: 'NeverRestartTwice',
    shortest: ['staged', 'stopping', 'swapped', 'restarted', 'crash', 'wake'],
    normal: ['staged', 'stopping', 'swapped', 'restarted', 'verified'],
    boundary: ['staged', 'sibling-busy', 'sibling-idle', 'stopping', 'swapped', 'restarted', 'crash', 'wake', 'verified'],
  },
}
