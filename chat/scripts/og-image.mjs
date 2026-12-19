// Draws chat/public/og/chutes-chat.png, the link preview image (og:image, twitter:image) of every chat page
// (layouts/ChatShell.astro): a 1200 x 630 card in chutes.ai's paper, ink, rule and copper, set in the site's IBM Plex
// Sans and IBM Plex Mono, with the chutes mark and the chat wordmark (components/brand.tsx), framed as chutes.ai's model
// link cards are. It holds only fixed words, nothing of any chat.
//
//   node chat/scripts/og-image.mjs [out.png]   render with Playwright's Chromium and write the PNG (default above)
//
// The PNG is committed and served as a static file; the build only copies it. Rendering it again with the same Chromium
// build gives the same bytes; another Chromium can move text antialiasing by a pixel, so the script prints the browser
// version and the PNG's sha256 for the commit message.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const out = process.argv[2] ?? join(root, 'chat/public/og/chutes-chat.png');
export const WIDTH = 1200;
export const HEIGHT = 630;

// chutes.ai's light palette (chat/src/styles/globals.css).
const PAPER = '#f3f0e8', PANEL = '#f8f6f1', RULE = '#c1c0b9', INK = '#0e1621', READING = '#34414e', COPPER = '#895024';
// The chutes mark (chat/src/components/brand.tsx), viewBox 10 17 56 37.
const MARK = [
  'M12.2 32.3 32.5 20.4Q40.8 15.3 49.3 19.4L64.2 26.1Q65.9 26.8 64.7 28.4C51.1 25.3 43 27.8 36.1 35.2L25.5 48.6Q23.5 51.2 21.7 48.9L11.3 35.3Q10.2 33.6 12.2 32.3Z',
  'M36.1 43.1C43.3 34.1 52.9 31.8 63.4 35.1Q64.5 35.5 63.3 36.7C53.5 36.8 48.2 43.4 44.5 50.7Q42.9 54.4 39.8 51.7L36 48.5Q33.4 46.5 36.1 43.1Z',
];
const mark = (width, color) =>
  `<svg viewBox="10 17 56 37" width="${width}" height="${(width * 37) / 56}" fill="${color}" aria-hidden="true">${MARK.map((d) => `<path d="${d}"/>`).join('')}</svg>`;
const font = (path) => `url(data:font/woff2;base64,${readFileSync(join(root, path)).toString('base64')}) format('woff2')`;

// The model cards' frame and rows: a panel inside a 2px rule 32px in, 72px margins, the brand's baseline at 101, a rule
// under it at 128, a closing rule near the bottom and the site at the bottom right in copper.
export const html = () => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><style>
@font-face{font-family:Sans;src:${font('public/fonts/ibm-plex-sans-variable-latin.woff2')};font-weight:100 700}
@font-face{font-family:Mono;src:${font('chat/public/fonts/ibm-plex-mono-latin-500-normal.woff2')};font-weight:500}
*{margin:0;padding:0;box-sizing:border-box}
html,body{width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:${PAPER};color:${INK};font-family:Sans;font-synthesis:none}
.panel{position:absolute;inset:32px;border:2px solid ${RULE};background:${PANEL}}
.rule{position:absolute;left:72px;right:72px;height:2px;background:${RULE}}
.line{position:absolute;left:72px;white-space:nowrap;line-height:0}
.brand{display:flex;align-items:flex-end;gap:13px;font-size:34px;font-weight:600;letter-spacing:-.045em}
.brand svg{margin-bottom:-1px}
.brand span{font-weight:400;letter-spacing:-.02em;color:${COPPER}}
.title{font-size:112px;font-weight:500;letter-spacing:-.04em}
.lede{font-size:46px;font-weight:400;letter-spacing:-.02em;color:${READING}}
.site{left:auto;right:72px;font:500 26px Mono;color:${COPPER}}
.big{position:absolute;right:72px;top:228px}
</style></head><body>
<div class="panel"></div>
<div class="line brand" style="top:66px;line-height:1">${mark(45, INK)}<div>chutes<span>Chat</span></div></div>
<div class="rule" style="top:128px"></div>
<div class="big">${mark(250, INK)}</div>
<div class="line title" style="top:278px">Chutes Chat</div>
<div class="line lede" style="top:368px">Chat with open models</div>
<div class="rule" style="top:498px"></div>
<div class="line site" style="top:549px">chat.chutes.ai</div>
</body></html>`;

/** The PNG's width and height from its IHDR chunk. */
export function pngSize(bytes) {
  if (bytes.length < 24 || bytes.toString('latin1', 1, 4) !== 'PNG' || bytes.toString('latin1', 12, 16) !== 'IHDR') throw new Error('not a PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

async function main() {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({ args: ['--font-render-hinting=none', '--disable-lcd-text', '--force-color-profile=srgb'] });
  try {
    const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
    await page.setContent(html(), { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);
    const bytes = await page.screenshot({ type: 'png', clip: { x: 0, y: 0, width: WIDTH, height: HEIGHT } });
    const { width, height } = pngSize(bytes);
    if (width !== WIDTH || height !== HEIGHT) throw new Error(`rendered ${width} x ${height}, not ${WIDTH} x ${HEIGHT}`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, bytes);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    console.log(`og-image: ${out} ${width}x${height} ${bytes.length} bytes sha256 ${sha256} (Chromium ${browser.version()})`);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
