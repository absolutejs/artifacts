import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  ArtifactError,
  createArtifactService,
  createMemoryArtifactStore,
  defineArtifactRegistry,
  type ArtifactPublisher,
  type ArtifactStore,
} from "../src";
import {
  clearArtifactsHealthLog,
  createArtifactsHealthChecks,
  type ArtifactsHealthCheckName,
  type ArtifactsHealthOptions,
} from "../src/health";
import { createArtifactRAGIndexCoordinator } from "../src/rag";

beforeEach(() => clearArtifactsHealthLog());
afterEach(() => clearArtifactsHealthLog());

const run = async (
  name: ArtifactsHealthCheckName,
  options: ArtifactsHealthOptions = {},
) => {
  const check = createArtifactsHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const registry = defineArtifactRegistry({
  page: {
    capabilities: ["edit", "publish"],
    content: Type.Object({ text: Type.String() }),
    label: "Page",
  },
});
const down = () => {
  throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
};
const times = async (count: number, call: () => Promise<unknown>) => {
  for (let index = 0; index < count; index += 1)
    await call().catch(() => undefined);
};

describe("artifacts health", () => {
  test("names its checks; events only when given a store", () => {
    expect(createArtifactsHealthChecks().map((check) => check.name)).toEqual([
      "artifacts_store",
      "artifacts_assets",
      "artifacts_publisher",
      "artifacts_indexing",
    ]);
  });

  test("a failing store fails; not found and conflicts don't count", async () => {
    const memory = createMemoryArtifactStore({ synthetic: true });
    const service = createArtifactService(
      { synthetic: true },
      { registry, store: memory },
    );
    await expect(service.get("owner", "missing")).rejects.toBeInstanceOf(
      ArtifactError,
    );
    expect((await run("artifacts_store")).status).toBe("pass");

    const broken: ArtifactStore = { ...memory, get: async () => down() };
    const failing = createArtifactService(
      { synthetic: true },
      { registry, store: broken },
    );
    await times(3, () => failing.get("owner", "a"));
    expect(await run("artifacts_store")).toMatchObject({
      observed: { failing: ["get"] },
      status: "fail",
    });
  });

  test("a failing publisher fails publishing", async () => {
    const publisher: ArtifactPublisher = {
      publish: async () => down(),
      unpublish: async () => undefined,
    };
    const service = createArtifactService(
      { synthetic: true },
      {
        publisher,
        registry,
        store: createMemoryArtifactStore({ synthetic: true }),
      },
    );
    const artifact = await service.create("owner", {
      content: { text: "hi" },
      createdBy: "agent",
      kind: "page",
      title: "Page",
    });
    await times(3, () => service.publish("owner", artifact.id));
    expect((await run("artifacts_publisher")).status).toBe("fail");
  });

  test("a failing RAG target fails indexing, and its error survives a failing state write", async () => {
    const memory = createMemoryArtifactStore({ synthetic: true });
    const service = createArtifactService(
      { synthetic: true },
      { registry, store: memory },
    );
    const artifact = await service.create("owner", {
      content: { text: "hi" },
      createdBy: "agent",
      kind: "page",
      title: "Page",
    });
    const coordinator = createArtifactRAGIndexCoordinator(
      { synthetic: true },
      {
        reader: { read: async () => new Uint8Array() },
        service: {
          getIndexingState: async () => null,
          markIndexing: async (_owner, _id, state) => {
            if (state.status === "failed") down();
          },
        },
        target: {
          index: async () => {
            throw new Error("vector store: 503");
          },
        },
      },
    );
    for (let index = 0; index < 3; index += 1)
      await expect(coordinator.index(artifact)).rejects.toThrow(
        "vector store: 503",
      );
    expect((await run("artifacts_indexing")).status).toBe("fail");
  });

  test("events: an old unprocessed event fails; none passes", async () => {
    const now = Date.parse("2026-12-21T12:00:00Z");
    const store = (createdAt: string[]) => ({
      listEvents: async () =>
        createdAt.map((at, index) => ({
          artifactId: "a",
          createdAt: at,
          id: `e${index}`,
          ownerId: "o",
          revision: 1,
          type: "created" as const,
        })),
    });
    expect(
      await run("artifacts_events", {
        events: { store: store([]) },
        now: () => now,
      }),
    ).toMatchObject({ status: "pass" });
    expect(
      await run("artifacts_events", {
        events: { store: store(["2026-12-21T11:00:00Z"]) },
        now: () => now,
      }),
    ).toMatchObject({ observed: { pending: 1 }, status: "fail" });
  });
});
