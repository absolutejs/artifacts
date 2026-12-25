import { defineManifest, defineImplementation } from "@absolutejs/manifest";
import { Type } from "typebox";
export const manifest = defineManifest()({
  contract: 2,
  identity: {
    accent: "#8b5cf6",
    category: "ai",
    description:
      "Typed, versioned artifacts for AI products: define structured kinds once, then compose storage, revisions, rendering, publishing, and agent tools without coupling the contract to a database or hosting layer.",
    docsUrl: "https://github.com/absolutejs/artifacts",
    name: "@absolutejs/artifacts",
    tagline: "Give everything your AI makes a real lifecycle.",
  },

  discovery: {
    intents: ["manage artifact history and controlled publication"],
    keywords: ["artifacts", "revisions", "publishing"],
  },
  wiring: [],
  integration: {
    mode: "code-first",
    description:
      "Use managedArtifacts with a protected catalog, Agency execution, live permissions, capped Billing runs and managed Blob pins. Reserve legacy APIs for synthetic fixtures.",
  },
  implements: [
    defineImplementation<never>()({
      contract: "artifacts/store",
      factory: "postgresArtifactCatalog",
      from: "@absolutejs/artifacts",
      title: "Protected PostgreSQL catalog",
      wiring: {
        code: "postgresArtifactCatalog(db, codec)",
        imports: [
          { from: "@absolutejs/artifacts", names: ["postgresArtifactCatalog"] },
        ],
      },
    }),
    defineImplementation<never>()({
      contract: "artifacts/store",
      factory: "drizzleArtifactCatalog",
      from: "@absolutejs/artifacts/drizzle",
      title: "Protected Drizzle PostgreSQL catalog",
      wiring: {
        code: "drizzleArtifactCatalog(db, codec)",
        imports: [
          {
            from: "@absolutejs/artifacts/drizzle",
            names: ["drizzleArtifactCatalog"],
          },
        ],
      },
    }),
  ],
  settings: Type.Object({}),
  slots: {
    store: {
      configPath: "$self",
      contract: "artifacts/store",
      description: "Protected transaction catalog",
      known: [
        "@absolutejs/artifacts#postgresArtifactCatalog",
        "@absolutejs/artifacts#drizzleArtifactCatalog",
      ],
      required: true,
    },
  },
});
