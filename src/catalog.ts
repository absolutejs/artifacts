import { createHash } from "node:crypto";
import type { SQL } from "bun";
export type Codec = {
  seal: (context: string, plaintext: string) => Promise<string>;
  open: (context: string, ciphertext: string) => Promise<string>;
};
export type Catalog = {
  protected: true;
  transaction<T>(
    key: string,
    run: (doc: string | undefined) => Promise<{ value: T; next?: string }>,
  ): Promise<T>;
};
export const artifactsDDL =
  "CREATE TABLE IF NOT EXISTS artifact_workspace_v2 (scope text PRIMARY KEY, revision bigint NOT NULL, sealed text)";
export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Artifact operation blocked or awaiting review");
}
export const hash = (text: string | Uint8Array) =>
  createHash("sha256").update(text).digest("hex");
export function canonical(x: unknown): string {
  if (
    x === null ||
    typeof x === "string" ||
    typeof x === "boolean" ||
    (typeof x === "number" && Number.isFinite(x) && !Object.is(x, -0))
  )
    return JSON.stringify(x);
  check(
    x &&
      typeof x === "object" &&
      Reflect.ownKeys(x).length ===
        Object.keys(x).length + (Array.isArray(x) ? 1 : 0),
  );
  if (Array.isArray(x)) {
    check(Object.keys(x).length === x.length);
    return "[" + Array.from(x, canonical).join(",") + "]";
  }
  check(Object.getPrototypeOf(x) === Object.prototype);
  return (
    "{" +
    Object.keys(x)
      .sort()
      .map(
        (k) =>
          JSON.stringify(k) +
          ":" +
          canonical((x as Record<string, unknown>)[k]),
      )
      .join(",") +
    "}"
  );
}
export function protectedCatalog(
  codec: Codec,
  lock: <T>(
    key: string,
    fn: (
      revision: number,
      sealed: string | null,
      write: (cipher: string) => Promise<void>,
    ) => Promise<T>,
  ) => Promise<T>,
): Catalog {
  return {
    protected: true,
    async transaction(key, run) {
      return lock(key, async (rev, cipher, save) => {
        check(
          Number.isSafeInteger(rev) &&
            rev >= 0 &&
            (rev === 0 ? cipher === null : !!cipher),
        );
        const context = "artifacts/v2/" + key + "/";
        const previous = cipher
          ? await codec.open(context + rev, cipher)
          : undefined;
        check(rev === 0 || previous);
        const { value, next } = await run(previous);
        if (next !== undefined) {
          check(Buffer.byteLength(next) <= 32 * 1024 * 1024);
          const sealed = await codec.seal(context + (rev + 1), next);
          check(
            typeof sealed === "string" &&
              sealed &&
              sealed !== next &&
              (await codec.open(context + (rev + 1), sealed)) === next,
          );
          await save(sealed);
        }
        return structuredClone(value);
      });
    },
  };
}
export function postgresArtifactCatalog(db: SQL, codec: Codec): Catalog {
  return protectedCatalog(
    codec,
    async <T>(
      key: string,
      fn: (
        r: number,
        c: string | null,
        save: (s: string) => Promise<void>,
      ) => Promise<T>,
    ) =>
      (await db.begin(async (tx) => {
        await tx`insert into artifact_workspace_v2(scope,revision) values(${key},0) on conflict do nothing`;
        const [row] =
          await tx`select revision,sealed from artifact_workspace_v2 where scope=${key} for update`;
        return fn(Number(row.revision), row.sealed, async (cipher) => {
          const rows =
            await tx`update artifact_workspace_v2 set revision=revision+1,sealed=${cipher} where scope=${key} and revision=${row.revision} returning scope`;
          check(rows.length === 1);
        });
      })) as T,
  );
}
