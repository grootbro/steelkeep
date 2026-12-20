const assert = require('node:assert/strict')
const { readFile, mkdir } = require('node:fs/promises')
const { chromium } = require('playwright')

const width = 1600
const height = 960
const output = 'output/readme-poster'
const data = async (path, type) => `data:${type};base64,${(await readFile(path)).toString('base64')}`

async function main() {
  assert.equal(process.env.GITHUB_ACTIONS, 'true', 'Render on an isolated GitHub runner.')
  const [logo, dashboard, font] = await Promise.all([
    data('public/brandassets/lockup-dark.png', 'image/png'),
    data('docs/assets/dashboard-dark.png', 'image/png'),
    data(require.resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'), 'font/woff2'),
  ])
  await mkdir(output, { recursive: true })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 })
    await page.setContent(`<!doctype html>
<html lang="en">
<meta charset="utf-8">
<style>
  @font-face {
    font-family: Inter;
    src: url(${font}) format("woff2");
    font-weight: 100 900;
    font-display: block;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    width: ${width}px;
    height: ${height}px;
    overflow: hidden;
    font-family: Inter, sans-serif;
    color: #fafaff;
    background:
      radial-gradient(ellipse at 50% 58%, #615dfb 0%, #302b86 34%, transparent 66%),
      linear-gradient(#090e21, #151c46 45%, #080c1a);
    text-align: center;
  }
  .waves { position: absolute; inset: 0; }
  main { position: relative; padding-top: 39px; }
  .brand {
    margin: 0 auto 12px;
    position: relative;
    width: 260px;
    height: 75px;
    overflow: hidden;
    mix-blend-mode: lighten;
  }
  .brand img { position: absolute; width: 306px; left: -27.5px; top: -44px; }
  h1 { margin: 0; font-size: 84px; line-height: 1.1; font-weight: 690; letter-spacing: -.054em; }
  h1 span { color: #b6b4ff; }
  p { margin: 12px 0 0; color: #d7defc; font-size: 29px; line-height: 1.4; letter-spacing: -.018em; }
  figure {
    margin: 44px auto 0;
    width: 1360px;
    height: 594px;
    overflow: hidden;
    border: 1px solid #958ff8;
    border-radius: 20px;
    box-shadow: 0 0 0 8px #cbcaff1a, 0 32px 80px #050616a6;
  }
  figure img { display: block; width: 100%; height: auto; }
</style>
<svg class="waves" viewBox="0 0 1600 960" fill="none" aria-hidden="true">
  <defs>
    <linearGradient id="ink" x2="0" y2="1">
      <stop stop-color="#739dff"/><stop offset="1" stop-color="#947aff"/>
    </linearGradient>
    <g id="lines" stroke="url(#ink)" stroke-width="1.6">
      ${Array.from({length: 36}, (_, i) =>
        `<path opacity="${0.18 + i * .012}" d="M-10 ${4 + 16*i} C160 ${90 + 5*i} 180 ${350 + 9*i} 700 440"/>`
      ).join('')}
    </g>
  </defs>
  <use href="#lines"/><use href="#lines" transform="translate(1600 0) scale(-1 1)"/>
</svg>
<main>
  <div class="brand"><img src="${logo}" alt="Steelkeep"></div>
  <h1>Back up. Verify. <span>Recover.</span></h1>
  <p>Self-hosted backups for databases, files and disk images.</p>
  <figure><img src="${dashboard}" alt="The Steelkeep dashboard showing snapshot totals and recent job activity."></figure>
</main>
</html>`, { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    const geometry = await page.evaluate(() => {
      const frame = document.querySelector('figure').getBoundingClientRect()
      const screenshot = document.querySelector('figure img')
      return {
        frameLeft: frame.left,
        frameRight: frame.right,
        frameBottom: frame.bottom,
        screenshotWidth: screenshot.naturalWidth,
        interLoaded: document.fonts.check('690 84px Inter'),
      }
    })
    assert.equal(geometry.frameLeft, width - geometry.frameRight)
    assert.ok(geometry.frameBottom < height && geometry.screenshotWidth === 1440 && geometry.interLoaded)
    await page.screenshot({ path: `${output}/readme-poster.png`, animations: 'disabled' })
  } finally {
    await browser.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
