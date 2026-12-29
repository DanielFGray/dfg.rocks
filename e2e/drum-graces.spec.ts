// Drum grace leads (patches/@coderline%2Falphatab@1.9.0.patch) are made on the page and played by alphaTab's synth
// worker, so they must survive the hand-off between the two. app/components/alphatab/drumPlayback.test.ts checks the
// lead at each playback speed in Node, which cannot run the worker; this renders the score through the real worker.
import { expect, test } from "@playwright/test";
import { openAlphaTab } from "./alphaTabPage";

test("a flam's grace sounds 25 ms before its stroke when the synth worker plays it", async ({ page }) => {
  const player = await openAlphaTab(page, "EnabledSynthesizer");

  const firstSoundMs = await player.evaluate(renderFirstSoundMs);

  // The score opens with a quarter rest at 96 bpm (625 ms), then a flam. A grace that lost its lead on the way to the
  // worker sounds with its stroke at 625 ms; stock alphaTab plays it a 32nd early, near 547 ms. The synthesizer
  // advances in buffers of 64 frames, about 1.5 ms.
  expect(firstSoundMs).toBeGreaterThan(597);
  expect(firstSoundMs).toBeLessThan(603);
});

/** Runs in the page: renders the score to audio through alphaTab's synth worker and finds where the sound starts. */
async function renderFirstSoundMs({ alphaTab, api, soundFont }: { alphaTab: any; api: any; soundFont: string }) {
  const sampleRate = 44_100;
  const options = new alphaTab.synth.AudioExportOptions();
  options.sampleRate = sampleRate;
  options.soundFonts = [new Uint8Array(await (await fetch(soundFont)).arrayBuffer())];
  options.masterVolume = 1;
  options.metronomeVolume = 0;
  const exporter = await api.exportAudio(options);

  // Samples are stereo, interleaved; the first one above the noise floor is the start of the first stroke.
  let frames = 0;
  for (let chunk = await exporter.render(500); chunk; chunk = await exporter.render(500)) {
    const index = (chunk.samples as Float32Array).findIndex((sample) => Math.abs(sample) >= 1e-3);
    if (index >= 0) return ((frames + Math.floor(index / 2)) / sampleRate) * 1000;
    frames += chunk.samples.length / 2;
  }
  throw new Error("The score made no sound.");
}
