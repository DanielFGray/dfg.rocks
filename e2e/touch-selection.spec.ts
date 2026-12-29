// patches/@coderline%2Falphatab@1.9.0.patch makes alphaTab listen to pointer events: stock alphaTab listens to mouse
// events only, so a finger drag selects nothing.
import { expect, test } from "@playwright/test";
import { openAlphaTab } from "./alphaTabPage";

test.use({ hasTouch: true });

test("a finger drag across the score selects the bars it crosses", async ({ page }) => {
  const player = await openAlphaTab(page, "EnabledExternalMedia");

  const bars = await player.evaluate(barMiddles);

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

/** Runs in the page: returns the middle of the first beat of each bar in viewport coordinates. */
function barMiddles({ api }: { api: any }): Point[] {
  const barOfTick = (tick: number) =>
    api.score.masterBars.filter((bar: { start: number }) => bar.start <= tick).length - 1;
  Object.assign(window, {
    selectedBars: () => {
      const range = api.playbackRange;
      return range ? [barOfTick(range.startTick), barOfTick(range.endTick - 1)] : [];
    },
  });

  const surface = document.querySelector("#at .at-surface")!.getBoundingClientRect();
  return api.score.tracks[0].staves[0].bars.map((bar: { voices: { beats: unknown[] }[] }) => {
    const { x, y, w, h } = api.boundsLookup.findBeat(bar.voices[0]!.beats[0]).visualBounds;
    return { x: surface.x + x + w / 2, y: surface.y + y + h / 2 };
  });
}
