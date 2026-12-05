import { PgTypes } from "@effect/sql-pg";
import { Result } from "effect";

/**
 * Result codecs for the shapes the response schemas expect. The driver decodes
 * `int8` as a bigint and `time` as a bigint of microseconds by default; counts
 * and ids fit in a number, and times are compared and shown as `HH:MM:SS`.
 * The driver decodes `date` as its `YYYY-MM-DD` text, so a calendar day never
 * moves with the server's time zone; `dateParser` in `.kysely-codegenrc.json`
 * types those columns as `string` to match.
 *
 * The stompbox pools build a `PgClient` with the default registry, so the
 * codecs are registered globally before any pool opens. Parameters are
 * unaffected: untyped parameters are sent as text.
 */
const int8Bytes = (value: bigint) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigInt64(0, value);
  return bytes;
};
const readInt8 = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigInt64(0);

PgTypes.register<number>(PgTypes.OID.int8, {
  encode: (value) => Result.succeed(int8Bytes(BigInt(value))),
  decode: (bytes) => Result.succeed(Number(readInt8(bytes))),
});

const MICROS_PER_SECOND = 1_000_000n;

PgTypes.register<string>(PgTypes.OID.time, {
  encode: (value) => {
    const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/.exec(value);
    if (!match) return Result.fail(new PgTypes.CodecError({ message: `Invalid time: ${value}` }));
    const [, hours, minutes, seconds = "0", fraction = ""] = match;
    const micros =
      (BigInt(hours!) * 3600n + BigInt(minutes!) * 60n + BigInt(seconds)) * MICROS_PER_SECOND +
      BigInt(fraction.padEnd(6, "0") || "0");
    return Result.succeed(int8Bytes(micros));
  },
  decode: (bytes) => {
    const micros = readInt8(bytes);
    const totalSeconds = Number(micros / MICROS_PER_SECOND);
    const fraction = micros % MICROS_PER_SECOND;
    const pad = (n: number) => String(n).padStart(2, "0");
    const clock = `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor(totalSeconds / 60) % 60)}:${pad(totalSeconds % 60)}`;
    // Matches PostgreSQL's text output, which drops trailing zeros from the fraction.
    return Result.succeed(
      fraction === 0n ? clock : `${clock}.${String(fraction).padStart(6, "0").replace(/0+$/, "")}`,
    );
  },
});
