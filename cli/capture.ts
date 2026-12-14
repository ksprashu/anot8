import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser, BrowserContext } from 'playwright-core';
import { z } from 'zod';
import { SPEC_VERSION, compileSpec, parseSpec } from '../src/spec';

const captureSchema = z.object({
  url: z.url({ protocol: /^(https?|data)$/ }),
  output: z.string().min(1),
  viewport: z.object({ width: z.number().int().min(1).max(4096), height: z.number().int().min(1).max(4096) }).optional(),
  dpr: z.number().min(1).max(4).optional(),
  fullPage: z.boolean().optional(),
  annotations: z.array(z.object({ selector: z.string().min(1), note: z.string().optional() })).optional(),
});
type CaptureInput = z.input<typeof captureSchema>;

const timeout = 15_000;

function pixelBounds(
  box: { x: number; y: number; width: number; height: number },
  scale: number,
  width: number,
  height: number
) {
  const x = Math.max(0, Math.round(box.x * scale));
  const y = Math.max(0, Math.round(box.y * scale));
  const right = Math.min(width, Math.round((box.x + box.width) * scale));
  const bottom = Math.min(height, Math.round((box.y + box.height) * scale));
  return { x, y, width: right - x, height: bottom - y };
}

export async function capturePage(raw: CaptureInput, cdpEndpoint = process.env.ANOT8_CDP_URL) {
  const { url, output, viewport = { width: 1280, height: 800 }, dpr = 1, fullPage = false, annotations = [] } =
    captureSchema.parse(raw);
  if (path.extname(output).toLowerCase() !== '.png') throw new Error('Capture output must end in .png');
  const specPath = output.slice(0, -4) + '.anot8.json';

  const { chromium } = await import('playwright-core').catch((error: Error & { code?: string }) => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    throw new Error('Capture requires playwright-core. Install it alongside Anot8 with npm install playwright-core.');
  });

  let browser: Browser;
  if (cdpEndpoint) {
    try {
      browser = await chromium.connectOverCDP(cdpEndpoint, { timeout });
    } catch {
      throw new Error('Could not connect to the browser CDP endpoint.');
    }
  } else {
    browser = await chromium.launch({ timeout });
  }

  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ viewport, deviceScaleFactor: dpr });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'load', timeout });
    const boxes = await Promise.all(annotations.map(async ({ selector, note }, index) => {
      const box = await page.locator(selector).boundingBox({ timeout });
      if (!box) throw new Error(`Selector is not visible: ${selector}`);
      const label = selector.replace(/^#/, '').replace(/[^a-zA-Z0-9_-]+/g, '-');
      return { box, id: `${label || 'box'}-${index + 1}`, selector, note };
    }));
    const { x: scrollX, y: scrollY } = fullPage
      ? await page.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))
      : { x: 0, y: 0 };
    const png = await page.screenshot({ type: 'png', scale: 'device', fullPage, timeout });
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    const spec = parseSpec({
      version: SPEC_VERSION,
      image: { source: path.basename(output), width, height },
      annotations: boxes.map(({ box, id, selector, note }) => {
        const rect = pixelBounds({ ...box, x: box.x + scrollX, y: box.y + scrollY }, dpr, width, height);
        if (rect.width <= 0 || rect.height <= 0) {
          throw new Error(`Selector is outside the screenshot: ${selector}. Try a full-page capture.`);
        }
        return { type: 'box', id, ...rect, ...(note === undefined ? {} : { note }) };
      }),
    });
    compileSpec(spec, { width, height });
    await writeFile(output, png, { flag: 'wx' });
    try {
      await writeFile(specPath, `${JSON.stringify(spec, null, 2)}\n`, { flag: 'wx' });
    } catch (error) {
      await unlink(output);
      throw error;
    }
    return { output, spec: specPath, width, height };
  } finally {
    try {
      await context?.close();
    } finally {
      await browser.close();
    }
  }
}
