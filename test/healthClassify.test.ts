import { afterEach, expect, test } from "bun:test";
import {
  clearArtifactsHealthLog,
  artifactsHealthEvents,
  recordArtifactsFailure,
} from "../src/healthLog";

afterEach(() => clearArtifactsHealthLog());

test("an unparseable response is classified invalid", () => {
  recordArtifactsFailure(
    "assets",
    "api",
    new Error("invalid JSON response from server"),
  );
  expect(artifactsHealthEvents("assets").at(-1)?.kind).toBe("invalid");
});
