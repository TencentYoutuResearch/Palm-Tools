---- MODULE AtomicUpgrade ----
EXTENDS Naturals
VARIABLES phase, busy, crashed, restarts, swapWhileBusy, sha
vars == <<phase, busy, crashed, restarts, swapWhileBusy, sha>>
Advance == ["idle" |-> "staged", "staged" |-> "stopping", "stopping" |-> "swapped",
            "swapped" |-> "restarted", "restarted" |-> "verified"]
Init ==
  /\ phase = "idle" /\ ~busy /\ ~crashed /\ restarts = 0 /\ ~swapWhileBusy /\ sha = "old"
Progress ==
  /\ ~crashed /\ phase \in DOMAIN Advance
  /\ (phase \in {"staged", "stopping"} => ~busy)
  /\ phase' = Advance[phase]
  /\ restarts' = IF phase' = "restarted" THEN restarts + 1 ELSE restarts
  /\ swapWhileBusy' = swapWhileBusy \/ (phase' = "swapped" /\ busy)
  /\ sha' = IF phase' = "swapped" THEN "target" ELSE sha
  /\ UNCHANGED <<busy, crashed>>
Sibling(b) == ~crashed /\ phase \in DOMAIN Advance /\ busy' = b /\ UNCHANGED <<phase, crashed, restarts, swapWhileBusy, sha>>
InProgress == phase \in DOMAIN Advance \ {"idle"}
Crash == InProgress /\ ~crashed /\ crashed' = TRUE /\ UNCHANGED <<phase, busy, restarts, swapWhileBusy, sha>>
Wake == crashed /\ crashed' = FALSE /\ UNCHANGED <<phase, busy, restarts, swapWhileBusy, sha>>
Rollback == InProgress /\ ~crashed /\ phase' = "rollback" /\ sha' = "old" /\ UNCHANGED <<busy, crashed, restarts, swapWhileBusy>>
Next == Progress \/ Crash \/ Wake \/ Rollback \/ (\E b \in BOOLEAN : Sibling(b))
Spec == Init /\ [][Next]_vars
NeverRestartTwice == restarts <= 1
NoSwapWhileSiblingBusy == ~swapWhileBusy
CrashAlwaysRecoverable == crashed => ENABLED Wake
VerifiedMatchesTargetSha == phase = "verified" => sha = "target"
====
