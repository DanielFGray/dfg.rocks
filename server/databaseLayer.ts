import { Features } from "@danielfgray/stompbox/delivery";
import { Visitor } from "@danielfgray/stompbox/visitor";
import { ApiPool, OwnerPool } from "./pools.js";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Layer } from "effect";

/**
 * The database services: both stompbox pools and the visitor transaction
 * switch. Building `Visitor` runs stompbox's role contract checks once, so a
 * server whose roles do not meet the contract does not start. The app
 * migrates with graphile-migrate, so it delivers no stompbox features;
 * `Visitor` reads feature directories, so it needs the platform's file system
 * and path even with none.
 */
export const databaseLayer = Visitor.layer.pipe(
  // Merged, not provided: /healthz checks the API pool in the request context, so
  // the pools' services must stay in the layer's output, and owner queries on
  // ownerDb need OwnerPool from it.
  Layer.provideMerge(Layer.mergeAll(ApiPool.layer, OwnerPool.layer, Layer.succeed(Features, []))),
  Layer.provide(NodePath.layer.pipe(Layer.provideMerge(NodeFileSystem.layer))),
);
