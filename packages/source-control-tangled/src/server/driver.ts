import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";

import * as TangledClient from "./TangledClient.ts";
import * as TangledIssueTracker from "./TangledIssueTracker.ts";
import * as TangledPullRequestProvider from "./TangledPullRequestProvider.ts";
import * as TangledRepositories from "./TangledRepositories.ts";
import * as TangledSourceControlProvider from "./TangledSourceControlProvider.ts";

// The one setting read from the environment is optional, so reading it cannot fail.
const services = TangledRepositories.layer.pipe(
  Layer.provideMerge(TangledClient.layer),
  Layer.orDie,
);

const makeInstance = Effect.all({
  sourceControl: TangledSourceControlProvider.make,
  discovery: TangledSourceControlProvider.makeDiscovery,
  pullRequests: TangledPullRequestProvider.make,
  issues: TangledIssueTracker.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
