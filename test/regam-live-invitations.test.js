'use strict';
// REGAM Live, independent functional review of PR #4 (4be1a69).
// Save as test/regam-live-invitations.test.js in a development checkout.
// Use the project's npm dependencies + Playwright Chromium, or set CHROMIUM_PATH.
// Run with node --test test/regam-live-invitations.test.js
// Local temporary db, real Studio and viewer JS, real Node application and WS.
// The video server reports availability only. This does not test audio or video.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const browserOptions = { timeout: 30000 };

async function fixture(t, pub) {
  // The waiting room requires an HLS pass. The room-wide code is disabled.
  // Every scheduled meeting has a code of its own. All data below is synthetic.
  const dir = await mkdtemp(join(tmpdir(), 'regam-scheduled-'));
  const password = randomUUID();
  const session = { id: 's0123456789', title: 'Meeting', code: '045381', pub, at: Date.now() + 60000, end: Date.now() + 3600000 };
  const room = { slug: 'main', title: 'Studio', ownerId: 'admin', slow: 3, banned: {}, gate: true, sessions: [session] };
  await writeFile(join(dir, 'db.json'), JSON.stringify({ rooms: [room] }));
  let on = false;
  const media = createServer((req, res) => {
    if (req.url.startsWith('/v3/paths/list')) return res.end(JSON.stringify({ items: on ? [{ name: 'air_main', available: true }] : [] }));
    res.writeHead(404).end();
  });
  media.listen(0, '127.0.0.1');
  await once(media, 'listening');
  const relay = 'http://127.0.0.1:' + media.address().port;
  const app = spawn(process.execPath, [join(__dirname, '..', 'server.js')], {
    env: { PORT: '0', LISTEN_HOST: '127.0.0.1', DATA_DIR: dir, REC_DIR: join(dir, 'recordings'),
      ADMIN_PASSWORD: password, SECRET: randomUUID() + randomUUID(), OPENING_OFF: '1', MTX_API: relay, MTX_RTC: relay, MTX_HLS: relay },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(app, 'close');
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    app.kill();
    await closed;
    media.close();
    await rm(dir, { recursive: true, force: true });
  });
  const [line] = await once(app.stdout, 'data', { signal: AbortSignal.timeout(6000) });
  const base = 'http://127.0.0.1:' + line.toString().match(/listening on :(\d+)/)[1];
  async function page() {
    browser ||= await require('playwright').chromium.launch({ executablePath: process.env.CHROMIUM_PATH,
      args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
    const p = await browser.newPage({ locale: 'fr-FR' });
    p.setDefaultTimeout(7500);
    await p.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    return p;
  }
  return { base, page, password, room, session, start: () => { on = true; } };
}

for (const pub of [false, true]) {
  test('scheduled ' + (pub ? 'public' : 'private') + ' invitation works without a room-wide code', browserOptions, async (t) => {
    const { base, page, password, session, start } = await fixture(t, pub);
    const studio = await page();
    // Capture the real button's clipboard payload without touching the machine's clipboard.
    await studio.addInitScript(() => { navigator.clipboard.writeText = async (text) => { window.copied = text; }; });
    await studio.goto(base + '/studio');
    await studio.fill('#pw', password);
    await studio.click('#loginForm button[type=submit]');
    await studio.click('#sideNav button[data-tab=agenda]');
    await studio.locator('#sessList .sess-card').filter({ hasText: session.title }).getByRole('button', { name: /Copier/i }).click();
    const text = await studio.evaluate(() => window.copied);
    assert.ok(text.includes(session.title));
    const invitation = new URL(text.match(/https?:\/\/\S+/)[0]);
    assert.equal(invitation.origin, base);
    assert.equal(invitation.searchParams.get('code'), session.code);
    const guest = await page();
    start();
    await studio.waitForSelector('#liveBadge.on');
    await guest.goto(invitation.href);
    await guest.waitForSelector('#liveBadge.on');
    assert.equal(await guest.isVisible('#offline'), false);
    assert.equal(await guest.isVisible('#codeDlg'), false);
    assert.equal(await guest.isVisible('#knockBtn'), false);
  });
}

for (const pub of [false, true]) {
  test('waiting to live, ' + (pub ? 'public' : 'private') + ' meeting, delayed successful media pass', browserOptions, async (t) => {
    const { base, page, session, start } = await fixture(t, pub);
    const guest = await page();
    const frames = [];
    let release, seen, received;
    const pending = new Promise((resolve) => { release = resolve; });
    const onAir = new Promise((resolve) => { seen = resolve; });
    const gotPass = new Promise((resolve) => { received = resolve; });
    guest.on('websocket', (ws) => ws.on('framereceived', ({ payload }) => {
      const msg = JSON.parse(payload);
      for (const e of msg.t === 'batch' ? msg.ev : [msg]) {
        if (e.t === 'init') frames.push({ type: 'init', live: e.live, needPass: e.needPass });
        if (e.t === 'live') {
          frames.push({ type: 'live', live: e.on });
          if (e.on) seen();
        }
      }
    }));
    // Only delay the response. The application actually checks admission.
    await guest.route('**/api/pass?*', async (route) => {
      const response = await route.fetch();
      received(response.status());
      await pending;
      await route.fulfill({ response });
    });
    try {
      await guest.goto(base + '/r/main?code=' + session.code, { waitUntil: 'domcontentloaded' });
      assert.equal(await gotPass, 200);
      assert.deepEqual(frames[0], { type: 'init', live: false, needPass: true });
      start();
      await onAir;
      await guest.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const finished = guest.waitForResponse('**/api/pass?*');
      release();
      assert.equal((await finished).status(), 200);
    } finally { release(); }

    // Sample after the reply has been processed and a full media status poll
    // has elapsed. A transient 'live' just before the reply is insufficient.
    await new Promise((resolve) => setTimeout(resolve, 2450));
    const status = await guest.evaluate(() => ({
      live: document.getElementById('liveBadge').classList.contains('on'),
      waiting: !document.getElementById('offline').hidden,
    }));
    t.diagnostic(JSON.stringify({ frames, pass: 200, status }));
    assert.equal(frames.at(-1).live, true, 'the server still reports a live meeting');
    assert.deepEqual(status, { live: true, waiting: false }, 'after admission, show the latest broadcast state');
  });
}
