import { importer } from "@coderline/alphatab";
import { Effect, Schema as S } from "effect";
import type { MaterialNotationTrack } from "../../shared/schemas.js";
import { toMaterialNotationTrack } from "../../shared/notationTracks.js";
import { Denied } from "../../shared/api/errors.js";

const NOTATION_EXTENSIONS = new Set([".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".musicxml", ".mxl"]);

function isNotationFilename(filename: string): boolean {
  const normalized = filename.toLowerCase();
  return [...NOTATION_EXTENSIONS].some((extension) => normalized.endsWith(extension));
}

function parseTrackIndex(value: number | string | null | undefined): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function isMaterialNotationTrack(value: unknown): value is MaterialNotationTrack {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.index === "number" &&
    typeof candidate.name === "string" &&
    typeof candidate.short_name === "string" &&
    typeof candidate.is_percussion === "boolean"
  );
}

function normalizeNotationTracks(value: unknown): MaterialNotationTrack[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const tracks = value.filter(isMaterialNotationTrack);
  return tracks.length > 0 ? tracks : null;
}

/**
 * Returns the score's tracks, or null when the file is not a notation type or the importer cannot
 * read it. A malformed or truncated file stores as a material without notation tracks, so an upload
 * never fails on its contents.
 */
export const extractNotationTracksFromBytes = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  filename: string,
) {
  if (!isNotationFilename(filename)) {
    return null;
  }
  const score = yield* parseScore(bytes).pipe(
    Effect.catchTag("NotationParseError", () => Effect.succeed(null)),
  );
  if (!score) {
    return null;
  }
  const tracks = Array.isArray(score.tracks) ? score.tracks.map(toMaterialNotationTrack) : [];
  return tracks.length > 0 ? (tracks as MaterialNotationTrack[]) : null;
});

class NotationParseError extends S.TaggedError<
  NotationParseError,
  { readonly brand: unique symbol }
>()("NotationParseError", {
  message: S.String,
  cause: S.Defect(),
}) {}

// The importer signals every unreadable input by throwing, so the throw becomes the typed failure here
// and nothing else in the pipeline sees a defect.
const parseScore = (bytes: Uint8Array) =>
  Effect.try({
    try: () => importer.ScoreLoader.loadScoreFromBytes(bytes),
    catch: (cause) =>
      new NotationParseError({ message: "Could not read the notation file", cause }),
  });

export const resolveAssignedTrackIndex = Effect.fnUntraced(function* (
  notationTracks: unknown,
  assignedTrackIndex: number | string | null | undefined,
) {
  const tracks = normalizeNotationTracks(notationTracks);
  const normalizedAssignedTrackIndex = parseTrackIndex(assignedTrackIndex);
  if (!tracks) {
    if (normalizedAssignedTrackIndex !== null) {
      return yield* new Denied({ message: "This material does not have notation tracks" });
    }
    return null;
  }
  if (tracks.length === 1) {
    const onlyTrackIndex = tracks[0]!.index;
    if (normalizedAssignedTrackIndex !== null && normalizedAssignedTrackIndex !== onlyTrackIndex) {
      return yield* new Denied({ message: "Invalid assigned track" });
    }
    return onlyTrackIndex;
  }
  if (normalizedAssignedTrackIndex === null) {
    return yield* new Denied({ message: "Choose a track for multi-track notation material" });
  }
  const assignedTrack = tracks.find((track) => track.index === normalizedAssignedTrackIndex);
  if (!assignedTrack) {
    return yield* new Denied({ message: "Invalid assigned track" });
  }
  return assignedTrack.index;
});
