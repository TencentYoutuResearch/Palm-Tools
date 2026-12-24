import Foundation

// Partners and their task board. The phone is the reference for every rule
// in this file: the roster is `BotRosterEntry` (lib/src/protocol/
// bot_roster.dart), tasks are `BotTask` (lib/src/protocol/bot_tasks.dart) and
// a partner's state follows `SessionActivity`
// (lib/src/ui/sessions/session_status.dart). Nothing here draws, so the rules
// are unit-tested without a UI.

/// One partner in the roster.
struct PartnerIdentity: Identifiable, Hashable {
  let id: String
  let name: String
  /// One line shown under the name wherever the partner is listed.
  let tagline: String

  /// Shown instead of a raw id, like the phone's `botFallbackName`; a raw
  /// id never reaches the screen.
  static let fallbackName = "Partner"

  var displayName: String { name.isEmpty ? Self.fallbackName : name }

  static func parse(_ raw: Any?) -> [PartnerIdentity] {
    (raw as? [[String: Any]] ?? []).compactMap { json in
      guard let id = trimmed(json["id"]) else { return nil }
      return PartnerIdentity(
        id: id, name: trimmed(json["name"]) ?? "", tagline: trimmed(json["tagline"]) ?? "")
    }
  }
}

/// First character of a partner's name, for the badge that stands in for an
/// avatar. `Character` keeps an emoji sequence or an accented letter whole.
func partnerInitial(_ name: String) -> String {
  String(name.prefix(1)).uppercased()
}

/// One task on the partner board.
struct PartnerTask: Identifiable, Hashable {
  let id: String
  let bot: String
  /// `task`, `plan` (waits for the user to approve its steps) or `outbound`
  /// (a drafted message waiting to be sent).
  let kind: String
  let title: String
  let detail: String
  let status: String
  let reason: String
  /// What the user is asked to decide, when the partner wrote it down.
  let decisionSummary: String
  /// Titles of a plan's steps.
  let steps: [String]
  /// The conversation doing the task, when it has one.
  let sessionID: Int?
  /// Milliseconds; the newest task comes first.
  let updated: Int

  /// Tasks that still move. `done` and `cancelled` ones are history.
  var isOpen: Bool { status != "done" && status != "cancelled" }
  /// Waiting on the user; the phone's home badge counts these.
  var needsUser: Bool { status == "needs_user" }
  /// A plan or a drafted message the user has to accept or turn down.
  var needsApproval: Bool { needsUser && (kind == "plan" || kind == "outbound") }
  /// Only a plan is approved here: a drafted message is sent by the desktop.
  var canApprove: Bool { needsApproval && kind == "plan" }

  var statusLabel: String {
    switch status {
    case "planned": return "Planned"
    case "in_progress": return "In progress"
    case "waiting": return "Waiting"
    case "needs_user": return "Needs you"
    case "done": return "Done"
    case "cancelled": return "Cancelled"
    default: return status
    }
  }

  /// The title to show; the phone's `_taskSummary` picks the same stand-ins.
  var headline: String {
    for candidate in [title, steps.first ?? "", detail, reason] where !candidate.isEmpty {
      return candidate
    }
    return "Untitled task"
  }

  /// What the user reads before deciding: the partner's own summary of the
  /// question when there is one, else the task's text.
  var body: String { decisionSummary.isEmpty ? detail : decisionSummary }

  /// The one action a plain task offers, from `_primaryActionFor` in
  /// lib/src/ui/bots/bot_tasks_screen.dart. Plans and drafts are reviewed
  /// instead, and a closed task offers nothing.
  var primaryAction: (label: String, status: String)? {
    guard kind == "task" else { return nil }
    switch status {
    case "needs_user": return ("Approve", "in_progress")
    case "planned": return ("Start", "in_progress")
    case "waiting": return ("Continue", "in_progress")
    case "in_progress": return ("Complete", "done")
    default: return nil
    }
  }

  /// Decisions first, then the most recently updated task.
  static func urgentFirst(_ tasks: [PartnerTask]) -> [PartnerTask] {
    tasks.sorted { a, b in
      if a.needsUser != b.needsUser { return a.needsUser }
      if a.updated != b.updated { return a.updated > b.updated }
      return a.id < b.id
    }
  }

  static func parse(_ raw: Any?) -> [PartnerTask] {
    (raw as? [[String: Any]] ?? []).compactMap { json in
      guard let id = trimmed(json["id"]) else { return nil }
      let payload = json["payload"] as? [String: Any] ?? [:]
      return PartnerTask(
        id: id,
        bot: trimmed(json["bot"]) ?? "",
        // Older hosts send tasks without these; the phone reads them the same way.
        kind: trimmed(json["kind"]) ?? "task",
        title: trimmed(json["title"]) ?? "",
        detail: trimmed(json["detail"]) ?? "",
        status: trimmed(json["status"]) ?? "planned",
        reason: trimmed(json["reason"]) ?? "",
        decisionSummary: trimmed(payload["decision_summary"]) ?? "",
        steps: (payload["steps"] as? [[String: Any]] ?? []).compactMap { trimmed($0["title"]) },
        sessionID: (json["session_id"] as? NSNumber)?.intValue,
        updated: (json["updated"] as? NSNumber)?.intValue ?? 0)
    }
  }
}

/// What a partner is doing, most urgent first. The phone's `SessionActivity`
/// precedence with the states a REST snapshot cannot tell apart left out.
enum PartnerActivity: Int, Comparable {
  /// A task or a prompt waits for the user.
  case awaiting
  /// A conversation is working.
  case running
  /// The conversations are idle while a child of theirs works.
  case delegating
  case idle

  static func < (a: PartnerActivity, b: PartnerActivity) -> Bool { a.rawValue < b.rawValue }

  /// One state for a partner's conversations and tasks.
  static func merge(sessions: [PartnerActivity], tasks: [PartnerTask]) -> PartnerActivity {
    if tasks.contains(where: \.needsUser) || sessions.contains(.awaiting) { return .awaiting }
    if sessions.contains(.running) { return .running }
    if sessions.contains(.delegating) { return .delegating }
    return .idle
  }
}

/// A partner with everything the watch shows for it.
struct Partner: Identifiable {
  let id: String
  let name: String
  let tagline: String
  /// The partner's conversations, the one its entry opens first.
  let sessions: [SessionRow]
  /// Open tasks, the ones waiting for the user first.
  let tasks: [PartnerTask]
  let activity: PartnerActivity

  var needsUserCount: Int { tasks.filter(\.needsUser).count }
  /// A partner with nothing but its conversation opens that conversation
  /// straight away.
  var directSession: SessionRow? {
    guard tasks.isEmpty, sessions.count == 1 else { return nil }
    return sessions.first
  }
}

/// The partner a conversation belongs to: its own `bot_id`, else the nearest
/// ancestor's — `botOwner` in lib/src/ui/sessions/sessions_screen.dart.
func partnerOwner(of summary: SessionSummary, in byID: [Int: SessionSummary]) -> String? {
  var current: SessionSummary? = summary
  var seen = Set<Int>()
  while let row = current, seen.insert(row.id).inserted {
    if let id = row.botID { return id }
    current = row.parentSessionID.flatMap { byID[$0] }
  }
  return nil
}

/// Partner id for every conversation that belongs to one. The others stay in
/// the working-directory groups.
func partnerOwners(_ rows: [SessionRow]) -> [Int: String] {
  let byID = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0.summary) })
  var owners: [Int: String] = [:]
  for row in rows {
    if let owner = partnerOwner(of: row.summary, in: byID) { owners[row.id] = owner }
  }
  return owners
}

/// `sessionActivity` for every conversation. A conversation that is not
/// working itself counts as delegating while any child of theirs works.
func sessionActivities(_ rows: [SessionRow]) -> [Int: PartnerActivity] {
  let children = Dictionary(grouping: rows) { $0.summary.parentSessionID }
  func hasWorkingChild(_ id: Int, _ visited: inout Set<Int>) -> Bool {
    for child in children[id] ?? [] where child.id != id && !child.summary.childArchived {
      guard visited.insert(child.id).inserted else { continue }
      let working = child.pending != nil || child.summary.isRunning
        || child.summary.hasActiveSubagent || hasWorkingChild(child.id, &visited)
      if working { return true }
    }
    return false
  }
  var activities: [Int: PartnerActivity] = [:]
  for row in rows {
    if row.pending != nil {
      activities[row.id] = .awaiting
    } else if row.summary.isRunning {
      activities[row.id] = .running
    } else {
      var visited: Set<Int> = [row.id]
      activities[row.id] =
        row.summary.hasActiveSubagent || hasWorkingChild(row.id, &visited) ? .delegating : .idle
    }
  }
  return activities
}

/// Every partner of the desktop in sticky activity order: waiting on the
/// user, then working, then the idle ones by name. Partners that have no
/// conversation right now come from the roster.
func arrangePartners(
  roster: [PartnerIdentity],
  rows: [SessionRow],
  owners: [Int: String],
  tasks: [PartnerTask],
  order: inout StickyOrder,
  now: Date
) -> [Partner] {
  let sessions = Dictionary(grouping: rows.filter { owners[$0.id] != nil }) { owners[$0.id]! }
  let openTasks = Dictionary(grouping: tasks.filter(\.isOpen)) { $0.bot }
  let identities = Dictionary(uniqueKeysWithValues: roster.map { ($0.id, $0) })
  let activities = sessionActivities(rows)
  let ids = Set(roster.map(\.id)).union(sessions.keys).union(openTasks.keys)
  var keys = Set<String>()
  var ranked: [(StickyOrder.Rank, Partner)] = []
  for id in ids {
    let conversations = primaryFirst(sessions[id] ?? [])
    let identity = identities[id]
    let name = [identity?.name ?? "", conversations.first?.summary.botName ?? ""]
      .first { !$0.isEmpty } ?? PartnerIdentity.fallbackName
    let tagline = [identity?.tagline ?? "", conversations.first?.summary.botTagline ?? ""]
      .first { !$0.isEmpty } ?? ""
    let ownTasks = PartnerTask.urgentFirst(openTasks[id] ?? [])
    let activity = PartnerActivity.merge(
      sessions: conversations.compactMap { activities[$0.id] }, tasks: ownTasks)
    let key = orderKey(id, name)
    keys.insert(key)
    let rank = order.rank(
      key,
      pending: activity == .awaiting,
      busy: activity == .running || activity == .delegating,
      lastActivity: conversations.compactMap(\.lastActivity).max(),
      now: now)
    ranked.append((
      rank,
      Partner(
        id: id, name: name, tagline: tagline, sessions: conversations, tasks: ownTasks,
        activity: activity)
    ))
  }
  order.retain(keys)
  return ranked.sorted { $0.0 < $1.0 }.map(\.1)
}

/// Ranks tie-break on their key. The name puts idle partners in reading
/// order and the id keeps partners that share a name apart.
private func orderKey(_ id: String, _ name: String) -> String {
  "b\u{1F}\(name.lowercased())\u{1F}\(id)"
}

/// A partner's own conversation (`bot_kind == "main"`) first, then root
/// conversations before the ones linked to them, newest first — the order of
/// the phone's partner card (`_botPrimaryRank`).
private func primaryFirst(_ rows: [SessionRow]) -> [SessionRow] {
  func rank(_ row: SessionRow) -> Int {
    if row.summary.botKind == "main" { return 0 }
    return row.summary.parentSessionID == nil ? 1 : 2
  }
  return rows.sorted { a, b in
    let (left, right) = (rank(a), rank(b))
    return left != right ? left < right : a.id > b.id
  }
}

/// Everything waiting on the user right now: prompts and partner tasks.
func attentionKeys(rows: [SessionRow], tasks: [PartnerTask]) -> Set<String> {
  Set(rows.compactMap(\.pendingKey)).union(tasks.filter(\.needsUser).map { "t/\($0.id)" })
}

/// Marks everything in `current` as seen and tells whether any of it is new,
/// so the caller plays the notification haptic once per prompt or task.
func noteAttention(_ current: Set<String>, seen: inout Set<String>) -> Bool {
  defer { seen = current }
  return !current.subtracting(seen).isEmpty
}

/// Reads one part of the partner board for the store. A desktop without the
/// workbench endpoints, or a relay whose desktop is away, fails the request:
/// that answers `nil`, so the store keeps what it had instead of blanking
/// the partner rows or failing the session list. Only a rejected token is
/// passed on, for the store to ask the phone for fresh credentials.
func keepingPrevious<T>(_ request: () async throws -> T) async throws -> T? {
  do {
    return try await request()
  } catch let error as APIError where error.isAuth {
    throw error
  } catch {
    return nil
  }
}

private func trimmed(_ value: Any?) -> String? {
  guard let text = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
    !text.isEmpty
  else { return nil }
  return text
}
