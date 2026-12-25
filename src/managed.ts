import type { ImportGroup } from "./host";
import type { ArtifactRecord } from "./types";
type ReleaseTarget = {
  tenant: string;
  workspace: string;
  pin: string;
  version: string;
  review: Review;
  confirmed: boolean;
};
type Target = {
  tenant: string;
  workspace: string;
  business: string;
  attempt: string;
};
import {
  lease,
  verifyRun,
  paidExecution,
  type ArtifactAuthority,
  type AuthorityRef,
  type PaidRoute,
} from "./host";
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
  original?: ArtifactRecord;
  author?: string;
  recordedAt?: number;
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
  authority: AuthorityRef;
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
  outcome?: Outcome;
  verified?: string;
  effect?: Effect;
  plan?: { digest: string; pins: string[] };
  result?: Receipt;
  local?: { authority: AuthorityRef; actor: string };
  noEffect?: boolean;
};
type State = {
  contract?: 3;
  migration?: "pending" | "ready";
  items: Item[];
  ops: Op[];
  audit: string[];
  grants: string[];
  retired: string[];
  cleanup: {
    pin: string;
    version?: string;
    status: "pending" | "started" | "released";
  }[];
};
type BlobPins = {
  inspectExactPin(pin: string): Promise<{
    pin: string;
    digest: string;
    version: string;
    released: boolean;
  } | null>;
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
  maintenance: (
    s: Principal,
    action: string,
    digest: string,
  ) => Promise<string>;
  authority: ArtifactAuthority;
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
  billing?: PaidRoute;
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
  check(
    o.authority?.durable === true &&
      typeof o.authority.agency?.execute === "function" &&
      typeof o.maintenance === "function" &&
      o.store.protected === true &&
      typeof o.blob.pinExact === "function" &&
      typeof o.blob.inspectExactPin === "function",
  );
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
        check(offline || (state.migration === "ready" && state.contract === 3));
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
      return {
        ...d,
        assets,
        owner,
        revision,
        author: s.actor,
        recordedAt: Date.now(),
        schema: def.schemaVersion ?? 1,
      };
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
      check(e.scope.tenant === s.tenant && e.scope.workspace === s.workspace);
      if (e.scope.actor !== s.actor) await allow("operator-reconcile", e);
      for (const i of e.current) await access(action, i);
      await allow(action, e);
    }
    async function capture(e: Effect, output: Outcome) {
      const result = clone(output);
      check(id(result.receipt));
      exact(
        result,
        e.command.action === "generate" ? "receipt drafts" : "receipt",
      );
      await live(e, "verify");
      check((await o.adapter?.verify(clone(e), clone(result))) === true);
      await tx(true, async (st) => {
        const op = st.ops.find((x) => x.attempt === e.attempt);
        check(
          op?.effect &&
            digest(op.effect) === digest(e) &&
            (!op.verified || op.verified === digest(result)),
        );
        op.outcome = result;
        op.verified = digest(result);
      });
    }
    async function agencyState(e: Effect) {
      const { actionId, leaseId } = e.authority;
      const a = await o.authority.agency.inspectAttempt(
        s.tenant,
        actionId,
        leaseId,
      );
      check(
        a.action.idempotencyKey === e.attempt &&
          a.action.actor.userId === e.scope.actor,
      );
      if (a.receipt)
        check(
          a.receipt.executor === e.authority.executor &&
            a.receipt.status === "succeeded" &&
            a.receipt.resultDigest === digest({ value: e.attempt }),
        );
      return a;
    }
    async function settle(
      e: Effect,
      decision: "confirm" | "no-effect",
      outcome?: Outcome,
    ) {
      if ("cost" in e.command && e.command.cost.mode === "paid") {
        await verifyRun(o.billing!, e, decision);
        check(
          (await o.billing?.reconcile(
            clone(e),
            decision,
            outcome && clone(outcome),
          )) === true,
        );
      }
    }
    async function finish(e: Effect, output?: Outcome, reviewHash?: string) {
      const c = e.command;
      const result = output && clone(output);
      if (remote(c.action) || reviewHash) check((await agencyState(e)).receipt);
      if (remote(c.action)) check(result);
      if (!reviewHash) await settle(e, "confirm", result);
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
        if (remote(c.action))
          check(op.outcome && digest(result) === op.verified);
        const i = state.items.find((x) => x.id === op.ids[0]);
        const records: Receipt["records"] = [];
        if (c.action === "create" || c.action === "generate") {
          const drafts = c.action === "create" ? c.drafts : result?.drafts;
          check(drafts && digest(drafts.map((x) => x.id)) === digest(op.ids));
          for (const d of drafts) {
            const snapshot = await draft(d, e.scope.actor, 1, e.attempt);
            snapshot.author = e.scope.actor;
            state.items.push({
              id: d.id,
              owner: e.scope.actor,
              history: [snapshot],
            });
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
            const { original, ...rest } = old;
            i.history.push({
              ...rest,
              author: e.scope.actor,
              recordedAt: Date.now(),
              revision: c.expected + 1,
            });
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
              state.cleanup.push({
                pin,
                version: i.history
                  .flatMap((h) => h.assets)
                  .find((f) => f.pin === pin)!.version,
                status: "pending",
              });
            state.items = state.items.filter((x) => x !== i);
            state.retired.push(i.id);
          }
          records.push({ id: i.id, revision: last(i).revision });
        }
        await live(e, "finalize");
        if (!remote(c.action) && !reviewHash)
          await o.authority.agency.checkLease(
            s.tenant,
            e.authority.actionId,
            e.authority.leaseId,
            e.authority.executor,
          );
        check(remote(c.action) || reviewHash || Date.now() < e.expires);
        op.result = {
          attempt: e.attempt,
          request: e.request,
          records,
          ...(result ? { evidence: result.receipt } : {}),
        };
        if (!remote(c.action))
          op.local = { authority: e.authority, actor: e.scope.actor };
        delete op.outcome;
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
        for (const op of state.ops)
          if (op.local && op.ids.some((x) => targets.includes(x)))
            check(await completed(op));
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
          check(await completed(previous));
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
        const authority = await lease(o.authority, s, action, attempt, [
          "write",
          ...(remote(action) ? ["external-network"] : []),
          ...("cost" in c && c.cost.mode === "paid" ? ["purchase"] : []),
          ...(action === "purge" ? ["delete"] : []),
        ]);
        const effect: Effect = {
          authority,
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
      const guard = async () => {
        await tx(false, async (st) => {
          check(st.ops.some((x) => x.effect && x.attempt === e.attempt));
        });
        await live(e, "dispatch");
        await o.authority.agency.checkLease(
          s.tenant,
          e.authority.actionId,
          e.authority.leaseId,
          e.authority.executor,
        );
        check(Date.now() < acquired.expires!);
      };
      let local: Receipt | undefined;
      let outcome: Outcome | undefined;
      await o.authority.agency.execute({
        ...e.authority,
        run: async () => {
          await guard();
          if (remote(action)) {
            const submit = async () => {
              await guard();
              return clone(await o.adapter!.submit(clone(e), guard));
            };
            if ("cost" in c && c.cost.mode === "paid") {
              outcome = await paidExecution(o.billing!, e, guard, submit, (x) =>
                capture(e, x),
              );
            } else {
              outcome = await submit();
              await capture(e, outcome);
            }
          } else local = await finish(e);
          return e.attempt;
        },
      });
      return local ?? finish(e, outcome);
    }
    async function completed(op: Op, r?: Review) {
      if (!op.local) return true;
      const {
        authority: { actionId, leaseId, executor },
        actor,
      } = op.local;
      const a = await o.authority.agency.inspectAttempt(
        s.tenant,
        actionId,
        leaseId,
      );
      check(
        a.action.actor.userId === actor &&
          a.action.idempotencyKey === op.attempt,
      );
      if (a.pending && r) {
        reviewed(r);
        await review("stopped", { op, r });
        await review("confirm", { op, r });
        await o.authority.agency.review(actionId, {
          operator: s.actor,
          leaseId,
          decision: "confirm",
          ...r,
          result: op.attempt,
        });
        return completed(op);
      }
      return (
        a.receipt?.executor === executor &&
        a.receipt?.resultDigest === digest({ value: op.attempt })
      );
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
      if (op.result) {
        reviewed(r);
        check(decision === "confirm" && !outcome && (await completed(op, r)));
        return op.result;
      }
      check(e);
      await live(e, "reconcile");
      const result = outcome ?? op.outcome;
      const detail = clone({
        effect: e,
        decision,
        review: r,
        ...(result ? { outcome: result } : {}),
      });
      reviewed(r);
      await review("stopped", detail);
      await review(decision, detail);
      check(decision === "confirm" || decision === "no-effect");
      if (decision === "confirm") {
        if (remote(e.command.action)) {
          check(result);
          if (!op.outcome) await capture(e, result);
          else check(digest(result) === op.verified);
        } else check(false);
      } else check(!result && !op.verified);
      const a = await agencyState(e);
      if (decision === "no-effect") check(!a.receipt);
      await settle(e, decision, result);
      if (a.pending) {
        await o.authority.agency.review(e.authority.actionId, {
          operator: s.actor,
          leaseId: e.authority.leaseId,
          decision,
          ...r,
          ...(decision === "confirm" ? { result: e.attempt } : {}),
        });
      }
      if (decision === "confirm") return finish(e, result, digest(detail));
      const after = await agencyState(e);
      check(after.unused || after.review?.decision === "no-effect");

      return tx(true, async (st) => {
        const x = st.ops.find((a) => a.attempt === op.attempt);
        check(x?.effect && !x.verified);
        await live(e, "resolve");
        for (const pin of new Set(x.plan?.pins)) {
          const p = await o.blob.inspectExactPin(pin);
          if (!p) {
            await review("absent-pin", { pin, detail });
            continue;
          }
          check(!p.released && p.pin === pin);
          st.cleanup.push({ pin, version: p.version, status: "pending" });
        }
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
    async function cleanup(
      pin: string,
      r: Review,
      confirmed = false,
      guard: () => Promise<void> = async () => {},
    ) {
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
        const pinState = await o.blob.inspectExactPin(pin);
        check(
          pinState &&
            pinState.pin === pin &&
            (!job.version || pinState.version === job.version) &&
            pinState.released === confirmed,
        );
        await allow(action, detail);
        job.status = confirmed ? "released" : "started";
        st.audit.push(digest([action, detail]));
      });
      if (!confirmed) {
        await allow("release", detail);
        await guard();
        await o.blob.release(pin, "release", detail.review);
        check((await o.blob.inspectExactPin(pin))?.released === true);
        await tx(true, async (st) => {
          const job = st.cleanup.find((x) => x.pin === pin);
          check(job?.status === "started");
          job.status = "released";
        });
      }
    }
    async function adopt(input: {
      inventory: string;
      records: ImportGroup[];
      quarantine: string[];
      review: Review;
    }) {
      const d = clone(input);
      exact(d, "inventory records quarantine review");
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
            exact(
              row,
              "owner originals archived history" +
                (row.publication ? " publication" : ""),
            );
            check(
              id(row.owner) &&
                typeof row.archived === "boolean" &&
                row.history.length &&
                row.originals.length === row.history.length,
            );
            const head = row.originals.at(-1)!;
            check(
              row.archived === (head.status === "archived") &&
                !!row.publication === (head.status === "published"),
            );
            if (row.publication)
              check(id(row.publication.route) && id(row.publication.receipt));
            const first = row.history[0]!;
            check(
              !st.retired.includes(first.id) &&
                !st.items.some((i) => i.id === first.id),
            );
            const history: Snapshot[] = [];
            for (const doc of row.history) {
              const original = row.originals[history.length]!;
              check(
                doc.id === first.id &&
                  doc.kind === first.kind &&
                  original.id === doc.id &&
                  original.kind === doc.kind &&
                  original.revision === history.length + 1 &&
                  original.title === doc.title &&
                  original.ownerId === head.ownerId &&
                  !!original.ownerId &&
                  !!original.createdBy &&
                  Number.isFinite(Date.parse(original.createdAt)) &&
                  Date.parse(original.updatedAt) >=
                    Date.parse(original.createdAt) &&
                  ["draft", "archived", "published"].includes(
                    original.status,
                  ) &&
                  digest(original.content) === digest(doc.content) &&
                  original.assets.length === doc.assets.length &&
                  original.assets.every(
                    (f, n) =>
                      f.checksum?.algorithm === "sha256" &&
                      f.checksum.value === doc.assets[n]!.sha256 &&
                      f.size === doc.assets[n]!.size &&
                      f.name === doc.assets[n]!.name &&
                      f.mediaType === doc.assets[n]!.mediaType,
                  ),
              );

              await review("verified-revision", {
                original,
                inventory: d.inventory,
                owner: row.owner,
                revision: history.length + 1,
                doc,
              });
              history.push({
                ...(await draft(doc, row.owner, history.length + 1, attempt)),
                original,
                author: original.createdBy,
                recordedAt: Date.parse(original.updatedAt),
              });
            }
            st.items.push({
              id: first.id,
              owner: row.owner,
              history,
              archived: row.archived,
              ...(row.publication ? { publication: row.publication } : {}),
            });
          }
          await review("offline-commit", d);
          st.audit.push(d.inventory);
          st.contract = 3;
          st.migration = "ready";
        },
        true,
      );
    }
    async function maintenance<T>(
      action: string,
      input: unknown,
      run: () => Promise<T>,
    ) {
      const data = clone(input);
      await allow(action, data);
      const grant = await o.maintenance(clone(s), action, digest(data));
      check(id(grant));
      const binding = digest([s, action, grant, data]);
      const ref = await lease(o.authority, s, action, binding, ["write"]);
      let result: T;
      await o.authority.agency.execute({
        ...ref,
        run: async () => {
          await allow(action, data);
          await o.authority.agency.checkLease(
            s.tenant,
            ref.actionId,
            ref.leaseId,
            ref.executor,
          );
          result = await run();
          return binding;
        },
      });
      return result!;
    }
    async function outstanding(st: State) {
      const rows = [];
      for (const op of st.ops)
        if (op.effect || (op.local && !(await completed(op))))
          rows.push({
            business: op.key,
            attempt: op.attempt,
            captured: !!op.outcome,
            committed: !!op.result,
          });
      return rows;
    }
    async function lookup(
      business: string,
      target?: Target,
      guard: () => Promise<void> = async () => {},
    ) {
      const op = await pending(business);
      if (target)
        check(
          target.tenant === s.tenant &&
            target.workspace === s.workspace &&
            target.attempt === op.attempt,
        );
      if (op.result) return (await completed(op)) ? op.result : null;
      const e = op.effect;
      if (!e || !remote(e.command.action)) return null;
      await live(e, "reconcile");
      await guard();
      const outcome = op.outcome ?? (await o.adapter!.lookup(clone(e)));
      if (!outcome) return null;
      if (!op.outcome) {
        await guard();
        await capture(e, outcome);
      }
      if (!(await agencyState(e)).receipt) return null;
      await guard();
      return finish(e, outcome);
    }
    return {
      lookup,
      async releaseState(t: ReleaseTarget) {
        check(t.tenant === s.tenant && t.workspace === s.workspace);
        return tx(false, async (st) => {
          await allow("inspect-cleanup", t);
          const job = st.cleanup.find(
            (x) => x.pin === t.pin && x.version === t.version,
          );
          check(job);
          return job.status;
        });
      },
      async releaseApproved(t: ReleaseTarget, guard: () => Promise<void>) {
        check(t.tenant === s.tenant && t.workspace === s.workspace);
        await maintenance("cleanup", t, async () => {
          await guard();
          await tx(false, async (st) =>
            check(
              st.cleanup.some(
                (x) => x.pin === t.pin && x.version === t.version,
              ),
            ),
          );
          await cleanup(t.pin, t.review, t.confirmed, guard);
        });
      },
      async confirmed(t: Target) {
        check(t.tenant === s.tenant && t.workspace === s.workspace);
        return tx(false, async (st) => {
          await allow("receipt-status", t);
          const op = st.ops.find(
            (x) => x.key === t.business && x.attempt === t.attempt,
          );
          const ok = !!op?.result && (await completed(op));
          await allow("receipt-status", t);
          return ok;
        });
      },
      async pending() {
        return tx(false, async (st) => {
          await allow("inspect-pending", s);
          const rows = await outstanding(st);
          await allow("inspect-pending", s);
          return rows;
        });
      },
      async list(artifact?: string) {
        return tx(false, async (st) => {
          await allow("list", s);
          const rows = [];
          for (const i of st.items) {
            if (artifact !== undefined && artifact !== i.id) continue;
            if (
              i.owner !== s.actor &&
              (await o.share(clone(s), "list", clone(i))) !== true
            )
              continue;
            if ((await o.authorize(clone(s), "visible", clone(i))) !== true)
              continue;
            await access("list", i);
            if (artifact === undefined)
              rows.push({
                id: i.id,
                title: last(i).title,
                revision: last(i).revision,
                owner: i.owner,
                archived: !!i.archived,
                published: !!i.publication,
                indexed: !!i.index,
              });
            else
              for (const h of i.history)
                rows.push(await inspect(i, h.revision, "history"));
          }
          await allow("list", s);
          return rows;
        });
      },
      async inventory() {
        return tx(
          false,
          async (st) => {
            await allow("inventory", s);
            return {
              revision: digest(st),
              legacy: st.contract !== 3,
              records: st.items.length,
              pending: st.ops.filter((x) => x.effect).length,
              cleanup: st.cleanup.filter((x) => x.status !== "released").length,
            };
          },
          true,
        );
      },
      async maintain(mode: "upgrade" | "rotate", revision: string, r: Review) {
        r = clone(r);
        reviewed(r);
        check(hex(revision) && (mode === "upgrade" || mode === "rotate"));
        return maintenance(mode, { revision, r }, () =>
          tx(
            true,
            async (st) => {
              check(st.migration === "ready" && digest(st) === revision);
              if (mode === "upgrade") {
                check(
                  !st.contract &&
                    !st.ops.some((x) => x.effect) &&
                    st.cleanup.every((x) => x.status === "released"),
                );
                for (const i of st.items)
                  for (const h of i.history) {
                    await inspect(i, h.revision, "offline-verify");
                    await review("verified-revision", { i, h, r });
                  }
                st.contract = 3;
              } else check(st.contract === 3);
              await review(mode, { revision, r });
              st.audit.push(digest([s, mode, revision, r]));
              return digest(st);
            },
            true,
          ),
        );
      },
      execute,
      resolve: async (...input: Parameters<typeof resolve>) => {
        const args = clone(input);
        const op = await pending(args[0]);
        return maintenance(
          "review-operation",
          { args, attempt: op.attempt },
          async () => {
            check((await pending(args[0])).attempt === op.attempt);
            return resolve(...args);
          },
        );
      },
      cleanup: (pin: string, r: Review, confirmed = false) => {
        const frozen = clone(r);
        return maintenance("cleanup", [pin, frozen, confirmed], () =>
          cleanup(pin, frozen, confirmed),
        );
      },
      adopt: (input: Parameters<typeof adopt>[0]) => {
        const frozen = clone(input);
        return maintenance("adopt", frozen, () => adopt(frozen));
      },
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
      async status() {
        await allow("inspect", s);
        return tx(false, async (st) => {
          await allow("inspect", s);
          const pending = (await outstanding(st)).length;
          await allow("inspect", s);
          return {
            package: "@absolutejs/artifacts",
            kind: "artifact-readiness",
            contract: 2,
            agency: true,
            scope: key,
            observedAt: Date.now(),
            pending,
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
    releaseState: (t: ReleaseTarget) => safe((a) => a.releaseState(clone(t))),
    releaseApproved: (t: ReleaseTarget, guard: () => Promise<void>) =>
      safe((a) => a.releaseApproved(clone(t), guard)),
    inventory: () => safe((a) => a.inventory()),
    maintain: (mode: "rotate" | "upgrade", revision: string, r: Review) =>
      safe((a) => a.maintain(mode, revision, r)),
    list: () => safe((a) => a.list()),
    history: (artifact: string) => safe((a) => a.list(artifact)),
    pending: () => safe((a) => a.pending()),
    confirmed: (target: Target) => safe((a) => a.confirmed(target)),
    reconcile: (target: Target, guard: () => Promise<void>) =>
      safe((a) => a.lookup(target.business, clone(target), guard)),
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
