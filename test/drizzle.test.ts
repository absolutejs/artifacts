import { PGlite } from "@electric-sql/pglite";
import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { createArtifactService, defineArtifactRegistry } from "../src";
import {
  ArtifactEventInsertSchema,
  ArtifactEventSelectSchema,
  ArtifactIndexingStateInsertSchema,
  ArtifactIndexingStateSelectSchema,
  ArtifactRecordInsertSchema,
  ArtifactRecordSelectSchema,
  ArtifactRevisionInsertSchema,
  ArtifactRevisionSelectSchema,
  artifactRecords,
  artifactRevisions,
  createDrizzleArtifactStore,
} from "../src/drizzle";

const createFixture = async () => {
  const client = new PGlite();
  await client.exec(`
    CREATE TABLE artifact_records (
      id text PRIMARY KEY,
      owner_id text NOT NULL,
      kind text NOT NULL,
      status text NOT NULL,
      revision integer NOT NULL,
      updated_at timestamptz NOT NULL,
      document jsonb NOT NULL
    );
    CREATE INDEX artifact_records_owner_updated_idx
      ON artifact_records (owner_id, updated_at DESC);
    CREATE INDEX artifact_records_owner_kind_idx
      ON artifact_records (owner_id, kind);
    CREATE TABLE artifact_revisions (
      artifact_id text NOT NULL REFERENCES artifact_records(id),
      owner_id text NOT NULL,
      revision integer NOT NULL,
      document jsonb NOT NULL,
      CONSTRAINT artifact_revisions_pkey PRIMARY KEY (artifact_id, revision)
    );
    CREATE TABLE artifact_events (
      id text PRIMARY KEY,
      artifact_id text NOT NULL REFERENCES artifact_records(id),
      owner_id text NOT NULL,
      type text NOT NULL,
      created_at timestamptz NOT NULL,
      processed_at timestamptz,
      document jsonb NOT NULL
    );
    CREATE TABLE artifact_indexing_states (
      artifact_id text PRIMARY KEY REFERENCES artifact_records(id),
      owner_id text NOT NULL,
      revision integer NOT NULL,
      status text NOT NULL,
      updated_at timestamptz NOT NULL,
      document jsonb NOT NULL
    );
  `);
  const db = drizzle({ client });
  const store = createDrizzleArtifactStore({ synthetic: true }, { db });
  let eventId = 0;
  let artifactId = 0;
  const service = createArtifactService(
    { synthetic: true },
    {
      clock: () => new Date("2026-07-23T12:00:00.000Z"),
      eventIdFactory: () => `event-${++eventId}`,
      idFactory: () => `artifact-${++artifactId}`,
      registry: defineArtifactRegistry({
        page: {
          capabilities: ["archive", "edit", "preview", "publish"],
          content: Type.Object({ body: Type.String() }),
          label: "Page",
        },
      }),
      store,
    },
  );

  return { client, db, service, store };
};

describe("createDrizzleArtifactStore", () => {
  test("exports database TypeBoxes generated from every Drizzle table", () => {
    expect(ArtifactRecordInsertSchema).toBeDefined();
    expect(ArtifactRevisionInsertSchema).toBeDefined();
    expect(ArtifactEventInsertSchema).toBeDefined();
    expect(ArtifactIndexingStateInsertSchema).toBeDefined();
    expect(
      Value.Check(ArtifactRecordInsertSchema, {
        document: {},
        id: "artifact-1",
        kind: "page",
        ownerId: "owner-1",
        revision: 1,
        status: "draft",
        updatedAt: "2026-07-23T12:00:00.000Z",
      }),
    ).toBe(true);
  });

  test("exports TypeBox 1.x object schemas that validate real persisted rows", async () => {
    for (const schema of [
      ArtifactEventInsertSchema,
      ArtifactEventSelectSchema,
      ArtifactIndexingStateInsertSchema,
      ArtifactIndexingStateSelectSchema,
      ArtifactRecordInsertSchema,
      ArtifactRecordSelectSchema,
      ArtifactRevisionInsertSchema,
      ArtifactRevisionSelectSchema,
    ])
      expect(Type.IsObject(schema)).toBe(true);

    const { db, service } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "Row" },
      createdBy: "agent-1",
      kind: "page",
      title: "Row page",
    });
    const [record] = await db
      .select()
      .from(artifactRecords)
      .where(eq(artifactRecords.id, created.id));
    const [revision] = await db
      .select()
      .from(artifactRevisions)
      .where(eq(artifactRevisions.artifactId, created.id));

    expect(Value.Check(ArtifactRecordSelectSchema, record)).toBe(true);
    expect(Value.Check(ArtifactRevisionSelectSchema, revision)).toBe(true);
    expect(record?.document).toMatchObject({ content: { body: "Row" } });
  });

  test("stores artifact documents as JSON objects, not double-encoded strings", async () => {
    const { client, service } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "Encoded once" },
      createdBy: "agent-1",
      kind: "page",
      title: "Encoding",
    });
    const tables = [
      "artifact_records",
      "artifact_revisions",
      "artifact_events",
    ];
    for (const table of tables) {
      const result = await client.query<{ kind: string }>(
        `SELECT DISTINCT jsonb_typeof(document) AS kind FROM ${table}`,
      );
      expect(result.rows).toEqual([{ kind: "object" }]);
    }
    const body = await client.query<{ body: string }>(
      "SELECT document->'content'->>'body' AS body FROM artifact_records WHERE id = $1",
      [created.id],
    );
    expect(body.rows).toEqual([{ body: "Encoded once" }]);
  });

  test("reads documents written double-encoded by earlier releases", async () => {
    const { client, service, store } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "Legacy" },
      createdBy: "agent-1",
      kind: "page",
      title: "Legacy",
    });
    await client.query(
      "UPDATE artifact_records SET document = to_jsonb(document::text) WHERE id = $1",
      [created.id],
    );
    const stored = await client.query<{ kind: string }>(
      "SELECT jsonb_typeof(document) AS kind FROM artifact_records WHERE id = $1",
      [created.id],
    );
    expect(stored.rows).toEqual([{ kind: "string" }]);
    expect(await store.get("owner-1", created.id)).toMatchObject({
      content: { body: "Legacy" },
      title: "Legacy",
    });
  });

  test("persists owner-fenced revisions and transactional outbox events", async () => {
    const { service, store } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "First" },
      createdBy: "agent-1",
      kind: "page",
      title: "Landing page",
    });
    await service.update("owner-1", created.id, {
      content: { body: "Second" },
      expectedRevision: 1,
    });

    expect((await service.get("owner-1", created.id)).revision).toBe(2);
    await expect(service.get("owner-2", created.id)).rejects.toMatchObject({
      code: "not_found",
    });
    expect(
      (await service.listRevisions("owner-1", created.id)).map(
        ({ revision }) => revision,
      ),
    ).toEqual([2, 1]);
    expect(await store.listEvents({ processed: false })).toHaveLength(2);
    expect(await store.listReferencedAssetIds()).toEqual([]);
  });

  test("atomically commits a staged multi-artifact batch", async () => {
    const { service, store } = await createFixture();
    const staged = await service.stageBatch("owner-1", {
      items: ["worksheet", "report"].map((key) => ({
        artifact: {
          content: { body: key },
          createdBy: "mission",
          kind: "page",
          title: key,
        },
        key,
      })),
    });
    const receipt = await staged.commit();

    expect(receipt.status).toBe("committed");
    expect(receipt.atomic).toBe(true);
    expect(await store.list("owner-1")).toHaveLength(2);
    expect(await store.listEvents({ type: "artifact.created" })).toHaveLength(
      2,
    );
  });

  test("enforces optimistic updates and durably advances outbox state", async () => {
    const { service, store } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "First" },
      createdBy: "agent-1",
      kind: "page",
      title: "Landing page",
    });
    await service.update("owner-1", created.id, {
      expectedRevision: 1,
      title: "Second",
    });
    await expect(
      service.update("owner-1", created.id, {
        expectedRevision: 1,
        title: "Stale",
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    const [event] = await store.listEvents({ processed: false, limit: 1 });
    expect(event).toBeDefined();
    expect(
      await store.markEventProcessed(event!.id, "2026-07-23T13:00:00.000Z"),
    ).toBe(true);
    expect((await store.listEvents({ processed: true }))[0]?.processedAt).toBe(
      "2026-07-23T13:00:00.000Z",
    );
  });

  test("persists indexing state and its event in the same transaction", async () => {
    const { service, store } = await createFixture();
    const created = await service.create("owner-1", {
      content: { body: "Index me" },
      createdBy: "agent-1",
      kind: "page",
      title: "Landing page",
    });
    await service.markIndexing("owner-1", created.id, {
      documentIds: ["rag-document-1"],
      revision: 1,
      status: "indexed",
    });

    expect(await service.getIndexingState("owner-1", created.id)).toMatchObject(
      {
        documentIds: ["rag-document-1"],
        status: "indexed",
      },
    );
    expect(
      await store.listEvents({ type: "artifact.indexing_changed" }),
    ).toHaveLength(1);
  });

  test("rolls back mismatched outbox events instead of crossing owners", async () => {
    const { store } = await createFixture();
    const timestamp = "2026-07-23T12:00:00.000Z";
    await expect(
      store.create(
        {
          assets: [],
          capabilities: ["edit"],
          content: {},
          createdAt: timestamp,
          createdBy: "agent-1",
          id: "unsafe-artifact",
          kind: "page",
          metadata: {},
          ownerId: "owner-1",
          revision: 1,
          schemaVersion: 1,
          status: "draft",
          title: "Unsafe",
          updatedAt: timestamp,
        },
        [
          {
            artifactId: "unsafe-artifact",
            createdAt: timestamp,
            id: "unsafe-event",
            ownerId: "owner-2",
            revision: 1,
            type: "artifact.created",
          },
        ],
      ),
    ).rejects.toThrow("must belong");
    expect(await store.get("owner-1", "unsafe-artifact")).toBeNull();
  });

  test("purges an owner's complete lifecycle without touching another owner", async () => {
    const { service, store } = await createFixture();
    await service.create("owner-1", {
      content: { body: "Delete me" },
      createdBy: "agent-1",
      kind: "page",
      title: "Deleted page",
    });
    await store.create({
      assets: [],
      capabilities: ["edit"],
      content: { body: "Keep me" },
      createdAt: "2026-07-23T12:00:00.000Z",
      createdBy: "agent-2",
      id: "artifact-2",
      kind: "page",
      metadata: {},
      ownerId: "owner-2",
      revision: 1,
      schemaVersion: 1,
      status: "draft",
      title: "Retained page",
      updatedAt: "2026-07-23T12:00:00.000Z",
    });

    expect(await service.purgeOwner("owner-1")).toBe(1);
    expect(await store.get("owner-1", "artifact-1")).toBeNull();
    expect(await store.listRevisions("owner-1", "artifact-1")).toEqual([]);
    expect(await store.listEvents()).toEqual([]);
    expect(await store.get("owner-2", "artifact-2")).not.toBeNull();
  });
});
