/** The studio itself: staff, settings, tax, and the courses with their files. */
import { Effect } from "effect";
import PDFDocument from "pdfkit";
import { extractNotationTracksFromBytes } from "../server/services/notationService.js";
import { Storage } from "../server/services/storage.js";
import { row, uuid, type StudioCalendar } from "./kit.js";

/** One part of a score: a bar of quarter notes, on the percussion channel for drums. */
const part = (id: string, name: string, percussion: boolean, bars: number) => {
  const note = percussion
    ? "<note><unpitched><display-step>C</display-step><display-octave>5</display-octave></unpitched><duration>1</duration><type>quarter</type></note>"
    : "<note><pitch><step>E</step><octave>4</octave></pitch><duration>1</duration><type>quarter</type></note>";
  const attributes = `<attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time><clef><sign>${percussion ? "percussion" : "G"}</sign></clef></attributes>`;
  return {
    header: `<score-part id="${id}"><part-name>${name}</part-name>${percussion ? `<score-instrument id="${id}-I"><instrument-name>${name}</instrument-name></score-instrument><midi-instrument id="${id}-I"><midi-channel>10</midi-channel><midi-unpitched>39</midi-unpitched></midi-instrument>` : ""}</score-part>`,
    body: `<part id="${id}">${Array.from({ length: bars }, (_, bar) => `<measure number="${bar + 1}">${bar === 0 ? attributes : ""}${note.repeat(4)}</measure>`).join("")}</part>`,
  };
};

const musicXml = (title: string, names: ReadonlyArray<string>, bars: number) => {
  const parts = names.map((name, index) => part(`P${index + 1}`, name, name === "Drum Kit", bars));
  return new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8"?><score-partwise version="4.0"><work><work-title>${title}</work-title></work><part-list>${parts.map((p) => p.header).join("")}</part-list>${parts.map((p) => p.body).join("")}</score-partwise>`,
  );
};

const pdf = (title: string) =>
  Effect.callback<Uint8Array>((resume) => {
    // A fixed date keeps the bytes, and so the content hash, the same on every run.
    const doc = new PDFDocument({ info: { CreationDate: new Date(0) } });
    const chunks: Array<Uint8Array> = [];
    doc.on("data", (chunk: Uint8Array) => chunks.push(chunk));
    doc.on("end", () => resume(Effect.succeed(Buffer.concat(chunks))));
    doc.fontSize(18).text(title);
    doc.fontSize(11).moveDown().text("Practise slowly. Count out loud. Then play it again.");
    doc.end();
  });

/** Stores one file as an upload stores it, and returns its row. */
const material = Effect.fn("Seeds.material")(function* (input: {
  title: string;
  filename: string;
  bytes: Uint8Array;
  visibility: "public" | "global" | "course";
  uploadedBy: string;
}) {
  const storage = yield* Storage;
  const hash = Storage.hashBytes(input.bytes);
  const location = storage.materialLocation(hash);
  yield* storage.put(location, input.bytes);
  const tracks = yield* extractNotationTracksFromBytes(input.bytes, input.filename);
  const id = yield* uuid;
  return {
    id,
    tracks: tracks?.length ?? 0,
    row: row("app_public.materials", {
      id,
      title: input.title,
      original_filename: input.filename,
      storage_backend: location.storageBackend,
      storage_key: location.storageKey,
      content_hash: hash,
      mime_type: input.filename.endsWith(".pdf")
        ? "application/pdf"
        : "application/vnd.recordare.musicxml+xml",
      file_size: input.bytes.byteLength,
      visibility: input.visibility,
      notation_tracks: tracks === null ? null : JSON.stringify(tracks),
      uploaded_by: input.uploadedBy,
    }),
  };
});

const text = (value: string) => ({ type: "text", text: value });
const paragraph = (...content: Array<object>) => ({ type: "paragraph", content });

/** A module page using what the editor offers: headings, marks, a list and two kinds of score. */
const page = (heading: string, materialId: string) =>
  JSON.stringify({
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [text(heading)] },
      paragraph(text("Start slowly. "), {
        ...text("Count out loud"),
        marks: [{ type: "bold" }],
      }),
      {
        type: "bulletList",
        content: ["Warm up", "Play it through", "Record a take"].map((item) => ({
          type: "listItem",
          content: [paragraph(text(item))],
        })),
      },
      { type: "alphaTex", attrs: { tex: "\\tempo 90 . 3.3.4 5.3.4 7.3.4 5.3.4" } },
      { type: "materialEmbed", attrs: { materialId } },
    ],
  });

const catalogue = [
  { title: "Drum Foundations", instrument: "drums", visibility: "public", parts: ["Drum Kit"] },
  { title: "Guitar Basics", instrument: "guitar", visibility: "global", parts: ["Guitar", "Bass"] },
  { title: "Piano Year One", instrument: "piano", visibility: "course", parts: ["Piano"] },
] as const;

export const studio = Effect.fn("Seeds.studio")(function* (
  scale: number,
  calendar: StudioCalendar,
) {
  const adminId = yield* uuid;
  const teacherId = yield* uuid;
  const taxRateId = yield* uuid;

  const courses = yield* Effect.forEach(
    Array.from({ length: scale }, (_, unit) =>
      catalogue.map((course) => ({
        ...course,
        title: unit === 0 ? course.title : `${course.title} ${unit + 1}`,
      })),
    ).flat(),
    (course) =>
      Effect.gen(function* () {
        const id = yield* uuid;
        const score = yield* material({
          title: `${course.title}: groove chart`,
          filename: "groove-chart.musicxml",
          bytes: musicXml(`${course.title}: groove chart`, course.parts, 16),
          visibility: course.visibility,
          uploadedBy: teacherId,
        });
        const sheet = yield* material({
          title: `${course.title}: practice sheet`,
          filename: "practice-sheet.pdf",
          bytes: yield* pdf(`${course.title}: practice sheet`),
          visibility: "course",
          uploadedBy: teacherId,
        });
        const modules = yield* Effect.forEach(
          ["Getting started", "Keeping time", "Your first song"],
          (title, index) =>
            Effect.map(uuid, (moduleId) => [
              row("app_public.modules", {
                id: moduleId,
                course_id: id,
                title,
                sort_order: index + 1,
                content: index === 2 ? null : page(title, score.id),
              }),
              row("app_public.module_materials", {
                module_id: moduleId,
                material_id: index === 0 ? sheet.id : score.id,
                sort_order: 1,
              }),
            ]),
        );
        return {
          id,
          materials: [score, sheet],
          rows: [
            row("app_public.courses", {
              id,
              title: course.title,
              instrument: course.instrument,
              description: `A step-by-step ${course.instrument} course.`,
              visibility: course.visibility,
            }),
            score.row,
            sheet.row,
            ...modules.flat(),
          ],
        };
      }),
  );

  const staff = [
    { id: adminId, username: "admin", name: "Alex Admin", role: "admin" as const },
    { id: teacherId, username: "teacher", name: "Terry Teacher", role: "teacher" as const },
  ];

  const rows = [
    ...[
      [
        "default_rates",
        [
          { location_type: "studio", rate_cents: 6000, lesson_duration_minutes: 60 },
          { location_type: "online", rate_cents: 3000, lesson_duration_minutes: 30 },
          {
            location_type: "in_person_teacher_travels",
            rate_cents: 7000,
            lesson_duration_minutes: 60,
          },
        ],
      ],
      [
        "mileage_settings",
        {
          home_base_address: "100 Example Studio Way",
          free_radius_miles: 10,
          rate_per_mile_cents: 70,
        },
      ],
      ["payment_handles", { venmo: "@example-studio", zelle: "pay@example.com", paypal: "" }],
    ].map(([key, value]) =>
      row("app_private.admin_settings", { key: String(key), value: JSON.stringify(value) }),
    ),
    ...staff.flatMap((person) => [
      row("app_public.users", { ...person, onboarded_at: calendar.at(-400, 12) }),
      row("app_public.user_emails", {
        user_id: person.id,
        email: `${person.username}@example.com`,
        is_verified: true,
        is_primary: true,
      }),
    ]),
    row("app_public.tax_rates", {
      id: taxRateId,
      label: "Sales tax",
      jurisdiction: "Example County",
      rate_percent: "8.25",
      applies_to: "fees",
      effective_from: calendar.date(-400),
      created_by: adminId,
    }),
    // A course nobody has written yet.
    row("app_public.courses", {
      title: "Coming soon: an untitled-so-far course with a title long enough to wrap twice",
      instrument: "",
      description: "",
      visibility: "course",
    }),
    ...courses.flatMap((course) => course.rows),
  ];

  return { adminId, teacherId, taxRateId, courses, rows, passwordUserIds: [adminId, teacherId] };
});

export type Studio = Effect.Success<ReturnType<typeof studio>>;
