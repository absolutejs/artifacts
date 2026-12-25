# @absolutejs/artifacts 0.8

Store immutable revisions, pin exact managed Blob versions and reconcile external effects. This breaking release requires a protected workspace catalog. Application and model input cannot supply the authenticated principal or allocate the business key.

## Server setup

```ts
import { artifactsDDL, managedArtifacts, postgresArtifactCatalog } from "@absolutejs/artifacts"

// Apply artifactsDDL offline as an operator.
const store = postgresArtifactCatalog(sql, codec)
const artifacts = managedArtifacts({ ...host, store, registry, blob })
const receipt = await artifacts.execute({
  action: "create",
  drafts: [{ id: "report", title: "Report", kind: "document",
    content: { summary: "Reviewed" }, assets: [] }]
})
const snapshot = await artifacts.get("report", 1)
```

For Drizzle use drizzleArtifactCatalog from @absolutejs/artifacts/drizzle with the same DDL and codec. Structural catalogs must lock, load, execute and atomically commit each transaction exactly once. Protect state using authenticated encryption with the supplied context as associated data. Keep keys outside the database. The reference implementation serializes the workspace and caps its plaintext state at 32 MiB including history, claims and audit records. Monitor capacity and plan migration before reaching the limit. Use separate database connections for Blob. Avoid recursive callbacks into a locked workspace.

## Cutover from 0.7

1. Stop old writers, publishers, indexers and cleaners. Verify the complete inventory independently. Reconcile in-flight batches and external publications or indexes before import. Quarantine unresolved IDs and retain original evidence separately.
2. Verify tenant, workspace, owner, revision order and content for each record. Copy assets to unique active managed Blob keys with verified size and digest under @absolutejs/blob 0.10.1. Bind each workspace to a fixed project and environment. Never substitute a newer version.
3. Run `adopt({inventory,records,quarantine,review})` offline. Supply a SHA-256 inventory digest, ordered histories of drafts per owner, unresolved IDs and a reviewed reason and evidence reference. Require independent host checks for stopped writers, each verified revision and final commit. For a new workspace attest an empty inventory. Interrupted adoption stays blocked until the identical reviewed input succeeds. Preserve the adoption input securely for this purpose.
4. Verify each snapshot and file, check status and then enable new writers. Reserve historical business keys in the host grant service. Legacy service, generator, store, tools and RAG factories require an initial `{synthetic:true}` argument and are for isolated fixtures only.

## Host responsibilities

- Resolve identity from a verified session. Check current permission in authorize for each operation and phase. Require explicit share approval across owners. Check asset ownership against the exact workspace, owner, artifact and file at pin and read time. Never accept a caller-selected backend.
- In grant verify a durable exact authorization for the principal, command, current records and fixed destination. Return a stable workspace business key, unique grant ID, route and millisecond expiry. Check grant revocation live through authorize. A retry must use the original key and request. Do not derive authorization from tool input. Use managedArtifactTools with a host AI authorization callback and durable AI ledger bound to the same business operation. Check read permissions even on receipt replay in external caches.
- Bind adapter.submit to its supplied attempt and route. Call guard immediately before each provider interaction. Disable hidden retries. Verify the exact external receipt independently with adapter.verify. Use adapter.lookup for read-only reconciliation. Keep operational secrets out of receipt IDs. Publish and index only the current revision. Unpublish and unindex through the original routes before editing, restoring or archiving.
- For index, call artifacts.uploads(effect) inside the adapter to prepare scoped RAG inputs, then guard again before submitting. The helper caps aggregate asset bytes at 32 MiB. Generation returns a receipt and ordered drafts with approved IDs. For generation and indexing require explicit no-cost approval or a durable Billing run. The billing callback must reserve, settle and verify no effect idempotently by attempt, enforcing the approved maximum and exact provider evidence. Never free unknown spend automatically.
- On failure use lookup(key). A missing outcome proves nothing. Keep affected IDs locked. After stopping the worker use resolve(key, "confirm", review, outcome) with independently verified evidence or "no-effect" with authoritative proof and a fresh grant for any later execution. Reconcile under the original verified principal with separate operator approval in review. Maintain the independent audit evidence referenced by review.
- Retain revisions by default. Archive before reviewed purge. Deny purge in review if any external dependencies remain. Purge retires IDs and queues exact releases only after durable reference removal. Inspect cleanupQueue and call cleanup(pin, review) once. For interrupted releases independently verify absence and stopped workers before cleanup(pin, review, true). Never delete objects based on an incomplete scan. Blob owns final physical cleanup.
- Pass a fresh status() report to Doctor with --artifacts --evidence report.json. A report covers one workspace. Validate the expected scope separately in the host.

Run bun run check:package. Set ARTIFACT_DB to a disposable PostgreSQL URL to include the managed Blob integration test.
