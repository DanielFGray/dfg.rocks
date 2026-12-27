import path from "node:path";
import * as FileSystem from "effect/FileSystem";
import * as Multipart from "effect/http/Multipart";
import { sql } from "kysely";
import { Effect, Option, Context, Layer } from "effect";
import { visitorDb } from "@danielfgray/stompbox/visitor";
import type { ContentVisibility } from "../../shared/schemas.js";
import { extractNotationTracksFromBytes } from "./notationService.js";
import { Storage, type StorageLocation } from "./storage.js";
import { Conflict, NotFound } from "@danielfgray/stompbox/http";
import { Denied, PayloadTooLarge } from "../../shared/api/errors.js";
import type { DB } from "../../generated/db.js";

const visitor = visitorDb<DB>();

const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB
const ALLOWED_MIME_PATTERNS = ["application/pdf", /^image\//, /^audio\//, /^video\//] as const;
const NOTATION_EXTENSIONS = new Set([".gp", ".gp3", ".gp4", ".gp5", ".gpx", ".musicxml", ".mxl"]);

function isFileAllowed(mimeType: string, filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  if (NOTATION_EXTENSIONS.has(ext)) return true;
  return ALLOWED_MIME_PATTERNS.some((pattern) =>
    typeof pattern === "string" ? mimeType === pattern : pattern.test(mimeType),
  );
}

type MaterialRecord = {
  id: string;
  title: string;
  original_filename: string;
  mime_type: string;
  file_size: number;
  visibility: ContentVisibility;
  notation_tracks: unknown;
};

type StoredMaterialRecord = MaterialRecord & {
  storage_backend: string;
  storage_key: string;
};

function toStorageLocation(
  material: Pick<StoredMaterialRecord, "storage_backend" | "storage_key">,
): StorageLocation {
  return {
    storageBackend: material.storage_backend,
    storageKey: material.storage_key,
  };
}

export function toMaterialResponse(material: MaterialRecord): MaterialRecord {
  return {
    id: material.id,
    title: material.title,
    original_filename: material.original_filename,
    mime_type: material.mime_type,
    file_size: material.file_size,
    visibility: material.visibility,
    notation_tracks: material.notation_tracks,
  };
}

export type PreparedUpload = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  contentHash: string;
  notationTracks: unknown;
  location: StorageLocation;
};

export type LocatedDownload = {
  location: StorageLocation;
  filename: string;
  mimeType: string;
};

const findMaterialByContentHashEffect = Effect.fnUntraced(function* (contentHash: string) {
  return Option.getOrUndefined(
    yield* visitor.maybe(
      StoredMaterialColumns,
      (k) =>
        k
          .selectFrom("app_public.materials")
          .select((eb) => [
            "id",
            "title",
            "original_filename",
            "mime_type",
            eb.cast<number>("file_size", "integer").as("file_size"),
            "visibility",
            "notation_tracks",
            "storage_backend",
            "storage_key",
          ])
          .where("content_hash", "=", contentHash),
    ),
  );
});

/**
 * File upload / download service.
 *
 * Visitor query methods (`findByContentHash`, `insertUploadedMaterial`, `locate`,
 * `locateForDownload`) must run inside `withAuthContext`. Storage methods
 * (`ensureStoredBlob`, `putBytes`, `cleanupObject`, `openDownload`) perform object
 * storage I/O and must run outside the visitor transaction.
 */
export class Files extends Context.Service<Files>()("dfg-rocks/files", {
  make: Effect.gen(function* () {
    const storage = yield* Storage;
    const ensureStoredBlob = Effect.fn("Files.ensureStoredBlob")(function* (
      material: StoredMaterialRecord,
      bytes: Uint8Array,
    ) {
      const location = toStorageLocation(material);
      const exists = yield* storage.exists(location);
      if (!exists) {
        yield* storage.put(location, bytes);
      }
    });
    const fileSystem = yield* FileSystem.FileSystem;
    return {
      prepareUpload: Effect.fn("Files.prepareUpload")(function* (
        file: File | Multipart.PersistedFile,
      ): Effect.fn.Return<PreparedUpload, Denied | PayloadTooLarge> {
        let fileSize: number;
        let mimeType: string;
        let bytes: Uint8Array;
        if (Multipart.isPersistedFile(file)) {
          fileSize = Number(
            (yield* fileSystem
              .stat(file.path)
              .pipe(
                Effect.mapError(() => new Denied({ message: "Failed to inspect uploaded file" })),
              )).size,
          );
          mimeType = file.contentType;
          bytes = yield* fileSystem
            .readFile(file.path)
            .pipe(Effect.mapError(() => new Denied({ message: "Failed to read uploaded file" })));
        } else {
          fileSize = file.size;
          mimeType = file.type;
          bytes = new Uint8Array(
            yield* Effect.tryPromise({
              try: () => file.arrayBuffer(),
              catch: () => new Denied({ message: "Failed to read uploaded file" }),
            }),
          );
        }
        if (fileSize > MAX_FILE_SIZE) {
          return yield* new PayloadTooLarge({ message: "File too large. Maximum size is 50MB." });
        }
        if (!isFileAllowed(mimeType, file.name)) {
          return yield* new Denied({
            message: `File type "${mimeType}" is not allowed. Allowed: PDF, images, audio, video, notation files.`,
          });
        }
        const contentHash = Storage.hashBytes(bytes);
        const notationTracks = yield* extractNotationTracksFromBytes(bytes, file.name);
        const location = storage.materialLocation(contentHash);
        return {
          filename: file.name,
          mimeType,
          bytes,
          contentHash,
          notationTracks,
          location,
        };
      }),

      findByContentHash: Effect.fn("Files.findByContentHash")(function* (contentHash: string) {
        return yield* findMaterialByContentHashEffect(contentHash);
      }),

      ensureStoredBlob,

      putBytes: Effect.fn("Files.putBytes")(function* (
        location: StorageLocation,
        bytes: Uint8Array,
      ) {
        yield* storage.put(location, bytes);
      }),

      cleanupObject: Effect.fn("Files.cleanupObject")(function* (location: StorageLocation) {
        yield* storage
          .delete(location)
          .pipe(Effect.catchCause((cause) => Effect.logWarning("Failed to delete orphaned upload", cause)));
      }),

      insertUploadedMaterial: Effect.fn("Files.insertUploadedMaterial")(function* (input: {
        title: string;
        filename: string;
        location: StorageLocation;
        contentHash: string;
        mimeType: string;
        bytes: Uint8Array;
        visibility: ContentVisibility;
        notationTracks: unknown;
        uploadedBy: string;
      }) {
        // A concurrent upload of the same bytes may commit first. `on conflict do nothing` answers
        // that as no row instead of an error, so this transaction stays usable for the lookup below.
        const inserted = yield* visitor.maybe(
          MaterialResponseColumns,
          (k) =>
            k
              .insertInto("app_public.materials")
              .values({
                title: input.title,
                original_filename: input.filename,
                storage_backend: input.location.storageBackend,
                storage_key: input.location.storageKey,
                content_hash: input.contentHash,
                mime_type: input.mimeType,
                file_size: input.bytes.byteLength,
                visibility: input.visibility,
                notation_tracks:
                  input.notationTracks === null
                    ? null
                    : sql`${JSON.stringify(input.notationTracks)}::jsonb`,
                uploaded_by: input.uploadedBy,
              })
              // The index is partial (`where content_hash is not null`), so the conflict target names that predicate too.
              .onConflict((oc) =>
                oc.column("content_hash").where("content_hash", "is not", null).doNothing(),
              )
              .returning((eb) => [
                "id",
                "title",
                "original_filename",
                "mime_type",
                eb.cast<number>("file_size", "integer").as("file_size"),
                "visibility",
                "notation_tracks",
              ]),
        );
        if (Option.isSome(inserted)) {
          return { _tag: "Created" as const, material: inserted.value };
        }
        const concurrent = yield* findMaterialByContentHashEffect(input.contentHash);
        if (!concurrent) {
          return yield* new Conflict({
            message: "An identical file was uploaded at the same moment. Try again.",
            reason: "already_exists",
          });
        }
        return { _tag: "Existing" as const, material: concurrent };
      }),

      // RLS on app_public.materials is the access check: a material the reader cannot read
      // is absent from this query and answers 404, the same as a material that does not exist.
      /**
       * Where a material's file is stored, for a visitor who may read the material: RLS
       * refuses the others with 404. Run it as the visitor, and read the file after the
       * transaction, because reading S3 is an HTTP call.
       */
      locate: Effect.fn("Files.locate")(function* (materialId: string) {
        const material = yield* visitor.maybe(
          S.Struct({ storage_backend: S.String, storage_key: S.String }),
          (k) =>
            k
              .selectFrom("app_public.materials")
              .select(["storage_backend", "storage_key"])
              .where("id", "=", materialId),
        );
        return toStorageLocation(
          yield* Effect.fromOption(
            material,
            () => new NotFound({ message: "Material not found" }),
          ),
        );
      }),

      /**
       * Metadata and storage location for downloading a material, for a visitor who may
       * read it. Run as the visitor, then call `openDownload` outside the transaction.
       */
      locateForDownload: Effect.fn("Files.locateForDownload")(function* (materialId: string) {
        const material = yield* visitor.maybe(
          DownloadMaterialColumns,
          (k) =>
            k
              .selectFrom("app_public.materials")
              .select([
                "id",
                "title",
                "original_filename",
                "storage_backend",
                "storage_key",
                "mime_type",
              ])
              .where("id", "=", materialId),
        );
        const found = yield* Effect.fromOption(
          material,
          () => new NotFound({ message: "Material not found" }),
        );
        return {
          location: toStorageLocation(found),
          filename: found.original_filename,
          mimeType: found.mime_type,
        } satisfies LocatedDownload;
      }),

      openDownload: Effect.fn("Files.openDownload")(function* (found: LocatedDownload) {
        const exists = yield* storage.exists(found.location);
        if (!exists) {
          return yield* Effect.die(new Error("Material blob missing from storage"));
        }
        const stream = yield* storage.open(found.location);
        return {
          stream,
          filename: found.filename,
          mimeType: found.mimeType,
        };
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Storage.layer));
}

import * as S from "effect/Schema";

const StoredMaterialColumns = S.Struct({
  id: S.String,
  title: S.String,
  original_filename: S.String,
  mime_type: S.String,
  file_size: S.Finite,
  visibility: S.Literals(["public", "global", "course"]),
  notation_tracks: S.NullOr(S.Unknown),
  storage_backend: S.String,
  storage_key: S.String,
});

const MaterialResponseColumns = S.Struct({
  id: S.String,
  title: S.String,
  original_filename: S.String,
  mime_type: S.String,
  file_size: S.Finite,
  visibility: S.Literals(["public", "global", "course"]),
  notation_tracks: S.NullOr(S.Unknown),
});

const DownloadMaterialColumns = S.Struct({
  id: S.String,
  title: S.String,
  original_filename: S.String,
  storage_backend: S.String,
  storage_key: S.String,
  mime_type: S.String,
});