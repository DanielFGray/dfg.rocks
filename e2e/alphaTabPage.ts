// What the browser tests of the alphaTab patch share: the installed alphaTab drawing a score in an element styled as the
// app styles its player, served from a stand-in origin, so they need no page of the app.
import path from "node:path";
import type { Page } from "@playwright/test";

const origin = "http://alphatab.test";
const dist = path.join(process.cwd(), "node_modules", "@coderline", "alphatab", "dist");
const score = path.join(process.cwd(), "e2e", "fixtures", "drum-graces.musicxml");
const styles = path.join(process.cwd(), "app", "styles.css");

/** Opens the page and draws the score. The handle holds the page's alphaTab module, its API and the soundfont's URL. */
export async function openAlphaTab(
  page: Page,
  playerMode: "EnabledExternalMedia" | "EnabledSynthesizer",
) {
  await page.route(`${origin}/**`, (route) => {
    const file = new URL(route.request().url()).pathname;
    if (file === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!DOCTYPE html><link rel="stylesheet" href="/styles.css"><div id="at" class="alphatab-player-surface"></div>',
      });
    if (file === "/styles.css") return route.fulfill({ path: styles });
    if (file === "/score.musicxml") return route.fulfill({ path: score });
    if (file.startsWith("/dist/"))
      return route.fulfill({ path: path.join(dist, file.slice("/dist/".length)) });
    // The imports in app/styles.css, which only its build resolves.
    return route.abort();
  });
  await page.goto(`${origin}/`);
  return page.evaluateHandle(drawScore, playerMode);
}

/** Runs in the page. */
async function drawScore(playerMode: string) {
  const module = "/dist/alphaTab.mjs";
  const alphaTab = await import(module);
  const soundFont = "/dist/soundfont/sonivox.sf2";
  const api = new alphaTab.AlphaTabApi(document.getElementById("at"), {
    core: { fontDirectory: "/dist/font/", scriptFile: "/dist/alphaTab.js" },
    player: { playerMode: alphaTab.PlayerMode[playerMode], soundFont },
  });
  const drawn = new Promise((resolve) => api.postRenderFinished.on(resolve));
  api.load(new Uint8Array(await (await fetch("/score.musicxml")).arrayBuffer()));
  await drawn;
  return { alphaTab, api, soundFont };
}
