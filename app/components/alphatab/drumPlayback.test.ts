// Drum grace timing that patches/@coderline%2Falphatab@1.9.0.patch adds to alphaTab. If an alphaTab upgrade drops
// the patch, these fail instead of the player quietly going back to flams that widen with the tempo and speed.
// e2e/drum-graces.spec.ts checks that the lead reaches the synth worker, which these do not run.
import { readFileSync } from "node:fs";
import path from "node:path";
import * as alphaTab from "@coderline/alphatab";
import { describe, expect, it } from "vitest";

describe("drum grace notes", () => {
  it.each([0.5, 1, 2])("sound 25 ms of real time before the next stroke at speed %d", (speed) => {
    const played = play(speed);
    const graces = played.flatMap((note, i) => (note.leadMs > 0 ? [played[i + 1]!.ms - note.ms] : []));

    // One flam grace and two drag graces.
    expect(graces).toHaveLength(3);
    // The sequencer advances in audio buffers of 64 frames, about 1.5 ms at 44.1 kHz.
    for (const gap of graces) expect(gap).toBeGreaterThanOrEqual(24);
    for (const gap of graces) expect(gap).toBeLessThanOrEqual(27);
  });
});

function generateMidi() {
  const settings = new alphaTab.Settings();
  // A quarter rest, a flam and a drag, at 96 bpm on a one-line snare staff.
  const solo = readFileSync(path.join(process.cwd(), "e2e", "fixtures", "drum-graces.musicxml"));
  const score = alphaTab.importer.ScoreLoader.loadScoreFromBytes(new Uint8Array(solo), settings);
  const midi = new alphaTab.midi.MidiFile();
  new alphaTab.midi.MidiFileGenerator(score, settings, new alphaTab.midi.AlphaSynthMidiFileHandler(midi, true)).generate();
  return midi;
}

interface Played {
  ms: number;
  leadMs: number;
}

/**
 * Runs the MIDI through alphaTab's sequencer, buffer by buffer as the synthesizer pulls it, and records the real
 * time at which each note starts. alphaTab exports no sequencer, so this takes its class from a synthesizer's.
 */
function play(speed: number): Played[] {
  const midi = generateMidi();
  // A silent output: every member is a no-op method that is also an event to subscribe to.
  const member = Object.assign(() => undefined, { on: () => undefined, off: () => undefined });
  const output = new Proxy({}, { get: () => member });
  const host = new alphaTab.synth.AlphaSynth(output as never, 500) as unknown as { sequencer: object };
  const Sequencer = host.sequencer.constructor as new (synthesizer: object) => {
    playbackSpeed: number;
    readonly isFinished: boolean;
    loadMidi(midi: alphaTab.midi.MidiFile): void;
    fillMidiEventQueue(): boolean;
  };

  const sampleRate = 44_100;
  const bufferMs = (64 / sampleRate) * 1000;
  const played: Played[] = [];
  let ms = 0;
  const sequencer = new Sequencer({
    outSampleRate: sampleRate,
    metronomeVolume: 0,
    dispatchEvent: (synthEvent: { event: alphaTab.midi.MidiEvent }) => {
      const event = synthEvent.event;
      if (event instanceof alphaTab.midi.NoteOnEvent)
        played.push({ ms, leadMs: (event as { leadMs?: number }).leadMs ?? 0 });
    },
    synthesizeSilent: () => undefined,
    noteOffAll: () => undefined,
    resetSoft: () => undefined,
    setupMetronomeChannel: () => undefined,
  });
  sequencer.loadMidi(midi);
  sequencer.playbackSpeed = speed;
  while (!sequencer.isFinished) {
    ms += bufferMs;
    sequencer.fillMidiEventQueue();
  }
  return played;
}
