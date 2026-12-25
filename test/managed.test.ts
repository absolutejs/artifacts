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
      records: [{ owner: "a", history: [draft("doc")] }],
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
    const receipt = await api.lookup("publish");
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
    const phases: string[] = [];
    o.billing = async (_, phase) => {
      phases.push(phase);
      return true;
    };
    o.adapter.submit = async (e) => ({
      receipt: e.attempt,
      drafts: [draft("new")],
    });
    await api.execute(gen);
    expect(phases).toEqual(["authorized", "settled"]);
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
      const api = managedArtifacts(o);
      await api.adopt(inventory);
      const file = { ...f, name: "x.txt", mediaType: "text/plain" };
      const create = {
        action: "create",
        drafts: [{ ...draft("doc"), assets: [file] }, draft("other")],
      } as const;
      await expect(api.execute(create)).rejects.toThrow();
      expect(lose).toBe(false);
      const receipt = await api.lookup("create");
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
      expect(await api.cleanupQueue()).toEqual([{ pin, status: "pending" }]);
      await api.cleanup(pin, review);
      expect((await api.status()).cleanup).toBe(0);
    } finally {
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
