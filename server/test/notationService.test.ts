import { readFileSync } from "node:fs";
import path from "node:path";
import { it, expect, describe } from "@effect/vitest";
import { Effect } from "effect";
import { extractNotationTracksFromBytes } from "../services/notationService.js";

const scorePath = path.join(process.cwd(), "e2e", "fixtures", "fixture-score.musicxml");
const validScore = new Uint8Array(readFileSync(scorePath));

describe("extractNotationTracksFromBytes", () => {
  it.effect("returns the track metadata of a valid score", () =>
    Effect.gen(function* () {
      const tracks = yield* extractNotationTracksFromBytes(validScore, "fixture-score.musicxml");
      // The fixture's first part name contains a no-break space (U+00A0) between "Guitar" and "1".
      expect(tracks).toEqual([
        { index: 0, name: "Guitar 1", short_name: "Guitar 1", is_percussion: false },
        { index: 1, name: "Bass", short_name: "Bass", is_percussion: false },
        { index: 2, name: "Drums", short_name: "Drums", is_percussion: true },
      ]);
    }),
  );

  it.effect("returns null for a truncated score without failing the effect", () =>
    Effect.gen(function* () {
      const truncated = validScore.subarray(0, Math.floor(validScore.byteLength / 2));
      const tracks = yield* extractNotationTracksFromBytes(truncated, "fixture-score.musicxml");
      expect(tracks).toBeNull();
    }),
  );

  it.effect("returns null for bytes that are not a score", () =>
    Effect.gen(function* () {
      const garbage = new TextEncoder().encode("not a score at all");
      const tracks = yield* extractNotationTracksFromBytes(garbage, "broken.gp5");
      expect(tracks).toBeNull();
    }),
  );

  it.effect("returns null for an empty notation file", () =>
    Effect.gen(function* () {
      const tracks = yield* extractNotationTracksFromBytes(new Uint8Array(0), "empty.gp");
      expect(tracks).toBeNull();
    }),
  );

  it.effect("returns null for a file whose type is not a notation type", () =>
    Effect.gen(function* () {
      const tracks = yield* extractNotationTracksFromBytes(validScore, "notes.pdf");
      expect(tracks).toBeNull();
    }),
  );
});
