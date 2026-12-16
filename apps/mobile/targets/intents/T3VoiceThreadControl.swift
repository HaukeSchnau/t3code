import AppIntents
import SwiftUI
import WidgetKit

@available(iOS 18.0, *)
nonisolated struct NewVoiceThreadControlConfiguration: ControlConfigurationIntent {
  static let title: LocalizedStringResource = "New Voice Thread"

  @Parameter(title: "Project") var project: T3VoiceProjectEntity?
}

@available(iOS 18.0, *)
nonisolated struct NewVoiceThreadControlValue: Sendable {
  let project: T3VoiceProjectEntity?
}

@available(iOS 18.0, *)
nonisolated struct NewVoiceThreadControlProvider: AppIntentControlValueProvider {
  func previewValue(configuration: NewVoiceThreadControlConfiguration) -> NewVoiceThreadControlValue {
    NewVoiceThreadControlValue(project: configuration.project)
  }

  func currentValue(configuration: NewVoiceThreadControlConfiguration) async throws -> NewVoiceThreadControlValue {
    NewVoiceThreadControlValue(project: configuration.project)
  }
}

@available(iOS 18.0, *)
struct NewVoiceThreadControl: ControlWidget {
  static let kind = "NewVoiceThreadControl"

  var body: some ControlWidgetConfiguration {
    AppIntentControlConfiguration(kind: Self.kind, provider: NewVoiceThreadControlProvider()) { value in
      ControlWidgetButton(action: StartVoiceThreadIntent(project: value.project)) {
        Label(value.project?.title ?? "New Voice Thread", systemImage: "mic.fill")
      }
    }
    .displayName("New Voice Thread")
    .description("Open T3 Code and start recording a new thread.")
  }
}
