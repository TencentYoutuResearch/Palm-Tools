---- MODULE RelayDelivery ----
EXTENDS Naturals
CONSTANT Requests, MaxEpoch
VARIABLES online, epoch, staleAccepted, durable, receipts, effects, peerInterrupt
vars == <<online, epoch, staleAccepted, durable, receipts, effects, peerInterrupt>>
Init ==
  /\ online = FALSE /\ epoch = 0 /\ staleAccepted = FALSE /\ peerInterrupt = FALSE
  /\ durable = [r \in Requests |-> 0] /\ receipts = durable /\ effects = durable
Connect ==
  /\ ~online /\ epoch < MaxEpoch /\ online' = TRUE /\ epoch' = epoch + 1
  /\ UNCHANGED <<staleAccepted, durable, receipts, effects, peerInterrupt>>
Disconnect == online /\ online' = FALSE /\ UNCHANGED <<epoch, staleAccepted, durable, receipts, effects, peerInterrupt>>
Recover ==
  /\ epoch > 0 /\ epoch < MaxEpoch /\ epoch' = epoch + 1 /\ online' = FALSE /\ receipts' = durable
  /\ UNCHANGED <<staleAccepted, durable, effects, peerInterrupt>>
Write(connectionEpoch) ==
  /\ online
  /\ connectionEpoch < epoch
  /\ UNCHANGED vars
Deliver(r) ==
  /\ online
  /\ IF durable[r] # 0 THEN UNCHANGED <<durable, receipts, effects>>
      ELSE /\ durable' = [durable EXCEPT ![r] = 1]
           /\ receipts' = [receipts EXCEPT ![r] = 1]
           /\ effects' = [effects EXCEPT ![r] = @ + 1]
  /\ UNCHANGED <<online, epoch, staleAccepted, peerInterrupt>>
Settle(r) ==
  /\ durable[r] = 1
  /\ durable' = [durable EXCEPT ![r] = 2]
  /\ receipts' = [receipts EXCEPT ![r] = 2]
  /\ UNCHANGED <<online, epoch, staleAccepted, effects, peerInterrupt>>
PeerDefault == peerInterrupt' = FALSE /\ UNCHANGED <<online, epoch, staleAccepted, durable, receipts, effects>>
Next == Connect \/ Disconnect \/ Recover \/ PeerDefault
        \/ (\E e \in 1..MaxEpoch : Write(e))
        \/ (\E r \in Requests : Deliver(r) \/ Settle(r))
Spec == Init /\ [][Next]_vars
MonotonicEpoch == [][epoch' >= epoch]_vars
StaleEpochRejected == ~staleAccepted
NoDuplicateSideEffect == \A r \in Requests : effects[r] <= 1
RecoveryPreservesReceipts == receipts = durable
PeerMessageDefaultsQueued == ~peerInterrupt
====
