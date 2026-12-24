import SwiftUI

/// Push destinations for the partner screens. Conversations keep using
/// their id as the value.
struct PartnerRoute: Hashable {
  let id: String
}

struct PartnerTaskRoute: Hashable {
  let id: String
}

extension PartnerActivity {
  /// The phone's activity colors: warning orange, busy green and, for a
  /// conversation that handed its work to a child, DSH violet
  /// (`--kode-ws-violet`, `#7c3aed` on light and `#a78bfa` on dark).
  func color(dark: Bool) -> Color {
    switch self {
    case .awaiting: return .orange
    case .running: return .green
    case .delegating:
      return dark
        ? Color(red: 0.655, green: 0.545, blue: 0.980)
        : Color(red: 0.486, green: 0.227, blue: 0.929)
    case .idle: return .gray
    }
  }

  var label: String {
    switch self {
    case .awaiting: return "Needs you"
    case .running: return "Running"
    case .delegating: return "Delegating"
    case .idle: return "Idle"
    }
  }
}

/// The row pinned on top of the home list while partner tasks wait on the
/// user.
struct DecisionsEntryView: View {
  let count: Int

  var body: some View {
    Label(count == 1 ? "1 task needs you" : "\(count) tasks need you", systemImage: "checklist")
      .font(.headline)
      .foregroundStyle(.orange)
  }
}

/// One partner on the home list: its name, how many tasks wait on the user
/// and the most pressing thing about it.
struct PartnerRowView: View {
  let partner: Partner
  @Environment(\.colorScheme) private var colorScheme

  /// The one thing worth knowing about the partner, the most pressing first.
  private enum Detail {
    case task(PartnerTask)
    case approval
    case lastLine(String)
    case tagline(String)
    case backend(String)
    case noConversation
  }

  private var detail: Detail {
    if let task = partner.tasks.first(where: \.needsUser) { return .task(task) }
    if partner.sessions.contains(where: { $0.pending != nil }) { return .approval }
    if let last = partner.sessions.first?.transcript.last { return .lastLine(last.text) }
    if !partner.tagline.isEmpty { return .tagline(partner.tagline) }
    if let primary = partner.sessions.first { return .backend(primary.summary.backendKey) }
    return .noConversation
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Circle()
          .fill(partner.activity.color(dark: colorScheme == .dark))
          .frame(width: 7, height: 7)
        Text(partner.name)
          .font(.headline)
          .lineLimit(1)
        Spacer(minLength: 2)
        if partner.needsUserCount > 0 {
          Text("\(partner.needsUserCount)")
            .font(.system(size: 12, weight: .semibold).monospacedDigit())
            .foregroundStyle(.black)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(.orange, in: Capsule())
            .accessibilityLabel(needsYouLabel)
        }
      }
      detailText
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(partner.name), \(partner.activity.label). \(detailLabel)")
  }

  @ViewBuilder private var detailText: some View {
    switch detail {
    case .task(let task):
      Label(task.headline, systemImage: "checklist")
        .font(.caption2)
        .foregroundStyle(.orange)
        .lineLimit(2)
    case .approval:
      Label("Needs approval", systemImage: "hand.raised.fill")
        .font(.caption)
        .foregroundStyle(.orange)
    case .lastLine(let text), .tagline(let text):
      Text(text)
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(2)
    case .backend(let key):
      Text(key)
        .font(.caption2)
        .foregroundStyle(.secondary)
    case .noConversation:
      Text("No running conversation")
        .font(.caption2)
        .foregroundStyle(.secondary)
    }
  }

  private var needsYouLabel: String {
    partner.needsUserCount == 1 ? "1 task needs you" : "\(partner.needsUserCount) tasks need you"
  }

  /// What VoiceOver reads in place of `detailText`.
  private var detailLabel: String {
    switch detail {
    case .task(let task): return "\(task.headline). \(needsYouLabel)"
    case .approval: return "Needs approval."
    case .lastLine(let text), .tagline(let text): return text
    case .backend: return ""
    case .noConversation: return "No running conversation."
    }
  }
}

/// A task as it reads in a list: who it is for, what it is about and how it
/// stands.
struct PartnerTaskRow: View {
  let task: PartnerTask
  var partnerName: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      if let partnerName {
        Text(partnerName)
          .font(.caption2)
          .foregroundStyle(.secondary)
          .lineLimit(1)
      }
      Text(task.headline)
        .font(.headline)
        .lineLimit(2)
      TaskStatusLabel(task: task)
    }
    .accessibilityElement(children: .combine)
  }
}

/// A task's status, orange while it waits on the user.
struct TaskStatusLabel: View {
  let task: PartnerTask

  var body: some View {
    Label(task.statusLabel, systemImage: symbol)
      .font(.caption2)
      .foregroundStyle(task.needsUser ? .orange : .secondary)
  }

  private var symbol: String {
    switch task.status {
    case "needs_user": return "hand.raised.fill"
    case "in_progress": return "play.fill"
    case "waiting": return "clock"
    default: return "circle"
    }
  }
}

/// Every partner task waiting on the user, with a switch to all open tasks.
struct DecisionsView: View {
  @EnvironmentObject private var store: WatchStore
  @State private var showOpen = false

  var body: some View {
    List {
      let tasks = shown
      if tasks.isEmpty {
        Text(showOpen ? "No open tasks." : "Nothing needs you.")
          .foregroundStyle(.secondary)
      }
      ForEach(tasks) { task in
        NavigationLink(value: PartnerTaskRoute(id: task.id)) {
          PartnerTaskRow(task: task, partnerName: store.partner(task.bot)?.name)
        }
      }
      Button(showOpen ? "Only tasks needing you" : "All open tasks") {
        showOpen.toggle()
      }
      .font(.footnote)
    }
    .navigationTitle("Partner tasks")
  }

  private var shown: [PartnerTask] {
    let open = store.partnerTasks.filter(\.isOpen)
    return showOpen ? open : open.filter(\.needsUser)
  }
}

/// A partner with more to show than its conversation: its tasks first, then
/// the way into the conversation, then the conversation's other sessions.
struct PartnerView: View {
  let partnerID: String
  @EnvironmentObject private var store: WatchStore

  var body: some View {
    List {
      if let partner = store.partner(partnerID) {
        Section {
          PartnerHeaderView(partner: partner)
        }
        if !partner.tasks.isEmpty {
          Section("Tasks") {
            ForEach(partner.tasks) { task in
              NavigationLink(value: PartnerTaskRoute(id: task.id)) {
                PartnerTaskRow(task: task)
              }
            }
          }
        }
        if let primary = partner.sessions.first {
          Section {
            NavigationLink(value: primary.id) {
              Label("Open conversation", systemImage: "bubble.left.and.bubble.right.fill")
            }
          }
          if partner.sessions.count > 1 {
            Section("Other sessions") {
              ForEach(partner.sessions.dropFirst()) { row in
                NavigationLink(value: row.id) {
                  SessionRowView(row: row)
                }
              }
            }
          }
        } else {
          Section {
            Text("No running conversation. Start one in Kode on your iPhone.")
              .font(.footnote)
              .foregroundStyle(.secondary)
          }
        }
      } else {
        Text("This partner is no longer on this desktop.")
          .foregroundStyle(.secondary)
      }
    }
    .navigationTitle(store.partner(partnerID)?.name ?? "Partner")
  }
}

/// A partner's initial and name, with the one line it introduces itself by.
struct PartnerHeaderView: View {
  let partner: Partner

  var body: some View {
    HStack(spacing: 10) {
      PartnerInitialBadge(name: partner.name, size: 30)
      VStack(alignment: .leading, spacing: 2) {
        Text(partner.name)
          .font(.headline)
        if !partner.tagline.isEmpty {
          Text(partner.tagline)
            .font(.caption2)
            .foregroundStyle(.secondary)
            .lineLimit(2)
        }
      }
    }
    .accessibilityElement(children: .combine)
  }
}

/// The initial of a partner's name where the phone shows its avatar. The
/// watch does not download avatar images.
struct PartnerInitialBadge: View {
  let name: String
  let size: CGFloat

  var body: some View {
    Text(partnerInitial(name))
      .font(.system(size: size * 0.5, weight: .semibold))
      .foregroundStyle(.primary)
      .frame(width: size, height: size)
      .background(Color.accentColor.opacity(0.28), in: Circle())
      .accessibilityHidden(true)
  }
}

/// What a task says: its headline and status, the text to read before
/// deciding, the steps of a plan and why it stands as it does.
struct PartnerTaskSummary: View {
  let task: PartnerTask

  var body: some View {
    Text(task.headline)
      .font(.headline)
    TaskStatusLabel(task: task)
    if !task.body.isEmpty {
      Text(task.body)
        .font(.footnote)
        .lineLimit(10)
    }
    if !task.steps.isEmpty {
      VStack(alignment: .leading, spacing: 2) {
        Text("Steps")
          .font(.caption2.weight(.semibold))
        ForEach(Array(task.steps.prefix(5).enumerated()), id: \.offset) { index, step in
          Text("\(index + 1). \(step)")
            .font(.caption2)
            .lineLimit(2)
        }
      }
    }
    if !task.reason.isEmpty, task.reason != task.body {
      Text("Reason: \(task.reason)")
        .font(.caption2)
        .foregroundStyle(.secondary)
        .lineLimit(3)
    }
  }
}

/// One partner task with the actions the phone's task board offers. The
/// same limits apply: a plan is approved here, a drafted message is only
/// ever sent by the desktop, and a plain task moves one step at a time.
struct PartnerTaskView: View {
  let taskID: String
  @EnvironmentObject private var store: WatchStore
  @State private var submitting = false
  @State private var error: String?
  @State private var note: String?

  var body: some View {
    List {
      if let task = store.partnerTask(taskID) {
        Section {
          if let partner = store.partner(task.bot) {
            HStack(spacing: 6) {
              PartnerInitialBadge(name: partner.name, size: 18)
              Text(partner.name)
                .font(.caption)
                .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
          }
          PartnerTaskSummary(task: task)
        }
        actions(task)
      } else {
        Text("This task is no longer on the board.")
          .foregroundStyle(.secondary)
      }
    }
    .navigationTitle("Task")
  }

  @ViewBuilder private func actions(_ task: PartnerTask) -> some View {
    Section {
      if task.needsApproval {
        if !task.canApprove {
          Label("Send this draft from the Kode desktop app.", systemImage: "iphone")
            .font(.footnote)
            .foregroundStyle(.orange)
        }
        noteButton
        if note != nil {
          Button("Clear note", role: .destructive) { note = nil }
            .disabled(submitting)
        }
        if task.canApprove {
          Button {
            Task {
              await act { try await store.review(taskID: task.id, approve: true, note: note) }
            }
          } label: {
            if submitting {
              ProgressView()
            } else {
              Text("Approve")
            }
          }
          .tint(.green)
          .disabled(submitting)
        }
        Button(role: .destructive) {
          Task { await act { try await store.review(taskID: task.id, approve: false, note: note) } }
        } label: {
          Text("Reject")
        }
        .disabled(submitting)
      } else if let action = task.primaryAction {
        Button {
          Task { await act { try await store.advance(taskID: task.id, to: action.status) } }
        } label: {
          if submitting {
            ProgressView()
          } else {
            Text(action.label)
          }
        }
        .tint(.accentColor)
        .disabled(submitting)
      }
      if let error {
        Text(error)
          .font(.footnote)
          .foregroundStyle(.red)
      }
      if let sessionID = task.sessionID, store.row(sessionID) != nil {
        NavigationLink(value: sessionID) {
          Label("Open session", systemImage: "bubble.left.and.bubble.right.fill")
        }
      }
    }
  }

  /// The spoken note that goes to the partner with the decision.
  private var noteButton: some View {
    Button {
      if !presentDictation({ text in
        if !text.isEmpty { note = text }
      }) {
        error = "Dictation is unavailable here."
      }
    } label: {
      Label(note.map { "Note: \($0)" } ?? "Add a voice note", systemImage: "mic.fill")
        .lineLimit(2)
    }
    .disabled(submitting)
  }

  private func act(_ change: () async throws -> Void) async {
    submitting = true
    error = nil
    defer { submitting = false }
    do {
      try await change()
      WKHaptics.success()
    } catch {
      self.error = error.localizedDescription
      WKHaptics.failure()
    }
  }
}
