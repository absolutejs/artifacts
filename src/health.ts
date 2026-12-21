/**
 * `@absolutejs/artifacts/health` — health checks of the stores, publisher
 * and RAG indexing artifacts depend on, for `@absolutejs/health`.
 *
 *   const checker = createHealthChecker({
 *     checks: createArtifactsHealthChecks({ events: { store } }),
 *   });
 *
 * Nothing to wire for the rest: `createArtifactService` records every call
 * to its store, asset store and publisher (by method), and
 * `createArtifactRAGIndexCoordinator` every index and remove on its target.
 * ArtifactError (not found, a conflict) is a decision and never counts.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  artifactsCounts,
  artifactsHealthEvents,
  type ArtifactsFailureKind,
  type ArtifactsHealthEvent,
  type ArtifactsHealthSeries,
} from "./healthLog";
import type { ArtifactStore } from "./store";

export {
  clearArtifactsHealthLog,
  type ArtifactsHealthEvent,
} from "./healthLog";

export type ArtifactsHealthCheckName =
  | "artifacts_store"
  | "artifacts_assets"
  | "artifacts_publisher"
  | "artifacts_indexing"
  | "artifacts_events";

export type ArtifactsHealthOptions = {
  /** Read unprocessed lifecycle events and fail when the oldest has waited
   *  longer than `maxPendingMs` (default 15 min): nothing is consuming
   *  them, so indexing and publishing fall behind. */
  events?: {
    store: Pick<ArtifactStore, "listEvents">;
    maxPendingMs?: number;
  };
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly ArtifactsHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<ArtifactsHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/artifacts";
const DEFAULT_MAX_PENDING_MS = 15 * 60_000;
const PENDING_SAMPLE = 200;
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly ArtifactsHealthEvent["kind"][] = [
  "credentials",
  "schema",
];
const REASONS: Partial<Record<ArtifactsFailureKind, string>> = {
  invalid: ": it returns values it can't use",
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly ArtifactsHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly ArtifactsHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createArtifactsHealthChecks = (
  options: ArtifactsHealthOptions = {},
): HealthCheckDefinition[] => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: ArtifactsHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: ArtifactsHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: ArtifactsFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = artifactsHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = artifactsCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  const part = (
    name: ArtifactsHealthCheckName,
    series: ArtifactsHealthSeries,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    words: { failed: string; working: string },
    settings?: { quiet?: ArtifactsFailureKind },
  ) =>
    add(name, { impact: "partial_outage", ...description }, () =>
      judge(series, words, settings),
    );

  part(
    "artifacts_store",
    "store",
    {
      summary:
        "The artifact store keeps failing, so artifacts can't be created, saved or read.",
      title: "Artifact store",
    },
    {
      failed: "The artifact store failed",
      working: "The artifact store answers",
    },
  );

  part(
    "artifacts_assets",
    "assets",
    {
      summary:
        "The artifact asset store keeps failing, so attachments can't be written or read.",
      title: "Artifact assets",
    },
    {
      failed: "The artifact asset store failed",
      working: "Artifact assets read and write",
    },
  );

  part(
    "artifacts_publisher",
    "publisher",
    {
      impact: "degraded",
      summary:
        "The artifact publisher keeps failing, so artifacts can't be published or unpublished.",
      title: "Artifact publishing",
    },
    {
      failed: "Publishing an artifact failed",
      working: "Artifacts publish",
    },
  );

  part(
    "artifacts_indexing",
    "indexing",
    {
      impact: "degraded",
      summary:
        "The RAG index target keeps failing, so artifacts drop out of search and retrieval.",
      title: "Artifact indexing",
    },
    {
      failed: "Indexing an artifact failed",
      working: "Artifacts are indexed",
    },
  );

  const events = options.events;
  if (events)
    add(
      "artifacts_events",
      {
        impact: "degraded",
        summary:
          "Artifact lifecycle events wait unprocessed for too long, so whatever consumes them (indexing, publishing) has stopped or fallen behind.",
        title: "Artifact event backlog",
      },
      async () => {
        const maxPendingMs = events.maxPendingMs ?? DEFAULT_MAX_PENDING_MS;
        let pending;
        try {
          pending = await events.store.listEvents({
            limit: PENDING_SAMPLE,
            processed: false,
          });
        } catch (error) {
          return verdict(
            "fail",
            `Reading artifact events failed: ${error instanceof Error ? error.message : "unknown error"}`,
            {},
          );
        }
        const at = now();
        const oldest = pending.reduce<number | null>((min, event) => {
          const created = Date.parse(event.createdAt);
          if (!Number.isFinite(created)) return min;
          return min === null ? created : Math.min(min, created);
        }, null);
        const waitedMs = oldest === null ? 0 : Math.max(0, at - oldest);
        const observed = {
          maxPendingMs,
          oldestWaitedMs: waitedMs,
          pending: pending.length,
        };
        if (waitedMs > maxPendingMs)
          return verdict(
            "fail",
            `The oldest of ${plural(pending.length, "unprocessed event", "unprocessed events")} has waited ${Math.round(waitedMs / 60_000)} min`,
            observed,
          );
        return verdict(
          "pass",
          pending.length === 0
            ? "No artifact events are waiting"
            : `${plural(pending.length, "event is", "events are")} waiting, none for long`,
          observed,
        );
      },
    );

  return checks;
};
