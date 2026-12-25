import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import {
  ArtifactError,
  createArtifactRendererRegistry,
  createArtifactGeneratorRegistry,
  createArtifactService,
  createMemoryArtifactAssetStore,
  createArtifactTools,
  createMemoryArtifactStore,
  defineArtifactRegistry,
  standardArtifactDefinitions,
} from "../src";
import {
  artifactToRAGUploads,
  createArtifactRAGIndexCoordinator,
} from "../src/rag";

const registry = defineArtifactRegistry({
  page: {
    capabilities: ["archive", "edit", "preview", "publish"],
    content: Type.Object({
      blocks: Type.Array(Type.Object({ text: Type.String() })),
      theme: Type.Union([Type.Literal("dark"), Type.Literal("light")]),
    }),
    label: "Page",
  },
});
const encoder = new TextEncoder();

const createFixture = () => {
  let id = 0;
  let publication = 0;
  const store = createMemoryArtifactStore({ synthetic: true });
  const service = createArtifactService(
    { synthetic: true },
    {
      clock: () => new Date("2026-07-14T12:00:00.000Z"),
      idFactory: () => `artifact-${++id}`,
      publisher: {
        publish: async (artifact) => ({
          id: `publication-${++publication}`,
          url: `https://example.test/p/${artifact.id}`,
        }),
        unpublish: async () => undefined,
      },
      registry,
      store,
    },
  );

  return { service, store };
};

describe("artifact lifecycle", () => {
  test("validates content and records immutable lifecycle fields", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [{ text: "Hello" }], theme: "light" },
      createdBy: "agent",
      kind: "page",
      title: "Launch page",
    });

    expect(artifact.id).toBe("artifact-1");
    expect(artifact.revision).toBe(1);
    expect(artifact.status).toBe("draft");
    expect(artifact.schemaVersion).toBe(1);
  });

  test("rejects invalid structured content", async () => {
    const { service } = createFixture();

    expect(
      service.create("owner-1", {
        content: { blocks: [], theme: "blue" },
        createdBy: "agent",
        kind: "page",
        title: "Invalid page",
      }),
    ).rejects.toMatchObject({ code: "invalid_content" });
  });

  test("uses optimistic revisions to prevent lost edits", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "dark" },
      createdBy: "agent",
      kind: "page",
      title: "Page",
    });
    await service.update("owner-1", artifact.id, {
      expectedRevision: 1,
      title: "Page v2",
    });

    await expect(
      service.update("owner-1", artifact.id, {
        expectedRevision: 1,
        title: "Stale edit",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
  });

  test("keeps immutable revision history and restores as a new draft", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "dark" },
      createdBy: "agent",
      kind: "page",
      title: "Original",
    });
    await service.update("owner-1", artifact.id, { title: "Second" });
    await service.publish("owner-1", artifact.id);
    const revisions = await service.listRevisions("owner-1", artifact.id);
    const restored = await service.restore("owner-1", artifact.id, 1);

    expect(revisions.map((revision) => revision.revision)).toEqual([3, 2, 1]);
    expect((await service.getRevision("owner-1", artifact.id, 1)).title).toBe(
      "Original",
    );
    expect(restored.revision).toBe(4);
    expect(restored.status).toBe("draft");
    expect(restored.publication).toBeUndefined();
    expect(restored.title).toBe("Original");
  });

  test("attaches file assets and resolves a revision into RAG uploads", async () => {
    const bytes = new Map<string, Uint8Array>();
    const assetStore = {
      read: async (reference: { id: string }) => bytes.get(reference.id)!,
      write: async (input: {
        data: Uint8Array;
        mediaType: string;
        name: string;
        role?: "attachment" | "primary" | "preview" | "source";
      }) => {
        bytes.set("asset-1", input.data);

        return {
          id: "asset-1",
          mediaType: input.mediaType,
          name: input.name,
          role: input.role ?? ("primary" as const),
          size: input.data.byteLength,
          uri: "memory://asset-1",
        };
      },
    };
    const service = createArtifactService(
      { synthetic: true },
      {
        assetStore,
        registry: defineArtifactRegistry(standardArtifactDefinitions),
        store: createMemoryArtifactStore({ synthetic: true }),
      },
    );
    const artifact = await service.create("owner-1", {
      content: { summary: "Quarterly results" },
      createdBy: "agent",
      kind: "document",
      title: "Results",
    });
    const attached = await service.attach("owner-1", artifact.id, {
      data: new TextEncoder().encode("Revenue grew."),
      mediaType: "text/markdown",
      name: "results.md",
      role: "primary",
    });
    const uploads = await artifactToRAGUploads(
      { synthetic: true },
      attached,
      assetStore,
    );

    expect(attached.assets).toHaveLength(1);
    expect(
      (await service.readAsset("owner-1", artifact.id, "asset-1")).data,
    ).toEqual(new TextEncoder().encode("Revenue grew."));
    expect(uploads).toHaveLength(2);
    expect(uploads[0]?.contentType).toBe("application/json");
    expect(uploads[1]?.name).toBe("results.md");
    expect(uploads[1]?.encoding).toBe("base64");
  });

  test("publishes and unpublishes through the host adapter", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "dark" },
      createdBy: "agent",
      kind: "page",
      title: "Page",
    });
    const published = await service.publish("owner-1", artifact.id);
    const draft = await service.unpublish("owner-1", artifact.id);

    expect(published.publication?.url).toBe(
      "https://example.test/p/artifact-1",
    );
    expect(published.status).toBe("published");
    expect(draft.status).toBe("draft");
    expect(draft.publication).toBeUndefined();
  });

  test("pins publications to a revision unless live mode is requested", async () => {
    const { service } = createFixture();
    const pinned = await service.create("owner-1", {
      content: { blocks: [], theme: "dark" },
      createdBy: "agent",
      kind: "page",
      title: "Pinned",
    });
    const published = await service.publish("owner-1", pinned.id);
    const edited = await service.update("owner-1", pinned.id, {
      title: "Pinned edit",
    });
    const live = await service.create("owner-1", {
      content: { blocks: [], theme: "dark" },
      createdBy: "agent",
      kind: "page",
      title: "Live",
    });
    const livePublished = await service.publish("owner-1", live.id, {
      mode: "live",
    });
    const liveEdited = await service.update("owner-1", live.id, {
      title: "Live edit",
    });

    expect(published.publication?.revision).toBe(1);
    expect(edited.publication?.revision).toBe(1);
    expect(livePublished.publication?.mode).toBe("live");
    expect(liveEdited.publication?.revision).toBe(liveEdited.revision);
  });

  test("writes lifecycle events and indexing state through the store", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "light" },
      createdBy: "agent",
      kind: "page",
      title: "Events",
    });
    await service.update("owner-1", artifact.id, { title: "Revised" });
    const state = await service.markIndexing("owner-1", artifact.id, {
      documentIds: ["rag-1"],
      revision: 2,
      status: "indexed",
    });
    const events = await service.listEvents({ processed: false });
    await service.markEventProcessed(events[0]!.id);

    expect(events.map((entry) => entry.type)).toEqual([
      "artifact.created",
      "artifact.revised",
      "artifact.indexing_changed",
    ]);
    expect(state.documentIds).toEqual(["rag-1"]);
    expect(
      await service.getIndexingState("owner-1", artifact.id),
    ).toMatchObject({ revision: 2, status: "indexed" });
    expect(await service.listEvents({ processed: true })).toHaveLength(1);
  });

  test("generates and commits a multi-file bundle as one revision", async () => {
    const assetStore = createMemoryArtifactAssetStore({ synthetic: true });
    const service = createArtifactService(
      { synthetic: true },
      {
        assetStore,
        registry: defineArtifactRegistry(standardArtifactDefinitions),
        store: createMemoryArtifactStore({ synthetic: true }),
      },
    );
    const generators = createArtifactGeneratorRegistry({ synthetic: true }, [
      {
        generate: async () => ({
          assets: [
            {
              data: new TextEncoder().encode("# Report"),
              mediaType: "text/markdown",
              name: "report.md",
              role: "primary",
            },
            {
              data: new TextEncoder().encode("Report preview"),
              mediaType: "text/plain",
              name: "preview.txt",
              role: "preview",
            },
          ],
          content: { summary: "Generated report" },
          provenance: {
            lineage: [{ relation: "generated_from", sourceId: "source-1" }],
            tool: "report_generator",
          },
          title: "Report",
        }),
        kind: "document",
        name: "report",
      },
    ]);
    const artifact = await generators.generate(service, {
      createdBy: "agent",
      kind: "document",
      ownerId: "owner-1",
    });

    expect(artifact.assets).toHaveLength(2);
    expect(artifact.revision).toBe(1);
    expect(artifact.provenance?.lineage?.[0]?.sourceId).toBe("source-1");
    expect(await service.listRevisions("owner-1", artifact.id)).toHaveLength(1);
  });

  test("garbage collection retains historical references and deletes orphans", async () => {
    const assetStore = createMemoryArtifactAssetStore({ synthetic: true });
    const service = createArtifactService(
      { synthetic: true },
      {
        assetStore,
        registry: defineArtifactRegistry(standardArtifactDefinitions),
        store: createMemoryArtifactStore({ synthetic: true }),
      },
    );
    const artifact = await service.createBundle("owner-1", {
      assets: [
        {
          data: new TextEncoder().encode("kept"),
          mediaType: "text/plain",
          name: "kept.txt",
        },
      ],
      content: {},
      createdBy: "agent",
      kind: "file",
      title: "Kept",
    });
    const orphan = await assetStore.write(
      {
        data: new TextEncoder().encode("orphan"),
        mediaType: "text/plain",
        name: "orphan.txt",
      },
      { artifact, idempotencyKey: "orphan" },
    );
    const result = await service.collectAssetGarbage({});

    expect(result.retained.map((asset) => asset.id)).toContain(
      artifact.assets[0]!.id,
    );
    expect(result.deleted.map((asset) => asset.id)).toContain(orphan.id);
  });

  test("renders with registered host renderers", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "light" },
      createdBy: "agent",
      kind: "page",
      title: "Page",
    });
    const renderers = createArtifactRendererRegistry([
      {
        format: "html",
        kind: "page",
        render: async () => ({
          body: "<main>Page</main>",
          mediaType: "text/html",
        }),
      },
    ]);

    expect((await renderers.render(artifact, "html")).mediaType).toBe(
      "text/html",
    );
    await expect(renderers.render(artifact, "pdf")).rejects.toBeInstanceOf(
      ArtifactError,
    );
  });

  test("provides AI-compatible lifecycle tools bound to an owner", async () => {
    const { service } = createFixture();
    const tools = createArtifactTools(
      { synthetic: true },
      {
        createdBy: "agent",
        ownerId: "owner-1",
        service,
      },
    );
    const created = await tools.artifact_create?.handler({
      content: { blocks: [], theme: "light" },
      kind: "page",
      title: "Tool page",
    });
    const listed = await tools.artifact_list?.handler({});

    expect(String(created)).toContain("artifact-1");
    expect(String(listed)).toContain("Tool page");
  });

  test("keeps overlapping RAG document ids when replacing an index", async () => {
    const { service } = createFixture();
    const artifact = await service.create("owner-1", {
      content: { blocks: [], theme: "light" },
      createdBy: "agent",
      kind: "page",
      title: "Indexed page",
    });
    const removed: string[][] = [];
    const states: Array<{ documentIds?: string[]; status: string }> = [];
    const coordinator = createArtifactRAGIndexCoordinator(
      { synthetic: true },
      {
        reader: { read: async () => new Uint8Array() },
        service: {
          getIndexingState: async () => ({
            documentIds: ["same", "obsolete"],
          }),
          markIndexing: async (_ownerId, _artifactId, state) => {
            states.push(state);
          },
        },
        target: {
          index: async () => ({ documentIds: ["same", "new"] }),
          remove: async (documentIds) => {
            removed.push(documentIds);
          },
        },
      },
    );

    await coordinator.index(artifact);

    expect(removed).toEqual([["obsolete"]]);
    expect(states.at(-1)).toMatchObject({
      documentIds: ["same", "new"],
      status: "indexed",
    });
  });

  test("isolates failed RAG uploads while preserving successful document ids", async () => {
    const { service } = createFixture();
    const created = await service.create("owner-1", {
      content: { blocks: [], theme: "light" },
      createdBy: "agent",
      kind: "page",
      title: "Partially indexed page",
    });
    const artifact = {
      ...created,
      assets: [
        {
          createdAt: new Date().toISOString(),
          id: "bad-asset",
          mediaType: "application/broken",
          name: "broken.bin",
          role: "primary" as const,
          size: 4,
          uri: "memory://broken",
        },
      ],
    };
    const states: Array<{ documentIds?: string[]; status: string }> = [];
    const coordinator = createArtifactRAGIndexCoordinator(
      { synthetic: true },
      {
        failureMode: "isolate_uploads",
        reader: { read: async () => encoder.encode("bad") },
        service: {
          getIndexingState: async () => null,
          markIndexing: async (_ownerId, _artifactId, state) => {
            states.push(state);
          },
        },
        target: {
          index: async ([upload]) => {
            if (upload?.contentType === "application/broken") {
              throw new Error("extract failed");
            }

            return { documentIds: ["structured-content"] };
          },
        },
      },
    );

    await expect(coordinator.index(artifact)).rejects.toMatchObject({
      receipt: {
        documentIds: ["structured-content"],
        indexedUploads: 1,
        status: "partial",
        totalUploads: 2,
      },
    });
    expect(states.at(-1)).toMatchObject({
      documentIds: ["structured-content"],
      status: "partial",
    });
  });
});

test("isolates reader failures, retains old chunks, and cleans them only after recovery", async () => {
  const { service } = createFixture();
  const created = await service.create("owner-1", {
    content: { blocks: [{ text: "Saved business facts" }], theme: "light" },
    createdBy: "agent",
    kind: "page",
    title: "Read recovery",
  });
  const artifact = {
    ...created,
    assets: ["broken", "healthy"].map((id) => ({
      createdAt: new Date().toISOString(),
      id,
      mediaType: "application/pdf",
      name: `${id}.pdf`,
      role: "primary" as const,
      size: 4,
      uri: `memory://${id}`,
    })),
  };
  let broken = true;
  let ids = ["old"];
  const removed: string[][] = [];
  const states: Array<{
    documentIds?: string[];
    status: string;
    error?: string;
  }> = [];
  const indexed: string[] = [];
  const coordinator = createArtifactRAGIndexCoordinator(
    { synthetic: true },
    {
      failureMode: "isolate_uploads",
      reader: {
        read: async (asset) => {
          if (broken && asset.id === "broken")
            throw Error("PDF rendering failed");
          return encoder.encode(asset.id);
        },
      },
      service: {
        getIndexingState: async () => ({ documentIds: ids }),
        markIndexing: async (_owner, _id, state) => {
          states.push(state);
          ids = state.documentIds ?? [];
        },
      },
      target: {
        index: async ([upload]) => {
          if (!upload?.source) throw Error("Missing source");
          indexed.push(upload.source);
          return { documentIds: [upload.source] };
        },
        remove: async (obsolete) => {
          removed.push(obsolete);
        },
      },
    },
  );
  await expect(coordinator.index(artifact)).rejects.toMatchObject({
    receipt: {
      status: "partial",
      indexedUploads: 2,
      totalUploads: 3,
      failures: [
        {
          name: "broken.pdf",
          error: "PDF rendering failed",
          contentType: "application/pdf",
          source: `artifact:${artifact.id}:revision:${artifact.revision}:asset:broken`,
        },
      ],
    },
  });
  expect(indexed).toEqual([
    `artifact:${artifact.id}:revision:${artifact.revision}:content`,
    `artifact:${artifact.id}:revision:${artifact.revision}:asset:healthy`,
  ]);
  expect(ids).toContain("old");
  expect(removed).toEqual([]);
  expect(states.at(-1)?.status).toBe("partial");
  broken = false;
  const recovered = await coordinator.index(artifact);
  expect(recovered).toMatchObject({
    status: "indexed",
    indexedUploads: 3,
    totalUploads: 3,
    failures: [],
  });
  expect(removed).toEqual([["old"]]);
  expect(states.at(-1)?.error).toBeUndefined();
});

test("fail-fast reader failures never call the index target or delete the prior index", async () => {
  const { service } = createFixture();
  const created = await service.create("owner-1", {
    content: { blocks: [], theme: "light" },
    createdBy: "agent",
    kind: "page",
    title: "Unreadable",
  });
  let calls = 0;
  const states: Array<{ documentIds?: string[]; status: string }> = [];
  const coordinator = createArtifactRAGIndexCoordinator(
    { synthetic: true },
    {
      reader: {
        read: async () => {
          throw Error("Storage unavailable");
        },
      },
      service: {
        getIndexingState: async () => ({ documentIds: ["old"] }),
        markIndexing: async (_owner, _id, state) => {
          states.push(state);
        },
      },
      target: {
        index: async () => {
          calls++;
          return { documentIds: [] };
        },
        remove: async () => {
          throw Error("Must retain old index");
        },
      },
    },
  );
  await expect(
    coordinator.index({
      ...created,
      assets: [
        {
          id: "pdf",
          name: "broken.pdf",
          mediaType: "application/pdf",
          role: "primary",
          uri: "memory://pdf",
          createdAt: new Date().toISOString(),
          size: 1,
        },
      ],
    }),
  ).rejects.toThrow("Storage unavailable");
  expect(calls).toBe(0);
  expect(states.at(-1)).toMatchObject({
    status: "failed",
    documentIds: ["old"],
  });
});
