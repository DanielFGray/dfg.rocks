// What the Node tests of the alphaTab patch share. No app code imports this.
import * as alphaTab from "@coderline/alphatab";

export function generateMidi(score: alphaTab.model.Score, settings: alphaTab.Settings) {
  const midi = new alphaTab.midi.MidiFile();
  new alphaTab.midi.MidiFileGenerator(
    score,
    settings,
    new alphaTab.midi.AlphaSynthMidiFileHandler(midi, true),
  ).generate();
  return midi;
}

/** An AlphaSynth output that plays nothing: every member not in `members` is a no-op method and an event. */
export function silentOutput(members: Record<string, unknown> = {}): never {
  const unused = Object.assign(() => undefined, { on: () => undefined, off: () => undefined });
  return new Proxy(members, {
    get: (target, key: string) => (key in target ? target[key] : unused),
  }) as never;
}
