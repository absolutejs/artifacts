// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/artifacts", name: "createArtifactGeneratorRegistry" },
  { from: "@absolutejs/artifacts", name: "createArtifactService" },
  { from: "@absolutejs/artifacts", name: "createArtifactTools" },
  { from: "@absolutejs/artifacts", name: "createMemoryArtifactAssetStore" },
  { from: "@absolutejs/artifacts", name: "createMemoryArtifactStore" },
  { from: "@absolutejs/artifacts", name: "managedArtifacts" },
];
function inspect(input, { absent, unknown }) {
  function artifacts(r, c) {
    if (c.name !== "managedArtifacts") {
      if (c.invalidOptions) r.errors.add("Supply a synthetic fixture object");
      if (
        c.name === "createArtifactService" ||
        c.name === "createArtifactTools"
      ) {
        const service = c.name === "createArtifactService";
        const keys = service
          ? ["store", "registry"]
          : ["service", "ownerId", "createdBy"];
        for (const key of keys) {
          const v = c.argumentLiteral(1, key);
          if (v === unknown) {
            if (
              ["ownerId", "createdBy"].includes(key) &&
              c.argumentMembers?.(1, key, "registry")
            )
              r.errors.add("Supply a string for " + key);
            else if (
              c.argumentMembers?.(1, key, "list") ||
              c.argumentField?.(1, key)?.callback === true
            )
              r.errors.add("Invalid " + key + " in the second argument");
            else if (!c.argumentMembers?.(1, key, "registry"))
              r.pending.add(key);
          } else if (!(["ownerId", "createdBy"].includes(key) && text(v)))
            r.errors.add("Supply " + key + " in the second argument");
        }
      }
      check(r, "synthetic", (v) => v === true, "Explicitly set true");
      if (r.prod)
        r.errors.add(
          "Use managedArtifacts in production. Legacy fixtures are synthetic only",
        );
      return;
    }
    for (const k of ["authority.durable", "store.protected"])
      check(r, k, (v) => v === true, "Require true");
    for (const k of [
      "authority.agency.execute",
      "store.transaction",
      "blob.pinExact",
      "blob.inspectExactPin",
      "blob.read",
      "blob.release",
      "maintenance",
      "identity",
      "authorize",
      "share",
      "asset",
      "grant",
      "review",
    ])
      r.callback(k);
  }
  const text = (v) => typeof v === "string" && !!v.trim() && !v.includes("\0");
  function check(r, key, valid, problem, optional = false) {
    const v = r.get(key);
    if (optional && v === absent) return;
    if (v === unknown && !r.structured(key)) {
      r.pending.add(key);
      return;
    }
    if (!valid(v)) r.errors.add(problem + " for " + key);
  }
  artifacts(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "artifacts diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
