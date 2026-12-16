import Foundation

nonisolated struct T3VoiceIntentCatalog: Codable, Sendable {
  struct Project: Codable, Sendable {
    let environmentId: String
    let projectId: String
    let title: String
    let environmentLabel: String
  }

  var projects: [Project] = []

  private static let storageKey = "t3.voiceIntent.projects.v1"

  private static var defaults: UserDefaults {
    let groupId = Bundle.main.object(forInfoDictionaryKey: "ExpoWidgetsAppGroupIdentifier") as? String
    return groupId.flatMap { UserDefaults(suiteName: $0) } ?? .standard
  }

  static func load() -> Self {
    guard let json = defaults.string(forKey: storageKey),
          let catalog = try? JSONDecoder().decode(Self.self, from: Data(json.utf8))
    else { return Self() }
    return catalog
  }

  static func save(_ json: String) {
    defaults.set(json, forKey: storageKey)
  }
}

nonisolated enum T3VoiceEntityID {
  static func make(_ environmentId: String, _ projectId: String) -> String {
    "\(environmentId)\u{1F}\(projectId)"
  }

  static func resolve(_ identifiers: [String], in projects: [T3VoiceIntentCatalog.Project])
    -> [T3VoiceIntentCatalog.Project] {
    let known = Dictionary(projects.map { (make($0.environmentId, $0.projectId), $0) },
                           uniquingKeysWith: { first, _ in first })
    return identifiers.compactMap { id in
      if let project = known[id] { return project }
      // A saved shortcut can outlive a temporarily offline environment's catalog entry.
      let parts = id.split(separator: "\u{1F}", maxSplits: 1, omittingEmptySubsequences: false)
      guard parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty else { return nil }
      return T3VoiceIntentCatalog.Project(
        environmentId: String(parts[0]), projectId: String(parts[1]), title: "Project", environmentLabel: ""
      )
    }
  }
}
