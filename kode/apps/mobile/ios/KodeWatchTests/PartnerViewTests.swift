import ImageIO
import SwiftUI
import UniformTypeIdentifiers
import XCTest
@testable import KodeWatch

/// Draws the partner views that need no store at the row widths of the
/// smallest and the largest watch. A row must stay short enough to keep the
/// list glanceable; the images are written out for review when the test
/// runs with `WATCH_SNAPSHOTS` in its environment.
@MainActor
final class PartnerViewTests: XCTestCase {
  /// A 40mm watch is 162pt wide and leaves about 128pt for a row's content;
  /// a 49mm one is 208pt wide.
  private let narrow: CGFloat = 128
  private let wide: CGFloat = 176

  private func render<V: View>(_ view: V, width: CGFloat, dark: Bool = false) -> CGImage {
    let renderer = ImageRenderer(
      content: view
        .frame(width: width)
        .environment(\.colorScheme, dark ? .dark : .light))
    renderer.scale = 2
    renderer.proposedSize = ProposedViewSize(width: width, height: .infinity)
    guard let image = renderer.cgImage else {
      fatalError("the view did not draw")
    }
    return image
  }

  private func points(_ image: CGImage) -> CGSize {
    CGSize(width: CGFloat(image.width) / 2, height: CGFloat(image.height) / 2)
  }

  /// Draws the view on the background of its appearance, so the image can be
  /// looked at anywhere.
  private func snapshot<V: View>(_ view: V, width: CGFloat, dark: Bool, _ name: String) throws {
    guard ProcessInfo.processInfo.environment["WATCH_SNAPSHOTS"] != nil else { return }
    let image = render(
      view.background(Color(dark ? .black : .white)), width: width, dark: dark)
    let directory = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
      .appendingPathComponent("watch-snapshots", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let url = directory.appendingPathComponent("\(name).png") as CFURL
    let destination = CGImageDestinationCreateWithURL(
      url, UTType.png.identifier as CFString, 1, nil)!
    CGImageDestinationAddImage(destination, image, nil)
    XCTAssertTrue(CGImageDestinationFinalize(destination))
  }

  private func session(_ id: Int, status: String = "idle", kind: String? = "main") -> SessionRow {
    SessionRow(
      summary: SessionSummary(
        id: id, backendKey: "claude", title: "Main", status: status, cwd: nil, botID: "kit",
        botName: "Kit", botTagline: nil, botKind: kind, parentSessionID: nil, childArchived: false,
        hasActiveSubagent: false),
      pending: nil, transcript: [], userMessages: [], lastActivity: nil)
  }

  /// A plan that overflows every limit of the task summary.
  private func plan(_ id: String, status: String = "needs_user") -> PartnerTask {
    PartnerTask(
      id: id, bot: "kit", kind: "plan",
      title: "Move the relay queue guard behind the lease check and keep the old path "
        + "for desktops that predate it",
      detail: "The relay drops a queued input whenever the lease is renewed while a turn "
        + "is still running. The guard has to run before the renewal and after the queue "
        + "is drained, on both the relay and the desktop.",
      status: status, reason: "Queued inputs were lost twice this week",
      decisionSummary: "Ship the guard behind a flag first, or switch every desktop over "
        + "in one release?",
      steps: [
        "Add the guard to the relay", "Drain the queue before renewing", "Add a regression test",
        "Backport to the desktop bridge", "Write the release note", "A sixth step that stays hidden",
      ],
      sessionID: 9, updated: 50)
  }

  private var longLine: String {
    "The relay now renews the lease only after the queue is drained, so a queued input is "
      + "never dropped while a turn runs."
  }

  private var longTagline: String {
    "Reviews pull requests and keeps the release notes up to date"
  }

  private func partner(
    _ activity: PartnerActivity, sessions: [SessionRow], tasks: [PartnerTask] = [],
    tagline: String = ""
  ) -> Partner {
    Partner(
      id: "kit", name: "Kit", tagline: tagline, sessions: sessions, tasks: tasks,
      activity: activity)
  }

  func testAPartnerRowStaysShortOnTheSmallestWatch() throws {
    let waiting = partner(
      .awaiting, sessions: [session(1)], tasks: [plan("t1"), plan("t2")])
    let running = partner(
      .running,
      sessions: [
        SessionRow(
          summary: session(2, status: "busy").summary, pending: nil,
          transcript: [TranscriptLine(id: "m1", role: "assistant", text: longLine)],
          userMessages: [], lastActivity: nil)
      ])
    let idle = partner(.idle, sessions: [], tagline: longTagline)

    let rows: [(name: String, view: PartnerRowView)] = [
      ("row-waiting", PartnerRowView(partner: waiting)),
      ("row-running", PartnerRowView(partner: running)),
      ("row-idle", PartnerRowView(partner: idle)),
    ]
    for (name, view) in rows {
      let height = points(render(view, width: narrow)).height
      XCTAssertLessThanOrEqual(height, 64, "\(name) is \(height)pt tall on a 40mm watch")
      try snapshot(view, width: narrow, dark: true, "\(name)-40mm-dark")
      try snapshot(view, width: wide, dark: false, "\(name)-49mm-light")
    }
  }

  func testThePinnedEntryFitsTheSmallestWatch() throws {
    for count in [1, 12] {
      let entry = DecisionsEntryView(count: count)
      let height = points(render(entry, width: narrow)).height
      XCTAssertLessThanOrEqual(height, 44, "\(count) needs \(height)pt")
      try snapshot(entry, width: narrow, dark: true, "decisions-\(count)-40mm")
    }
  }

  func testATaskRowStaysShortOnTheSmallestWatch() throws {
    let row = PartnerTaskRow(task: plan("t1"), partnerName: "Koding Partner With A Long Name")
    let height = points(render(row, width: narrow)).height
    XCTAssertLessThanOrEqual(height, 96, "the task row is \(height)pt tall on a 40mm watch")
    try snapshot(row, width: narrow, dark: true, "task-row-40mm-dark")
    try snapshot(row, width: wide, dark: false, "task-row-49mm-light")
  }

  func testThePartnerHeaderFitsTheSmallestWatch() throws {
    let header = PartnerHeaderView(partner: partner(.idle, sessions: [], tagline: longTagline))
    let height = points(render(header, width: narrow)).height
    XCTAssertLessThanOrEqual(height, 56, "the header is \(height)pt tall on a 40mm watch")
    try snapshot(header, width: narrow, dark: true, "partner-header-40mm-dark")
  }

  func testTheTaskSummaryKeepsItsTextWithinLimits() throws {
    let summary = PartnerTaskSummary(task: plan("t1"))
    let height = points(render(summary, width: narrow)).height
    // The fixture overflows every limit, so this is the height of ten lines
    // of text, five steps of up to two lines and three of reason; a limit
    // that stops holding shows up as a taller block.
    XCTAssertLessThanOrEqual(height, 480, "the summary is \(height)pt tall on a 40mm watch")
    try snapshot(summary, width: narrow, dark: true, "task-summary-40mm-dark")
    try snapshot(summary, width: wide, dark: false, "task-summary-49mm-light")
  }
}
