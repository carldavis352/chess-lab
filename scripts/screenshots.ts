// Takes the pictures in docs/images (npm run docs:screenshots) from a demo with invented games.
// Needs a build, Stockfish, and Edge or Chrome (SCREENSHOT_BROWSER=chrome).
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { startDemo } from './demo.ts';

const out = resolve(fileURLToPath(import.meta.url), '../../docs/images');
mkdirSync(out, { recursive: true });

const demo = await startDemo();
const browser = await chromium.launch({ channel: process.env.SCREENSHOT_BROWSER ?? 'msedge' });
try {
  const page = await browser.newPage({ viewport: { width: 1360, height: 1010 }, colorScheme: 'light' });
  // Only Stockfish's own coach: which AI tools this computer has is nobody's business.
  await page.route('**/api/chess/assistants', async route => {
    const res = await route.fetch();
    const body = (await res.json()) as { assistants: { id: string }[] };
    await route.fulfill({ response: res, json: { assistants: body.assistants.filter(a => a.id === 'stockfish') } });
  });
  const shot = async (name: string) => {
    await page.waitForTimeout(400); // pieces slide into place
    await page.screenshot({ path: join(out, `${name}.png`) });
    console.log(`docs/images/${name}.png`);
  };

  await page.goto(demo.base);
  await page.getByText('Kit Harlow').waitFor();
  await page.setViewportSize({ width: 1360, height: 640 });
  await shot('library');
  await page.setViewportSize({ width: 1360, height: 1010 });

  await page.getByText('Kit Harlow').click();
  await page.getByText('Accuracy').first().waitFor();
  for (let i = 0; i < 16; i++) await page.keyboard.press('ArrowRight');
  await shot('review');

  await page.locator('.tabs button').last().click();
  await page.locator('.chip').first().click();
  await page.locator('app-coach-chat .meta').first().waitFor();
  await shot('coach');

  await page.goto(`${demo.base}/play`);
  await page.getByRole('button', { name: 'Start game' }).waitFor();
  await shot('play');

  await page.goto(`${demo.base}/puzzles`);
  await page.getByRole('button', { name: 'Endgames' }).click();
  await page.getByText('Lucena').first().click();
  await page.locator('cg-board').waitFor();
  await shot('endgames');
} finally {
  await browser.close();
  await demo.stop();
}
