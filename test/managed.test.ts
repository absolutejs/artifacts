import {
  artifactCodec,
  prepareArtifactImport,
  artifactInventory,
  artifactRecoveryTask,
  artifactCleanupTask,
} from "../src";
import {
  createAgency,
  createMemoryAgencyResults,
  createMemoryAgencyStore,
  allowAllPolicy,
  agencyPostgresSchemaSql,
  agencyResultsSql,
  createPostgresAgencyStore,
  createPostgresAgencyResults,
  createAgencyWebCryptoCodec,
} from "@absolutejs/agency";
import { spendSchemaSql, reviewSpendRun } from "@absolutejs/billing/spend";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
const legacy = (id: string, status = "draft") => ({
  ...draft(id),
  ownerId: "project",
  createdBy: "author",
  schemaVersion: 1,
  metadata: { key: "origin" },
  provenance: { tool: "deploy" },
  revision: 1,
  status,
  createdAt: "2026-01-01",
  updatedAt: "2026-01-02",
  capabilities: [],
});
import { managedArtifactTools } from "../src";
import { test, expect } from "bun:test";
import { SQL } from "bun";
import {
  randomUUID,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import {
  managedBlobStore,
  postgresCatalog,
  catalogDDL,
} from "@absolutejs/blob/managed";
import { localBlobStore } from "@absolutejs/blob/local";
import {
  managedArtifacts,
  defineArtifactRegistry,
  standardArtifactDefinitions,
  postgresArtifactCatalog,
  artifactsDDL,
  type Catalog,
  type ManagedArtifactOptions,
} from "../src";
import { drizzleArtifactCatalog } from "../src/drizzle";
import { hash } from "../src/catalog";
const secret = randomBytes(32);
const codec = {
  async seal(context: string, plain: string) {
    const iv = randomBytes(12),
      c = createCipheriv("aes-256-gcm", secret, iv);
    c.setAAD(Buffer.from(context));
    return Buffer.concat([
      iv,
      c.update(plain),
      c.final(),
      c.getAuthTag(),
    ]).toString("base64");
  },
  async open(context: string, text: string) {
    const b = Buffer.from(text, "base64"),
      c = createDecipheriv("aes-256-gcm", secret, b.subarray(0, 12));
    c.setAAD(Buffer.from(context));
    c.setAuthTag(b.subarray(-16));
    return Buffer.concat([c.update(b.subarray(12, -16)), c.final()]).toString();
  },
};
const registry = defineArtifactRegistry({
  document: {
    ...standardArtifactDefinitions.document,
    capabilities: ["edit", "attach", "archive", "publish"],
  },
});
const draft = (id: string) => ({
  id,
  kind: "document",
  title: "private",
  content: { summary: "verified" },
  assets: [],
});
const review = { reason: "verified", evidence: "ref" };
const inventory = {
  inventory: hash("verified"),
  records: [],
  quarantine: ["old"],
  review,
};
function options(
  store: Catalog,
  blob: ManagedArtifactOptions["blob"],
  tenant = randomUUID(),
): ManagedArtifactOptions {
  return {
    maintenance: async () => randomUUID(),
    authority: {
      durable: true,
      agentId: "agent",
      executor: "worker",
      scopes: ["write"],
      agency: createAgency({
        tenantId: tenant,
        policyRevision: () => "v1",
        authorize: () => true,
        policy: allowAllPolicy(),
        results: createMemoryAgencyResults(),
        store: createMemoryAgencyStore(),
      }),
    },
    store,
    registry,
    blob,
    identity: async () => ({ tenant, workspace: "workspace", actor: "a" }),
    authorize: async () => true,
    asset: async () => true,
    share: async () => false,
    review: async () => true,
    grant: async (_, c) => ({
      key: c.action,
      grant: randomUUID(),
      route: "target",
      expires: Date.now() + 30000,
    }),
  };
}
test("offline adoption, sharing, immutable publication and no automatic replay", async () => {
  const db = new PGlite();
  try {
    await db.exec(artifactsDDL);
    const o = options(drizzleArtifactCatalog(drizzle({ client: db }), codec), {
      inspectExactPin: async () => null,
      pinExact: async () => {
        throw Error();
      },
      read: async function* () {},
      release: async () => {},
    });
    let calls = 0,
      found = false;
    o.adapter = {
      submit: async () => {
        calls++;
        throw Error("private");
      },
      verify: async (e, r) => r.receipt === e.attempt,
      lookup: async (e) => (found ? { receipt: e.attempt } : null),
    };
    const api = managedArtifacts(o);
    await expect(api.status()).rejects.toThrow();
    const cut = {
      ...inventory,
      records: [
        {
          owner: "a",
          history: [draft("doc")],
          originals: [legacy("doc")],
          archived: false,
        },
      ],
    };
    o.review = async (_, x) => x !== "offline-commit";
    await expect(api.adopt(cut)).rejects.toThrow();
    await expect(api.get("doc")).rejects.toThrow();
    o.review = async () => true;
    await api.adopt(cut);
    await expect(
      api.execute({ action: "create", drafts: [draft("old")] }),
    ).rejects.toThrow();
    const identity = o.identity;
    o.identity = async () => ({ ...(await identity()), actor: "b" });
    await expect(api.get("doc")).rejects.toThrow();
    o.identity = identity;
    const pub = { action: "publish", id: "doc", expected: 1 } as const;
    await expect(api.execute(pub)).rejects.toThrow("blocked");
    await expect(api.execute(pub)).rejects.toThrow();
    expect(await api.lookup("publish")).toBeNull();
    found = true;
    expect(await api.lookup("publish")).toBeNull();
    const receipt = await api.resolve("publish", "confirm", review);
    expect(await api.execute(pub)).toEqual(receipt);
    expect(calls).toBe(1);
    await expect(
      api.execute({ action: "archive", id: "doc", expected: 1 }),
    ).rejects.toThrow();
    expect(
      (await db.query("select sealed from artifact_workspace_v2")).rows[0]
        .sealed,
    ).not.toContain("private");
    const gen = {
      action: "generate",
      ids: ["new"],
      input: "request",
      cost: { mode: "paid", run: "billing" },
    } as const;
    await expect(api.execute(gen)).rejects.toThrow();
    o.adapter.submit = async (e) => ({
      receipt: e.attempt,
      drafts: [draft("new")],
    });
    await api.execute({ ...gen, cost: { mode: "no-cost" } });
    expect((await api.get("new")).revision).toBe(1);
    const idx = {
      action: "index",
      id: "new",
      expected: 1,
      cost: { mode: "no-cost" },
    } as const;
    const g = o.grant;
    o.grant = async (...args) => ({ ...(await g(...args)), grant: "oldgrant" });
    o.adapter.submit = async () => {
      throw Error("lost");
    };
    await expect(api.execute(idx)).rejects.toThrow();
    await api.resolve("index", "no-effect", review);
    await expect(api.execute(idx)).rejects.toThrow();
    o.grant = g;
    let content = "";
    o.adapter.submit = async (e, guard) => {
      const uploads = await api.uploads(e);
      content = uploads[0].content;
      await guard();
      return { receipt: e.attempt };
    };
    await api.execute(idx);
    expect(content).toContain("verified");
    const tools = managedArtifactTools(api, {
      ledger: { durable: true, execute: async () => {} },
      authorize: async () => {
        throw Error();
      },
    });
    expect(
      await tools.artifact_get.handler({ id: "new", revision: 1 }),
    ).toContain("verified");
    await expect(
      tools.artifact_write.handler({ command: idx }),
    ).rejects.toThrow();
  } finally {
    await db.close();
  }
}, 30000);
(process.env.ARTIFACT_DB ? test : test.skip)(
  "PostgreSQL lost batch reply keeps exact pins until reviewed purge",
  async () => {
    const db = new SQL(process.env.ARTIFACT_DB!),
      root = await mkdtemp("/tmp/artifact-assets-"),
      tenant = randomUUID();
    try {
      await db.unsafe(artifactsDDL);
      await db.unsafe(catalogDDL);
      const m = managedBlobStore({
        backend: "disk",
        catalog: postgresCatalog(db),
        store: localBlobStore({ access: "fixture", root }),
        identity: async () => ({
          tenant,
          actor: "a",
          project: "p",
          environment: "prod",
        }),
        authorize: async () => true,
        verify: async () => true,
      });
      const limit = { bytes: 20971520, uploads: 3, objects: 10 };
      await m.open({
        inventory: hash("offline"),
        quarantine: [],
        tenant: limit,
        project: limit,
        review,
      });
      const f = await m.put(
        {
          id: randomUUID(),
          key: "file",
          size: 3,
          revision: 0,
          sha256: hash("abc"),
        },
        "abc",
      );
      const store = postgresArtifactCatalog(db, codec);
      let lose = true;
      const o = options(
        {
          protected: true,
          async transaction(k, fn) {
            const r = await store.transaction(k, fn);
            if (lose && Array.isArray(r?.records)) {
              lose = false;
              throw Error("lost");
            }
            return r;
          },
        },
        m,
        tenant,
      );
      const port = (sql: any) => ({
        query: async (q: string, args: unknown[] = []) => {
          const rows = await sql.unsafe(q, [...args]);
          return { rows, rowCount: rows.length };
        },
      });
      const client = {
        ...port(db),
        transaction: (fn: any) => db.begin((sql: any) => fn(port(sql))),
      };
      await db
        .unsafe(
          agencyPostgresSchemaSql() + agencyResultsSql() + spendSchemaSql(),
        )
        .simple();
      const key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      const ring = { activeKeyId: "k", keys: new Map([["k", key]]) };
      o.authority.agency = createAgency({
        tenantId: tenant,
        policyRevision: () => "v1",
        authorize: () => true,
        policy: allowAllPolicy(),
        store: createPostgresAgencyStore({ client }),
        results: createPostgresAgencyResults({
          client,
          tenantId: tenant,
          codec: createAgencyWebCryptoCodec(ring),
        }),
      });
      await createProviderBudget(client, "billing_spend").configure({
        scope: tenant,
        period: "now",
        maxMicros: 100,
        maxRequests: 4,
      });
      const api = managedArtifacts(o);
      await api.adopt(inventory);
      const file = { ...f, name: "x.txt", mediaType: "text/plain" };
      const create = {
        action: "create",
        drafts: [{ ...draft("doc"), assets: [file] }, draft("other")],
      } as const;
      await expect(api.execute(create)).rejects.toThrow();
      expect(lose).toBe(false);
      expect(await api.lookup("create")).toBeNull();
      const receipt = await api.resolve("create", "confirm", review);
      expect(receipt?.records).toHaveLength(2);
      expect(await api.execute(create)).toEqual(receipt);
      await expect(
        api.execute({ ...create, drafts: [draft("other")] }),
      ).rejects.toThrow();
      await m.remove("file", 1);
      const pin = (await api.get("doc")).assets[0].pin;
      await expect(api.cleanup(pin, review)).rejects.toThrow();
      await api.execute({ action: "edit", expected: 1, draft: draft("doc") });
      o.asset = async () => false;
      await expect(
        api.execute({ action: "restore", expected: 2, id: "doc", revision: 1 }),
      ).rejects.toThrow();
      o.asset = async () => true;
      await api.execute({
        action: "restore",
        expected: 2,
        id: "doc",
        revision: 1,
      });
      expect(Buffer.from(await api.bytes("doc", 3, 0)).toString()).toBe("abc");
      await api.execute({ action: "archive", id: "doc", expected: 3 });
      await api.execute({ action: "purge", id: "doc", expected: 3, review });
      expect(await api.cleanupQueue()).toEqual([
        { pin, version: f.version, status: "pending" },
      ]);
      const release = m.release;
      m.release = async (...args) => {
        await release(...args);
        throw Error("lost");
      };
      await expect(api.cleanup(pin, review)).rejects.toThrow();
      const clean = artifactCleanupTask(api, {
        tenant,
        workspace: "workspace",
        schedule: "release",
        pin,
        version: f.version,
        review,
        confirmed: true,
      });
      const cleanupSlot = {
        tenant,
        id: "release",
        input: await clean.prepare({ tenant, id: "release" }),
        signal: new AbortController().signal,
        authorize: async () => {},
      };
      await expect(
        clean.execute({ ...cleanupSlot, input: "wrong" }),
      ).rejects.toThrow();
      await clean.execute(cleanupSlot);
      expect(await clean.lookup(cleanupSlot)).toBe("complete");
      let sends = 0,
        approvals = 0,
        verified = false;
      const run = randomUUID();
      let permit;
      o.adapter = {
        submit: async (e, guard) => {
          await guard();
          await guard();
          sends++;
          return { receipt: e.attempt, drafts: [draft("paid")] };
        },
        verify: async (e, r) => e.attempt === r.receipt,
        lookup: async () => null,
      };
      o.billing = {
        policy: async (e) => ({
          client,
          scope: tenant,
          period: "now",
          maxMicros: 60,
          maxRequests: 2,
          authorizationId: e.attempt,
          runId: run,
          approve: async (a) => {
            approvals++;
            return {
              maximumMicros: 20,
              requestDigest: hash(JSON.stringify(a)),
              enforced: true,
            };
          },
          lookup: async (p) => {
            if (approvals === 2) {
              permit = p;
              throw Error("lost settlement");
            }
            return {
              ...p,
              outcome: "fulfilled",
              actualMicros: 4,
              evidence: "lookup",
            };
          },
        }),
        prepare: async (e, step) => {
          await step(
            { kind: "context", route: "context", input: e.attempt },
            async () => 42,
          );
        },
        reconcile: async () => verified,
      };
      const cmd = {
        action: "generate",
        ids: ["paid"],
        input: "request",
        cost: { mode: "paid", run },
      };
      await expect(api.execute(cmd)).rejects.toThrow();
      expect(approvals).toBe(2);
      expect(sends).toBe(1);
      expect((await api.pending())[0]?.captured).toBe(true);
      const worker = managedArtifacts({
        ...o,
        identity: async () => ({ tenant, workspace: "workspace", actor: "op" }),
      });
      const target = {
        tenant,
        workspace: "workspace",
        business: "generate",
        schedule: "task",
        attempt: (await worker.pending())[0].attempt,
      };
      const task = artifactRecoveryTask(worker, target);
      const slot = {
        tenant,
        id: "task",
        input: await task.prepare({ tenant, id: "task" }),
        signal: new AbortController().signal,
        authorize: async () => {},
      };
      await expect(task.execute(slot)).rejects.toThrow();
      expect(await task.lookup(slot)).toBe("unknown");
      await expect(
        worker.resolve("generate", "no-effect", review),
      ).rejects.toThrow();
      await expect(
        worker.resolve("generate", "confirm", review),
      ).rejects.toThrow();
      await reviewSpendRun(client, run, { actor: "op", ...review }, [
        {
          ...permit,
          outcome: "fulfilled",
          actualMicros: 7,
          evidence: "provider",
        },
      ]);
      verified = true;
      await worker.resolve("generate", "confirm", review);
      expect(await task.lookup(slot)).toBe("complete");
      expect((await api.get("paid")).owner).toBe("a");
      expect(sends).toBe(1);
      expect(approvals).toBe(2);
      expect((await api.status()).pending).toBe(0);

      expect((await api.status()).cleanup).toBe(0);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test("reviewed archive, scoped reads and revision-fenced key rotation", async () => {
  const db = new PGlite();
  try {
    await db.exec(artifactsDDL);
    const generate = () =>
      crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
        "encrypt",
        "decrypt",
      ]);
    const old = await generate(),
      next = await generate();
    const catalog = (activeKeyId: string, keys: any) =>
      drizzleArtifactCatalog(
        drizzle({ client: db }),
        artifactCodec({ activeKeyId, keys: new Map(keys) }),
      );
    const o = options(catalog("a", [["a", old]]), {
      inspectExactPin: async () => null,
      pinExact: async () => {
        throw Error();
      },
    });
    const api = managedArtifacts(o),
      rows = [legacy("doc", "archived"), legacy("unknown")];
    const data = await prepareArtifactImport(rows, {
      expected: artifactInventory(rows).inventory,
      verify: async ([row]) => (row.id === "doc" ? { owner: "a" } : null),
      file: async () => {
        throw Error();
      },
    });
    expect(data.quarantine).toEqual(["unknown"]);
    await api.adopt({ ...data, review });
    expect((await api.list())[0].archived).toBe(true);
    expect((await api.history("doc"))[0].original).toEqual(rows[0]);
    await expect(
      api.execute({ action: "edit", expected: 1, draft: draft("doc") }),
    ).rejects.toThrow();
    const { revision } = await api.inventory();
    const rotate = managedArtifacts({
      ...o,
      store: catalog("b", [
        ["a", old],
        ["b", next],
      ]),
    });
    await rotate.maintain("rotate", revision, review);
    await expect(rotate.maintain("rotate", revision, review)).rejects.toThrow();
    await expect(api.get("doc")).rejects.toThrow();
    expect(
      (
        await managedArtifacts({
          ...o,
          store: catalog("b", [["b", next]]),
        }).get("doc")
      ).author,
    ).toBe("author");
  } finally {
    await db.close();
  }
}, 30000);
test("0.8 state stays offline until revision-checked adoption", async () => {
  const db = new PGlite();
  try {
    await db.exec(artifactsDDL);
    const store = drizzleArtifactCatalog(drizzle({ client: db }), codec);
    const o = options(store, {
      inspectExactPin: async () => null,
      pinExact: async () => {
        throw Error();
      },
    });
    const s = await o.identity();
    const key = hash(JSON.stringify([s.tenant, s.workspace]));
    const old = {
      items: [],
      ops: [],
      grants: [],
      retired: ["old"],
      cleanup: [],
      audit: ["cutover"],
      migration: "ready",
    };
    const put = (doc: unknown) =>
      store.transaction(key, async () => ({
        value: null,
        next: JSON.stringify(doc),
      }));
    const api = managedArtifacts(o);
    await put({ ...old, ops: [{ effect: {} }] });
    await expect(api.status()).rejects.toThrow();
    const first = await api.inventory();
    await expect(
      api.maintain("upgrade", first.revision, review),
    ).rejects.toThrow();
    await put(old);
    await expect(
      api.maintain("upgrade", first.revision, review),
    ).rejects.toThrow();
    await api.maintain("upgrade", (await api.inventory()).revision, review);
    expect((await api.status()).contract).toBe(2);
    await expect(
      api.execute({ action: "create", drafts: [draft("old")] }),
    ).rejects.toThrow();
  } finally {
    await db.close();
  }
}, 30000);
