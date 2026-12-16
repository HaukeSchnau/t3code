import AppIntents
import Foundation
#if canImport(T3NativeControls)
internal import T3NativeControls
#endif

nonisolated struct T3VoiceProjectEntity: AppEntity {
  static let typeDisplayRepresentation: TypeDisplayRepresentation = "Project"
  static let defaultQuery = T3VoiceProjectQuery()

  let environmentId: String
  let projectId: String
  let title: String
  let environmentLabel: String
  var id: String { T3VoiceEntityID.make(environmentId, projectId) }

  init(_ project: T3VoiceIntentCatalog.Project) {
    environmentId = project.environmentId
    projectId = project.projectId
    title = project.title
    environmentLabel = project.environmentLabel
  }

  var displayRepresentation: DisplayRepresentation {
    DisplayRepresentation(
      title: "\(title)",
      subtitle: environmentLabel.isEmpty ? nil : "\(environmentLabel)"
    )
  }
}

nonisolated struct T3VoiceProjectQuery: EntityStringQuery {
  func suggestedEntities() async throws -> [T3VoiceProjectEntity] {
    T3VoiceIntentCatalog.load().projects.map(T3VoiceProjectEntity.init)
  }

  func entities(matching string: String) async throws -> [T3VoiceProjectEntity] {
    let query = string.trimmingCharacters(in: .whitespacesAndNewlines)
    return try await suggestedEntities().filter {
      query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) ||
        $0.environmentLabel.localizedCaseInsensitiveContains(query)
    }
  }

  func entities(for identifiers: [String]) async throws -> [T3VoiceProjectEntity] {
    T3VoiceEntityID.resolve(identifiers, in: T3VoiceIntentCatalog.load().projects)
      .map(T3VoiceProjectEntity.init)
  }
}

struct StartVoiceThreadIntent: AppIntent {
  static let title: LocalizedStringResource = "New Voice Thread"
  static let description = IntentDescription("Start a new T3 Code thread with voice input, or stop recording and send.")
  static let openAppWhenRun: Bool = true

  @Parameter(title: "Project", description: "Leave empty to open your last-used project.")
  var project: T3VoiceProjectEntity?

  init() {}

  init(project: T3VoiceProjectEntity?) {
    self.project = project
  }

  static var parameterSummary: some ParameterSummary {
    When(\.$project, .hasAnyValue) {
      Summary("New voice thread in \(\.$project)")
    } otherwise: {
      Summary("New voice thread") {
        \.$project
      }
    }
  }

  @MainActor
  func perform() async throws -> some IntentResult {
    #if canImport(T3NativeControls)
    T3VoiceThreadIntentBridge.dispatch(environmentId: project?.environmentId, projectId: project?.projectId)
    #endif
    return .result()
  }
}

#if canImport(T3NativeControls)
struct T3VoiceAppShortcuts: AppShortcutsProvider {
  static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: StartVoiceThreadIntent(),
      phrases: [
        "New voice thread in \(.applicationName)",
        "Start a voice thread in \(.applicationName)",
        "Voice thread in \(\.$project) with \(.applicationName)"
      ],
      shortTitle: "New Voice Thread",
      systemImageName: "mic.fill"
    )
  }

  static func observeCatalog() {
    T3VoiceThreadIntentBridge.onCatalogUpdated = {
      T3VoiceAppShortcuts.updateAppShortcutParameters()
    }
  }
}
#endif
