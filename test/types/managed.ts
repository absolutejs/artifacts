import {
  managedArtifacts,
  type ManagedArtifactOptions,
  defineArtifactRegistry,
  standardArtifactDefinitions,
} from "../../src";
import { managedBlobStore } from "@absolutejs/blob/managed";
declare const opts: ManagedArtifactOptions;
declare const blob: ReturnType<typeof managedBlobStore>;
managedArtifacts({
  ...opts,
  blob,
  registry: defineArtifactRegistry(standardArtifactDefinitions),
});
