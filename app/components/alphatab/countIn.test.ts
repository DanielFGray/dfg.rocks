// patches/@coderline%2Falphatab@1.9.0.patch makes alphaTab count in at the tempo and time signature where playback
// starts. Stock alphaTab counts in at an earlier bar's, so a student practising a passage hears the wrong count.
import { readFileSync } from "node:fs";
import path from "node:path";
import * as alphaTab from "@coderline/alphatab";
import { describe, expect, it } from "vitest";

// Bar 1 is 4/4 at 60 bpm, bars 2 and 3 are 3/4 at 120 bpm, and bar 4 is at 90 bpm.
const tex = String.raw`\tempo 60 . c4.4 c4.4 c4.4 c4.4 | \tempo 120 \ts 3 4 c4.4 c4.4 c4.4 | c4.4 c4.4 c4.4 | \tempo 90 c4.4 c4.4 c4.4`;

describe("count-in", () => {
  it("takes the tempo and time signature of the selected passage", () => {
    const beforeFirstNote = countIn((synth, bars) => {
      synth.playbackRange = { startTick: bars[1]!, endTick: bars[3]! };
    });

    expect(beforeFirstNote).toEqual([500, 500, 500]);
  });

  it("takes the tempo of the bar under the cursor", () => {
    const beforeFirstNote = countIn((synth, bars) => {
      synth.tickPosition = bars[3]!;
    });

    expect(beforeFirstNote).toEqual([667, 667, 667]);
  });
});

/**
 * Presses play with the count-in on, after `moveTo`, and returns the length in milliseconds of each metronome click
 * the synthesizer plays before the first note.
 */
function countIn(moveTo: (synth: alphaTab.synth.AlphaSynth, barStartTicks: number[]) => void) {
  const settings = new alphaTab.Settings();
  const score = alphaTab.importer.ScoreLoader.loadAlphaTex(tex, settings);
  const midi = new alphaTab.midi.MidiFile();
  new alphaTab.midi.MidiFileGenerator(
    score,
    settings,
    new alphaTab.midi.AlphaSynthMidiFileHandler(midi, true),
  ).generate();

  // A silent output that asks for samples and reports them played when the test says.
  let requestSamples = () => {};
  let samplesPlayed = (_count: number) => {};
  const unused = Object.assign(() => undefined, { on: () => undefined, off: () => undefined });
  const output = new Proxy(
    {
      sampleRate: 44_100,
      sampleRequest: { on: (handler: typeof requestSamples) => (requestSamples = handler) },
      samplesPlayed: { on: (handler: typeof samplesPlayed) => (samplesPlayed = handler) },
    },
    { get: (target, key) => (key in target ? target[key as keyof typeof target] : unused) },
  );

  const synth = new alphaTab.synth.AlphaSynth(output as never, 500);
  const dist = path.join(process.cwd(), "node_modules", "@coderline", "alphatab", "dist");
  synth.loadSoundFont(
    new Uint8Array(readFileSync(path.join(dist, "soundfont", "sonivox.sf2"))),
    false,
  );
  synth.loadMidiFile(midi);

  const clicks: number[] = [];
  let noteHeard = false;
  synth.midiEventsPlayedFilter = [
    alphaTab.midi.MidiEventType.AlphaTabMetronome,
    alphaTab.midi.MidiEventType.NoteOn,
  ];
  synth.midiEventsPlayed.on(({ events }) => {
    for (const event of events) {
      if (event instanceof alphaTab.midi.NoteOnEvent) noteHeard = true;
      else if (!noteHeard)
        clicks.push(
          Math.round(
            (event as alphaTab.midi.AlphaTabMetronomeEvent).metronomeDurationInMilliseconds,
          ),
        );
    }
  });

  moveTo(
    synth,
    score.masterBars.map((bar) => bar.start),
  );
  synth.countInVolume = 1;
  synth.play();
  // Four seconds of audio, longer than any count-in here.
  while (!noteHeard) {
    requestSamples();
    samplesPlayed(4096);
  }
  return clicks;
}
