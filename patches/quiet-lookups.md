# Quiet lookups

## Requirement

A lookup that answers from memory, or a secret read that succeeds, makes no span. Every pull request
read looks a driver up for each project folder, so on 2026-12-23 `SourceControlDrivers.get` made 4.0M
and `PullRequestProviderRegistry.get` 1.35M of the fleet's 19M spans a day. `routineSpan` doesn't
help: it thins out the local trace file only, never what goes out over OTLP.

## Implementation

- `SourceControlDrivers.get` (`apps/server/src/sourceControl/builtInDrivers.ts`) and
  `PullRequestProviderRegistry.get` (`apps/server/src/pullRequest/PullRequestProviderRegistry.ts`)
  use `Effect.fnUntraced`. `SourceControlDrivers.build` keeps its span: it loads the driver, once, and
  is where a load fails.
- `ServerSecretStore.get` (`apps/server/src/auth/ServerSecretStore.ts`) makes a span only for a read
  that fails. Callers such as `config.readAgentActivityPublishingActive` go on without the secret, so
  their own spans end as successes.

## Removal

Retire this patch when upstream stops tracing these lookups.
