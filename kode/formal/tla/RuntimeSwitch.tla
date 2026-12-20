---- MODULE RuntimeSwitch ----
EXTENDS Naturals, FiniteSets
CONSTANT History, Foreground
VARIABLES mode, pty, cold, backoff, alerts, event
vars == <<mode, pty, cold, backoff, alerts, event>>
Init ==
  /\ mode = "dsh"
  /\ pty = {} /\ cold = {} /\ backoff = {} /\ alerts = {}
  /\ event = "init"
Switch ==
  /\ mode = "dsh" /\ mode' = "tui"
  /\ pty' = {Foreground} /\ cold' = History \ {Foreground}
  /\ event' = "switch"
  /\ UNCHANGED <<backoff, alerts>>
Select(i) ==
  /\ mode = "tui" /\ i \in cold \ backoff
  /\ pty' = pty \union {i} /\ cold' = cold \ {i}
  /\ event' = "select"
  /\ UNCHANGED <<mode, backoff, alerts>>
Exit(i, runtimeMs, turns) ==
  /\ i \in pty
  /\ pty' = pty \ {i}
  /\ backoff' = IF runtimeMs < 3000 /\ turns = 0 THEN backoff \union {i} ELSE backoff
  /\ alerts' = IF turns = 0 THEN alerts ELSE alerts \union {i}
  /\ event' = IF turns = 0 THEN "zero-exit" ELSE "exit"
  /\ UNCHANGED <<mode, cold>>
Next ==
  \/ Switch
  \/ \E i \in History : Select(i)
  \/ \E i \in History, ms \in {2999, 3000}, turns \in 0..1 : Exit(i, ms, turns)
Spec == Init /\ [][Next]_vars
AtMostOnePtyOnSwitch == event # "switch" \/ Cardinality(pty) <= 1
NoSpawnStormAfterFastExit == backoff \intersect pty = {}
ZeroTurnExitNoWatchAlert == [][event' = "zero-exit" => alerts' = alerts]_vars
====
