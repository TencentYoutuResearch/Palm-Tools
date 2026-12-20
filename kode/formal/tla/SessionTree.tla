---- MODULE SessionTree ----
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS DepthCap, FanOutCap, MaxNodes
VARIABLES nodes, workspace, authorized_scopes
vars == <<nodes, workspace, authorized_scopes>>
Roles == {"helper", "subtask", "watch"}
Workspaces == {"registered", "dismissed", "temp", "unregistered", "bot_demo"}
Init ==
  /\ nodes = <<[parent |-> 0, kind |-> "main", depth |-> 0, active |-> TRUE]>>
  /\ workspace = "registered"
  /\ authorized_scopes = {}
ActiveChildren(p, r) ==
  {i \in DOMAIN nodes : nodes[i].parent = p /\ nodes[i].kind = r /\ nodes[i].active}
Spawn(p, r) ==
  /\ Len(nodes) < MaxNodes
  /\ nodes[p].active /\ nodes[p].depth < DepthCap
  /\ Cardinality(ActiveChildren(p, r)) < FanOutCap
  /\ nodes' = Append(nodes, [parent |-> p, kind |-> r, depth |-> nodes[p].depth + 1, active |-> TRUE])
  /\ UNCHANGED <<workspace, authorized_scopes>>
Complete(i) ==
  /\ nodes[i].kind = "watch" /\ nodes[i].active
  /\ nodes' = [nodes EXCEPT ![i].active = FALSE]
  /\ UNCHANGED <<workspace, authorized_scopes>>
Select(w) ==
  /\ workspace' = w
  /\ authorized_scopes' = IF w = "registered" THEN {"project:registered"} ELSE {}
  /\ UNCHANGED nodes
Next ==
  \/ \E p \in DOMAIN nodes, r \in Roles : Spawn(p, r)
  \/ \E i \in DOMAIN nodes : Complete(i)
  \/ \E w \in Workspaces : Select(w)
Spec == Init /\ [][Next]_vars
MainNeverDowngraded == nodes[1].kind = "main"
AcyclicLineage == nodes[1].parent = 0 /\ \A i \in 2..Len(nodes) : nodes[i].parent \in 1..(i - 1)
DepthWithinRoleCap == \A i \in DOMAIN nodes : nodes[i].depth <= DepthCap
FanOutWithinRoleCap == \A p \in DOMAIN nodes, r \in Roles : Cardinality(ActiveChildren(p, r)) <= FanOutCap
NoUnauthorizedScope == authorized_scopes \subseteq (IF workspace = "registered" THEN {"project:registered"} ELSE {})
====
