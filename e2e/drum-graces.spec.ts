// Drum grace leads (patches/@coderline%2Falphatab@1.9.0.patch) are made on the page and played by alphaTab's synth
// worker, so they must survive the hand-off between the two. app/components/alphatab/drumPlayback.test.ts checks the
// lead at each playback speed in Node, which cannot run the worker; this renders the score through the real worker.
// It serves the installed alphaTab from a stand-in origin, so it needs no page of the app.
import path from "node:path";
import { expect, test } from "@playwright/test";

const origin = "http://alphatab.test";
const dist = path.join(process.cwd(), "node_modules", "@coderline", "alphatab", "dist");
const score = path.join(process.cwd(), "e2e", "fixtures", "drum-graces.musicxml");

test("a flam's grace sounds 25 ms before its stroke when the synth worker plays it", async ({ page }) => {
  await page.route(`${origin}/**`, (route) => {
    const file = new URL(route.request().url()).pathname;
    if (file === "/") return route.fulfill({ contentType: "text/html", body: '<!DOCTYPE html><div id="at"></div>' });
    if (file === "/score.musicxml") return route.fulfill({ path: score });
    return route.fulfill({ path: path.join(dist, file.replace(/^\/dist\//, "")) });
  });
  await page.goto(`${origin}/`);

  const firstSoundMs = await page.evaluate(renderFirstSoundMs);

  // The score opens with a quarter rest at 96 bpm (625 ms), then a flam. A grace that lost its lead on the way to the
  // worker sounds with its stroke at 625 ms; stock alphaTab plays it a 32nd early, near 547 ms. The synthesizer
  // advances in buffers of 64 frames, about 1.5 ms.
  expect(firstSoundMs).toBeGreaterThan(597);
  expect(firstSoundMs).toBeLessThan(603);
});

/** Runs in the page: renders the score to audio through alphaTab's synth worker and finds where the sound starts. */
async function renderFirstSoundMs(): Promise<number> {
  const module = "/dist/alphaTab.mjs";
  const alphaTab = await import(module);
  const api = new alphaTab.AlphaTabApi(document.getElementById("at"), {
    core: { fontDirectory: "/dist/font/", scriptFile: "/dist/alphaTab.js" },
    player: { playerMode: alphaTab.PlayerMode.EnabledSynthesizer, soundFont: "/dist/soundfont/sonivox.sf2" },
  });
  const loaded = new Promise((resolve) => api.scoreLoaded.on(resolve));
  api.load(new Uint8Array(await (await fetch("/score.musicxml")).arrayBuffer()));
  await loaded;

  const sampleRate = 44_100;
  const options = new alphaTab.synth.AudioExportOptions();
  options.sampleRate = sampleRate;
  options.soundFonts = [new Uint8Array(await (await fetch("/dist/soundfont/sonivox.sf2")).arrayBuffer())];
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
