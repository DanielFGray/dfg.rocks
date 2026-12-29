// The page the browser tests of the alphaTab patch share: the installed alphaTab and a score of two bars (notes in the
// first, a rest in the second), served from a stand-in origin, so they need no page of the app.
import path from "node:path";
import type { Page } from "@playwright/test";

const origin = "http://alphatab.test";
const dist = path.join(process.cwd(), "node_modules", "@coderline", "alphatab", "dist");
const score = path.join(process.cwd(), "e2e", "fixtures", "drum-graces.musicxml");

/** Opens a page holding `body`, where alphaTab is under `/dist/` and the score at `/score.musicxml`. */
export async function openAlphaTabPage(page: Page, body: string) {
  await page.route(`${origin}/**`, (route) => {
    const file = new URL(route.request().url()).pathname;
    if (file === "/")
      return route.fulfill({ contentType: "text/html", body: `<!DOCTYPE html>${body}` });
    if (file === "/score.musicxml") return route.fulfill({ path: score });
    return route.fulfill({ path: path.join(dist, file.replace(/^\/dist\//, "")) });
  });
  await page.goto(`${origin}/`);
}
