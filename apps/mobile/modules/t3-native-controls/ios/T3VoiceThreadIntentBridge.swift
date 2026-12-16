import Foundation
import WidgetKit

public final class T3VoiceThreadIntentBridge: @unchecked Sendable {
  private static let shared = T3VoiceThreadIntentBridge()
  private let lock = NSLock()
  private var pendingRequest: [String: String]?
  private var drainedBeforeObserving = false
  private var listener: (([String: String]) -> Void)?
  private var catalogUpdated: (() -> Void)?

  public static var onCatalogUpdated: (() -> Void)? {
    get { shared.lock.withLock { shared.catalogUpdated } }
    set { shared.lock.withLock { shared.catalogUpdated = newValue } }
  }

  public static func dispatch(environmentId: String?, projectId: String?) {
    var request = ["id": UUID().uuidString]
    request["environmentId"] = environmentId
    request["projectId"] = projectId
    shared.lock.withLock {
      guard shared.listener != nil else {
        shared.pendingRequest = request
        return
      }
      enqueue(request)
    }
  }

  private static func enqueue(_ request: [String: String]) {
    DispatchQueue.main.async {
      let listener = shared.lock.withLock {
        if shared.listener == nil { shared.pendingRequest = request }
        return shared.listener
      }
      listener?(request)
    }
  }

  static func setListener(_ listener: (([String: String]) -> Void)?) {
    shared.lock.withLock {
      shared.listener = listener
      // Expo starts observing asynchronously. A press can arrive after JS drained the cold launch.
      if listener != nil, shared.drainedBeforeObserving, let request = shared.pendingRequest {
        shared.pendingRequest = nil
        enqueue(request)
      }
      shared.drainedBeforeObserving = false
    }
  }

  static func takePending() -> [String: String]? {
    shared.lock.withLock {
      shared.drainedBeforeObserving = shared.listener == nil
      defer { shared.pendingRequest = nil }
      return shared.pendingRequest
    }
  }

  static func saveProjectsCatalog(_ json: String) {
    let groupId = Bundle.main.object(forInfoDictionaryKey: "ExpoWidgetsAppGroupIdentifier") as? String
    let defaults = groupId.flatMap { UserDefaults(suiteName: $0) } ?? .standard
    defaults.set(json, forKey: "t3.voiceIntent.projects.v1")
    DispatchQueue.main.async {
      if #available(iOS 18.0, *) {
        ControlCenter.shared.reloadControls(ofKind: "NewVoiceThreadControl")
      }
      onCatalogUpdated?()
    }
  }
}
