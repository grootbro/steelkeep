const { chromium } = require('playwright')
const { mkdir, writeFile } = require('node:fs/promises')
const assert = require('node:assert/strict')

const repository = 'https://github.com/grootbro/steelkeep'
const preview = process.env.STEELKEEP_README_PREVIEW_URL || repository
const naturalSize = { width: 1600, height: 960 }
const navigation = [
  ['Self-host', 'self-host'],
  ['Databases', 'database-profiles'],
  ['Google Drive', 'google-drive'],
  ['Recovery Center', 'recovery-center'],
  ['MCP and API', 'api-and-ai-agents'],
]

async function main() {
  assert.ok(preview === repository || preview.startsWith(repository + '/'), 'Preview must render the Steelkeep repository on GitHub.')
  const directory = 'output/playwright/github-readme'
  await mkdir(directory, { recursive: true })
  const browser = await chromium.launch()
  const results = []
  try {
    for (const mobile of [false, true]) for (const colorScheme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, colorScheme })
      try {
        const page = await context.newPage()
        const response = await page.goto(preview, { waitUntil: 'domcontentloaded' })
        assert.equal(response.status(), 200)
        const article = page.locator('article.markdown-body')
        await article.waitFor()
        const poster = article.getByRole('img', { name: /^Steelkeep\b/ })
        await poster.waitFor()
        assert.equal(await article.locator('img').count(), 1, 'The README header should use a single poster.')
        await poster.evaluate(async image => { image.loading = 'eager';await image.decode() })
        await page.evaluate(() => document.fonts.ready)
        const image = await poster.evaluate(image => {
          const { x, width, height } = image.getBoundingClientRect()
          const article = image.closest('article'), articleRect = article.getBoundingClientRect(), articleStyle = getComputedStyle(article)
          const contentStart = articleRect.left + parseFloat(articleStyle.paddingLeft)
          const contentEnd = articleRect.right - parseFloat(articleStyle.paddingRight)
          return {
            alt: image.alt,
            source: image.currentSrc,
            link: image.closest('a')?.href,
            natural: { width: image.naturalWidth, height: image.naturalHeight },
            declared: { width: image.getAttribute('width'), height: image.getAttribute('height') },
            displayed: { width, height },
            contentWidth: contentEnd - contentStart,
            centerOffset: x + width / 2 - (contentStart + contentEnd) / 2,
          }
        })
        assert.match(image.source, /\/readme-poster\.png(?:[?#]|$)/)
        assert.deepEqual(image.natural, naturalSize)
        if (image.declared.width && image.declared.height) {
          const width = Number(image.declared.width), height = Number(image.declared.height)
          assert.ok(width > 0 && height > 0 && Math.abs(width * naturalSize.height / naturalSize.width - height) <= 1, 'HTML dimensions must preserve the poster aspect ratio.')
        }
        assert.ok(image.displayed.width > 0 && image.displayed.width <= image.contentWidth + 1, 'The poster must fit the README column.')
        assert.ok(Math.abs(image.displayed.width * naturalSize.height / naturalSize.width - image.displayed.height) <= 1, 'GitHub must scale the poster without distortion.')
        assert.ok(Math.abs(image.centerOffset) <= 2, 'The poster should be centered in the README column.')
        assert.match(image.link ?? '', /\/docs\/assets\/(?:dashboard-(?:light|dark)\.png|README\.md)(?:[?#]|$)/, 'The poster must link to the full dashboard or its capture details.')

        for (const [label, id] of navigation) {
          const link = article.locator(`a[href="#${id}"]`).filter({ hasText: label })
          assert.equal(await link.count(), 1, `${label} must link to its README section.`)
          assert.equal(await link.evaluate(a => a.getClientRects().length), 1, `${label} should fit on one line.`)
        }
        for (const heading of ['Self-host', 'Database profiles', 'Google Drive', 'Recovery Center', 'API and AI agents']) {
          assert.equal(await article.getByRole('heading', { name: heading, exact: true }).count(), 1)
        }
        const name = `${mobile ? 'mobile' : 'desktop'}-${colorScheme}`
        // Leave room for GitHub's sticky tabs above the poster.
        await poster.evaluate(img => window.scrollBy({ top: img.getBoundingClientRect().top - 72, behavior: 'instant' }))
        await page.waitForFunction(() => {
          const img = document.querySelector('article.markdown-body img')
          const { x, y, width, bottom } = img.getBoundingClientRect()
          return bottom <= innerHeight && document.elementFromPoint(x + width / 2, y + 1) === img
        })
        await page.screenshot({ path: `${directory}/${name}-viewport.png` })
        await article.screenshot({ path: `${directory}/${name}-readme.png` })
        results.push({ name, url: page.url(), image, httpStatus: response.status() })
      } finally { await context.close() }
    }
  } finally {
    await writeFile(`${directory}/results.json`, JSON.stringify(results, null, 2))
    await browser.close()
  }
  assert.equal(results.length, 4)
  console.log('The 1600×960 README poster fits and preserves its aspect ratio on GitHub in both themes and viewport sizes.')
}

main().catch(error => { console.error(error); process.exitCode = 1 })
