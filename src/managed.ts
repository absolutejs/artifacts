import { createHash } from "node:crypto";
import { check, hash, canonical, type Catalog } from "./catalog";
import type { ArtifactKindDefinitions } from "./registry";
import type { JsonValue } from "./types";

export type Principal = { tenant: string; workspace: string; actor: string };
export type FileRef = {
  key: string;
  version: string;
  revision: number;
  size: number;
  sha256: string;
  mediaType: string;
  name: string;
};
type Pinned = FileRef & { pin: string };
export type Draft = {
  id: string;
  kind: string;
  title: string;
  content: JsonValue;
  assets: FileRef[];
};
type Snapshot = Omit<Draft, "assets"> & {
  revision: number;
  assets: Pinned[];
  schema: number;
  owner: string;
};
type Item = {
  id: string;
  owner: string;
  history: Snapshot[];
  archived?: boolean;
  publication?: { route: string; receipt: string };
  index?: { route: string; receipt: string };
};
type Cost = { mode: "no-cost" } | { mode: "paid"; run: string };
type Action =
  | "create"
  | "edit"
  | "restore"
  | "archive"
  | "publish"
  | "unpublish"
  | "generate"
  | "index"
  | "unindex"
  | "purge";
type Review = { reason: string; evidence: string };
export type Command =
  | { action: "create"; drafts: Draft[] }
  | { action: "generate"; ids: string[]; input: JsonValue; cost: Cost }
  | { action: "edit"; draft: Draft; expected: number }
  | { action: "restore"; id: string; revision: number; expected: number }
  | {
      action: "publish" | "unpublish" | "archive";
      id: string;
      expected: number;
    }
  | { action: "index" | "unindex"; id: string; expected: number; cost: Cost }
  | { action: "purge"; id: string; expected: number; review: Review };
export type Effect = {
  scope: Principal;
  key: string;
  attempt: string;
  grant: string;
  expires: number;
  route: string;
  request: string;
  command: Command;
  current: Item[];
};
export type Outcome = { receipt: string; drafts?: Draft[] };
type Receipt = {
  request: string;
  attempt: string;
  records: { id: string; revision: number }[];
  evidence?: string;
};
type Op = {
  key: string;
  request: string;
  attempt: string;
  ids: string[];
  verified?: string;
  effect?: Effect;
  plan?: { digest: string; pins: string[] };
  result?: Receipt;
  noEffect?: boolean;
};
type State = {
  migration?: "pending" | "ready";
  items: Item[];
  ops: Op[];
  audit: string[];
  grants: string[];
  retired: string[];
  cleanup: { pin: string; status: "pending" | "started" | "released" }[];
};
type BlobPins = {
  pinExact(
    pin: string,
    key: string,
    version: string,
  ): Promise<{
    pin: string;
    file: Pick<FileRef, "key" | "version" | "revision" | "sha256" | "size">;
  }>;
  read(key: string, version: string, pin: string): AsyncIterable<Uint8Array>;
  release(pin: string, decision: "release", review: Review): Promise<void>;
};
export type ManagedArtifactOptions = {
  store: Catalog;
  registry: {
    definitions: ArtifactKindDefinitions;
    parse(kind: string, value: unknown): unknown;
  };
  blob: BlobPins;
  identity(): Promise<Principal>;
  authorize(
    scope: Principal,
    action: string,
    detail: unknown,
  ): Promise<boolean>;
  share(scope: Principal, action: string, record: unknown): Promise<boolean>;
  asset(
    scope: Principal,
    owner: string,
    id: string,
    file: FileRef,
  ): Promise<boolean>;
  grant(
    scope: Principal,
    command: Command,
    current: unknown,
  ): Promise<{ key: string; grant: string; expires: number; route: string }>;
  review(scope: Principal, decision: string, detail: unknown): Promise<boolean>;
  adapter?: {
    submit(effect: Effect, guard: () => Promise<void>): Promise<Outcome>;
    lookup(effect: Effect): Promise<Outcome | null>;
    verify(effect: Effect, outcome: Outcome): Promise<boolean>;
  };
  billing?: (
    effect: Effect,
    phase: "authorized" | "settled" | "no-effect",
    result?: Outcome,
  ) => Promise<boolean>;
};
const digest = (v: unknown) => hash(canonical(v));
const id = (v: unknown): v is string =>
  typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,180}$/.test(v);
const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const exact = (x: object, keys: string) =>
  check(Object.keys(x).sort().join(",") === keys.split(" ").sort().join(","));
function reviewed(r: Review) {
  exact(r, "reason evidence");
  check(
    typeof r.reason === "string" &&
      r.reason.trim() &&
      r.reason.length <= 500 &&
      id(r.evidence),
  );
}
const last = (i: Item) => i.history[i.history.length - 1]!;
const remote = (a: Action) =>
  ["publish", "unpublish", "generate", "index", "unindex"].includes(a);
function ids(c: Command) {
  return c.action === "create"
    ? c.drafts.map((d) => d.id)
    : c.action === "generate"
      ? c.ids
      : c.action === "edit"
        ? [c.draft.id]
        : [c.id];
}
const clone = <T>(x: T): T => JSON.parse(canonical(x));

export function managedArtifacts(o: ManagedArtifactOptions) {
  check(o.store.protected === true && typeof o.blob.pinExact === "function");
  async function session() {
    const s = clone(await o.identity());
    exact(s, "tenant workspace actor");
    check([s.tenant, s.workspace, s.actor].every(id));
    const key = digest([s.tenant, s.workspace]);
    async function allow(action: string, detail: unknown) {
      check(
        digest(await o.identity()) === digest(s) &&
          (await o.authorize(clone(s), action, clone(detail))) === true &&
          digest(await o.identity()) === digest(s),
      );
    }
    async function access(action: string, i: Item) {
      if (i.owner !== s.actor)
        check((await o.share(clone(s), action, clone(i))) === true);
      await allow(action, i);
    }
    async function tx<T>(
      write: boolean,
      fn: (state: State) => Promise<T>,
      offline = false,
    ) {
      return o.store.transaction(key, async (raw) => {
        const state: State = raw
          ? JSON.parse(raw)
          : {
              items: [],
              ops: [],
              grants: [],
              audit: [],
              retired: [],
              cleanup: [],
            };
        check(offline || state.migration === "ready");
        const value = await fn(state);
        return write ? { value, next: canonical(state) } : { value };
      });
    }
    async function review(action: string, detail: unknown) {
      await allow(action, detail);
      check((await o.review(clone(s), action, clone(detail))) === true);
    }
    async function verifyFile(
      owner: string,
      artifact: string,
      f: Pinned,
      keep = false,
    ) {
      const validate = async () => {
        check((await o.asset(clone(s), owner, artifact, clone(f))) === true);
        await allow("asset", { owner, artifact, file: f });
      };
      await validate();
      const h = createHash("sha256"),
        chunks: Uint8Array[] = [];
      let n = 0;
      if (keep) check(f.size <= 32 * 1024 * 1024);
      for await (const bytes of o.blob.read(f.key, f.version, f.pin)) {
        n += bytes.byteLength;
        check(n <= f.size);
        h.update(bytes);
        if (keep) chunks.push(Uint8Array.from(bytes));
      }
      check(n === f.size && h.digest("hex") === f.sha256);
      await validate();
      return keep ? Buffer.concat(chunks) : undefined;
    }
    async function draft(
      d: Draft,
      owner: string,
      revision: number,
      attempt: string,
    ): Promise<Snapshot> {
      exact(d, "id kind title content assets");
      check(
        id(d.id) &&
          id(d.kind) &&
          Object.hasOwn(o.registry.definitions, d.kind) &&
          typeof d.title === "string" &&
          d.title.trim() &&
          Array.isArray(d.assets),
      );
      const def = o.registry.definitions[d.kind]!;
      o.registry.parse(d.kind, d.content);
      check(
        !d.assets.length ||
          (def.assets && d.assets.length <= (def.assets.maxCount ?? 100)),
      );
      const assets: Pinned[] = [];
      for (const f of d.assets) {
        exact(f, "key version revision size sha256 mediaType name");
        check(
          id(f.version) &&
            hex(f.sha256) &&
            Number.isSafeInteger(f.size) &&
            f.size >= 0 &&
            Number.isSafeInteger(f.revision) &&
            f.revision > 0 &&
            typeof f.key === "string" &&
            typeof f.name === "string" &&
            typeof f.mediaType === "string",
        );
        check(
          !def.assets?.acceptedMediaTypes?.length ||
            def.assets.acceptedMediaTypes.some(
              (m) =>
                m === f.mediaType ||
                (m.endsWith("/*") && f.mediaType.startsWith(m.slice(0, -1))),
            ),
        );
        const pin = digest([
          "artifact",
          key,
          attempt,
          d.id,
          revision,
          assets.length,
          f,
        ]);
        check((await o.asset(clone(s), owner, d.id, clone(f))) === true);
        await allow("pin", { file: f, owner, id: d.id, pin });
        const r = await o.blob.pinExact(pin, f.key, f.version);
        const { key: k, version, revision: v, size, sha256 } = f;
        check(
          r.pin === pin &&
            digest(r.file) ===
              digest({ key: k, version, revision: v, size, sha256 }),
        );
        const pinned = { ...f, pin };
        await verifyFile(owner, d.id, pinned);
        assets.push(pinned);
      }
      return { ...d, assets, owner, revision, schema: def.schemaVersion ?? 1 };
    }
    async function inspect(i: Item, revision: number, action: string) {
      await access(action, i);
      const snap = i.history[revision - 1];
      check(
        Number.isSafeInteger(revision) &&
          snap &&
          snap.revision === revision &&
          snap.id === i.id &&
          snap.owner === i.owner &&
          snap.schema ===
            (o.registry.definitions[snap.kind]?.schemaVersion ?? 1),
      );
      o.registry.parse(snap.kind, snap.content);
      for (const f of snap.assets) await verifyFile(i.owner, i.id, f);
      await access(action, i);
      return snap;
    }
    async function live(e: Effect, action: string) {
      check(digest(e.scope) === digest(s));
      for (const i of e.current) await access(action, i);
      await allow(action, e);
    }
    async function charge(
      e: Effect,
      phase: "authorized" | "settled" | "no-effect",
      result?: Outcome,
    ) {
      if ("cost" in e.command && e.command.cost.mode === "paid")
        check(
          (await o.billing?.(clone(e), phase, result && clone(result))) ===
            true,
        );
    }
    async function finish(e: Effect, output?: Outcome, reviewHash?: string) {
      const c = e.command;
      const result = output && clone(output);
      if (remote(c.action)) {
        check(result && id(result.receipt));
        exact(result, c.action === "generate" ? "receipt drafts" : "receipt");
        check((await o.adapter?.verify(clone(e), clone(result))) === true);
        await live(e, "verify");
        await tx(true, async (st) => {
          const op = st.ops.find((x) => x.attempt === e.attempt);
          check(
            op?.effect &&
              digest(op.effect) === digest(e) &&
              (!op.verified || op.verified === digest(result)),
          );
          op.verified = digest(result);
        });
        await charge(e, "settled", result);
      }
      const staged =
        c.action === "create"
          ? c.drafts
          : c.action === "generate"
            ? result?.drafts
            : c.action === "edit"
              ? [c.draft]
              : undefined;
      if (staged) {
        const plan = {
          digest: digest(staged),
          pins: staged.flatMap((d) =>
            d.assets.map((f, index) =>
              digest([
                "artifact",
                key,
                e.attempt,
                d.id,
                c.action === "edit" ? c.expected + 1 : 1,
                index,
                f,
              ]),
            ),
          ),
        };
        await tx(true, async (st) => {
          const op = st.ops.find((x) => x.attempt === e.attempt);
          check(op?.effect && digest(op.effect) === digest(e));
          await live(e, "stage");
          check(!op.plan || digest(op.plan) === digest(plan));
          op.plan = plan;
        });
      }
      return tx(true, async (state) => {
        const op = state.ops.find((x) => x.attempt === e.attempt);
        check(op?.effect && digest(op.effect) === digest(e));
        await live(e, "commit");
        const i = state.items.find((x) => x.id === op.ids[0]);
        const records: Receipt["records"] = [];
        if (c.action === "create" || c.action === "generate") {
          const drafts = c.action === "create" ? c.drafts : result?.drafts;
          check(drafts && digest(drafts.map((x) => x.id)) === digest(op.ids));
          for (const d of drafts) {
            const snapshot = await draft(d, s.actor, 1, e.attempt);
            state.items.push({ id: d.id, owner: s.actor, history: [snapshot] });
            records.push({ id: d.id, revision: 1 });
          }
        } else {
          check(
            i && digest({ ...i, history: [last(i)] }) === digest(e.current[0]),
          );
          if (c.action === "edit")
            i.history.push(
              await draft(c.draft, i.owner, c.expected + 1, e.attempt),
            );
          if (c.action === "restore") {
            const old = await inspect(i, c.revision, "restore");
            i.history.push({ ...old, revision: c.expected + 1 });
          }
          if (c.action === "publish")
            i.publication = { receipt: result!.receipt, route: e.route };
          if (c.action === "unpublish") delete i.publication;
          if (c.action === "index")
            i.index = { receipt: result!.receipt, route: e.route };
          if (c.action === "unindex") delete i.index;
          if (c.action === "archive") i.archived = true;
          if (c.action === "purge") {
            await review("purge", { effect: e, item: i });
            for (const pin of new Set(
              i.history.flatMap((h) => h.assets.map((f) => f.pin)),
            ))
              state.cleanup.push({ pin, status: "pending" });
            state.items = state.items.filter((x) => x !== i);
            state.retired.push(i.id);
          }
          records.push({ id: i.id, revision: last(i).revision });
        }
        await live(e, "finalize");
        check(remote(c.action) || reviewHash || Date.now() < e.expires);
        op.result = {
          attempt: e.attempt,
          request: e.request,
          records,
          ...(result ? { evidence: result.receipt } : {}),
        };
        delete op.effect;
        if (reviewHash) state.audit.push(reviewHash);
        return op.result;
      });
    }
    async function execute(input: Command): Promise<Receipt> {
      const c = clone(input),
        action = c.action;
      const shapes: Record<Action, string> = {
        create: "action drafts",
        edit: "action draft expected",
        restore: "action id revision expected",
        generate: "action ids input cost",
        archive: "action id expected",
        purge: "action id expected review",
        publish: "action id expected",
        unpublish: "action id expected",
        index: "action id expected cost",
        unindex: "action id expected cost",
      };
      check(Object.hasOwn(shapes, action));
      exact(c, shapes[action]);
      if ("cost" in c) {
        if (c.cost.mode === "paid") {
          exact(c.cost, "mode run");
          check(id(c.cost.run) && o.billing);
        } else {
          exact(c.cost, "mode");
          check(c.cost.mode === "no-cost");
        }
      }
      const targets = ids(c);
      check(
        targets.length &&
          targets.length <= 100 &&
          targets.every(id) &&
          new Set(targets).size === targets.length,
      );
      if (remote(action)) check(o.adapter);

      const acquired = await tx(true, async (state) => {
        const current = state.items.filter((i) => targets.includes(i.id));
        await allow("admit", { command: c, current });
        for (const i of current) await access(action, i);
        const auth = clone(await o.grant(clone(s), clone(c), clone(current)));
        check(
          id(auth.route) &&
            id(auth.key) &&
            id(auth.grant) &&
            Number.isSafeInteger(auth.expires) &&
            auth.expires > Date.now(),
        );
        const request = digest([s, c, auth.route]);
        const prior = state.ops.filter((x) => x.key === auth.key);
        check(prior.every((x) => x.request === request));
        const previous = prior.at(-1);
        if (previous?.result) {
          check(
            targets.every(
              (t) => !state.retired.includes(t) || action === "purge",
            ),
          );
          await allow("receipt", previous);
          return { receipt: previous.result };
        }
        check(!previous || previous.noEffect);
        check(
          !state.grants.includes(auth.grant) &&
            !state.ops.some(
              (x) => x.effect && x.ids.some((t) => targets.includes(t)),
            ),
        );
        if (action === "create" || action === "generate") {
          check(
            current.length === 0 &&
              !targets.some((t) => state.retired.includes(t)),
          );
        } else {
          const i = current[0];
          check(
            i &&
              c.expected === last(i).revision &&
              Number.isSafeInteger(c.expected),
          );
          if (action === "unpublish")
            check(i.publication?.route === auth.route);
          if (action === "unindex") check(i.index?.route === auth.route);
          const snap = last(i);
          const cap = o.registry.definitions[snap.kind]?.capabilities;
          if (action === "purge") {
            reviewed(c.review);
            check(i.archived && !i.publication && !i.index);
          } else {
            check(!i.archived);
            if (action === "publish" || action === "unpublish")
              check(
                cap?.includes("publish") &&
                  !!i.publication === (action === "unpublish"),
              );
            if (action === "index" || action === "unindex")
              check(!!i.index === (action === "unindex"));
            if (
              action === "archive" ||
              action === "edit" ||
              action === "restore"
            ) {
              check(
                !i.publication &&
                  !i.index &&
                  cap?.includes(action === "archive" ? "archive" : "edit"),
              );
              if (action === "edit") check(c.draft.kind === snap.kind);
            }
            if (action === "restore") await inspect(i, c.revision, action);
            if (action === "index" || action === "publish")
              await inspect(i, c.expected, action);
          }
        }
        const attempt = digest([key, auth.key, request, auth.grant]);
        const effect: Effect = {
          scope: s,
          grant: auth.grant,
          expires: auth.expires,
          route: auth.route,
          key: auth.key,
          attempt,
          request,
          command: c,
          current: clone(current.map((i) => ({ ...i, history: [last(i)] }))),
        };
        await live(effect, "claim");
        check(Date.now() < auth.expires);
        state.grants.push(auth.grant);
        state.ops.push({
          key: auth.key,
          request,
          attempt,
          ids: targets,
          effect,
        });
        return { effect, expires: auth.expires };
      });
      if (acquired.receipt) return acquired.receipt;
      const e = acquired.effect!;
      if (!remote(action)) return finish(e);
      const guard = async () => {
        await tx(false, async (st) => {
          check(st.ops.some((x) => x.effect && x.attempt === e.attempt));
        });
        await charge(e, "authorized");
        await live(e, "dispatch");
        check(Date.now() < acquired.expires!);
      };
      await guard();
      const outcome = await o.adapter!.submit(clone(e), guard);
      return finish(e, outcome);
    }
    async function pending(business: string) {
      return tx(false, async (st) => {
        const op = st.ops.filter((x) => x.key === business).at(-1);
        check(op);
        await allow("lookup", op);
        for (const i of st.items.filter((i) => op.ids.includes(i.id)))
          await access("lookup", i);
        return op;
      });
    }
    async function resolve(
      business: string,
      decision: "confirm" | "no-effect",
      r: Review,
      outcome?: Outcome,
    ) {
      const op = await pending(business),
        e = op.effect;
      check(e && digest(e.scope) === digest(s));
      const detail = clone({
        effect: e,
        decision,
        review: r,
        ...(outcome ? { outcome } : {}),
      });
      reviewed(r);
      await review("stopped", detail);
      await review(decision, detail);
      if (decision === "confirm")
        return finish(e, detail.outcome, digest(detail));
      check(decision === "no-effect" && !outcome && !op.verified);
      await charge(e, "no-effect");
      return tx(true, async (st) => {
        const x = st.ops.find((a) => a.attempt === op.attempt);
        check(x?.effect && !x.verified);
        await live(e, "resolve");
        for (const pin of new Set(x.plan?.pins))
          st.cleanup.push({ pin, status: "pending" });
        x.noEffect = true;
        delete x.effect;
        st.audit.push(digest(detail));
        return null;
      });
    }
    async function read(artifact: string, revision?: number, index?: number) {
      return tx(false, async (st) => {
        const i = st.items.find((i) => i.id === artifact);
        check(i);
        const snap = await inspect(i, revision ?? last(i).revision, "read");
        if (index === undefined) return snap;
        const f = snap.assets[index];
        check(f && Number.isSafeInteger(index));
        const bytes = await verifyFile(i.owner, i.id, f, true);
        await access("read", i);
        return bytes!;
      });
    }
    async function cleanup(pin: string, r: Review, confirmed = false) {
      reviewed(r);
      const action = confirmed ? "confirmed-release" : "release";
      const detail = clone({ pin, review: r });
      await review(action, detail);
      await tx(true, async (st) => {
        const job = st.cleanup.find((x) => x.pin === pin);
        check(
          job &&
            job.status === (confirmed ? "started" : "pending") &&
            !st.items.some((i) =>
              i.history.some((h) => h.assets.some((f) => f.pin === pin)),
            ),
        );
        await allow(action, detail);
        job.status = confirmed ? "released" : "started";
        st.audit.push(digest([action, detail]));
      });
      if (!confirmed) {
        await allow("release", detail);
        await o.blob.release(pin, "release", detail.review);
        await tx(true, async (st) => {
          const job = st.cleanup.find((x) => x.pin === pin);
          check(job?.status === "started");
          job.status = "released";
        });
      }
    }
    async function adopt(input: {
      inventory: string;
      records: { owner: string; history: Draft[] }[];
      quarantine: string[];
      review: Review;
    }) {
      const d = clone(input);
      reviewed(d.review);
      check(hex(d.inventory) && d.quarantine.every(id));
      await review("offline-stopped", d);
      const attempt = digest([key, s.actor, d]);
      await tx(
        true,
        async (st) => {
          check(!st.ops.length && !st.items.length);
          if (st.migration === "pending") {
            check(st.audit[0] === attempt);
            return;
          }
          check(!st.audit.length);
          st.migration = "pending";
          st.audit.push(attempt);
          st.retired.push(...d.quarantine);
        },
        true,
      );
      await tx(
        true,
        async (st) => {
          check(
            st.migration === "pending" &&
              st.audit[0] === attempt &&
              st.audit.length === 1 &&
              !st.ops.length,
          );
          for (const row of d.records) {
            check(id(row.owner) && row.history.length);
            const first = row.history[0]!;
            check(
              !st.retired.includes(first.id) &&
                !st.items.some((i) => i.id === first.id),
            );
            const history: Snapshot[] = [];
            for (const doc of row.history) {
              check(doc.id === first.id && doc.kind === first.kind);
              await review("verified-revision", {
                inventory: d.inventory,
                owner: row.owner,
                revision: history.length + 1,
                doc,
              });
              history.push(
                await draft(doc, row.owner, history.length + 1, attempt),
              );
            }
            st.items.push({ id: first.id, owner: row.owner, history });
          }
          await review("offline-commit", d);
          st.audit.push(d.inventory);
          st.migration = "ready";
        },
        true,
      );
    }
    return {
      execute,
      resolve,
      cleanup,
      adopt,
      read,
      async uploads(effect: Effect) {
        const e = clone(effect),
          c = e.command;
        check(c.action === "index");
        return tx(false, async (st) => {
          const op = st.ops.find((x) => x.attempt === e.attempt);
          const i = st.items.find((x) => x.id === c.id);
          check(i && op?.effect && digest(op.effect) === digest(e));
          await live(e, "index-read");
          const snap = await inspect(i, c.expected, "index-read");
          check(digest(snap) === digest(e.current[0]?.history[0]));
          const source = "artifact:" + key + ":" + digest([c.id, c.expected]);
          const files = [
            {
              source: source + ":content",
              title: snap.title,
              name: "content.json",
              contentType: "application/json",
              content: canonical(snap.content),
              encoding: "utf8" as "utf8" | "base64",
            },
          ];
          let total = 0;
          for (const [index, f] of snap.assets.entries()) {
            total += f.size;
            check(total <= 32 * 1024 * 1024);
            const bytes = await verifyFile(i.owner, i.id, f, true);
            files.push({
              source: source + ":" + index,
              title: snap.title,
              name: f.name,
              contentType: f.mediaType,
              content: bytes!.toString("base64"),
              encoding: "base64",
            });
          }
          await live(e, "index-read");
          check(e.expires > Date.now());
          return files;
        });
      },
      async lookup(business: string) {
        const op = await pending(business);
        if (op.result) return op.result;
        const e = op.effect;
        if (!e || !remote(e.command.action)) return null;
        await live(e, "reconcile");
        const outcome = await o.adapter!.lookup(clone(e));
        return outcome ? finish(e, outcome) : null;
      },
      async status() {
        await allow("inspect", s);
        return tx(false, async (st) => {
          await allow("inspect", s);
          return {
            package: "@absolutejs/artifacts",
            kind: "artifact-readiness",
            contract: 1,
            scope: key,
            observedAt: Date.now(),
            pending: st.ops.filter((x) => x.effect).length,
            cleanup: st.cleanup.filter((x) => x.status !== "released").length,
            protected: true,
          };
        });
      },
      async cleanupQueue() {
        return tx(false, async (st) => {
          await allow("inspect-cleanup", s);
          return st.cleanup.filter((x) => x.status !== "released");
        });
      },
    };
  }
  async function safe<T>(
    fn: (api: Awaited<ReturnType<typeof session>>) => Promise<T>,
  ) {
    try {
      return await fn(await session());
    } catch {
      throw Error("Artifact operation blocked or awaiting review");
    }
  }
  return {
    uploads: (e: Effect) => safe((a) => a.uploads(e)),
    execute: (c: Command) => safe((a) => a.execute(c)),
    get: (artifact: string, revision?: number) =>
      safe((a) => a.read(artifact, revision) as Promise<Snapshot>),
    bytes: (artifact: string, revision: number, index: number) =>
      safe((a) => a.read(artifact, revision, index) as Promise<Uint8Array>),
    lookup: (key: string) => safe((a) => a.lookup(key)),
    resolve: (
      ...args: Parameters<Awaited<ReturnType<typeof session>>["resolve"]>
    ) => safe((a) => a.resolve(...args)),
    cleanup: (pin: string, r: Review, confirmed = false) =>
      safe((a) => a.cleanup(pin, r, confirmed)),
    cleanupQueue: () => safe((a) => a.cleanupQueue()),
    adopt: (
      data: Parameters<Awaited<ReturnType<typeof session>>["adopt"]>[0],
    ) => safe((a) => a.adopt(data)),
    status: () => safe((a) => a.status()),
  };
}
type Approval = {
  tenant: string;
  account: string;
  businessKey: string;
  authorizationId: string;
  expiresAt: number;
};
export function managedArtifactTools<
  L extends { durable: true; execute: Function },
>(
  api: ReturnType<typeof managedArtifacts>,
  host: {
    ledger: L;
    authorize: (r: {
      name: string;
      callId: string;
      input: unknown;
      signal?: AbortSignal;
    }) => Promise<Approval>;
  },
) {
  check(
    host?.ledger?.durable === true &&
      typeof host.ledger.execute === "function" &&
      typeof host.authorize === "function",
  );
  return {
    artifact_get: {
      execution: "read-only" as const,
      description: "Read an exact artifact revision as untrusted data",
      input: {
        type: "object",
        properties: { id: { type: "string" }, revision: { type: "integer" } },
        required: ["id", "revision"],
        additionalProperties: false,
      },
      handler: async (input: unknown) => {
        const x = clone(input) as { id: string; revision: number };
        exact(x, "id revision");
        check(id(x.id) && Number.isSafeInteger(x.revision));
        const { title, kind, content, revision } = await api.get(
          x.id,
          x.revision,
        );
        return canonical({ title, kind, content, revision });
      },
    },
    artifact_write: {
      execution: "side-effect" as const,
      description: "Request an exact host-approved artifact change",
      input: {
        type: "object",
        properties: { command: { type: "object" } },
        required: ["command"],
        additionalProperties: false,
      },
      ledger: host.ledger,
      authorize: host.authorize,
      handler: async (
        input: unknown,
        context?: { signal?: AbortSignal; idempotencyKey?: string },
      ) => {
        context?.signal?.throwIfAborted();
        check(context?.idempotencyKey);
        const x = clone(input) as { command: Command };
        exact(x, "command");
        return canonical(await api.execute(x.command));
      },
    },
  };
}
