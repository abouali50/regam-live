'use strict';
// The pages themselves, in a real browser: what the studio and a viewer see once a live is over.
// Needs the project's Playwright with its Chromium (or CHROMIUM_PATH set to a Chrome on the machine).
// The video server is a stand-in that only says whether the room is on air: no picture or sound is tested here.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

test('the comments of a live leave the studio and the room once it is over', { timeout: 60000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'regam-live-pages-'));
  const password = randomUUID();
  await writeFile(join(dir, 'db.json'), JSON.stringify({ rooms: [{ slug: 'main', title: 'Studio', ownerId: 'admin', slow: 3, banned: {} }] }));
  let onAir = false;
  const media = createServer((req, res) => {
    if (req.url.startsWith('/v3/paths/list')) return res.end(JSON.stringify({ items: onAir ? [{ name: 'air_main', available: true }] : [] }));
    res.writeHead(404).end();
  });
  media.listen(0, '127.0.0.1');
  await once(media, 'listening');
  const relay = 'http://127.0.0.1:' + media.address().port;
  const app = spawn(process.execPath, [join(__dirname, '..', 'server.js')], {
    env: { PORT: '0', LISTEN_HOST: '127.0.0.1', DATA_DIR: dir, REC_DIR: join(dir, 'recordings'), ADMIN_PASSWORD: password, SECRET: randomUUID() + randomUUID(),
      OPENING_OFF: '1', MTX_API: relay, MTX_RTC: relay, MTX_HLS: relay, WIPE_AFTER_MS: '1500' },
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
  browser = await require('playwright').chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  const page = async () => {
    const p = await browser.newPage({ locale: 'fr-FR' });
    p.setDefaultTimeout(15000);
    await p.addInitScript(() => { try { localStorage.setItem('regam.chat', 'open'); } catch { /* the page still works */ } });      // the comments unfolded, as for somebody who opened them before
    await p.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));      // nothing outside the test
    return p;
  };
  const comments = (p) => p.locator('#chat .msg').count();

  const studio = await page();
  await studio.goto(base + '/studio');
  await studio.fill('#pw', password);
  await studio.click('#loginForm button[type=submit]');
  onAir = true;
  await studio.waitForSelector('#liveBadge.on');
  const viewer = await page();
  await viewer.goto(base + '/r/main');
  await viewer.waitForSelector('#liveBadge.on');

  await studio.fill('.composer input', 'Bienvenue à tous');
  await studio.click('.composer button[type=submit]');
  await viewer.waitForSelector('#chat .msg');
  assert.equal(await comments(studio), 1);
  assert.equal(await comments(viewer), 1);

  // the live ends: a moment later its comments are gone from the studio, from the page still open, and for who comes next
  onAir = false;
  await studio.waitForSelector('#liveBadge.off');
  await studio.waitForFunction(() => document.querySelectorAll('#chat .msg').length === 0);
  await viewer.waitForFunction(() => document.querySelectorAll('#chat .msg').length === 0);
  const next = await page();
  await next.goto(base + '/r/main');
  await next.waitForSelector('#offline');
  await next.waitForTimeout(800);
  assert.equal(await comments(next), 0);
});
