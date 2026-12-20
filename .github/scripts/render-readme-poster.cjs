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
    color: #f2f2fa;
    background: radial-gradient(ellipse at 50% 31%, #281f45 0%, #171927 58%, #12151e 100%);
    text-align: center;
  }
  main { padding-top: 52px; }
  .brand {
    margin: 0 auto 16px;
    position: relative;
    width: 260px;
    height: 75px;
    overflow: hidden;
    mix-blend-mode: lighten;
  }
  .brand img { position: absolute; width: 306px; left: -27.5px; top: -44px; }
  h1 { margin: 0; font-size: 74px; line-height: 1.1; font-weight: 680; letter-spacing: -.037em; }
  p { margin: 15px 0 0; color: #c7c6dd; font-size: 26px; line-height: 1.4; font-weight: 430; }
  figure {
    margin: 48px auto 0;
    width: 1264px;
    height: 548px;
    overflow: hidden;
    border: 1px solid #52516c;
    border-radius: 18px;
    box-shadow: 0 26px 74px #070a15a6;
  }
  figure img { display: block; width: 100%; height: auto; }
</style>
<main>
  <div class="brand"><img src="${logo}" alt="Steelkeep"></div>
  <h1>Backups you can restore.</h1>
  <p>Self-hosted backups for databases, files and disk images.</p>
  <figure><img src="${dashboard}" alt="The Steelkeep dashboard showing recovery points and recent job activity."></figure>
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
        interLoaded: document.fonts.check('680 74px Inter'),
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
