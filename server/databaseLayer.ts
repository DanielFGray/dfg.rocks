import { Features } from "@danielfgray/stompbox/delivery";
import { ApiPool, OwnerPool, Visitor } from "@danielfgray/stompbox/visitor";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Layer } from "effect";
import { OwnerDatabase } from "./databases.js";

/**
 * The database services: both stompbox pools, the visitor transaction switch,
 * and the owner query handle. Building `Visitor` runs stompbox's role contract
 * checks once, so a server whose roles do not meet the contract does not
 * start. The app migrates with graphile-migrate, so it delivers no stompbox
 * features; `Visitor` reads feature directories, so it needs the platform's
 * file system and path even with none.
 */
export const databaseLayer = Layer.mergeAll(OwnerDatabase.layer, Visitor.layer).pipe(
  // Merged, not provided: /healthz checks the API pool in the request context, so
  // the pools' services must stay in the layer's output.
  Layer.provideMerge(Layer.mergeAll(ApiPool.layer, OwnerPool.layer, Layer.succeed(Features, []))),
  Layer.provide(NodePath.layer.pipe(Layer.provideMerge(NodeFileSystem.layer))),
);
