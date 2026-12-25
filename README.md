# @absolutejs/artifacts 0.9

## Upgrade to 0.9

Install @absolutejs/agency 0.9.2, @absolutejs/billing 0.27.1, @absolutejs/queue 0.16.2 and @absolutejs/blob 0.10.2. The server uses protected workspace transactions. Keep Agency and Blob on independent connection pools. Supply a durable Agency instance per verified tenant with live policy and protected results. Never expose its executor, scope selection or credentials to models or browsers.

```ts
const store = postgresArtifactCatalog(sql, artifactCodec({ activeKeyId, keys }))
const artifacts = managedArtifacts({
  ...host, store, registry, blob,
  authority: { agency, durable: true, agentId, executor, scopes },
  maintenance: approveMaintenance,
  billing: { policy: resolvePolicy, reconcile: verifyProviderSettlement }
})
```

- Stop old writers and review all 0.8 operations and pin releases with the old installation. Run inventory() and retain the protected source. Use maintain("upgrade", revision, review) with the exact returned revision. The offline gate rejects unfinished work. Verify history, dependency status, and archived and published flags independently. Never give an old writer access to an upgraded workspace.
- For earlier stores, supply complete ordered ArtifactRecord snapshots to artifactInventory. Independently approve the inventory digest. prepareArtifactImport takes the same rows and the approved expected digest, a verify callback mapping each full history to an owner or null, and a file resolver for immutable versions already copied to Blob. Quarantine unresolved IDs. Include a verified route and publication receipt for active publications. Check original schema, authors, timestamps, public URLs, permissions and evidence. Protect the complete import plan. Adopt the exact returned plan with review. History retains original metadata and provenance under original. Restrict read permission accordingly. list() and history(id) require live visibility and explicit cross-owner sharing.
- maintenance receives the verified principal, action and exact input digest. Return a stable, independently approved identifier per administrative operation. Store grants and reviewed decisions durably. Authorize scope and permission again inside review. Never manufacture new keys on retries. For a failed administrative action inspect Agency, confirm the exact committed outcome or verify no effect with workers stopped and issue fresh authorization before proceeding. Administrative actions return a binding digest to Agency. Keep the host audit trail independently.
- artifactCodec accepts a dedicated ring of non-exportable AES-256-GCM CryptoKeys. To rotate, configure old decryption keys and a new active key. Use maintain("rotate", revision, review) on the current inventory. The catalog checks the plaintext read-back before commit. Verify with a new-key-only reader before retiring keys, accounting for retained backups. Custom codecs must authenticate context, bound sizes and reject tampering.
- A paid operation uses one immutable Billing policy. Configure the shared period budget first. policy(effect) must resolve the same trusted policy on every read with runId matching the approved command and authorizationId equal to effect.attempt. Use Billing's PostgreSQL schema. Prepare optional additional paid calls sequentially via prepare(effect, step), passing each exact SpendAction and its single-call function to step. The final submit is automatically capped through spendCall and must make only that one approved request. Hidden SDK retries are prohibited. Bind each permit to the exact provider request and enforce the maximum at the trusted gateway. Explicit no-cost routes must have no paid dependencies.
- Repeated guard calls recheck authority without allocating permits. The protected catalog saves verified output before final settlement. Billing's independent lookup and the host reconcile callback must establish actual settlement. If the run is unknown, stop workers and use reviewSpendRun with authoritative evidence first. A missing outcome is never permission to resend.
- Use pending() with scoped operator authorization. Queue's managed scheduler accepts artifactRecoveryTask(api, {tenant, workspace, schedule, business, attempt}) and artifactCleanupTask(api, {tenant, workspace, schedule, pin, version, confirmed, review}). Bind one schedule to its exact target. Authenticate workers separately and restrict operator-reconcile, receipt-status, inspect-pending and inspect-cleanup. Workers only reconcile existing outcomes or execute already reviewed releases. Keep a held occurrence until verified. Resolve unresolved Agency attempts with audited human confirmation or verified no effect. Use a fresh grant after no effect. For paid work require a new business key and run linked to the reviewed prior attempt.
- Doctor 0.115 accepts protected readiness contract 2 for this version. Verify the expected workspace hash and source of the report separately. Check Agency's own administrative history before serving traffic.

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

## Cutover from 0.7 and earlier

1. Stop old writers, publishers, indexers and cleaners. Verify the complete inventory independently. Reconcile in-flight batches and external publications or indexes before import. Quarantine unresolved IDs and retain original evidence separately.
2. Verify tenant, workspace, owner, revision order and content for each record. Copy assets to unique active managed Blob keys with verified size and digest under @absolutejs/blob 0.10.2. Bind each workspace to a fixed project and environment. Never substitute a newer version.
3. Run `adopt({inventory,records,quarantine,review})` offline. Supply a SHA-256 inventory digest, ordered histories of drafts per owner, unresolved IDs and a reviewed reason and evidence reference. Require independent host checks for stopped writers, each verified revision and final commit. For a new workspace attest an empty inventory. Interrupted adoption stays blocked until the identical reviewed input succeeds. Preserve the adoption input securely for this purpose.
4. Verify each snapshot and file, check status and then enable new writers. Reserve historical business keys in the host grant service. Legacy service, generator, store, tools and RAG factories require an initial `{synthetic:true}` argument and are for isolated fixtures only.

## Host responsibilities

- Resolve identity from a verified session. Check current permission in authorize for each operation and phase. Require explicit share approval across owners. Check asset ownership against the exact workspace, owner, artifact and file at pin and read time. Never accept a caller-selected backend.
- In grant verify a durable exact authorization for the principal, command, current records and fixed destination. Return a stable workspace business key, unique grant ID, route and millisecond expiry. Check grant revocation live through authorize. A retry must use the original key and request. Do not derive authorization from tool input. Use managedArtifactTools with a host AI authorization callback and durable AI ledger bound to the same business operation. Check read permissions even on receipt replay in external caches.
- Bind adapter.submit to its supplied attempt and route. Call guard immediately before each provider interaction. Disable hidden retries. Verify the exact external receipt independently with adapter.verify. Use adapter.lookup for read-only reconciliation. Keep operational secrets out of receipt IDs. Publish and index only the current revision. Unpublish and unindex through the original routes before editing, restoring or archiving.
- For index, call artifacts.uploads(effect) inside the adapter to prepare scoped RAG inputs, then guard again before submitting. The helper caps aggregate asset bytes at 32 MiB. Generation returns a receipt and ordered drafts with approved IDs. For generation and indexing require explicit no-cost approval or a durable Billing run. Verify authorization and settlement using the Billing policy and reconcile hook above. Never free unknown spend automatically.
- On failure use lookup(key). A missing outcome proves nothing. Keep affected IDs locked. After stopping the worker use resolve(key, "confirm", review, outcome) with independently verified evidence or "no-effect" with authoritative proof and a fresh grant for any later execution. Use a separately authorized operator and approve the exact decision in review. Maintain the independent audit evidence referenced by review.
- Retain revisions by default. Archive before reviewed purge. Deny purge in review if any external dependencies remain. Purge retires IDs and queues exact releases only after durable reference removal. Inspect cleanupQueue and call cleanup(pin, review) once. For interrupted releases independently verify the exact released pin and stopped workers before cleanup(pin, review, true). Never delete objects based on an incomplete scan. Blob owns final physical cleanup.
- Pass a fresh status() report to Doctor with --artifacts --evidence report.json. A report covers one workspace. Validate the expected scope separately in the host.

Run bun run check:package. Set ARTIFACT_DB to a disposable PostgreSQL URL to include the managed Blob integration test.
