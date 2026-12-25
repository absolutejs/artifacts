import { createAgencyWebCryptoCodec, type Agency } from "@absolutejs/agency";
import {
  withSpendRun,
  spendCall,
  type SpendPolicy,
  type SpendAction,
} from "@absolutejs/billing/spend";
import type { ScheduleTask } from "@absolutejs/queue";
import { canonical, check, hash, type Codec } from "./catalog";
import type { Effect, Outcome, managedArtifacts, Principal } from "./managed";

export type ArtifactAuthority = {
  agency: Agency;
  agentId: string;
  executor: string;
  scopes: readonly string[];
  durable: true;
};
export type AuthorityRef = {
  actionId: string;
  leaseId: string;
  executor: string;
};
export async function lease(
  a: ArtifactAuthority,
  s: Principal,
  action: string,
  binding: string,
  effects: string[],
): Promise<AuthorityRef> {
  check(a?.durable === true && a.executor?.trim() && a.agentId?.trim());
  const {
    action: { actionId },
  } = await a.agency.request({
    actor: { userId: s.actor, agentId: a.agentId, scopes: a.scopes },
    action: "artifact." + action,
    effects,
    resource: { type: "artifact.workspace", id: s.workspace },
    input: { binding },
    idempotencyKey: binding,
  });
  const l = await a.agency.issueLease(actionId);
  check(!l.replay);
  await a.agency.checkLease(s.tenant, actionId, l.leaseId, a.executor);
  return { actionId, leaseId: l.leaseId, executor: a.executor };
}

export type PaidRoute = {
  prepare?(e: Effect, step: PaidStep): Promise<void>;
  policy(e: Effect): Promise<SpendPolicy>;
  // Verify final charges against the original immutable permit set, including reviewed runs.
  reconcile(
    e: Effect,
    decision: "confirm" | "no-effect",
    outcome?: Outcome,
  ): Promise<boolean>;
};
export type PaidStep = <T>(
  action: SpendAction,
  dispatch: () => Promise<T>,
) => Promise<T>;
export async function paidExecution(
  route: PaidRoute,
  e: Effect,
  guard: () => Promise<void>,
  submit: () => Promise<Outcome>,
  capture: (v: Outcome) => Promise<void>,
) {
  const c = e.command;
  check("cost" in c && c.cost.mode === "paid");
  const policy = await route.policy(structuredClone(e));
  check(policy.runId === c.cost.run && policy.authorizationId === e.attempt);
  let finished = false,
    busy = false,
    failed = false;
  try {
    return await withSpendRun(policy, async () => {
      const step: PaidStep = async (action, dispatch) => {
        check(!finished && !busy && !failed);
        busy = true;
        try {
          await guard();
          return await spendCall(
            {
              ...action,
              input: {
                attempt: e.attempt,
                request: e.request,
                provider: action.input,
              },
            },
            async () => {
              await guard();
              check(!finished);
              return dispatch();
            },
          );
        } catch (err) {
          failed = true;
          throw err;
        } finally {
          busy = false;
        }
      };
      // The final submission has its own permit. Earlier independently capped calls run during preparation.
      await route.prepare?.(structuredClone(e), step);
      check(!busy && !failed);
      return step(
        {
          kind: c.action === "generate" ? "inference" : "embedding",
          route: e.route,
          input: { command: c, source: hash(canonical(e.current)) },
        },
        async () => {
          const result = await submit();
          await capture(result);
          return result;
        },
      );
    });
  } finally {
    finished = true;
  }
}

export function artifactCodec(
  options: Parameters<typeof createAgencyWebCryptoCodec>[0],
): Codec {
  const codec = createAgencyWebCryptoCodec(options);
  return {
    async seal(ctx, value) {
      const chunks: string[] = [];
      const bytes = Buffer.from(value);
      const n = Math.ceil(bytes.length / 1048576);
      const nonce = crypto.randomUUID();
      for (let i = 0; i < n; i++)
        chunks.push(
          await codec.seal(
            canonical([ctx, nonce, n, i]),
            bytes.subarray(i * 1048576, (i + 1) * 1048576).toString("base64"),
          ),
        );
      return canonical({ nonce, chunks });
    },
    async open(ctx, cipher) {
      const { nonce, chunks } = JSON.parse(cipher);
      check(
        typeof nonce === "string" &&
          Array.isArray(chunks) &&
          chunks.length > 0 &&
          chunks.length <= 32,
      );
      const bytes: Buffer[] = [];
      for (const [i, chunk] of chunks.entries()) {
        const b = await codec.open(
          canonical([ctx, nonce, chunks.length, i]),
          chunk,
        );
        check(typeof b === "string" && b.length <= 1398104);
        bytes.push(Buffer.from(b, "base64"));
      }
      return Buffer.concat(bytes).toString();
    },
  };
}
import type { ArtifactRecord } from "./types";
import type { FileRef, Draft } from "./managed";
export type ImportGroup = {
  owner: string;
  history: Draft[];
  originals: ArtifactRecord[];
  archived: boolean;
  publication?: { receipt: string; route: string };
};
export function artifactInventory(rows: readonly ArtifactRecord[]) {
  const records = JSON.parse(canonical(rows)) as ArtifactRecord[];
  check(records.length <= 10000);
  const ids = [...new Set(records.map((r) => r.id))].sort();
  check(ids.every((id) => typeof id === "string" && id.trim()));
  return { inventory: hash(canonical(records)), ids, count: records.length };
}
export async function prepareArtifactImport(
  rows: readonly ArtifactRecord[],
  options: {
    expected: string;
    verify: (history: ArtifactRecord[]) => Promise<{
      owner: string;
      publication?: ImportGroup["publication"];
    } | null>;
    file: (row: ArtifactRecord, index: number) => Promise<FileRef>;
  },
) {
  const source = JSON.parse(canonical(rows)) as ArtifactRecord[];
  const { inventory, ids } = artifactInventory(source);
  check(inventory === options.expected);
  const quarantine: string[] = [],
    records: ImportGroup[] = [];
  for (const id of ids) {
    const originals = source
      .filter((x) => x.id === id)
      .sort((a, b) => a.revision - b.revision);
    try {
      const history: Draft[] = [];
      const head = originals.at(-1)!;
      const mapping = await options.verify(structuredClone(originals));
      check(mapping && !!mapping.publication === (head.status === "published"));
      for (const row of originals) {
        check(
          row.revision === history.length + 1 &&
            row.kind === head.kind &&
            row.ownerId === head.ownerId &&
            !!row.ownerId &&
            !!row.createdBy &&
            ["draft", "published", "archived"].includes(row.status) &&
            Number.isFinite(Date.parse(row.createdAt)) &&
            Date.parse(row.updatedAt) >= Date.parse(row.createdAt),
        );
        const assets: FileRef[] = [];
        for (const [index, f] of row.assets.entries()) {
          const file = await options.file(structuredClone(row), index);
          check(
            f.checksum?.algorithm === "sha256" &&
              file.sha256 === f.checksum.value &&
              file.size === f.size &&
              file.name === f.name &&
              file.mediaType === f.mediaType,
          );
          assets.push(structuredClone(file));
        }
        history.push({
          id,
          content: row.content,
          kind: row.kind,
          title: row.title,
          assets,
        });
      }
      records.push({
        owner: mapping.owner,
        history,
        originals,
        archived: head.status === "archived",
        ...(mapping.publication ? { publication: mapping.publication } : {}),
      });
    } catch {
      quarantine.push(id);
    }
  }
  return { inventory, records, quarantine };
}
export function artifactRecoveryTask(
  api: ReturnType<typeof managedArtifacts>,
  target: {
    tenant: string;
    workspace: string;
    schedule: string;
    business: string;
    attempt: string;
  },
): ScheduleTask {
  const t = structuredClone(target),
    binding = hash(canonical(t));
  const verify = (slot: { tenant: string; id: string; input?: string }) =>
    check(
      slot.tenant === t.tenant &&
        slot.id === t.schedule &&
        (!("input" in slot) || slot.input === binding),
    );
  return {
    async prepare(slot) {
      verify(slot);
      return binding;
    },
    async execute(slot) {
      verify(slot);
      slot.signal.throwIfAborted();
      await slot.authorize();
      const receipt = await api.reconcile(t, async () => {
        slot.signal.throwIfAborted();
        await slot.authorize();
      });
      check(receipt?.attempt === t.attempt);
    },
    async lookup(slot) {
      verify(slot);
      return (await api.confirmed(t)) ? "complete" : "unknown";
    },
  };
}
export async function verifyRun(
  route: PaidRoute,
  e: Effect,
  decision: "confirm" | "no-effect",
) {
  const c = e.command;
  check("cost" in c && c.cost.mode === "paid");
  const p = await route.policy(structuredClone(e));
  check(p.runId === c.cost.run && p.authorizationId === e.attempt);
  const schema = p.schema ?? "billing_spend";
  check(/^[a-z][a-z0-9_]{0,44}$/.test(schema));
  const rows = (
    await p.client.query(
      "SELECT r.status AS state,a.status AS outcome,a.evidence,a.actual,a.permit FROM " +
        schema +
        ".runs r LEFT JOIN " +
        schema +
        ".attempts a ON a.run_id=r.run_id WHERE r.run_id=$1 AND r.authorization_id=$2 AND r.scope=$3 AND r.period=$4",
      [p.runId, p.authorizationId, p.scope, p.period],
    )
  ).rows;
  check(
    rows.length > 0 &&
      rows.every((r) => r.state === "closed" || r.state === "reviewed"),
  );
  const accepted = rows.filter((r) => r.outcome === "fulfilled");
  check(
    rows.every(
      (r) =>
        r.outcome === null ||
        ((r.outcome === "fulfilled" || r.outcome === "rejected") &&
          r.evidence &&
          r.actual !== null &&
          Number.isSafeInteger(Number(r.actual)) &&
          Number(r.actual) >= 0 &&
          (Number(r.actual) <=
            Number((r.permit as { maximumMicros: number }).maximumMicros) ||
            r.state === "reviewed")),
    ),
  );
  if (decision === "confirm") check(accepted.length);
}
export function artifactCleanupTask(
  api: ReturnType<typeof managedArtifacts>,
  target: {
    tenant: string;
    workspace: string;
    schedule: string;
    pin: string;
    version: string;
    review: { reason: string; evidence: string };
    confirmed: boolean;
  },
): ScheduleTask {
  const t = structuredClone(target),
    binding = hash(canonical(t));
  const verify = (slot: { tenant: string; id: string; input?: string }) =>
    check(
      slot.tenant === t.tenant &&
        slot.id === t.schedule &&
        (!("input" in slot) || slot.input === binding),
    );
  return {
    async prepare(slot) {
      verify(slot);
      return binding;
    },
    async execute(slot) {
      verify(slot);
      slot.signal.throwIfAborted();
      await slot.authorize();
      check(
        (await api.releaseState(t)) === (t.confirmed ? "started" : "pending"),
      );
      await api.releaseApproved(t, async () => {
        slot.signal.throwIfAborted();
        await slot.authorize();
      });
    },
    async lookup(slot) {
      verify(slot);
      return (await api.releaseState(t)) === "released"
        ? "complete"
        : "unknown";
    },
  };
}
