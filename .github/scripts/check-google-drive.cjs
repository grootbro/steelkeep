const assert = require('node:assert/strict')
const { randomBytes, randomUUID, createCipheriv } = require('node:crypto')
const { readFileSync, lstatSync } = require('node:fs')
const { mkdir, writeFile } = require('node:fs/promises')
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { Client } = require('pg')
const { chromium } = require('playwright')

const base = 'http://127.0.0.1:4310'
const directory = 'output/playwright/google-drive-ui'
const sourceFolder = 'syntheticSourceFolder12345', archiveFolder = 'syntheticArchiveFolder12345'
const currentStorage = randomUUID(), previousStorage = randomUUID(), sourceConnection = randomUUID()
const purposes = ['account', 'source', 'storage', 'restore', 'recovery']
const grants = purposes.map(purpose => ({ id: randomUUID(), purpose, scopes: purpose === 'account' ? ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive.file'] : ['https://www.googleapis.com/auth/' + (['source', 'recovery'].includes(purpose) ? 'drive.readonly' : 'drive.file')], status: 'active', revision: 1, createdAt: '2026-11-23T00:00:00.000Z', claimedAt: '2026-11-23T00:00:00.000Z', revokedAt: null }))
const results = [], checks = []
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function guard() {
  assert.ok(process.platform === 'linux' && process.env.GITHUB_ACTIONS === 'true', 'This UI proof requires an isolated Linux GitHub Actions runner.')
  assert.ok(process.env.STEELKEEP_GOOGLE_DRIVE_ACCEPTANCE === 'synthetic-ci' && process.env.STEELKEEP_UI_ACCEPTANCE === 'github-google-drive', 'Explicit disposable Drive UI markers are required.')
  const url = new URL(process.env.DATABASE_URL || '')
  assert.ok(url.protocol === 'postgresql:' && url.hostname === '127.0.0.1' && url.port === '5432' && url.pathname === '/steelkeep_drive_ci' && url.username === 'steelkeep_drive_ci' && url.password === 'synthetic-drive-ci-only' && !url.search && !url.hash, 'Only the exact disposable Google Drive CI database is permitted.')
  assert.ok(process.env.STEELKEEP_KEY_FILE === '/tmp/steelkeep-drive-ci/key' && process.env.STEELKEEP_TOKEN_FILE === '/tmp/steelkeep-drive-ci/token', 'Use only the fixture key files.')
  for (const file of [process.env.STEELKEEP_KEY_FILE, process.env.STEELKEEP_TOKEN_FILE]) {
    const stat = lstatSync(file)
    assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && !(stat.mode & 0o077), 'Fixture secret files must be private regular files.')
  }
  assert.equal(readFileSync(process.env.STEELKEEP_KEY_FILE).length, 32)
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).name, 'steelkeep')
}

function sealedEmpty() {
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', readFileSync(process.env.STEELKEEP_KEY_FILE), nonce)
  const ciphertext = Buffer.concat([cipher.update('{}', 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString('base64')
}

async function seed() {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  try {
    const row = (await db.query(`SELECT current_database() AS database, current_user AS actor,
      (SELECT max(version) FROM steelkeep_migrations) AS schema,
      (SELECT count(*)::int FROM connections) AS connections,
      (SELECT count(*)::int FROM owner_account) AS owners,
      (SELECT count(*)::int FROM runs) AS runs,
      (SELECT count(*)::int FROM artifacts) AS artifacts`)).rows[0]
    assert.deepEqual(row, { database: 'steelkeep_drive_ci', actor: 'steelkeep_drive_ci', schema: 22, connections: 0, owners: 0, runs: 0, artifacts: 0 }, 'Run only after the isolated integration fixture has cleaned its own records.')
    const rows = [
      { id: sourceConnection, name: 'Synthetic work documents', kind: 'google_drive', folder: sourceFolder, purpose: 'source' },
      { id: currentStorage, name: 'Synthetic Drive archive storage', kind: 'google_drive_storage', folder: archiveFolder, purpose: 'storage' },
      { id: previousStorage, name: 'Synthetic earlier-installation archives', kind: 'google_drive_storage', folder: 'syntheticEarlierFolder12345', purpose: 'recovery' }
    ]
    for (const row of rows) {
      const grant = grants.find(grant => grant.purpose === row.purpose)
      const config = { database: row.folder, folderId: row.folder, folderName: row.name, accountId: 'syntheticDriveAccount12345', grantId: grant.id, grantRevision: 1, grantPurpose: row.purpose, readOnly: row.purpose === 'recovery', readOnlyRecovery: row.purpose === 'recovery', restoreTarget: false }
      await db.query("INSERT INTO connections(id,name,kind,config,secret,check_status,checked_at) VALUES($1,$2,$3,$4::jsonb,$5,'available',now())", [row.id, row.name, row.kind, JSON.stringify(config), sealedEmpty()])
    }
    checks.push('real-postgresql-empty-fixture-and-synthetic-drive-metadata')
  } finally { await db.end() }
}

async function captureDashboard({ browser, storageState }) {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  const postgres = randomUUID(), mongo = randomUUID(), target = randomUUID(), s3 = randomUUID()
  const now = Date.now(), minute = 60000, day = 1440 * minute
  const verified = { status: 'passed', passed: true, integrity: 'sha256-matched', restore: 'completed' }
  await db.connect()
  try {
    await db.query('BEGIN')
    await db.query('UPDATE connections SET name = CASE id WHEN $1 THEN $4 WHEN $2 THEN $5 ELSE $6 END WHERE id IN ($1,$2,$3)', [sourceConnection, currentStorage, previousStorage, 'Team documents', 'Drive archives', 'Previous installation'])
    for (const [id, name, kind, config] of [
      [postgres, 'Billing database', 'postgres', { host: 'billing.example.test', database: 'billing', port: 5432 }],
      [mongo, 'Product catalog', 'mongodb', { host: 'catalog.example.test', database: 'catalog', port: 27017 }],
      [target, 'Recovery sandbox', 'postgres', { host: 'recovery.example.test', database: 'billing_restore', port: 5432, restoreTarget: true }],
      [s3, 'Offsite object storage', 's3', { endpoint: 'https://objects.example.test', bucket: 'example-backups' }],
    ]) {
      await db.query("INSERT INTO connections(id,name,kind,config,secret,check_status,checked_at) VALUES($1,$2,$3,$4,$5,'available',now())", [id, name, kind, config, sealedEmpty()])
    }
    async function saveJob({ source, archive, created, status = 'succeeded', restore, size, checked = false }) {
      const id = randomUUID(), artifact = size && status === 'succeeded' ? randomUUID() : null
      const consistent = status === 'succeeded' && restore ? verified : null
      const started = status === 'queued' ? null : new Date(created.getTime() + 2000)
      const finished = ['succeeded', 'failed', 'interrupted'].includes(status) ? new Date(created.getTime() + minute + 17000) : null
      const phase = { succeeded: 'completed', running: 'uploading', failed: 'failed', queued: 'queued', interrupted: 'interrupted' }[status]
      await db.query(`INSERT INTO runs(id,type,status,phase,idempotency_key,source_id,storage_id,target_id,artifact_id,created_at,started_at,finished_at,heartbeat_at,validation)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [id, restore ? 'restore' : 'backup', status, phase, randomUUID(), source, archive, restore ? target : null, restore || artifact, created, started, finished, status === 'running' ? new Date(now) : null, consistent])
      if (artifact) {
        const engine = source === postgres ? 'postgres' : source === mongo ? 'mongodb' : 'google_drive'
        await db.query(`INSERT INTO artifacts(id,run_id,source_id,storage_id,object_key,size,sha256,engine,server_version,tool_version,created_at,checked_at)
          VALUES($1,$2,$3,$4,$1::uuid::text,$5,$6,$7,$10,'demo',$8,$9)`, [artifact, id, source, archive, size, 'a'.repeat(64), engine, finished, checked ? new Date(finished.getTime() + minute) : finished, engine==='postgres'?'17.3':engine==='mongodb'?'8.0.5':'demo'])
      }
      return artifact
    }
    let billingSnapshot
    const sources = [postgres, mongo, sourceConnection]
    for (let offset = 13; offset >= 1; offset--) {
      const count = 3 + ((offset * 7) % 5)
      for (let index = 0; index < count; index++) {
        const source = sources[index % sources.length], archive = index % 2 === 0 ? s3 : currentStorage
        const created = new Date(now - offset * day + index * 10 * minute)
        const id = await saveJob({ source, archive, created, size: (24 + index * 11 + offset * 3) * 2 ** 20, status: (offset + index) % 9 === 0 ? 'failed' : 'succeeded' })
        if (source === postgres && archive === s3 && id) billingSnapshot = id
      }
    }
    assert.ok(billingSnapshot, 'A billing snapshot is required for the demo recovery row.')
    await saveJob({ source: postgres, archive: s3, created: new Date(now - 55 * minute), restore: billingSnapshot })
    await saveJob({ source: mongo, archive: s3, created: new Date(now - 48 * minute), status: 'failed' })
    await saveJob({ source: sourceConnection, archive: currentStorage, created: new Date(now - 38 * minute), size: 24 * 2 ** 20, checked: true })
    await saveJob({ source: postgres, archive: currentStorage, created: new Date(now - 24 * minute), size: 128 * 2 ** 20, checked: true })
    await saveJob({ source: mongo, archive: s3, created: new Date(now - 17 * minute), size: 59 * 2 ** 20 })
    await saveJob({ source: postgres, archive: s3, created: new Date(now - 6 * minute), status: 'running' })
    await saveJob({ source: sourceConnection, archive: currentStorage, created: new Date(now - 2 * minute), status: 'queued' })
    const pgPlan=randomUUID()
    await db.query("INSERT INTO plans(id,name,source_id,storage_id,timezone) VALUES ($1,'Billing · nightly',$2,$3,'UTC')",[pgPlan,postgres,currentStorage])
    await db.query("UPDATE runs SET plan_id=$1 WHERE source_id=$2 AND storage_id=$3 AND type='backup'",[pgPlan,postgres,currentStorage])
    await db.query('INSERT INTO restore_check_runner(heartbeat_at) VALUES (now())')
    await db.query(`INSERT INTO restore_checks(id,plan_id,artifact_id,actor,request_key,status,started_at,finished_at,sha256,size,tables,rows)
      SELECT gen_random_uuid(),$1,a.id,'fixture',gen_random_uuid(),'succeeded',now()-interval '90 seconds',now(),a.sha256,a.size,12,2140
      FROM artifacts a JOIN runs r ON r.id=a.run_id WHERE r.plan_id=$1 ORDER BY a.created_at DESC LIMIT 1`,[pgPlan])
    const worker = randomUUID(), imageWorker = randomUUID()
    await db.query("INSERT INTO file_workers(id,name,roots,version,heartbeat_at) VALUES ($1,'Recovery host',ARRAY['system'],'2-image',now()-interval '2 hours')",[imageWorker])
    const discovery = {observedAt:new Date().toISOString(),engines:['postgres','mongodb'],containers:4,partial:false,folders:[{root:'uploads',kinds:['uploads']},{root:'app',kinds:['compose','config']}]}
    await db.query("INSERT INTO file_workers(id,name,roots,version,heartbeat_at,discovery) VALUES ($1,'Production Linux',ARRAY['uploads','app','media'],'2',now(),$2)",[worker,discovery])
    for (const [root,name,format,parts] of [['media','Media library',null,0],['system','Application server','disk-image',24]]) {
      const plan = randomUUID()
      await db.query("INSERT INTO file_plans(id,name,worker_id,root,storage_id,timezone) VALUES ($1,$2,$3,$4,$5,'UTC')",[plan,name,format?imageWorker:worker,root,currentStorage])
      await db.query("INSERT INTO file_jobs(id,plan_id,request_key,status,created_at,finished_at,file_id,sha256,size,format,part_count,manifest_sha256) VALUES ($1,$2,'demo','succeeded',now()-($3::int+2)*interval '1 minute',now()-$3::int*interval '1 minute','syntheticArchive0001',repeat('a',64),$4,$5,$6,$7)",[randomUUID(),plan,parts?5:9,parts?3100000000:32000000,format,parts,parts?'b'.repeat(64):null])
    }
    await db.query('COMMIT')
  } catch (error) {
    await db.query('ROLLBACK');throw error
  } finally { await db.end() }

  const captures = []
  for (const theme of ['light', 'dark']) {
    const context = await browser.newContext({ baseURL: base, storageState, viewport: { width: 1440, height: 1400 }, colorScheme: theme, reducedMotion: 'reduce', timezoneId: 'UTC' })
    try {
      await context.addInitScript(theme => localStorage.setItem('steelkeep-theme', theme), theme)
      const page = await context.newPage(), errors = []
      page.on('pageerror', error => errors.push(error.message))
      await page.goto('/overview', { waitUntil: 'domcontentloaded' })
      const recovery = page.locator('.dashboard-recovery'), lower = page.locator('.dashboard-lower')
      await recovery.getByText('Billing database', { exact: true }).waitFor()
      await lower.getByRole('heading', { name: 'Latest jobs', exact: true }).waitFor()
      await page.evaluate(() => document.fonts.ready)
      const height = Math.ceil(await lower.evaluate(element => element.getBoundingClientRect().bottom)) + 12
      await page.setViewportSize({ width: 1440, height })
      await page.screenshot({ path: `${directory}/dashboard-${theme}.png`, animations: 'disabled' })
      await recovery.screenshot({ path: `${directory}/recovery-${theme}.png`, animations: 'disabled' })
      const stats=page.locator('.dashboard-stat')
      assert.equal(await stats.count(),4)
      const response=await page.request.get('/api/v1/recovery/catalog')
      assert.ok(response.ok())
      const catalog=await response.json()
      assert.equal(Number(await stats.filter({hasText:'Recovery points'}).locator('strong').innerText()),catalog.total)
      assert.match(await stats.filter({hasText:'Recovery points'}).innerText(),/2 server/)
      assert.equal(await lower.locator('a[href*="server-job-"]').count()>0,true)
      await page.setViewportSize({width:390,height:844})
      await page.evaluate(()=>window.scrollTo(0,0))
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Dashboard mobile overflow')
      await page.screenshot({path:directory+'/dashboard-mobile-'+theme+'.png',animations:'disabled'})
      for(const days of [7,30,14]){
        await page.getByRole('button',{name:days+' days',exact:true}).click()
        await page.locator('.dashboard-chart-day').nth(days-1).waitFor({state:'attached'})
        assert.equal(await page.locator('.dashboard-chart-day').count(),days)
      }
      const views=page.getByRole('navigation',{name:'Dashboard views'})
      const capacity=await page.request.get('/api/v1/storage/capacity')
      assert.ok(capacity.ok())
      const report=await capacity.json()
      assert.equal(report.status,'warning')
      assert.equal(report.volumes.length,2)
      assert.ok(report.volumes[0].daysUntilMinimum>1 && report.volumes[0].daysUntilMinimum<2)
      await recovery.getByRole('link',{name:'Open restore check for Billing database'}).waitFor({state:'attached'})
      for(const [label,slug] of [['Storage','storage'],['Infrastructure','infrastructure']]){
        await views.getByRole('link',{name:new RegExp(label)}).click()
        if(slug==='storage'){
          const disks=page.getByRole('group',{name:'Select volume'})
          await disks.getByRole('button',{name:/System/}).waitFor({timeout:8000})
          await page.getByLabel('Staging size (GiB)').fill('8')
          await page.locator('#ops-preflight-result').filter({hasText:'short of reserve'}).waitFor()
          await disks.getByRole('button',{name:/Docker/}).click()
          await page.locator('#ops-preflight-result').filter({hasText:'above reserve'}).waitFor()
          await disks.getByRole('button',{name:/System/}).click()
        }else await page.getByText('Production Linux',{exact:true}).first().waitFor({timeout:8000})
        for(const [width,height] of [[390,844],[1440,980]]){
          await page.setViewportSize({width,height})
          await page.evaluate(()=>document.fonts.ready)
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),slug+' dashboard overflow at '+width)
          await page.screenshot({path:directory+'/'+slug+'-'+width+'-'+theme+'.png',animations:'disabled'})
        }
        await page.setViewportSize({width:390,height:844})
      }
      await views.getByRole('link',{name:'Overview',exact:true}).click()
      await recovery.waitFor()
      const opener=page.getByRole('button',{name:'Open navigation'})
      await opener.click()
      const drawer=page.getByRole('dialog',{name:'Workspace menu'})
      await drawer.waitFor()
      await page.keyboard.press('Tab')
      assert.ok(await drawer.evaluate(el=>el.contains(document.activeElement)))
      await page.keyboard.press('Escape')
      await drawer.waitFor({state:'hidden'})
      await page.goto('/jobs',{waitUntil:'domcontentloaded'})
      await page.locator('.journal-row').first().waitFor()
      await page.getByRole('group',{name:'Job type'}).getByRole('button',{name:'Servers',exact:true}).click()
      await page.locator('a.journal-row').filter({hasText:'Application server'}).waitFor()
      assert.equal(await page.locator('.journal-row').count(),2)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Mobile jobs overflow')
      await page.screenshot({path:directory+'/jobs-mobile-'+theme+'.png',animations:'disabled'})
      await page.setViewportSize({width:1440,height:900})
      await page.getByRole('button',{name:'All jobs',exact:true}).click()
      await page.locator('button.journal-row').first().waitFor()
      assert.ok(await page.locator('button.journal-row').first().evaluate(el=>getComputedStyle(el).borderLeftWidth==='0px'),'Job rows should not render native button frames')
      await page.screenshot({path:directory+'/jobs-'+theme+'.png',animations:'disabled'})
      await page.goto('/overview',{waitUntil:'domcontentloaded'})
      await lower.getByRole('heading',{name:'Latest jobs',exact:true}).waitFor()
      await require('./check-recovery.cjs')({page, theme, directory})
      await page.goto('/plans',{waitUntil:'domcontentloaded'})
      const retention=page.locator('.plan-retention-details').filter({hasText:'Drive review only'}).first()
      await retention.locator('summary').click({timeout:8000})
      await retention.getByRole('button',{name:'Preview policy'}).click()
      const preview=retention.getByRole('region',{name:'Drive retention preview'})
      await preview.waitFor({timeout:8000})
      assert.equal(await preview.locator('.retention-drive-proof code').count(),2)
      assert.equal(await retention.locator('.retention-run').count(),0)
      for(const width of [1440,390]){
        await page.setViewportSize({width,height:960})
        await preview.scrollIntoViewIfNeeded()
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'Drive preview overflow at '+width)
        await page.screenshot({path:directory+'/drive-review-'+width+'-'+theme+'.png',animations:'disabled'})
      }
      assert.equal(errors.length, 0, 'The demo Dashboard must have no uncaught page errors.')
      captures.push({ theme, width: 1440, height })
    } finally { await context.close() }
  }
  await writeFile(`${directory}/dashboard.json`, JSON.stringify({ commit: process.env.GITHUB_SHA, captures, boundary: 'Real compiled Steelkeep and REST dashboard backed by generated fixture records in disposable PostgreSQL. No worker, live credentials, native backup or restore executed.' }, null, 2))
}

async function freePort() {
  await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', () => reject(new Error('The UI fixture port is already occupied; no existing server will be used.')))
    probe.listen(4310, '127.0.0.1', () => probe.close(resolve))
  })
}

async function startServer() {
  await freePort()
  const child = spawn('bun', ['server/serve.ts'], { env: { ...process.env, HOST: '127.0.0.1', PORT: '4310', STEELKEEP_PUBLIC_HOSTS: '127.0.0.1', STEELKEEP_ALLOWED_ORIGINS: base, STEELKEEP_SECURE_COOKIE: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk.toString()).slice(-65536) })
  const exited = new Promise(resolve => child.once('exit', resolve))
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await Promise.race([exited, delay(4000)])
      if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exited, delay(2000)]) }
    }
    await writeFile(`${directory}/server.log`, output)
  }
  try {
    for (let attempt = 0; attempt < 80; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('The fixture web child exited before readiness; see server.log.')
      try { const response = await fetch(base + '/api/v1/ready', { signal: AbortSignal.timeout(1500) }); if (response.status === 200) return stop } catch {}
      await delay(250)
    }
    throw new Error('The fixture web child did not become ready within 20 seconds.')
  } catch (error) { await stop(); throw error }
}

async function installSyntheticGoogle(context) {
  const observed = { connections: [], claims: [], imports: [], catalog: [], authorizations: [], googleNavigation: [], keyDownloads: 0, unexpectedWrites: [], ownerAccess: true, rejectStorageOnce: false, loseStorageOnce: false, loseClaimOnce: false }
  const archive = { fileId: 'syntheticArchiveFile12345', name: 'Synthetic database snapshot', size: '4096', sha256: 'a'.repeat(64), engine: 'postgres', recoveryId: 'syntheticRecoveryFile12345', portable: true }
  await context.route('https://accounts.google.com/**', async route => {
    observed.googleNavigation.push(route.request().url())
    await route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html><body><h1>Synthetic Google approval boundary</h1></body></html>' })
  })
  await context.route(/^https:\/\/(www\.googleapis\.com|oauth2\.googleapis\.com)\//, route => route.abort())
  await context.route(base + '/api/v1/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method()
    const fulfill = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) })
    if (path === '/api/v1/me' && method === 'GET') { await delay(250); return route.continue() }
    if (path === '/api/v1/connections/' + currentStorage + '/worker-probe' && method === 'POST') return route.continue()
    if (path === '/api/v1/google-drive/status') return fulfill({ configured: true, redirectUri: base + '/api/v1/google-drive/oauth/callback', sourceScope: 'https://www.googleapis.com/auth/drive.readonly', restoreScope: 'https://www.googleapis.com/auth/drive.file', ownerAccess: observed.ownerAccess })
    if (path === '/api/v1/google-drive/grants') return fulfill(grants)
    if (path === '/api/v1/google-drive/oauth/claim' && method === 'POST') {
      observed.claims.push(request.postDataJSON())
      if (observed.loseClaimOnce) { observed.loseClaimOnce = false; return route.abort() }
      return fulfill(grants[0])
    }
    if (path === '/api/v1/google-drive/oauth/start' && method === 'POST') {
      observed.authorizations.push(request.postDataJSON())
      const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      authorization.search = new URLSearchParams({ client_id: 'synthetic-ci-client.apps.googleusercontent.com', redirect_uri: base + '/api/v1/google-drive/oauth/callback', state: 'synthetic-approval-state', response_type: 'code' }).toString()
      return fulfill({ authorizationUrl: authorization.href, expiresAt: new Date(Date.now() + 300000).toISOString() })
    }
    if (path === '/api/v1/google-drive/recovery-key') { observed.keyDownloads++; return fulfill({ error: { code: 'UI_PROOF_REFUSED', message: 'This UI proof never downloads a recovery key.' } }, 403) }
    if (/^\/api\/v1\/google-drive\/storage\/[^/]+\/archives$/.test(path)) {
      observed.catalog.push({ path, pageToken: url.searchParams.get('pageToken') })
      return fulfill(url.searchParams.has('pageToken') ? { items: [{ ...archive, fileId: 'syntheticOtherArchive12345', name: 'Synthetic second-page snapshot' }], nextPageToken: null, notice: 'Synthetic catalog; native archive handling is qualified separately.' } : { items: [archive], nextPageToken: 'next+synthetic/page=', notice: 'Synthetic catalog; native archive handling is qualified separately.' })
    }
    if (path === '/api/v1/google-drive/archives/import' && method === 'POST') {
      observed.imports.push(request.postDataJSON())
      return observed.imports.length === 1 ? fulfill({ error: { code: 'GOOGLE_DRIVE_UNAVAILABLE', message: 'Synthetic unconfirmed import response.' } }, 500) : fulfill({ artifactId: randomUUID(), imported: true })
    }
    if (path === '/api/v1/connections' && method === 'POST') {
      const body = request.postDataJSON()
      if (body.kind === 'google_drive' || body.kind === 'google_drive_storage') {
        observed.connections.push(body)
        if (observed.loseStorageOnce && body.kind === 'google_drive_storage') { observed.loseStorageOnce = false; return route.abort() }
        if (observed.rejectStorageOnce && body.kind === 'google_drive_storage') { observed.rejectStorageOnce = false; return fulfill({ error: { code: 'INVALID_INPUT', message: 'Synthetic storage request was rejected before creating a folder.' } }, 422) }
        return fulfill({ id: randomUUID() })
      }
    }
    if (path.startsWith('/api/v1/google-drive/') || !['GET', 'HEAD'].includes(method)) {
      observed.unexpectedWrites.push({ path, method })
      return fulfill({ error: { code: 'UI_PROOF_REFUSED', message: 'Unexpected synthetic UI operation refused.' } }, 403)
    }
    return route.continue()
  })
  return observed
}

async function renderReady(page, theme, errors, assets) {
  await page.locator('.google-drive-panel').waitFor()
  await page.waitForFunction(theme => document.querySelector('.app')?.getAttribute('data-theme') === theme && document.querySelector('.google-drive-form .google-drive-authorize strong')?.textContent === 'Connected Google account', theme)
  await page.evaluate(() => document.fonts.ready)
  await page.waitForLoadState('networkidle')
  const layout = await page.evaluate(() => ({ width: window.innerWidth, documentWidth: document.documentElement.scrollWidth, font: getComputedStyle(document.body).fontFamily, interReady: document.fonts.check('14px "Inter Variable"'), visibleBrand: [...document.querySelectorAll('[aria-label="steelkeep"]')].some(element => element.getBoundingClientRect().width > 0) }))
  if (layout.documentWidth > layout.width + 1) {
    const overflowing = await page.evaluate(() => [...document.querySelectorAll('body *')].map(element => ({ tag: element.tagName, className: typeof element.className === 'string' ? element.className : '', left: element.getBoundingClientRect().left, right: element.getBoundingClientRect().right })).filter(element => element.right > innerWidth + 1 || element.left < -1).slice(0, 20))
    console.log(JSON.stringify({ layout, overflowing }))
    await page.screenshot({ path: `${directory}/overflow-${layout.width}-${theme}.png` })
  }
  assert.ok(layout.documentWidth <= layout.width + 1, 'Connections page must not have document horizontal overflow.')
  assert.ok(layout.font.includes('Inter') && layout.interReady && layout.visibleBrand, 'Original brand and Inter must render.')
  assert.ok(assets.some(asset => asset.url.includes('/brandassets/') && asset.status === 200), 'Original brand PNG must load from the application.')
  assert.equal(assets.filter(asset => asset.status >= 400).length, 0, 'No brand/font/script asset errors are allowed.')
  assert.equal(errors.length, 0, 'No uncaught browser errors are allowed.')
  return layout
}

async function openDrive(page) {
  await page.locator('.page-header').getByRole('button', { name: 'Add connection', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add connection', exact: true })
  await dialog.getByLabel('Connection type', { exact: true }).selectOption('google_drive')
  await dialog.getByText('Connected Google account', { exact: true }).waitFor()
  return dialog
}

async function workflows(page, observed) {
  let dialog = page.getByRole('dialog', { name: 'Add connection', exact: true })
  assert.equal(observed.authorizations.length, 0, 'Opening Add Connection cannot start OAuth automatically.')
  const flows = [
    { purpose: 'source', name: 'Synthetic source selection', folder: `https://drive.google.com/drive/u/0/folders/${sourceFolder}?usp=sharing`, kind: 'google_drive', expectedFolder: sourceFolder },
    { purpose: 'storage', name: 'Synthetic new archive storage', kind: 'google_drive_storage', expectedFolder: 'new' },
    { purpose: 'restore', name: 'Synthetic empty recovery destination', kind: 'google_drive', expectedFolder: 'new', restoreTarget: true },
    { purpose: 'recovery', name: 'Synthetic existing archive selection', folder: `https://drive.google.com/drive/folders/${archiveFolder}`, kind: 'google_drive_storage', expectedFolder: archiveFolder, readOnlyRecovery: true }
  ]
  for (const [index, flow] of flows.entries()) {
    if (index) dialog = await openDrive(page)
    if (flow.purpose === 'storage') {
      await dialog.getByRole('checkbox', { name: /Back up a folder/ }).uncheck()
      await dialog.getByRole('checkbox', { name: /Store backups in Drive/ }).check()
      observed.loseStorageOnce = true
    } else if (['restore', 'recovery'].includes(flow.purpose)) {
      await dialog.locator('.google-drive-advanced > summary').click()
      await dialog.getByLabel('Recovery connection role', { exact: true }).selectOption(flow.purpose)
    }
    await dialog.getByLabel('Connection name', { exact: true }).fill(flow.name)
    if (flow.folder) await dialog.locator('.google-drive-folder input').fill(flow.folder)
    await dialog.getByRole('button', { name: 'Add connection', exact: true }).click()
    if (flow.purpose === 'storage') {
      await dialog.getByRole('button', { name: 'Retry save', exact: true }).click()
      checks.push('uncertain-storage-save-reuses-request-key')
    }
    await dialog.waitFor({ state: 'hidden' })
    const body = observed.connections.at(-1)
    assert.match(body.idempotencyKey, /^[a-f0-9-]{36}$/)
    if (flow.purpose === 'storage') assert.deepEqual(body, observed.connections.at(-2))
    assert.ok(body.name === flow.name && body.kind === flow.kind && body.folderId === flow.expectedFolder && body.grantId === grants[0].id, 'The common connection form must reuse one account grant with the selected role and canonical folder.')
    assert.equal(body.restoreTarget === true, flow.restoreTarget === true)
    assert.equal(body.readOnlyRecovery === true, flow.readOnlyRecovery === true)
    assert.ok(!('password' in body) && !('accessToken' in body) && !('refreshToken' in body), 'Connection forms cannot submit raw Google credentials.')
    checks.push(`unified-${flow.purpose}-connection-form`)
  }
  dialog = await openDrive(page)
  await dialog.getByLabel('Connection name', { exact: true }).fill('Synthetic dual role')
  await dialog.getByRole('checkbox', { name: /Store backups in Drive/ }).check()
  await dialog.getByLabel('Source folder', { exact: true }).fill(sourceFolder)
  observed.rejectStorageOnce = true
  await dialog.getByRole('button', { name: 'Add connections', exact: true }).click()
  await dialog.getByText('Synthetic storage request was rejected before creating a folder.', { exact: true }).waitFor()
  assert.ok(await dialog.getByLabel('Connection name', { exact: true }).isDisabled(), 'The first saved role freezes the original selection.')
  await dialog.getByRole('button', { name: 'Continue', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const dual = observed.connections.slice(-3)
  assert.equal(dual.filter(body => body.kind === 'google_drive').length, 1, 'Finishing a partially saved selection cannot create the source again.')
  assert.equal(dual[1].idempotencyKey, dual[2].idempotencyKey)
  dual.splice(1, 1)
  assert.deepEqual(dual.map(body => [body.kind, body.folderId, body.grantId]), [['google_drive', sourceFolder, grants[0].id], ['google_drive_storage', 'new', grants[0].id]])
  assert.equal(observed.authorizations.length, 0, 'Reusing a connected account for both roles cannot start OAuth again.')
  checks.push('one-account-both-typed-connections-partial-save-no-duplicate-source-or-oauth')

  async function enterStorageDraft() {
    const add = await openDrive(page)
    await add.getByRole('checkbox', { name: /Back up a folder/ }).uncheck()
    await add.getByRole('checkbox', { name: /Store backups in Drive/ }).check()
    await add.getByLabel('Connection name', { exact: true }).fill('Synthetic storage resumed after reload')
    await add.getByRole('button', { name: 'Add connection', exact: true }).click()
    return add
  }
  observed.loseStorageOnce = true
  dialog = await enterStorageDraft()
  await dialog.getByRole('button', { name: 'Retry save', exact: true }).waitFor()
  await page.reload({ waitUntil: 'domcontentloaded' })
  dialog = await enterStorageDraft()
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(observed.connections.at(-1), observed.connections.at(-2))
  checks.push('same-storage-draft-retains-request-key-after-reload')

  await page.locator('.page-header').getByRole('button', { name: 'Drive recovery', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'Google Drive recovery', exact: true })
  await panel.getByRole('link', { name: 'Save recovery key' }).waitFor()
  assert.equal(await panel.getByRole('link', { name: 'Save recovery key' }).getAttribute('href'), '/api/v1/google-drive/recovery-key')
  await panel.locator('.google-drive-recovery-content > .google-drive-recovery > summary').click()
  await panel.locator('.google-drive-catalog-controls select').selectOption(previousStorage)
  await panel.getByRole('button', { name: 'Browse archives', exact: true }).click()
  const importButton = panel.getByRole('button', { name: 'Verify and import', exact: true })
  await importButton.waitFor();assert.ok(await importButton.isDisabled(), 'Archive import requires explicit trust acknowledgement.')
  await panel.getByRole('button', { name: 'Next', exact: true }).click()
  await panel.getByText('Synthetic second-page snapshot', { exact: true }).waitFor()
  assert.equal(observed.catalog.at(-1).pageToken, 'next+synthetic/page=')
  await panel.getByRole('button', { name: 'Previous', exact: true }).click()
  await panel.getByText('Synthetic database snapshot', { exact: true }).waitFor()
  assert.equal(observed.catalog.at(-1).pageToken, null)
  checks.push('catalog-explicit-trust-and-opaque-pagination')
  await panel.locator('.google-drive-trust input').check()
  await importButton.click()
  await panel.getByText('The import result is not confirmed.', { exact: false }).waitFor()
  assert.equal(observed.imports.length, 1)
  await panel.getByRole('button', { name: 'Refresh Google Drive connections', exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('.google-drive-panel .google-drive-refresh')?.disabled)
  assert.equal(observed.imports.length, 1, 'Reading updated Drive data must not automatically repeat an import.')
  await panel.getByRole('button', { name: 'Recover import result', exact: true }).click()
  await panel.getByRole('link', { name: 'Open snapshots', exact: true }).waitFor()
  assert.equal(observed.imports.length, 2)
  assert.deepEqual(observed.imports[1], observed.imports[0], 'Unknown import recovery must retain the original request key and exact selection.')
  checks.push('uncertain-import-explicit-same-key-recovery-no-auto-replay')
  await panel.getByRole('button', { name: 'Close dialog', exact: true }).click()

  await page.goto(base + '/plans', { waitUntil: 'domcontentloaded' })
  await page.locator('.page-header').getByRole('button', { name: 'Create plan', exact: true }).click()
  const plan = page.getByRole('dialog', { name: 'Create backup plan', exact: true })
  await plan.getByLabel('Backup source', { exact: true }).selectOption(sourceConnection)
  await plan.getByLabel('Backup storage', { exact: true }).selectOption(currentStorage)
  await plan.getByText('Google Drive folder:', { exact: false }).waitFor()
  assert.ok(!(await plan.innerText()).includes('undefined'))
  assert.equal(await plan.getByLabel('Backup storage', { exact: true }).locator(`option[value="${previousStorage}"]`).count(), 0, 'Read-only recovery storage must not be selectable for new backups.')
  await plan.getByRole('button', { name: 'Close dialog', exact: true }).click()
  checks.push('provider-neutral-backup-plan-labels-and-readonly-storage-exclusion')

  const claimTicket = 'gdc_' + 'a'.repeat(64)
  await page.goto(base + '/overview', { waitUntil: 'domcontentloaded' })
  observed.loseClaimOnce = true
  await page.goto(base + '/connections#google-drive=' + claimTicket)
  dialog = page.getByRole('dialog', { name: 'Add connection', exact: true })
  await dialog.getByText('Google account connection could not be confirmed.', { exact: false }).waitFor()
  await dialog.getByRole('button', { name: 'Refresh Google Drive connections', exact: true }).click()
  await dialog.getByText('Google account connected.', { exact: false }).waitFor()
  assert.ok(!new URL(page.url()).hash.includes('google-drive'), 'OAuth claim capability must be removed from the browser URL.')
  assert.deepEqual(observed.claims, [{ ticket: claimTicket }, { ticket: claimTicket }], 'Retry always claims the original ticket.')
  await page.reload()
  await page.locator('.page-header').getByRole('button', { name: 'Add connection', exact: true }).waitFor()
  assert.equal(observed.claims.length, 2, 'Reloading the clean callback URL cannot redeem the claim again.')
  assert.equal(observed.keyDownloads, 0, 'Recovery-key export must remain an explicit user action.')
  checks.push('oauth-return-retries-the-same-claim-and-scrubs-fragment')

  observed.ownerAccess = false
  await page.locator('.page-header').getByRole('button', { name: 'Add connection', exact: true }).click()
  dialog = page.getByRole('dialog', { name: 'Add connection', exact: true })
  await dialog.getByLabel('Connection type', { exact: true }).selectOption('google_drive')
  await dialog.getByText('Sign in with the owner account', { exact: false }).waitFor()
  assert.equal(await dialog.getByRole('link', { name: 'Save recovery key' }).count(), 0)
  assert.equal(await dialog.getByRole('button', { name: 'Connect with Google', exact: true }).count(), 0)
  observed.ownerAccess = true
  await dialog.getByRole('button', { name: 'Refresh Google Drive connections', exact: true }).click()
  await dialog.getByText('Connected Google account', { exact: true }).waitFor()
  checks.push('nonowner-status-hides-connect-and-recovery-key-controls')
  const navigated = page.waitForURL('https://accounts.google.com/**')
  await dialog.getByRole('button', { name: 'Connect another account', exact: true }).click()
  await navigated
  await page.getByRole('heading', { name: 'Synthetic Google approval boundary', exact: true }).waitFor()
  assert.equal(observed.authorizations.length, 1)
  assert.deepEqual(observed.authorizations[0], { purpose: 'account' })
  assert.equal(observed.googleNavigation.length, 1)
  assert.equal(new URL(observed.googleNavigation[0]).searchParams.get('redirect_uri'), base + '/api/v1/google-drive/oauth/callback')
  assert.equal(observed.unexpectedWrites.length, 0)
  checks.push('explicit-combined-account-oauth-to-synthetic-google-boundary')
  await page.goto(base + '/connections', { waitUntil: 'domcontentloaded' })
  dialog = await openDrive(page)
  await dialog.getByText('Manage connected accounts', { exact: true }).click()
  const linked = dialog.locator('.google-drive-linked .google-drive-authorize').filter({ hasText: 'Synthetic Drive archive storage' })
  await linked.getByRole('button', { name: 'Reconnect', exact: true }).click()
  await page.waitForURL('https://accounts.google.com/**')
  assert.deepEqual(observed.authorizations[1], { purpose: 'storage', reconnectGrantId: grants.find(g => g.purpose === 'storage').id })
  assert.equal(observed.authorizations.length, 2)
  checks.push('explicit-reconnect-targets-the-existing-storage-grant')
  // The isolated UI fixture has no executor. Queue a check without contacting Google.
  await page.goto(base + '/connections/' + currentStorage, { waitUntil: 'domcontentloaded' })
  const profile = page.locator('.profile-check')
  await profile.getByRole('button', { name: 'Test from API', exact: true }).waitFor()
  const queued = page.waitForResponse(response => response.url().endsWith('/worker-probe') && response.request().method() === 'POST')
  await profile.getByRole('button', { name: 'Test from worker', exact: true }).click()
  const accepted = await queued
  assert.equal(accepted.status(), 202)
  assert.equal((await accepted.json()).probe.status, 'queued')
  await profile.getByText(/Requested /).waitFor()
  assert.ok(await profile.getByRole('button', { name: 'Test from API', exact: true }).isEnabled())
  checks.push('queued-worker-check-independent-from-api')
}

async function main() {
  guard();await mkdir(directory, { recursive: true });await seed()
  let stop, browser
  try {
    stop = await startServer();browser = await chromium.launch()
    const bootstrap = await browser.newContext({ baseURL: base })
    const response = await bootstrap.request.post('/api/v1/auth/setup', { headers: { authorization: 'Bearer ' + readFileSync(process.env.STEELKEEP_TOKEN_FILE, 'utf8').trim() }, data: { name: 'Synthetic Drive UI owner', email: `drive-ui-${randomBytes(8).toString('hex')}@example.test`, password: randomBytes(24).toString('hex') } })
    assert.equal(response.status(), 201, 'The real disposable installation must create its synthetic owner through the actual API.')
    const storageState = await bootstrap.storageState();await bootstrap.close()
    for (const mobile of [false, true]) for (const theme of ['light', 'dark']) {
      const name = `${mobile ? 'mobile' : 'desktop'}-${theme}`
      const context = await browser.newContext({ baseURL: base, storageState, viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, colorScheme: theme })
      try {
        await context.addInitScript(theme => localStorage.setItem('steelkeep-theme', theme), theme)
        const observed = await installSyntheticGoogle(context), page = await context.newPage(), errors = [], assets = []
        page.on('pageerror', error => errors.push(error.message))
        page.on('response', response => { const url = response.url();if (/\/(?:assets|brandassets)\//.test(url)) assets.push({ url, status: response.status() }) })
        await page.goto('/connections', { waitUntil: 'domcontentloaded' })
        await page.locator('.page-header').getByRole('button', { name: 'Add connection', exact: true }).waitFor()
        assert.equal(await page.locator('.google-drive-panel').count(), 0, 'Drive must not occupy a detached always-visible panel.')
        await openDrive(page)
        const layout = await renderReady(page, theme, errors, assets)
        await page.screenshot({ path: `${directory}/${name}.png` })
        if (!mobile && theme === 'light') await workflows(page, observed)
        assert.equal(errors.length, 0, 'Functional flows must not produce uncaught browser errors.')
        assert.equal(observed.unexpectedWrites.length, 0)
        results.push({ name, layout, pngAssets: assets.filter(asset => asset.url.includes('/brandassets/')).length, forms: observed.connections.length, claims: observed.claims.length, importRequests: observed.imports.length, realGoogleRequests: 0, uncaughtErrors: errors.length })
      } finally { await context.close() }
    }
    assert.equal(results.length, 4)
    await require('./check-interface.cjs').checkInterface({ browser, base, storageState, installSyntheticGoogle, directory: directory + '/interface' })
    await captureDashboard({ browser, storageState })
    console.log('Google Drive UI passed four desktop/mobile theme captures and native forms, OAuth claim, catalog and uncertain-import controls; Google provider responses were synthetic.')
  } finally {
    await writeFile(`${directory}/results.json`, JSON.stringify({ commit: process.env.GITHUB_SHA, boundary: 'Real compiled application/auth/PostgreSQL; browser-intercepted Google provider endpoints and Drive connection writes; no real Google account or native-recovery claim.', checks, cases: results }, null, 2))
    if (browser) await browser.close()
    if (stop) await stop()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
