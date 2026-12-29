// patches/@coderline%2Falphatab@1.9.0.patch makes alphaTab listen to pointer events: stock alphaTab listens to mouse
// events only, so a finger drag selects nothing. This serves the installed alphaTab from a stand-in origin, so it
// needs no page of the app.
import path from "node:path";
import { expect, test } from "@playwright/test";

const origin = "http://alphatab.test";
const dist = path.join(process.cwd(), "node_modules", "@coderline", "alphatab", "dist");
// Two bars: notes in the first, a rest in the second.
const score = path.join(process.cwd(), "e2e", "fixtures", "drum-graces.musicxml");

test.use({ hasTouch: true });

test("a finger drag across the score selects the bars it crosses", async ({ page }) => {
  await page.route(`${origin}/**`, (route) => {
    const file = new URL(route.request().url()).pathname;
    // touch-action as app/styles.css sets it on the player, so the drag does not pan the page.
    if (file === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!DOCTYPE html><div id="at" style="touch-action: none"></div>',
      });
    if (file === "/score.musicxml") return route.fulfill({ path: score });
    return route.fulfill({ path: path.join(dist, file.replace(/^\/dist\//, "")) });
  });
  await page.goto(`${origin}/`);

  const bars = await page.evaluate(renderScore);

  // Playwright's touchscreen can only tap, so the drag goes through the DevTools protocol.
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: Point[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: points });
  const [from, to] = bars;
  await touch("touchStart", from!);
  for (let step = 1; step <= 10; step++)
    await touch("touchMove", {
      x: from!.x + ((to!.x - from!.x) * step) / 10,
      y: from!.y + ((to!.y - from!.y) * step) / 10,
    });
  await touch("touchEnd");

  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { selectedBars(): number[] }).selectedBars()),
    )
    .toEqual([0, 1]);
});

interface Point {
  x: number;
  y: number;
}

/** Runs in the page: draws the score, and returns the middle of the first beat of each bar in viewport coordinates. */
async function renderScore(): Promise<Point[]> {
  const module = "/dist/alphaTab.mjs";
  const alphaTab = await import(module);
  const element = document.getElementById("at")!;
  const api = new alphaTab.AlphaTabApi(element, {
    core: { fontDirectory: "/dist/font/", scriptFile: "/dist/alphaTab.js" },
    player: { playerMode: alphaTab.PlayerMode.EnabledExternalMedia },
  });
  const drawn = new Promise((resolve) => api.postRenderFinished.on(resolve));
  api.load(new Uint8Array(await (await fetch("/score.musicxml")).arrayBuffer()));
  await drawn;

  const barOfTick = (tick: number) =>
    api.score.masterBars.filter((bar: { start: number }) => bar.start <= tick).length - 1;
  Object.assign(window, {
    selectedBars: () => {
      const range = api.playbackRange;
      return range ? [barOfTick(range.startTick), barOfTick(range.endTick - 1)] : [];
    },
  });

  const surface = element.querySelector(".at-surface")!.getBoundingClientRect();
  return api.score.tracks[0].staves[0].bars.map((bar: { voices: { beats: unknown[] }[] }) => {
    const { x, y, w, h } = api.boundsLookup.findBeat(bar.voices[0]!.beats[0]).visualBounds;
    return { x: surface.x + x + w / 2, y: surface.y + y + h / 2 };
  });
}
