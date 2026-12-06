import { ApiPool, OwnerPool } from "@danielfgray/stompbox/visitor";

// The stompbox pools build a PgClient with the default type registry, so the
// app's int8->number and time->HH:MM:SS codecs are registered globally before
// any pool opens. Every module that imports a pool imports them from here.
import "./pgTypes.js";

export { ApiPool, OwnerPool };
