import XCTest
@testable import KodeWatch

/// The partner rules of Partners.swift, each one checked against the phone's
/// behaviour it mirrors.
final class PartnerTests: XCTestCase {
  private let now = Date(timeIntervalSince1970: 1_800_000_000)

  private func prompt() -> PendingInteraction {
    .questions([
      PendingQuestion(
        questionID: "q1", requestID: nil, source: nil, text: "", context: nil, options: [])
    ])
  }

  private func session(
    _ id: Int,
    bot: String? = nil,
    kind: String? = nil,
    parent: Int? = nil,
    status: String = "idle",
    archived: Bool = false,
    subagent: Bool = false,
    pending: PendingInteraction? = nil,
    last: Date? = nil,
    unnamed: Bool = false
  ) -> SessionRow {
    SessionRow(
      summary: SessionSummary(
        id: id, backendKey: "claude", title: "s\(id)", status: status, cwd: nil, botID: bot,
        botName: unnamed ? nil : bot.map { "partner \($0)" }, botTagline: nil, botKind: kind,
        parentSessionID: parent, childArchived: archived, hasActiveSubagent: subagent),
      pending: pending, transcript: [], userMessages: [], lastActivity: last)
  }

  private func task(
    _ id: String, _ bot: String, kind: String = "task", status: String = "planned", updated: Int = 0
  ) -> PartnerTask {
    PartnerTask(
      id: id, bot: bot, kind: kind, title: "task \(id)", detail: "", status: status, reason: "",
      decisionSummary: "", steps: [], sessionID: nil, updated: updated)
  }

  private func identity(_ id: String, _ name: String, tagline: String = "") -> PartnerIdentity {
    PartnerIdentity(id: id, name: name, tagline: tagline)
  }

  private func arrange(
    roster: [PartnerIdentity] = [], rows: [SessionRow], tasks: [PartnerTask] = []
  ) -> [Partner] {
    var order = StickyOrder()
    return arrangePartners(
      roster: roster, rows: rows, owners: partnerOwners(rows), tasks: tasks, order: &order,
      now: now)
  }

  // MARK: Session rows

  func testSessionRowsCarryThePartnerFields() {
    let rows = SessionSummary.parse([[
      "id": 7, "status": "busy", "backend_key": "claude", "title": "Main",
      "bot_id": "kit", "bot_name": "Kit", "bot_tagline": "Ship it", "bot_kind": "main",
      "parent_session_id": 3,
      "subagents": [["id": "a", "status": "working"], ["id": "b", "status": "completed"]],
    ]])
    XCTAssertEqual(rows.count, 1)
    let row = rows[0]
    XCTAssertEqual(row.botID, "kit")
    XCTAssertEqual(row.botName, "Kit")
    XCTAssertEqual(row.botTagline, "Ship it")
    XCTAssertEqual(row.botKind, "main")
    XCTAssertEqual(row.parentSessionID, 3)
    XCTAssertFalse(row.childArchived)
    XCTAssertTrue(row.hasActiveSubagent)
  }

  func testSessionRowsFromAnOlderDesktopHaveNoPartnerFields() {
    let rows = SessionSummary.parse([["id": 1], ["id": 2, "status": "exited"], ["bot_id": "kit"]])
    XCTAssertEqual(rows.map(\.id), [1])
    XCTAssertNil(rows[0].botID)
    XCTAssertNil(rows[0].botName)
    XCTAssertNil(rows[0].botKind)
    XCTAssertNil(rows[0].parentSessionID)
    XCTAssertFalse(rows[0].hasActiveSubagent)
  }

  func testABlankPartnerIdIsNoPartner() {
    let rows = SessionSummary.parse([["id": 1, "bot_id": "  "], ["id": 2, "bot_id": "kit"]])
    XCTAssertNil(rows[0].botID)
    XCTAssertEqual(rows[1].botID, "kit")
  }

  func testOnlyASubagentThatStillWorksCounts() {
    func active(_ subagents: [String: Any]) -> Bool {
      SessionSummary.parse([["id": 1, "subagents": [subagents]]])[0].hasActiveSubagent
    }
    XCTAssertTrue(active(["id": "a", "status": "waiting"]))
    XCTAssertTrue(active(["id": "a"]))
    XCTAssertFalse(active(["id": "a", "status": "failed"]))
    XCTAssertFalse(active(["status": "working"]))
  }

  // MARK: Which conversations belong to a partner

  func testAConversationBelongsToTheNearestPartnerSession() {
    let owners = partnerOwners([
      session(1, bot: "kit", kind: "main"), session(2, parent: 1), session(3, parent: 2),
      session(4),
    ])
    XCTAssertEqual(owners, [1: "kit", 2: "kit", 3: "kit"])
  }

  func testAConversationKeepsItsOwnPartnerOverAnAncestors() {
    let owners = partnerOwners([session(1, bot: "kit"), session(2, bot: "rex", parent: 1)])
    XCTAssertEqual(owners, [1: "kit", 2: "rex"])
  }

  func testAParentLoopDoesNotTrapTheOwnerLookup() {
    XCTAssertEqual(partnerOwners([session(1, parent: 2), session(2, parent: 1)]), [:])
  }

  // MARK: What a partner is doing

  func testAnIdleConversationHandingItsWorkToAnotherPartnerIsDelegating() {
    // Kit's conversation is idle while a child of its, run by Rex, works.
    let rows = [
      session(1, bot: "kit", kind: "main"), session(2, bot: "rex", parent: 1, status: "busy"),
    ]
    XCTAssertEqual(sessionActivities(rows), [1: .delegating, 2: .running])
    XCTAssertEqual(arrange(rows: rows).map(\.activity), [.delegating, .running])
  }

  func testAWorkingChildOfTheSamePartnerMakesItRunning() {
    let rows = [
      session(1, bot: "kit", kind: "main"), session(2, bot: "kit", parent: 1, status: "busy"),
    ]
    XCTAssertEqual(sessionActivities(rows)[1], .delegating)
    XCTAssertEqual(arrange(rows: rows)[0].activity, .running)
  }

  func testAnArchivedChildDoesNotMakeAConversationDelegating() {
    let rows = [
      session(1, bot: "kit", kind: "main"),
      session(2, bot: "rex", parent: 1, status: "busy", archived: true),
    ]
    XCTAssertEqual(sessionActivities(rows)[1], .idle)
  }

  func testAnAgentRunInsideTheConversationCountsAsDelegating() {
    let partners = arrange(rows: [session(1, bot: "kit", subagent: true)])
    XCTAssertEqual(partners[0].activity, .delegating)
  }

  func testAWorkingConversationRuns() {
    let partners = arrange(rows: [session(1, bot: "kit", status: "busy")])
    XCTAssertEqual(partners[0].activity, .running)
    XCTAssertEqual(
      arrange(rows: [session(1, bot: "kit", status: "starting")])[0].activity, .running)
  }

  func testAPromptOrATaskWaitingOnTheUserOutranksWork() {
    let waiting = arrange(
      rows: [session(1, bot: "kit", status: "busy", pending: prompt())])
    XCTAssertEqual(waiting[0].activity, .awaiting)

    let planned = arrange(
      rows: [session(1, bot: "kit", status: "busy")],
      tasks: [task("t1", "kit", status: "needs_user")])
    XCTAssertEqual(planned[0].activity, .awaiting)
    XCTAssertEqual(planned[0].needsUserCount, 1)

    // A task that is merely open says nothing about the partner's state.
    let open = arrange(rows: [session(1, bot: "kit")], tasks: [task("t1", "kit")])
    XCTAssertEqual(open[0].activity, .idle)
  }

  // MARK: Order

  func testTheMainConversationComesFirstThenRootsThenLinkedOnes() {
    let partners = arrange(rows: [
      session(5, bot: "kit"), session(4, bot: "kit", parent: 5),
      session(3, bot: "kit", kind: "main"), session(6, bot: "kit", parent: 3),
    ])
    XCTAssertEqual(partners[0].sessions.map(\.id), [3, 5, 6, 4])
  }

  func testPartnersWaitingOnTheUserComeFirstThenWorkingOnesThenTheRestByName() {
    let partners = arrange(
      roster: [identity("zeta", "Zeta"), identity("alpha", "Alpha")],
      rows: [session(1, bot: "kit", status: "busy")],
      tasks: [task("t1", "rex", status: "needs_user")])
    XCTAssertEqual(partners.map(\.id), ["rex", "kit", "alpha", "zeta"])
  }

  func testAWorkingPartnerKeepsItsPlaceWhileAnotherCatchesUp() {
    let kit = session(1, bot: "kit", status: "busy", last: now.addingTimeInterval(-5))
    var order = StickyOrder()
    func list(_ rows: [SessionRow]) -> [String] {
      arrangePartners(
        roster: [], rows: rows, owners: partnerOwners(rows), tasks: [], order: &order, now: now
      ).map(\.id)
    }
    let rex = session(2, bot: "rex", status: "busy", last: now.addingTimeInterval(-60))
    let first = list([kit, rex])
    // Rex prints a line now; Kit was busy first and stays above it.
    let second = list([kit, session(2, bot: "rex", status: "busy", last: now)])
    XCTAssertEqual(first, ["kit", "rex"])
    XCTAssertEqual(second, first)
  }

  // MARK: Names

  func testTheRosterNamesAPartnerAndListsItWithoutAConversation() {
    let partners = arrange(
      roster: [identity("kit", "Kit", tagline: "Ship it"), identity("idle", "Idle")],
      rows: [session(1, bot: "kit")])
    // Neither is working, so they read in name order.
    XCTAssertEqual(partners.map(\.id), ["idle", "kit"])
    XCTAssertEqual(partners[1].name, "Kit")
    XCTAssertEqual(partners[1].tagline, "Ship it")
    XCTAssertEqual(partners[0].name, "Idle")
    XCTAssertTrue(partners[0].sessions.isEmpty)
    XCTAssertNil(partners[0].directSession)
  }

  func testAPartnerIsNamedFromItsConversationWhenTheRosterIsUnavailable() {
    let partners = arrange(rows: [session(1, bot: "kit")])
    XCTAssertEqual(partners[0].name, "partner kit")
  }

  func testAPartnerIsNeverShownByItsRawId() {
    let partners = arrange(rows: [session(1, bot: "7f3a", unnamed: true)])
    XCTAssertEqual(partners[0].name, PartnerIdentity.fallbackName)
  }

  func testTheRosterLeavesOutEntriesWithoutAnId() {
    XCTAssertEqual(
      PartnerIdentity.parse([["id": "kit", "name": " Kit "], ["name": "no id"], ["id": ""]]),
      [identity("kit", "Kit")])
  }

  func testAPartnerWithOnlyItsConversationOpensItDirectly() {
    let partners = arrange(rows: [session(1, bot: "kit", kind: "main")])
    XCTAssertEqual(partners[0].directSession?.id, 1)

    let withTask = arrange(
      rows: [session(1, bot: "kit", kind: "main")], tasks: [task("t1", "kit")])
    XCTAssertNil(withTask[0].directSession)

    let withHelper = arrange(rows: [session(1, bot: "kit"), session(2, bot: "kit", parent: 1)])
    XCTAssertNil(withHelper[0].directSession)
  }

  // MARK: Tasks

  func testTasksReadTheBoardAndDefaultTheOnesFromAnOlderHost() {
    let tasks = PartnerTask.parse([
      [
        "id": "t1", "bot": "kit", "kind": "plan", "title": " Migrate ", "status": "needs_user",
        "reason": "Ready", "session_id": 9, "updated": 50,
        "payload": [
          "decision_summary": "Move the config first?",
          "steps": [["title": "Back up"], ["title": " "]],
        ],
      ],
      ["id": "t2", "bot": "rex"],
      ["bot": "no id"],
    ])
    XCTAssertEqual(tasks.count, 2)
    XCTAssertEqual(tasks[0].headline, "Migrate")
    XCTAssertEqual(tasks[0].body, "Move the config first?")
    XCTAssertEqual(tasks[0].steps, ["Back up"])
    XCTAssertEqual(tasks[0].sessionID, 9)
    XCTAssertEqual(tasks[0].updated, 50)
    XCTAssertEqual(tasks[1].kind, "task")
    XCTAssertEqual(tasks[1].status, "planned")
    XCTAssertEqual(tasks[1].headline, "Untitled task")
  }

  func testAHeadlineFallsBackToAStepThenTheDetail() {
    let detail = PartnerTask.parse([["id": "t1", "detail": "Do it"]])[0]
    XCTAssertEqual(detail.headline, "Do it")
    let step = PartnerTask.parse([["id": "t1", "payload": ["steps": [["title": "Step"]]]]])[0]
    XCTAssertEqual(step.headline, "Step")
  }

  func testAnOutboundDraftIsOnlyEverTurnedDownHere() {
    let draft = task("t1", "kit", kind: "outbound", status: "needs_user")
    XCTAssertTrue(draft.needsApproval)
    XCTAssertFalse(draft.canApprove)

    let plan = task("t2", "kit", kind: "plan", status: "needs_user")
    XCTAssertTrue(plan.canApprove)
    XCTAssertFalse(task("t3", "kit", kind: "plan", status: "in_progress").canApprove)
  }

  func testAPlainTaskMovesOneStepAtATime() {
    func action(_ status: String) -> (label: String, status: String)? {
      task("t1", "kit", status: status).primaryAction
    }
    XCTAssertEqual(action("needs_user")?.label, "Approve")
    XCTAssertEqual(action("needs_user")?.status, "in_progress")
    XCTAssertEqual(action("planned")?.label, "Start")
    XCTAssertEqual(action("waiting")?.label, "Continue")
    XCTAssertEqual(action("in_progress")?.label, "Complete")
    XCTAssertNil(action("done"))
    XCTAssertNil(task("t1", "kit", kind: "plan").primaryAction)
  }

  func testClosedTasksAreHistoryAndDecisionsComeFirst() {
    let done = task("t1", "kit", status: "done", updated: 9)
    let planned = task("t2", "kit", updated: 5)
    let waiting = task("t3", "kit", status: "needs_user", updated: 1)
    XCTAssertFalse(done.isOpen)
    XCTAssertTrue(waiting.isOpen)
    // The decision leads; the rest follow from the most recently updated.
    XCTAssertEqual(PartnerTask.urgentFirst([done, planned, waiting]).map(\.id), ["t3", "t1", "t2"])

    // A closed task is history and is not listed under its partner any more.
    let partners = arrange(rows: [session(1, bot: "kit")], tasks: [done, planned, waiting])
    XCTAssertEqual(partners[0].tasks.map(\.id), ["t3", "t2"])
  }

  // MARK: A desktop without the partner board

  func testAFailedBoardRequestKeepsThePreviousValue() async throws {
    let older = APIError(status: 404, code: "not_found", detail: "")
    let broken = APIError(status: 500, code: "internal", detail: "")
    let away = URLError(.notConnectedToInternet)
    let failures: [Error] = [older, broken, away]
    for error in failures {
      let kept: Int? = try? await keepingPrevious { () async throws -> Int in throw error }
      XCTAssertNil(kept, "should keep the previous board for \(error)")
    }
    let board = try await keepingPrevious { () async throws -> Int in 3 }
    XCTAssertEqual(board, 3)
  }

  func testARejectedTokenIsPassedOn() async throws {
    let expired = APIError(status: 401, code: "unauthorized", detail: "")
    do {
      _ = try await keepingPrevious { () async throws -> Int in throw expired }
      XCTFail("a rejected token must reach the store")
    } catch let error as APIError {
      XCTAssertTrue(error.isAuth)
    }
  }

  // MARK: Attention

  func testAPromptOrATaskWaitingOnTheUserIsNewsOnce() {
    let prompted = session(1, bot: "kit", pending: prompt())
    let waiting = task("t1", "kit", status: "needs_user")
    let open = task("t2", "kit")
    let current = attentionKeys(rows: [prompted, session(2)], tasks: [waiting, open])
    XCTAssertEqual(current, ["1/q:q1", "t/t1"])

    var seen = Set<String>()
    XCTAssertTrue(noteAttention(current, seen: &seen))
    XCTAssertFalse(noteAttention(current, seen: &seen))
    XCTAssertTrue(noteAttention(current.union(["t/t3"]), seen: &seen))
  }

  func testTheInitialIsTheFirstWholeCharacter() {
    XCTAssertEqual(partnerInitial("kit"), "K")
    XCTAssertEqual(partnerInitial("e\u{301}clair"), "E\u{301}")
    XCTAssertEqual(partnerInitial("👨‍👩‍👧 Family"), "👨‍👩‍👧")
    XCTAssertEqual(partnerInitial(""), "")
  }
}
