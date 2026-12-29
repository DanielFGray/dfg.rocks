import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import * as FileSystem from "effect/FileSystem";
import { tmpdir } from "node:os";
import path from "node:path";
import { Storage, type StorageLocation } from "../services/storage.js";

const readBytes = (stream: ReadableStream<Uint8Array>) =>
  Effect.tryPromise(async () => new Uint8Array(await new Response(stream).arrayBuffer()));

const exerciseStorage = Effect.fnUntraced(function* (location: StorageLocation) {
  const bytes = new Uint8Array([1, 2, 3, 255]);

  expect(yield* Storage.use((storageService) => storageService.exists(location))).toBe(false);
  yield* Storage.use((storageService) => storageService.put(location, bytes));
  expect(yield* Storage.use((storageService) => storageService.exists(location))).toBe(true);
  expect(
    yield* Storage.use((storageService) => storageService.open(location)).pipe(
      Effect.flatMap(readBytes),
    ),
  ).toEqual(bytes);
  yield* Storage.use((storageService) => storageService.delete(location));
  expect(yield* Storage.use((storageService) => storageService.exists(location))).toBe(false);
});

describe("StorageService", () => {
  // provideMerge keeps FileSystem in the test's environment, so the test can make its
  // own scratch directory; makeTempDirectoryScoped removes it when the test ends.
  it.layer(Storage.layer.pipe(Layer.provideMerge(NodeFileSystem.layer)))((it) => {
    it.effect(
      "uses the platform filesystem and returns a web-readable Node stream",
      Effect.fnUntraced(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.makeTempDirectoryScoped({
          directory: tmpdir(),
          prefix: "dfg-storage-",
        });
        yield* exerciseStorage({
          storageBackend: "local",
          storageKey: path.join(root, "nested", "file.bin"),
        });
      }),
    );
  });
});
