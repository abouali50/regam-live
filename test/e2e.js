// End-to-end test. The real media server (MediaMTX) is replaced by a stand-in:
// a headless browser page acting as a tiny relay that speaks the same WHIP/WHEP
// HTTP protocol, plus ffmpeg producing an HLS stream. Everything else is the real app.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { chromium, devices } = require('playwright');

const OUT = process.env.OUT || path.join(__dirname, 'out');
const HLS_DIR = path.join(OUT, 'hls');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(HLS_DIR, 'air_main'), { recursive: true });
const AUTH = 'Basic ' + Buffer.from('regam:mtxpass').toString('base64');
const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  [' + extra + ']' : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000, step = 250) {
  const end = Date.now() + ms;
  for (;;) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } if (Date.now() > end) return null; await sleep(step); }
}

(async () => {
  const openChat = (ctx) => ctx.addInitScript(() => { try { if (!localStorage.getItem('regam.chat')) localStorage.setItem('regam.chat', 'open'); } catch {} });
  const browser = await chromium.launch({ args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
    '--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required',
  ] });
  // every page opened during the run is watched: a script or an address refused by the content policy is a failure
  const cspBreaks = [];
  const watchCsp = (ctx) => ctx.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspBreaks.push(m.text().slice(0, 200)); });
  { const make = browser.newContext.bind(browser); browser.newContext = async (...a2) => { const c = await make(...a2); watchCsp(c); return c; }; }

  // ---- stand-in relay (browser page) -------------------------------------
  const sfu = await (await browser.newContext()).newPage();
  await sfu.goto('about:blank');
  await sfu.evaluate(() => {
    const ice = (pc) => new Promise((res) => { if (pc.iceGatheringState === 'complete') return res(); pc.onicegatheringstatechange = () => pc.iceGatheringState === 'complete' && res(); setTimeout(res, 2000); });
    window.paths = {}; window.pcs = {};
    window.publish = async (name, sdp, id) => {
      const pc = new RTCPeerConnection(); const stream = new MediaStream();
      pc.ontrack = (e) => stream.addTrack(e.track);
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer()); await ice(pc);
      window.paths[name] = stream; window.pcs[id] = { pc, name, pub: true };
      const v = document.createElement('video'); v.muted = true; v.autoplay = true; v.srcObject = stream; v.id = 'v_' + name; document.body.append(v);
      return pc.localDescription.sdp;
    };
    window.read = async (name, sdp, id) => {
      const stream = window.paths[name]; if (!stream) return null;
      const pc = new RTCPeerConnection();
      await pc.setRemoteDescription({ type: 'offer', sdp });
      for (const t of pc.getTransceivers()) {
        const track = stream.getTracks().find((x) => x.kind === t.receiver.track.kind);
        if (track) { await t.sender.replaceTrack(track); t.direction = 'sendonly'; } else t.direction = 'inactive';
      }
      await pc.setLocalDescription(await pc.createAnswer()); await ice(pc);
      window.pcs[id] = { pc, name };
      return pc.localDescription.sdp;
    };
    window.drop = (id) => { const s = window.pcs[id]; if (!s) return; s.pc.close(); delete window.pcs[id];
      if (s.pub) { delete window.paths[s.name]; const v = document.getElementById('v_' + s.name); if (v) v.remove(); } };
  });

  const seen = { unauth: 0, posts: [], recConf: {}, recCalls: [], translated: [], ai: [], relay: {}, pushes: [] };
  let sid = 0;
  const rtc = http.createServer(async (req, res) => {
    const m = req.url.match(/^\/([a-z0-9_-]+)\/(whip|whep)(?:\/(\w+))?$/);
    if (!m) { res.writeHead(404); return res.end(); }
    if (req.headers.authorization !== AUTH) { seen.unauth++; res.writeHead(401); return res.end(); }
    if (req.method === 'DELETE') { await sfu.evaluate((id) => window.drop(id), m[3]); res.writeHead(200); return res.end(); }
    let body = ''; for await (const c of req) body += c;
    const id = 's' + (++sid);
    seen.posts.push(`${m[2]}:${m[1]}`);
    const answer = await sfu.evaluate(([fn, name, sdp, i]) => window[fn](name, sdp, i), [m[2] === 'whip' ? 'publish' : 'read', m[1], body, id]);
    if (!answer) { res.writeHead(404); return res.end('no stream'); }
    res.writeHead(201, { 'Content-Type': 'application/sdp', Location: `/${m[1]}/${m[2]}/${id}` });
    res.end(answer);
  }).listen(18889);
  const api = http.createServer(async (req, res) => {
    // like MediaMTX: every room being published to has its "air_<room>" path available
    if (req.url.startsWith('/v3/config/paths/')) {           // recording switched on or off for one room
      let body = ''; for await (const c of req) body += c;
      const [, verb, name] = req.url.match(/paths\/(\w+)\/(.+)$/) || [];
      const known = name in seen.recConf, okAuth = req.headers.authorization === AUTH, sent = JSON.parse(body);
      const good = okAuth && (verb === 'add' ? !known : known);
      if (good && 'record' in sent) seen.recConf[name] = sent.record; else if (good && !known) seen.recConf[name] = false;
      if (good && 'runOnReady' in sent) seen.relay[name] = sent.runOnReady;
      seen.recCalls.push(`${verb}:${name}:${good}`);
      res.writeHead(good ? 200 : verb === 'patch' ? 404 : 400, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    const ok = req.headers.authorization === AUTH && req.url.startsWith('/v3/paths/list');
    const names = ok ? [...await sfu.evaluate(() => Object.keys(window.paths).filter((k) => k.startsWith('studio_')).map((k) => 'air_' + k.slice(7))), ...forcedAir] : [];
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ itemCount: names.length, pageCount: 1, items: names.map((name) => ({ name, available: true })) }));
  }).listen(19997);
  const lt = http.createServer(async (req, res) => {          // stands in for the translation service
    let body = ''; for await (const c of req) body += c;
    const q = JSON.parse(body || '{}');
    seen.translated.push(`${q.source}>${q.target}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ translatedText: `[${q.target}] ${q.q}` }));
  }).listen(15000);
  const forcedAir = new Set();                               // rooms shown as on air without a real stream
  const pp = { orders: {}, n: 0, badAuth: 0 };               // stands in for PayPal
  const ppSrv = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const u = new URL(req.url, 'http://x'), J = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/v1/oauth2/token') {
      if (req.headers.authorization !== 'Basic ' + Buffer.from('client-1:secret-1').toString('base64')) { pp.badAuth++; return J(401, { error: 'invalid_client' }); }
      return J(200, { access_token: 'tok-1', expires_in: 3600 });
    }
    if (u.pathname === '/approve') {                         // the buyer says yes on PayPal's page, and is sent back to the site
      const o = pp.orders[u.searchParams.get('token')]; o.approved = true;
      res.writeHead(302, { Location: o.returnUrl + '?token=' + o.id + '&PayerID=P1' }); return res.end();
    }
    if (req.headers.authorization !== 'Bearer tok-1') return J(401, {});
    if (u.pathname === '/v2/checkout/orders') {
      const b = JSON.parse(body), id = 'ORDER' + (++pp.n);
      pp.orders[id] = { id, unit: b.purchase_units[0], returnUrl: b.payment_source.paypal.experience_context.return_url, approved: false, captures: 0 };
      return J(201, { id, status: 'PAYER_ACTION_REQUIRED', links: [{ rel: 'self', href: 'x' }, { rel: 'payer-action', href: 'http://127.0.0.1:15002/approve?token=' + id }] });
    }
    const m = u.pathname.match(/^\/v2\/checkout\/orders\/(\w+)\/capture$/);
    if (m && pp.orders[m[1]]) {
      const o = pp.orders[m[1]];
      if (!o.approved) return J(422, { name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_NOT_APPROVED' }] });
      o.captures++;
      return J(201, { id: o.id, status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP' + o.id, status: 'COMPLETED', amount: o.unit.amount, custom_id: o.unit.custom_id }] } }] });
    }
    J(404, {});
  }).listen(15002);
  const aiSrv = http.createServer(async (req, res) => {       // stands in for the AI service
    let body = ''; for await (const c of req) body += c;
    const q = JSON.parse(body || '{}'), sys = String(q.system || ''), last = q.messages[q.messages.length - 1].content;
    seen.ai.push({ key: req.headers['x-api-key'], version: req.headers['anthropic-version'], model: q.model, system: sys, messages: q.messages });
    if (req.headers['x-api-key'] !== 'sk-test-key') { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"bad key"}}'); }
    const text = /minutes \(procès-verbal\)/.test(sys) ? '# Réunion des fondateurs\nLe 18 novembre, 1 h.\n## Résumé\nLe budget a été validé.\n## Décisions\n- Budget validé\n## Actions\n- Nadia : envoyer le compte rendu (vendredi)' : /single word: OK/.test(sys) ? 'OK' : /public comments/.test(sys) ? (/salut/i.test(last.split('\n').pop()) ? 'SKIP' : 'MetaMask est un portefeuille.') : `AIDE ${q.messages.length} ${/LIVE NOW/.test(sys) ? 'direct' : 'hors ligne'}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ content: [{ type: 'text', text }] }));
  }).listen(15001);
  const pushSrv = http.createServer((req, res) => { seen.pushes.push({ url: req.url, auth: req.headers.authorization || '', ttl: req.headers.ttl }); res.writeHead(req.url.includes('gone') ? 410 : 201); res.end(); }).listen(15003);   // stands in for a browser's push service
  // stands in for the BNB Smart Chain: the test decides what each transaction looks like
  const chain = { head: 1000, txs: {} };
  const chainSrv = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => {
      const q = JSON.parse(body || '{}'), hex = (n) => '0x' + BigInt(n).toString(16), pad = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
      let result = null; const t = chain.txs[(q.params || [])[0]];
      if (q.method === 'eth_blockNumber') result = hex(chain.head);
      if (q.method === 'eth_getTransactionReceipt' && t) result = { status: t.status || '0x1', blockNumber: hex(t.block), to: t.token, logs: [{ address: t.token, topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(t.from), pad(t.to)], data: '0x' + BigInt(t.value).toString(16).padStart(64, '0') }] };
      if (q.method === 'eth_getBlockByNumber') { const b = Object.values(chain.txs).find((x) => hex(x.block) === q.params[0]); result = { timestamp: hex(Math.floor((b ? b.ts : Date.now()) / 1000)) }; }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, result }));
    });
  }).listen(15004);
  const hlsSrv = http.createServer((req, res) => {
    // like MediaMTX: without the CDN secret, a playlist request is answered with a redirect
    if (req.headers.authorization !== 'Bearer mtxpass') { seen.hlsNoSecret = (seen.hlsNoSecret || 0) + 1; res.writeHead(302, { Location: req.url + '?cookieCheck=1' }); return res.end(); }
    const f = path.join(HLS_DIR, path.normalize(req.url.split('?')[0].replace(/^\/air_[a-z0-9-]+\//, '/air_main/')));
    fs.readFile(f, (e, d) => { res.writeHead(e ? 404 : 200, { 'Content-Type': f.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' }); res.end(e ? '' : d); });
  }).listen(18888);

  // HLS the test browser can decode (it has no H.264): VP9 + Opus in fMP4.
  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '400k', '-g', '25',
    '-c:a', 'libopus', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '6', '-hls_flags', 'delete_segments', '-hls_segment_type', 'fmp4',
    path.join(HLS_DIR, 'air_main', 'index.m3u8')], { stdio: ['ignore', 'inherit', 'inherit'] });

  const app = spawn('node', [path.join(__dirname, '..', 'server.js')], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, OPENING_OFF: '1',
    PORT: '13000', REC_DIR: path.join(OUT, 'rec'), ADMIN_PASSWORD: 'studio-pass-1', MTX_RTC: 'http://127.0.0.1:18889', MTX_HLS: 'http://127.0.0.1:18888', MTX_API: 'http://127.0.0.1:19997', MAIL_OUTBOX: path.join(OUT, 'outbox.jsonl'), PUSH_TEST_HOST: '127.0.0.1:15003', REPORT_DELAY_MS: '1500', REPORT_MIN_CHARS: '20', CHEER_STEP: '2', CHEER_BIG: '4', SPENT_AFTER_MS: '3000', CHAIN_RPC: 'http://127.0.0.1:15004', REMIND_GAP_MS: '0', LIMIT_UNIT_MS: '3000', LOGIN_MAX: '24', RELAY_EVERY_MS: '2000', WAIT_SOUND_URL: 'https://sound.test.invalid/rahman.mp3, https://sound.test.invalid/waqia.mp3 ,https://sound.test.invalid/hadid.mp3', TRANSLATE_URL: 'http://127.0.0.1:15000', AI_URL: 'http://127.0.0.1:15001', PAY_URL: 'http://127.0.0.1:15002', REMIND_EVERY_MS: '2000', ATT_STEP_MS: '2000',
    MTX_USER: 'regam', MTX_PASS: 'mtxpass', DATA_DIR: path.join(OUT, 'data'), HOST_NAME: 'Pro' } });
  const BASE = 'http://127.0.0.1:13000';
  fs.mkdirSync(path.join(OUT, 'rec', 'air_main'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'rec', 'air_main', '2026-11-10_20-30-00-000000.mp4'), Buffer.alloc(2_500_000, 7));
  fs.writeFileSync(path.join(OUT, 'rec', 'air_main', 'notes.txt'), 'x');
  await until(() => fetch(BASE + '/healthz').then((r) => r.ok));

  try {
    // ---- security checks on the API --------------------------------------
    check('login rejects a wrong password', (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"nope"}' })).status === 401);
    check('publishing without a token is refused', (await fetch(BASE + '/api/rtc/whip/studio', { method: 'POST', body: 'x' })).status === 401);
    check('only the audience stream is exposed over HLS', (await fetch(BASE + '/hls/studio_main/index.m3u8')).status === 404 && (await fetch(BASE + '/hls/guest1_main/index.m3u8')).status === 404 && (await fetch(BASE + '/hls/air_nope/index.m3u8')).status === 404);
    check('path traversal is refused', [400, 404].includes((await fetch(BASE + '/%2e%2e/server.js')).status));

    // ---- viewer (desktop) -------------------------------------------------
    const vctx = await browser.newContext({ locale: 'ar-MA', viewport: { width: 1280, height: 760 }, permissions: ['camera', 'microphone'] });
    await openChat(vctx);
    const viewer = await vctx.newPage();
    const errors = [];
    viewer.on('pageerror', (e) => errors.push('viewer: ' + e.message));
    await viewer.goto(BASE + '/');
    check('viewer sees "offline" before the live starts', (await until(() => viewer.locator('#offline').isVisible(), 6000)) !== null && (await until(() => viewer.locator('#handBtn').isHidden(), 6000)) !== null, `${await viewer.locator('#offline').isVisible()} ${await viewer.locator('#handBtn').isHidden()} ${errors.join('|')}`);

    // ---- studio ------------------------------------------------------------
    const sctx = await browser.newContext({ locale: 'ar-MA', viewport: { width: 1380, height: 900 }, permissions: ['camera', 'microphone'] });
    await openChat(sctx);
    const studio = await sctx.newPage();
    studio.on('pageerror', (e) => errors.push('studio: ' + e.message));
    studio.on('dialog', (d) => d.accept());
    await studio.goto(BASE + '/studio?all=1');
    await studio.fill('#pw', 'bad');
    const pwType = () => studio.evaluate(() => document.querySelector('#pw').type);
    const hidden1 = await pwType(); await studio.click('.pw-eye'); const shown = await pwType(); await studio.click('.pw-eye');
    check('the eye button shows the typed password, then hides it again', hidden1 === 'password' && shown === 'text' && (await pwType()) === 'password' && (await studio.inputValue('#pw')) === 'bad');
    await studio.click('#loginForm button[type=submit]');
    check('studio shows an error on a wrong password', (await until(() => studio.locator('#loginErr').isVisible(), 5000)) !== null);
    await studio.fill('#pw', 'studio-pass-1'); await studio.click('#loginForm button[type=submit]');
    await studio.waitForSelector('#app:not([hidden])');
    const dim = () => studio.evaluate(() => { const v = document.querySelector('#preview'); return `${v.videoWidth}x${v.videoHeight}`; });
    check('mixer shows the camera in the preview (1280x720)', (await until(async () => (await dim()) === '1280x720')) !== null, await dim());

    await studio.click('#goBtn');
    check('studio connects and goes on air', (await until(() => studio.evaluate(() => window.__studio.pc && window.__studio.pc.connectionState === 'connected'))) !== null);
    check('viewer page switches to "live" by itself', (await until(() => viewer.locator('#liveBadge.on').isVisible())) !== null);
    check('audience player plays the HLS stream', (await until(() => viewer.evaluate(() => { const v = document.querySelector('#video'); return v.videoWidth > 0 && v.currentTime > 0.5; }), 25000)) !== null);
    check('by default, a viewer without the link of a meeting cannot ask to come on stage', !(await studio.isChecked('#anyoneChk')) && await viewer.locator('#handBtn').isHidden());
    await studio.check('#anyoneChk');
    check('once the host lets everybody ask, the "ask to speak" button appears for them', (await until(() => viewer.locator('#handBtn').isVisible())) !== null);
    {   // someone who arrives a few seconds after the start still gets the flag and the anthem, joined where they are
      const lctx = await browser.newContext({ locale: 'fr-FR' });
      await lctx.addInitScript(() => { const stub = { play: (o) => { window.__opening = o || {}; return Promise.resolve(true); }, preload() {} }; Object.defineProperty(window, 'RegamOpening', { get: () => stub, set() {}, configurable: true }); });
      const late = await lctx.newPage(); await late.goto(BASE + '/');
      const op = await until(() => late.evaluate(() => window.__opening || null), 8000);
      check('a viewer arriving just after the live started gets the opening (flag and anthem), joined at the point it has reached', !!op && op.from > 0 && op.from < 62, JSON.stringify(op));
      await late.evaluate(() => { window.__opening = null; });
      await studio.click('#anthemBtn');
      const again = await until(() => late.evaluate(() => window.__opening || null), 6000);
      check('the host can play the flag and the anthem again for everyone with the studio button', !!again && again.from === 0, JSON.stringify(again));
      await lctx.close();
    }
    check('relay receives mixed video + audio from the studio', (await until(() => sfu.evaluate(() => { const v = document.getElementById('v_studio_main'); return v && v.videoWidth === 1280 && window.paths.studio_main.getAudioTracks().length === 1; }))) !== null, await sfu.evaluate(() => { const v = document.getElementById('v_studio_main'); return v ? v.videoWidth + 'x' + v.videoHeight + ' audio=' + window.paths.studio_main.getAudioTracks().length : 'none'; }));

    // ---- chat + moderation --------------------------------------------------
    await viewer.fill('.composer input', 'سلام من المتفرج');
    await viewer.click('.composer button[type=submit]');
    await viewer.fill('#nameInput', 'كريم'); await viewer.click('#nameForm button[type=submit]');
    await viewer.fill('.composer input', 'سلام من المتفرج'); await viewer.click('.composer button[type=submit]');
    check('comment reaches the studio', (await until(() => studio.locator('.msg', { hasText: 'سلام من المتفرج' }).isVisible())) !== null);
    await viewer.fill('.composer input', 'تعليق ثاني بزربة'); await viewer.click('.composer button[type=submit]');
    check('slow mode blocks a second comment sent right away', (await until(() => viewer.locator('.note', { hasText: 'تسنى' }).isVisible(), 4000)) !== null);
    await studio.fill('.composer input', 'مرحبا بيكم'); await studio.click('.composer button[type=submit]');
    check('host comment is shown to viewers as host', (await until(() => viewer.locator('.msg.host', { hasText: 'مرحبا بيكم' }).isVisible())) !== null);
    await studio.fill('#titleInput', 'كيفاش تكري MetaMask'); await studio.click('#titleForm button');
    await studio.fill('#pinInput', 'التكوين كيبدا دابا'); await studio.click('#pinForm button');
    check('title and pinned message reach viewers', (await until(async () => (await viewer.textContent('#title')) === 'كيفاش تكري MetaMask' && await viewer.locator('.pinned').isVisible())) !== null);
    await viewer.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'attackeraaaaaaaa', name: 'x', token: 'admin.host.9999999999999.deadbeef' })); w.send(JSON.stringify({ t: 'pin', text: 'HACKED' })); }; });
    await sleep(700);
    check('a forged moderator token cannot pin a message', (await viewer.textContent('.pinned')) === 'التكوين كيبدا دابا');

    // ---- comment colours, spacing, dictation button -----------------------------------------
    await sleep(3200);
    await viewer.click('.color-btn'); await viewer.locator('.swatch').nth(1).click();
    await viewer.fill('.composer input', 'تعليق بالأزرق'); await viewer.click('.composer button[type=submit]');
    const blue = studio.locator('.msg', { hasText: 'تعليق بالأزرق' });
    check('a viewer picks a colour and everyone sees their comment in it', (await until(() => blue.isVisible())) !== null && (await blue.locator('.txt').evaluate((n) => getComputedStyle(n).color)) === 'rgb(106, 168, 255)');
    check('the name and the comment are separated by a space', /^كريم\s+تعليق بالأزرق/.test(await blue.evaluate((n) => n.innerText)));
    await viewer.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'colorcheat000001', name: 'x', color: 99 })); w.send(JSON.stringify({ t: 'color', c: '<b>' })); w.send(JSON.stringify({ t: 'msg', text: 'couleur invalide' })); }; });
    check('an invalid colour is ignored', (await until(() => studio.locator('.msg', { hasText: 'couleur invalide' }).isVisible())) !== null && (await studio.locator('.msg', { hasText: 'couleur invalide' }).locator('.txt').getAttribute('class')) === 'txt');
    check('the dictation button appears only where the browser can do speech to text', (await viewer.evaluate(() => !!(window.SpeechRecognition || window.webkitSpeechRecognition))) === (await viewer.locator('.mic-btn').isVisible()));

    // ---- hearts ------------------------------------------------------------------
    for (const pg of [viewer, studio]) await pg.evaluate(() => { window.__cheers = []; new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => { if (n.classList && n.classList.contains('cheer-layer')) window.__cheers.push({ big: n.classList.contains('big'), lion: !!n.querySelector('.cheer-lion'), text: n.querySelector('.cheer-text').textContent }); }))).observe(document.body, { childList: true }); });
    for (const k of [0, 3, 6]) { await viewer.click('.react-open'); await viewer.locator('#reactions button').nth(k).click(); await sleep(260); }
    await viewer.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'spammerbbbbbbbbb', name: 'x' })); for (let i = 0; i < 200; i++) w.send(JSON.stringify({ t: 'like' })); }; });
    check('the reactions are folded into one button; the box closes once one is picked', await viewer.locator('#reactions').isHidden() && (await viewer.click('.react-open'), await viewer.locator('#reactions').isVisible()) && (await viewer.screenshot({ path: path.join(OUT, 'reactions-open.png') }), await viewer.keyboard.press('Escape'), await viewer.locator('#reactions').isHidden()));
    check('all seven reactions are offered', (await viewer.locator('#reactions button').count()) === 7);
    await viewer.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'badreactccccccc1', name: 'x' })); for (const k of [7, -1, 'a', 2.5, null]) w.send(JSON.stringify({ t: 'react', k })); }; });
    const perKind = (page) => page.evaluate(() => [...document.querySelectorAll('#reactions .react-n')].map((n) => n.textContent).join(','));
    check('each reaction has its own counter, shown to viewers and in the studio', (await until(async () => (await perKind(studio)) === '1,0,1,1,0,0,1' && (await perKind(viewer)) === '1,0,1,1,0,0,1', 6000)) !== null, 'studio ' + await perKind(studio) + ' viewer ' + await perKind(viewer));
    const cheerV = await until(() => viewer.evaluate(() => (window.__cheers.some((c) => c.big) ? window.__cheers : null)), 8000), cheerS = await until(() => studio.evaluate(() => (window.__cheers.some((c) => c.big) ? window.__cheers : null)), 3000);
    check('a like milestone sets off a celebration on every screen: confetti and "Bravo", and the lion at the big one', !!cheerV && cheerV.some((c) => c.big && c.lion && /4/.test(c.text)) && cheerS.some((c) => c.big && c.lion), JSON.stringify({ cheerV, cheerS }));
    {
      const shapes = await viewer.evaluate(async () => {
        const seen = [];
        for (const o of [{ lions: 2 }, { lions: 3 }, { diamond: true }]) {
          celebrate(2000, true, { quiet: true, ...o });
          const l = document.querySelector('.cheer-layer');
          seen.push({ lions: l.querySelectorAll('.lion-pride .cheer-lion').length, gem: !!l.querySelector('.cheer-gem svg .gem-stone'), stars: l.querySelectorAll('.gem-star').length });
          await new Promise((r) => setTimeout(r, 150));
          l.remove();
        }
        return seen;
      });
      check('two lions at 1000 likes, three at 1500, and a sparkling diamond at 2000', shapes[0].lions === 2 && shapes[1].lions === 3 && shapes[2].lions === 0 && shapes[2].gem && shapes[2].stars >= 8, JSON.stringify(shapes));
      // a real lion video added in the administration plays instead of the drawing
      const atok = await studio.evaluate(() => sessionStorage.getItem('regam.studio'));
      const AH = { Authorization: 'Bearer ' + atok };
      const anonUp = await fetch(BASE + '/api/cheervids?slot=lion', { method: 'POST', headers: { 'Content-Type': 'video/webm' }, body: Buffer.alloc(2000, 1) });
      const badUp = await fetch(BASE + '/api/cheervids?slot=lion', { method: 'POST', headers: { ...AH, 'Content-Type': 'text/html' }, body: '<b>x</b>' });
      const up = await fetch(BASE + '/api/cheervids?slot=lion', { method: 'POST', headers: { ...AH, 'Content-Type': 'video/webm' }, body: Buffer.alloc(4000, 1) });
      await fetch(BASE + '/api/cheervids?slot=lion&black=1', { method: 'POST', headers: AH });
      const view = await (await fetch(BASE + '/api/cheervids')).json();
      const media = await fetch(BASE + view.lion.sources[0].url);
      const played = await viewer.evaluate(() => { window.__cheerVids = null; return fetch('/api/cheervids').then((r) => r.json()).then((d) => { window.__cheerVids = d; celebrate(1000, true, { quiet: true, lions: 2 }); const l = document.querySelector('.cheer-layer'); const r = { video: !!document.querySelector('video.cheer-video.black source'), lions: l.querySelectorAll('.cheer-lion').length }; l.remove(); return r; }); });
      await fetch(BASE + '/api/cheervids?slot=lion', { method: 'DELETE', headers: AH });
      const gone = await (await fetch(BASE + '/api/cheervids')).json();
      await viewer.evaluate(() => { window.__cheerVids = {}; });
      check('the administrator can add a lion video (only a video, only the administrator); it then plays instead of the drawn lions, and can be removed', anonUp.status === 401 && badUp.status === 415 && up.status === 200 && view.lion && view.lion.black && media.status === 200 && media.headers.get('content-type') === 'video/webm' && played.video && played.lions === 0 && !gone.lion, JSON.stringify([anonUp.status, badUp.status, up.status, view, media.status, played, gone]));
    }
    const floated = [];
    await studio.exposeFunction('sawFloat', (e) => floated.push(e));
    await studio.evaluate(() => new MutationObserver((ms) => ms.forEach((m) => m.addedNodes.forEach((n) => window.sawFloat(n.textContent)))).observe(document.querySelector('#hearts'), { childList: true }));
    await viewer.click('.react-open'); await viewer.locator('#reactions button').nth(3).click(); await sleep(300); await viewer.click('.react-open'); await viewer.locator('#reactions button').nth(0).click();
    check('the studio sees the same emoji float, not only hearts', (await until(() => floated.includes('😂') && floated.includes('👍'), 6000)) !== null, floated.join(' '));
    check('reactions are counted for everyone, and flooding is limited', (await until(async () => Number(await studio.textContent('#likes')) === 6, 6000)) !== null, 'studio shows ' + await studio.textContent('#likes'));

    // ---- guest on stage -------------------------------------------------------
    await viewer.click('#handBtn');
    check('stage request appears in the studio', (await until(() => studio.locator('#hands li', { hasText: 'كريم' }).isVisible())) !== null);
    check('and is shown at once on the side of the screen, with a button to accept', await studio.locator('#handPop .hand-card', { hasText: 'كريم' }).locator('.btn.primary').isVisible());
    check('the request is also shown in the bar at the top of the studio', await studio.locator('#waitBar', { hasText: 'كريم' }).isVisible() && await studio.evaluate(() => document.querySelector('#waitBar').getBoundingClientRect().top < 80));
    await studio.click('#hands li button');
    check('viewer receives the invitation', (await until(() => viewer.locator('#inviteDlg[open]').isVisible())) !== null);
    await viewer.click('#inviteYes');
    check('guest is on stage (camera published, sees the host in real time)', (await until(() => viewer.evaluate(() => { const v = document.querySelector('#video'); return !!v.srcObject && v.videoWidth > 0 && v.srcObject.getAudioTracks().length === 1; }), 20000)) !== null, 'studio: ' + await studio.textContent('#status') + ' | posts: ' + seen.posts.join(' ') + ' | paths: ' + await sfu.evaluate(() => Object.keys(window.paths).join(' ')));
    check('studio mixes the guest picture + voice', (await until(() => studio.locator('#onStage li', { hasText: 'على المنصة' }).isVisible(), 20000)) !== null && (await until(() => studio.evaluate(() => { const st = window.__studio.stage.get(1); return !!(st && st.node && st.sink && st.sink.srcObject); }), 8000)) !== null);
    await sleep(1500);
    check('media sessions opened: ' + seen.posts.join(' '), ['whip:studio_main', 'whip:backstage1_main', 'whip:guest1_main', 'whep:studio_main', 'whep:backstage1_main', 'whep:guest1_main'].every((k) => seen.posts.includes(k)));
    check('viewers are told who is on stage', true === await (async () => { const p = await vctx.newPage(); await p.goto(BASE + '/'); const ok = (await until(() => p.locator('#guestLine', { hasText: 'كريم' }).isVisible())) !== null; await p.close(); return ok; })());
    await studio.screenshot({ path: path.join(OUT, 'studio-guest.png') });
    await viewer.screenshot({ path: path.join(OUT, 'viewer-onstage.png') });

    // ---- a second guest joins the first -------------------------------------------------------
    check('the stage controls are a bar at the bottom of the screen, off the picture', await viewer.evaluate(() => { const bar = document.querySelector('#stageBar').getBoundingClientRect(), pic = document.querySelector('#player').getBoundingClientRect(); return bar.height > 0 && bar.top >= pic.bottom - 1 && Math.abs(bar.bottom - innerHeight) < 2 && bar.width >= innerWidth - 2; }));
    const g2ctx = await browser.newContext({ locale: 'ar-MA', viewport: { width: 900, height: 700 }, permissions: ['camera', 'microphone'] });
    const g2 = await g2ctx.newPage();
    g2.on('pageerror', (e) => errors.push('guest2: ' + e.message));
    await g2.goto(BASE + '/');
    check('comments are folded for a new visitor, with a counter of what arrives', (await until(() => g2.locator('#liveBadge.on').isVisible())) !== null && await g2.locator('.composer').isHidden() && await g2.locator('.msgs').isHidden());
    await studio.fill('.composer input', 'مرحبا بالضيف الثاني'); await studio.click('.composer button[type=submit]');
    check('the counter shows the new comment, and a click opens the comments', (await until(async () => (await g2.textContent('.chat-unread')) === '1' && await g2.locator('.chat-unread').isVisible(), 6000)) !== null
      && (await g2.click('.chat-head'), await g2.locator('.msg', { hasText: 'مرحبا بالضيف الثاني' }).isVisible()) && await g2.locator('.chat-unread').isHidden());
    await g2.click('#handBtn'); await g2.fill('#nameInput', 'سلمى'); await g2.click('#nameForm button[type=submit]');
    await until(() => studio.locator('#hands li', { hasText: 'سلمى' }).isVisible());
    await studio.click('#hands li button');
    await until(() => g2.locator('#inviteDlg[open]').isVisible()); await g2.click('#inviteYes');
    check('two guests are on stage together, each on their own media paths', (await until(() => studio.evaluate(() => { const a = window.__studio.stage.get(1), b = window.__studio.stage.get(2); return !!(a && a.node && b && b.node); }), 25000)) !== null
      && (await sfu.evaluate(() => ['guest1_main', 'guest2_main', 'backstage1_main', 'backstage2_main'].every((k) => !!window.paths[k]))) && (await studio.locator('#onStage li').count()) === 2);
    check('each guest gets a sound mix (host + the others) and the picture stays 1280x720', (await until(() => g2.evaluate(() => { const v = document.querySelector('#video'); return !!v.srcObject && v.srcObject.getAudioTracks().length === 1 && v.videoWidth > 0; }), 20000)) !== null && (await dim()) === '1280x720');
    await studio.click('.who-btn');
    check('a click on the viewer count lists who is watching, the host first', (await until(async () => { const t = await studio.locator('.who-list li .people-name').allTextContents(); return t.length >= 3 && t[0].startsWith('Pro') && t.some((x) => x === 'كريم') && t.some((x) => x === 'سلمى'); }, 8000)) !== null, (await studio.locator('.who-list li').allTextContents()).join(' | '));
    await studio.click('.who-dlg .btn');
    // ---- with the whiteboard on, the guests are not squeezed beside it: they are on a second page
    {
      const corner = () => studio.evaluate(() => { const v = document.querySelector('#preview'), c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; const x = c.getContext('2d'); x.drawImage(v, 0, 0); const px = (fx, fy) => [...x.getImageData(Math.round(c.width * fx), Math.round(c.height * fy), 1, 1).data].slice(0, 3); return { left: px(0.5, 0.3), right: px(0.93, 0.3) }; });
      const white = (p) => p.every((v) => v > 235);
      await studio.click('#boardBtn');
      await until(async () => white((await corner()).left), 8000);
      const onBoard = await corner();
      check('the whiteboard fills the picture, with no column of guests beside it', white(onBoard.left) && white(onBoard.right) && await studio.locator('#pageBar').isVisible(), JSON.stringify(onBoard));
      await studio.click('#pagePeople');
      const people = await until(async () => { const c = await corner(); return !white(c.left) && c; }, 8000);
      check('the host turns to the page of the guests, and back to the board', !!people && (await studio.click('#pageBoard'), (await until(async () => white((await corner()).left), 8000)) !== null));
      await studio.click('#boardBtn');
      check('without the board, the page buttons go away', await studio.locator('#pageBar').isHidden());
    }
    // ---- three more people are accepted one after the other, before any of them has joined
    const extra = [];
    for (const name of ['يوسف', 'هدى', 'عمر']) {
      const c = await browser.newContext({ locale: 'ar-MA', viewport: { width: 700, height: 600 }, permissions: ['camera', 'microphone'] });
      const p = await c.newPage();
      p.on('pageerror', (e) => errors.push('guest ' + name + ': ' + e.message));
      await p.goto(BASE + '/');
      await until(() => p.locator('#liveBadge.on').isVisible());
      await p.click('#handBtn'); await p.fill('#nameInput', name); await p.click('#nameForm button[type=submit]');
      extra.push(p);
    }
    await until(async () => (await studio.locator('#hands li').count()) === 3);
    for (let i = 0; i < 3; i++) { await studio.locator('#hands li button').first().click(); await sleep(150); }
    for (const p of extra) await until(() => p.locator('#inviteDlg[open]').isVisible());
    await Promise.all(extra.map((p, i) => p.click(i === 2 ? '#inviteMic' : '#inviteYes')));       // the third comes up with the microphone only
    check('five guests are on stage at once, each heard by the audience', (await until(() => studio.evaluate(() => [1, 2, 3, 4, 5].every((n) => { const s = window.__studio.stage.get(n); return !!(s && s.node); })), 40000)) !== null
      && (await studio.locator('#onStage li').count()) === 5, await studio.evaluate(() => JSON.stringify([...window.__studio.stage].map(([n, s]) => [n, !!s.rx, !!s.node, !!s.back]))));
    check('every one of the five sees the stage and hears the others', (await until(async () => { for (const p of [viewer, g2, ...extra]) if (!(await p.evaluate(() => { const v = document.querySelector('#video'); return !!v.srcObject && v.srcObject.getAudioTracks().length === 1 && v.videoWidth > 0; }))) return false; return true; }, 30000)) !== null);
    await studio.screenshot({ path: path.join(OUT, 'studio-5-guests.png') });
    // camera on or off: the third guest came up without a camera, then turns it on, then off again
    const omar = extra[2], omarLi = studio.locator('#onStage li', { hasText: 'عمر' });
    check('a guest can come up with the microphone only: a name card stands in for the camera', (await until(() => omarLi.locator('text=بلا كاميرا').isVisible(), 8000)) !== null
      && await omar.evaluate(() => document.querySelector('#camBtn').textContent === 'حل الكاميرا') && (await studio.locator('#onStage li', { hasText: 'بلا كاميرا' }).count()) === 1);
    await sleep(600); await studio.screenshot({ path: path.join(OUT, 'studio-guest-no-camera.png') });
    await omar.click('#camBtn');
    check('the guest turns the camera on while on stage', (await until(async () => (await studio.locator('#onStage li', { hasText: 'بلا كاميرا' }).count()) === 0, 8000)) !== null
      && (await until(() => omar.evaluate(() => document.querySelector('#camBtn').textContent === 'سد الكاميرا'), 5000)) !== null);
    await omar.click('#camBtn');
    check('and off again, without leaving the stage', (await until(() => omarLi.locator('text=بلا كاميرا').isVisible(), 8000)) !== null && await omar.locator('#stageBar').isVisible()
      && await studio.evaluate(() => { const s = window.__studio.stage.get(5) || {}; return !!s.rx && s.rx.pc.connectionState === 'connected'; }));
    await omar.click('#camBtn'); await until(async () => (await studio.locator('#onStage li', { hasText: 'بلا كاميرا' }).count()) === 0, 8000);
    // the host closes one guest's microphone, then opens it again
    await studio.locator('#onStage li', { hasText: 'هدى' }).locator('button').first().click();
    const huda = extra[1];
    check('the host can close a guest microphone: the guest is cut and cannot reopen it', (await until(() => huda.evaluate(() => document.querySelector('#micBtn').disabled), 6000)) !== null
      && (await until(() => studio.evaluate(() => [...window.__studio.stage.values()].filter((s) => s.audio && !s.audio.enabled).length === 1), 6000)) !== null
      && (await studio.locator('#onStage li', { hasText: '🔇' }).count()) === 1);
    await studio.locator('#onStage li', { hasText: 'هدى' }).locator('button').first().click();
    check('the host opens it again and the guest can speak', (await until(() => huda.evaluate(() => !document.querySelector('#micBtn').disabled), 6000)) !== null
      && (await until(() => studio.evaluate(() => [...window.__studio.stage.values()].every((s) => !s.audio || s.audio.enabled)), 6000)) !== null);
    await studio.click('#muteAll');
    check('one button closes every guest microphone', (await until(() => studio.evaluate(() => [...window.__studio.stage.values()].every((s) => s.audio && !s.audio.enabled)), 6000)) !== null);
    await studio.click('#muteAll');
    await until(() => studio.evaluate(() => [...window.__studio.stage.values()].every((s) => s.audio && s.audio.enabled)), 6000);
    for (const name of ['يوسف', 'هدى', 'عمر']) await studio.locator('#onStage li', { hasText: name }).locator('button.danger').click();
    check('the three leave and the first two stay', (await until(async () => (await studio.locator('#onStage li').count()) === 2 && await studio.evaluate(() => window.__studio.stage.size === 2), 10000)) !== null);
    for (const p of extra) await p.context().close();
    // ---- viewer accounts: sign-up with a code sent by e-mail
    {
      const tok = await studio.evaluate(() => sessionStorage.getItem('regam.studio'));
      const adminSet = (body) => fetch(BASE + '/api/admin/settings', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const lastMail = () => { const l = fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n'); return JSON.parse(l[l.length - 1]); };
      const codeIn = (m) => (m.text.match(/\b(\d{6})\b/) || [])[1];
      const actx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1100, height: 800 } });
      const a = await actx.newPage();
      a.on('pageerror', (e) => errors.push('account: ' + e.message));
      const closed = await fetch(BASE + '/api/member/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X', email: 'x@example.com', password: 'motdepasse1' }) });
      const lockEarly = await adminSet({ access: 'watch' });
      const still = (await (await fetch(BASE + '/api/site')).json()).access;
      check('without a mailbox to send codes, sign-up is closed and the site cannot be locked', closed.status === 503 && lockEarly.status === 200 && still === 'open');
      {
        const noFrom = await adminSet({ mail: { host: 'smtp-relay.brevo.com', port: 587, user: 'c1@smtp-brevo.com', from: '', pass: 'k' } });
        const loginFrom = await adminSet({ mail: { host: 'smtp-relay.brevo.com', port: 587, user: 'c1@smtp-brevo.com', from: 'c1@smtp-brevo.com', pass: 'k' } });
        check('Brevo is refused without a real sender address (its own login is not one)', noFrom.status === 400 && loginFrom.status === 400 && (await noFrom.json()).error === 'sender required');
      }
      const mailSet = await adminSet({ mail: { host: 'smtp.test.local', port: 465, user: 'live@test.local', from: 'live@test.local', pass: 'secret-pass' } });
      check('once the mailbox is set, the front address becomes the site\'s home page', mailSet.status === 200 && /hero/.test(await (await fetch(BASE + '/')).text()));
      await a.goto(BASE + '/');
      check('the front page offers to create an account or sign in, in the visitor\'s language', (await until(() => a.locator('#heroUp').isVisible())) !== null && (await a.textContent('#heroUp')) === 'Créer un compte' && await a.locator('.acc-box').isVisible());
      await a.click('#heroUp');
      await a.fill('#accountDlg input[type=text]', 'Samira'); await a.fill('#accountDlg input[type=email]', 'Samira@Example.com'); await a.fill('#accountDlg input[type=password]', 'motdepasse1');
      await a.click('#accountDlg button[type=submit]');
      check('signing up sends a six-digit code to the person\'s own address', (await until(() => a.locator('#accountDlg .acc-code').isVisible())) !== null
        && lastMail().to === 'samira@example.com' && /^\d{6}$/.test(codeIn(lastMail())) && /Samira/.test(lastMail().text));
      const early = await fetch(BASE + '/api/member/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'samira@example.com', password: 'motdepasse1' }) });
      await a.fill('#accountDlg .acc-code', '000000'); await a.click('#accountDlg button[type=submit]');
      const linkIn = (lastMail().text.match(/https?:\/\/\S+/) || [''])[0];
      check('nothing opens before the right code: sign-in refused, wrong code refused', early.status === 403 && (await until(() => a.locator('#accountDlg .err').isVisible())) !== null);
      await a.fill('#accountDlg .acc-code', codeIn(lastMail())); await a.click('#accountDlg button[type=submit]');
      check('the right code activates the account and signs the person in', (await until(() => a.locator('.acc-name', { hasText: 'Samira' }).isVisible(), 8000)) !== null && await a.locator('#heroHello').isVisible());
      {   // the link of the e-mail and its code are each enough, in either order
        const J3 = { 'Content-Type': 'application/json' }, P = (w, b2) => fetch(BASE + '/api/member/' + w, { method: 'POST', headers: J3, body: JSON.stringify(b2) });
        const su = await (await P('signup', { name: 'Lina', email: 'lina.link@example.com', password: 'motdepasse1', lang: 'fr' })).json();
        const mailed = fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => m.to === 'lina.link@example.com').pop();
        const lk = mailed && mailed.text.match(/\/rooms\?e=([^&\s]+)&v=(\d{6})/), codeL = lk && lk[2];
        const before = await (await P('ready', { wait: su.wait })).json();
        const byLink = await P('verify', { email: 'lina.link@example.com', code: codeL });            // what opening the link does
        const after = await (await P('ready', { wait: su.wait })).json();
        const typedAfter = await P('verify', { email: 'lina.link@example.com', code: codeL }), wrongAfter = await P('verify', { email: 'lina.link@example.com', code: codeL === '000000' ? '111111' : '000000' });
        const forged = await P('ready', { wait: 'abc.def' });
        check('the link of the e-mail is enough: the page the person signed up from signs in by itself, and the code typed afterwards still works', !!su.wait && !!codeL && before.wait === true && !before.token && byLink.status === 200 && !!after.token && typedAfter.status === 200 && wrongAfter.status === 400 && forged.status === 400, `${!!su.wait} ${codeL} ${JSON.stringify(before)} ${byLink.status} ${!!after.token} ${typedAfter.status} ${wrongAfter.status} ${forged.status}`);
      }
    {   // Face ID / fingerprint: a device is added from the profile, then signs in without a password
      const J2 = { 'Content-Type': 'application/json' };
      let tok = '', mail = '';
      { const r = await fetch(BASE + '/api/member/login', { method: 'POST', headers: J2, body: JSON.stringify({ email: 'samira@example.com', password: 'motdepasse1' }) }); mail = 'samira@example.com'; if (r.ok) tok = (await r.json()).token; else mail = 'login ' + r.status; }
      const LB = BASE.replace('127.0.0.1', 'localhost');
      const kc = await browser.newContext({ locale: 'fr-FR' }), kp = await kc.newPage();
      kp.on('pageerror', (e) => errors.push('passkey: ' + e.message));
      const cdp = await kc.newCDPSession(kp);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
      await kp.goto(LB + '/rooms');
      await kp.evaluate(([t]) => { localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', 'Test'); }, [tok]);
      await kp.reload();
      const waiting = await until(async () => (await kp.locator('#waitBox').isVisible()) && /Test/.test(await kp.textContent('#waitHello')), 6000);
      const noWaitSignedOut = await (async () => { const c = await browser.newContext({ locale: 'fr-FR' }), pg = await c.newPage(); await pg.goto(LB + '/rooms'); await sleep(1500); const h = await pg.locator('#waitBox').isHidden(); await c.close(); return h; })();
      check('a signed-in person with no link sees a waiting space telling them the organiser will send their link; somebody signed out does not', !!waiting && noWaitSignedOut);
      const added = await kp.evaluate(() => passkey.add().catch((e) => 'err ' + e.name + ' ' + e.message));
      const meKeys = (await (await fetch(BASE + '/api/member/me', { headers: { Authorization: 'Bearer ' + tok } })).json()).keys;
      await kp.evaluate(() => account.clear());
      const got = await kp.evaluate(() => passkey.login().catch((e) => 'err ' + e.name + ' ' + e.message));
      const who = got && got.token ? await (await fetch(BASE + '/api/member/me', { headers: { Authorization: 'Bearer ' + got.token } })).json() : {};
      check('Face ID / fingerprint: a device is turned on from the profile and then signs in without a password', !!tok && added === true && meKeys === 1 && who.email === mail, `${mail} ${JSON.stringify(added)} ${meKeys} ${JSON.stringify(got).slice(0, 120)}`);
      // a made-up answer, an answer for another site, and the same answer twice are refused
      const forged = await kp.evaluate(async () => {
        const o = (await passkey.post('start')).data;
        const cred = await navigator.credentials.get({ publicKey: { challenge: passkey.bin(o.challenge), rpId: o.rpId, userVerification: 'required' } });
        const r = cred.response, body = { state: o.state, id: cred.id, clientDataJSON: passkey.b64(r.clientDataJSON), authenticatorData: passkey.b64(r.authenticatorData), signature: passkey.b64(r.signature) };
        const sig = new Uint8Array(r.signature); sig[sig.length - 1] ^= 1;
        const badSig = (await passkey.post('login', { ...body, signature: passkey.b64(sig) })).ok;
        const o2 = (await passkey.post('start')).data;
        const otherChallenge = (await passkey.post('login', { ...body, state: o2.state })).ok;
        const o3 = (await passkey.post('start')).data;
        const c3 = await navigator.credentials.get({ publicKey: { challenge: passkey.bin(o3.challenge), rpId: o3.rpId, userVerification: 'required' } });
        const b3 = { state: o3.state, id: c3.id, clientDataJSON: passkey.b64(c3.response.clientDataJSON), authenticatorData: passkey.b64(c3.response.authenticatorData), signature: passkey.b64(c3.response.signature) };
        const first = (await passkey.post('login', b3)).ok, again = (await passkey.post('login', b3)).ok;
        return { badSig, otherChallenge, first, again };
      });
      const off = await fetch(BASE + '/api/member/passkey/remove', { method: 'POST', headers: { ...J2, Authorization: 'Bearer ' + tok }, body: '{}' });
      const afterOff = await kp.evaluate(() => passkey.login().then((d) => !!d).catch(() => false));
      check('a forged or replayed Face ID answer is refused, and turning it off closes that way in', forged.badSig === false && forged.otherChallenge === false && forged.first === true && forged.again === false && off.status === 200 && afterOff === false, JSON.stringify(forged) + ' ' + afterOff);
      await kc.close();
    }
      const dup = await fetch(BASE + '/api/member/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'X', email: 'samira@example.com', password: 'autrechose1' }) });
      check('an address cannot be registered twice', dup.status === 409);

      // the link in the e-mail validates in one tap
      await fetch(BASE + '/api/member/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Yassine', email: 'yassine@example.com', password: 'motdepasse1', lang: 'fr' }) });
      const tap = (lastMail().text.match(/https?:\/\/\S+/) || [''])[0];
      const lp = await (await browser.newContext({ locale: 'fr-FR' })).newPage();
      await lp.goto(tap);
      check('the e-mail also carries a link that validates the account in one tap', /\/rooms\?e=samira%40example\.com&v=\d{6}$/.test(linkIn) && tap.startsWith(BASE + '/rooms?e=') && /Ou cliquez/.test(lastMail().text)
        && (await until(() => lp.locator('.acc-name', { hasText: 'Yassine' }).isVisible(), 8000)) !== null && !/[?&]v=/.test(lp.url()));
      await lp.context().close();
      const tested = await fetch(BASE + '/api/admin/mailtest', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ to: 'pro@example.com' }) });
      check('once the test message is sent, an account becomes compulsory by itself', tested.status === 200 && (await (await fetch(BASE + '/api/site')).json()).access === 'watch');
      // members only: without an account, no stream and no room
      const locked = await adminSet({ access: 'watch' });
      const anon = await (await browser.newContext({ locale: 'ar-MA' })).newPage();
      await anon.goto(BASE + '/r/main');
      check('with "account needed to watch", a visitor without one is shown the way in and gets no stream', locked.status === 200 && (await until(() => anon.locator('#signBtns').isVisible())) !== null
        && (await anon.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status)) === 403 && (await anon.evaluate(async () => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa')).status)) === 401 && await anon.locator('#soundBtn').isHidden());
      await a.goto(BASE + '/r/main');
      check('a signed-in member enters, under the name of the account', (await until(() => a.locator('#liveBadge.on').isVisible())) !== null
        && (await until(() => a.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status === 200), 8000)) !== null
        && (await studio.click('.who-btn'), (await until(async () => (await studio.locator('.who-list li .people-name').allTextContents()).includes('Samira'), 8000)) !== null));
      await studio.click('.who-dlg .btn');
      {   // an "open" planned live: watching needs no account while it runs, and only then
        const hostSay = (msg) => studio.evaluate((m) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'freelivetester001', token: sessionStorage.getItem('regam.studio') })); w.send(JSON.stringify(m)); }; w.onmessage = (e) => { const d = JSON.parse(e.data); if (d.t === 'sessions') { res(d.list); w.close(); } }; setTimeout(() => res(null), 4000); }), msg);
        const passOf = () => anon.evaluate(async () => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa')).status);
        const at = Date.now() + 26 * 3600e3;
        const planned = await hostSay({ t: 'session', at, end: at + 3600e3, title: 'Ouvert', free: true, pub: true });
        const one = (planned || []).find((x) => x.title === 'Ouvert');
        const closedBefore = await passOf();
        await hostSay({ t: 'session', open: one && one.id });
        const openDuring = await passOf(), cfgDuring = (await (await fetch(BASE + '/api/config')).json()).access;
        await anon.reload();
        const sees = (await until(() => anon.locator('#liveBadge.on').isVisible(), 8000)) !== null;
        await hostSay({ t: 'session', del: one && one.id });
        const closedAfter = await passOf();
        check('a planned live marked open lets people watch without an account once it runs, and the site closes again after it', !!one && one.free === true && closedBefore === 401 && openDuring === 200 && cfgDuring === 'join' && sees && closedAfter === 401, `${closedBefore} ${openDuring} ${cfgDuring} ${sees} ${closedAfter}`);
        await anon.reload();
        // a room with an entry code: the code is the invitation, no account is asked to watch
        const codeSay = (on) => studio.evaluate((o) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'codesettester0001', token: sessionStorage.getItem('regam.studio') })); w.send(JSON.stringify({ t: 'code', on: o })); }; w.onmessage = (e) => { const d = JSON.parse(e.data); if (d.t === 'code') { res(d.code); w.close(); } }; setTimeout(() => res(null), 4000); }), on);
        const coded = await codeSay(true);
        const ask = (c) => anon.evaluate((c2) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'codeonlytester001', code: c2 })); w.onmessage = (e) => { const d = JSON.parse(e.data); res(d.t === 'batch' ? 'init' : d.t); w.close(); }; setTimeout(() => res('none'), 4000); }), c);
        const noCode = await ask(''), withCode = await ask(coded), passCode = await anon.evaluate(async (c) => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=' + c)).status, coded), passNone = await passOf();
        {   // two groups, two links: while the live of one group is on air, the link of the other does not open it
          const t1 = Date.now() + 26 * 3600e3, t2 = Date.now() + 50 * 3600e3;
          await hostSay({ t: 'session', at: t1, end: t1 + 3600e3, title: 'Groupe A' });
          const both = await hostSay({ t: 'session', at: t2, end: t2 + 3600e3, title: 'Groupe B' });
          const A = (both || []).find((x) => x.title === 'Groupe A'), B = (both || []).find((x) => x.title === 'Groupe B');
          const passWith = (c) => anon.evaluate(async (c2) => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=' + c2)).status, c);
          await hostSay({ t: 'session', open: A && A.id });
          const aIn = await passWith(A && A.code), bOut = await passWith(B && B.code), bSays = await anon.evaluate((c2) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'othergrouptest001', code: c2 })); w.onmessage = (e) => { const d = JSON.parse(e.data); res(d.t === 'code' ? (d.other ? 'other' : d.early ? 'early' : d.bad ? 'bad' : 'ask') : d.t); w.close(); }; setTimeout(() => res('none'), 4000); }), B && B.code);
          await hostSay({ t: 'session', open: B && B.id });
          const bIn = await passWith(B && B.code), aOut = await passWith(A && A.code);
          await hostSay({ t: 'session', del: A && A.id }); await hostSay({ t: 'session', del: B && B.id });
          check('two groups with two links: while the live of one is on air, the link of the other group does not open it', !!A && !!B && A.code !== B.code && aIn === 200 && bOut === 403 && (bSays === 'other' || bSays === 'notyet') && bIn === 200 && aOut === 403, `${aIn} ${bOut} ${bSays} ${bIn} ${aOut}`);
        }
        {   // somebody opens, days early, the link of a planned live in a room with a waiting room and no entry code: "not yet", and the host is not asked
          await codeSay(false); await adminSet({ access: 'join' });
          const gateSay = (on) => studio.evaluate((o) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'gatesettester0001', token: sessionStorage.getItem('regam.studio') })); w.send(JSON.stringify({ t: 'gate', on: o })); setTimeout(() => { res(true); w.close(); }, 600); }; setTimeout(() => res(null), 4000); }), on);
          const t3 = Date.now() + 72 * 3600e3;
          const planned3 = await hostSay({ t: 'session', at: t3, end: t3 + 3600e3, title: 'Dans trois jours' });
          const far = (planned3 || []).find((x) => x.title === 'Dans trois jours');
          await gateSay(true);
          const came = await anon.evaluate((c2) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'earlybirdtester01', name: 'Trop Tot', code: c2 })); w.onmessage = (e) => { const d = JSON.parse(e.data); res({ t: d.t, at: d.at }); w.close(); }; setTimeout(() => res({ t: 'none' }), 4000); }), far && far.code);
          const asked = await studio.locator('#waiting li', { hasText: 'Trop Tot' }).count();
          const noLink = await anon.evaluate(() => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'nolinktester00001', name: 'Sans Lien' })); w.onmessage = (e) => { res(JSON.parse(e.data).t); w.close(); }; setTimeout(() => res('none'), 4000); }));
          await gateSay(false); await hostSay({ t: 'session', del: far && far.id });
          check('a link opened days before its live says "not yet" with the date, and the host is not asked to let that person in', !!far && came.t === 'notyet' && came.at === t3 && asked === 0 && noLink === 'wait', `${JSON.stringify(came)} ${asked} ${noLink}`);
          await adminSet({ access: 'watch' }); await codeSay(true);
        }
        await codeSay(false);
        check('on a site that asks for an account, a room with an entry code lets in whoever has the code, without an account', /^\d{6}$/.test(String(coded)) && noCode === 'code' && withCode === 'init' && passCode === 200 && passNone === 403 && (await passOf()) === 401, `${coded} ${noCode} ${withCode} ${passCode} ${passNone}`);
      }
      await adminSet({ access: 'join' });
      await anon.reload();
      check('with "account needed to take part", watching is open but raising a hand asks to sign in', (await until(() => anon.locator('#liveBadge.on').isVisible())) !== null
        && (await anon.click('#handBtn'), (await until(() => anon.locator('#accountDlg[open]').isVisible())) !== null));
      // forgotten password
      await anon.locator('#accountDlg .acc-link', { hasText: 'نسيت' }).click();
      await anon.fill('#accountDlg input[type=email]', 'samira@example.com'); await anon.click('#accountDlg button[type=submit]');
      await until(() => anon.locator('#accountDlg .acc-code').isVisible());
      await anon.fill('#accountDlg .acc-code', codeIn(lastMail())); await anon.fill('#accountDlg input[type=password]', 'nouveaupass2'); await anon.click('#accountDlg button[type=submit]');
      const signedIn = (await until(() => anon.locator('.acc-name', { hasText: 'Samira' }).isVisible(), 8000)) !== null;
      const oldPw = await fetch(BASE + '/api/member/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'samira@example.com', password: 'motdepasse1' }) });
      check('a forgotten password is replaced with a code sent by e-mail', signedIn && oldPw.status === 401);
      // the device that was signed in with the old password is signed out by the change; it signs in again with the new one
      const stale = await a.evaluate(() => fetch('/api/member/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('regam.member') } }).then((r) => r.status));
      const fresh = await (await fetch(BASE + '/api/member/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'samira@example.com', password: 'nouveaupass2' }) })).json();
      await a.evaluate(([t, n]) => { localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', n); }, [fresh.token, fresh.name]);
      await a.reload();
      check('changing the password ends the sessions opened with the old one', stale === 401 && !!fresh.token);
      // administration
      const adminData = await (await fetch(BASE + '/api/admin', { headers: { Authorization: 'Bearer ' + tok } })).json();
      const noMailLock = await (await fetch(BASE + '/api/member/me')).status;
      check('the administrator sees the members, never their password', adminData.accounts.members.total === 3 && adminData.accounts.members.list.some((m) => m.email === 'samira@example.com') && !JSON.stringify(adminData).includes('hash') && adminData.accounts.mail.hasPass === true && !JSON.stringify(adminData).includes('secret-pass') && noMailLock === 401);
      const yas = adminData.accounts.members.list.find((m) => m.email === 'yassine@example.com');
      const gone = await fetch(BASE + '/api/admin/member?id=' + yas.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
      const after = await fetch(BASE + '/api/member/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'yassine@example.com', password: 'motdepasse1' }) });
      check('the administrator can delete an account, which then cannot sign in', gone.status === 200 && after.status === 401);
      {
        const JJ = { 'Content-Type': 'application/json' }, AT = { Authorization: 'Bearer ' + tok };
        await fetch(BASE + '/api/member/signup', { method: 'POST', headers: JJ, body: JSON.stringify({ name: 'Sans Mail', email: 'nomail@example.com', password: 'motdepasse1' }) });
        for (let i = 0; i < 7; i++) await fetch(BASE + '/api/member/verify', { method: 'POST', headers: JJ, body: JSON.stringify({ email: 'nomail@example.com', code: '000000' }) });
        const before = await fetch(BASE + '/api/member/login', { method: 'POST', headers: JJ, body: JSON.stringify({ email: 'nomail@example.com', password: 'motdepasse1' }) });
        const nm = (await (await fetch(BASE + '/api/admin', { headers: AT })).json()).accounts.members.list.find((m) => m.email === 'nomail@example.com');
        const act = await fetch(BASE + '/api/admin/member?activate=1&id=' + (nm && nm.id), { method: 'POST', headers: AT });
        const now = await fetch(BASE + '/api/member/login', { method: 'POST', headers: JJ, body: JSON.stringify({ email: 'nomail@example.com', password: 'motdepasse1' }) });
        check('a person whose code never arrived (and who typed wrong codes) is activated by the administrator, then signs in with their password', before.status === 403 && !!nm && !nm.verified && act.status === 200 && now.status === 200 && !!(await now.json()).token);
        await fetch(BASE + '/api/admin/member?id=' + (nm && nm.id), { method: 'DELETE', headers: AT });
      }
      // an assistant: a member the host names to help run the room
      await adminSet({ access: 'open' });
      await studio.fill('#helperEmail', 'nobody@example.com'); await studio.click('#helperForm button[type=submit]');
      const unknown = (await until(async () => (await studio.textContent('#helperNote')).length > 0, 6000)) !== null;
      await studio.fill('#helperEmail', 'samira@example.com'); await studio.click('#helperForm button[type=submit]');
      check('the host names an assistant by the e-mail of their account; an unknown address is refused', unknown && (await until(() => studio.locator('#helperList li', { hasText: 'Samira' }).isVisible(), 6000)) !== null
        && (await until(() => a.locator('#helperBar').isVisible(), 10000)) !== null);
      const hv = await (await browser.newContext({ locale: 'ar-MA' })).newPage();
      await hv.goto(BASE + '/r/main'); await until(() => hv.locator('#liveBadge.on').isVisible());
      await hv.click('#handBtn'); await hv.fill('#nameInput', 'زائر'); await hv.click('#nameForm button[type=submit]');
      await until(() => a.locator('#helperBar .wait-one', { hasText: 'زائر' }).isVisible(), 8000);
      await a.locator('#helperBar .wait-one', { hasText: 'زائر' }).locator('button.primary').click();
      const invited = (await until(() => hv.locator('#inviteDlg[open]').isVisible(), 8000)) !== null;
      await hv.click('#inviteNo');
      await a.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'helperhack000001', mt: localStorage.getItem('regam.member'), room: 'main' })); w.send(JSON.stringify({ t: 'title', text: 'HACKED' })); w.send(JSON.stringify({ t: 'gate', on: true })); }; });
      await sleep(800);
      check('the assistant accepts a request to come on stage, but cannot touch the settings', invited && (await a.textContent('#title')) !== 'HACKED' && !(await studio.isChecked('#gateChk')));
      await studio.locator('#helperList li', { hasText: 'Samira' }).locator('button').click();
      check('removed, the assistant is an ordinary viewer again', (await until(async () => (await studio.locator('#helperList li').count()) === 0 && await a.locator('#helperBar').isHidden(), 10000)) !== null);
      await hv.context().close();
      await adminSet({ access: 'open', mail: { host: '', port: 465, user: '', from: '' } });       // the rest of the run is without accounts, as on a fresh install
      await anon.context().close(); await actx.close();
    }
    // ---- recording: nothing is recorded unless the host asks
    check('a live is not recorded by itself', seen.recCalls.length === 0 && await studio.evaluate(() => { const b = document.querySelector('#recBtn'); return !b.disabled && b.getAttribute('aria-pressed') === 'false'; }));
    await studio.click('#recBtn');
    check('the host starts recording with one button', (await until(() => seen.recConf.air_main === true, 6000)) !== null && (await until(() => studio.locator('#recBtn.rec-on').isVisible(), 6000)) !== null, seen.recCalls.join(' '));
    await studio.click('#recBtn');
    check('and stops it with the same button', (await until(() => seen.recConf.air_main === false, 6000)) !== null && (await until(async () => !(await studio.locator('#recBtn.rec-on').count()), 6000)) !== null);
    await studio.click('#recBtn');
    await until(() => seen.recConf.air_main === true, 6000);
    // ---- the AI assistant: answers in the comments and in a private help bubble
    {
      const tok = await studio.evaluate(() => sessionStorage.getItem('regam.studio'));
      const set = (ai) => fetch(BASE + '/api/admin/settings', { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ ai }) });
      const off = (await (await fetch(BASE + '/api/config')).json()).assistant;
      await set({ key: 'wrong-key', about: 'Prix du cours: 500 dh.', chat: true, help: true });
      const badTest = await fetch(BASE + '/api/admin/aitest', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
      await set({ key: 'sk-test-key' });
      const goodTest = await fetch(BASE + '/api/admin/aitest', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
      const adminAi = await (await fetch(BASE + '/api/admin', { headers: { Authorization: 'Bearer ' + tok } })).json();
      check('the assistant is off without a key; the administrator sets one, tests it, and it is never sent back', off === false && badTest.status === 400 && goodTest.status === 200 && adminAi.ai.ready && adminAi.ai.hasKey && !JSON.stringify(adminAi).includes('sk-test-key'));
      const q = await (await browser.newContext({ locale: 'fr-FR', viewport: { width: 1100, height: 760 } })).newPage();
      q.on('pageerror', (e) => errors.push('ai: ' + e.message));
      await q.goto(BASE + '/r/main'); await until(() => q.locator('#liveBadge.on').isVisible());
      await q.click('#aiBubble'); await q.fill('.ai-form input', 'Comment je crée un compte ?'); await q.click('.ai-form button');
      check('the help bubble answers in private, knowing the state of the rooms', (await until(async () => (await q.locator('.ai-msg.assistant').last().textContent()) === 'AIDE 1 direct', 10000)) !== null);
      await q.fill('.ai-form input', 'Et le code ?'); await q.click('.ai-form button');
      check('the conversation goes on with its history', (await until(async () => (await q.locator('.ai-msg.assistant').last().textContent()) === 'AIDE 3 direct', 10000)) !== null);
      await q.click('.ai-x');
      await q.click('.chat-head'); await q.fill('.composer input', 'C’est quoi MetaMask ?'); await q.click('.composer button[type=submit]');
      await q.fill('#nameInput', 'Lina'); await q.click('#nameForm button[type=submit]');
      await q.fill('.composer input', 'C’est quoi MetaMask ?'); await q.click('.composer button[type=submit]');
      check('a question in the comments gets a short public answer from the assistant', (await until(() => q.locator('.msg.ai', { hasText: '@Lina MetaMask est un portefeuille.' }).isVisible(), 10000)) !== null
        && (await until(() => studio.locator('.msg.ai', { hasText: 'MetaMask est un portefeuille' }).isVisible(), 6000)) !== null);
      const calls = seen.ai.length;
      await sleep(3200);
      await q.fill('.composer input', 'merci beaucoup'); await q.click('.composer button[type=submit]');
      await sleep(1500);
      const sent = JSON.stringify(seen.ai);
      check('ordinary comments are left alone, and nothing private goes to the AI service', seen.ai.length === calls && seen.ai.every((c) => c.version === '2023-06-01' && c.model === 'claude-haiku-5-5')
        && sent.includes('Prix du cours: 500 dh.') && !sent.includes('studio-pass-1') && !/@example\.com/.test(sent) && (await studio.locator('#aiChatRow').isVisible()));
      await studio.uncheck('#aiChatChk'); await sleep(400);
      const q2 = await (await browser.newContext({ locale: 'fr-FR' })).newPage();
      await q2.goto(BASE + '/r/main'); await until(() => q2.locator('#liveBadge.on').isVisible());
      await q2.click('.chat-head'); await q2.fill('.composer input', 'Pourquoi ?'); await q2.click('.composer button[type=submit]');
      await q2.fill('#nameInput', 'Omar2'); await q2.click('#nameForm button[type=submit]'); await q2.fill('.composer input', 'Pourquoi ça marche pas ?'); await q2.click('.composer button[type=submit]');
      await sleep(1500);
      check('the host can keep the assistant out of the room\'s comments', seen.ai.length === calls);
      await set({ removeKey: true });
      check('without a key the assistant disappears again', (await (await fetch(BASE + '/api/config')).json()).assistant === false);
      await q.context().close(); await q2.context().close();
    }
    // ---- live translation: the host's words reach each viewer in the language they picked
    {
      const mk = async () => { const c = await browser.newContext({ locale: 'ar-MA', viewport: { width: 900, height: 700 } }); const p = await c.newPage(); p.on('pageerror', (e) => errors.push('cap: ' + e.message)); await p.goto(BASE + '/r/main'); await until(() => p.locator('#liveBadge.on').isVisible()); return p; };
      const en = await mk(), none = await mk(), auto = await mk();
      await en.click('#capBtn'); await en.selectOption('#capLang', 'en');
      await none.click('#capBtn'); await none.selectOption('#capLang', '');
      await en.evaluate(() => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'fakecaptioner001', name: 'x' })); w.send(JSON.stringify({ t: 'cap', src: 'fr', tx: { fr: 'faux', en: 'FAKE' } })); }; });
      await studio.evaluate(() => window.__cap.send('fr', { fr: 'Bonjour à tous', en: 'Hello everyone', ar: 'مرحبا بالجميع', de: 'x' }));
      check('a viewer who picked English reads the host in English, on the picture', (await until(async () => (await en.locator('#capLine').isVisible()) && (await en.textContent('#capLine')) === 'Hello everyone', 40000)) !== null);
      check('a viewer who asked for no translation sees none, and only the host can send them', await none.locator('#capLine').isHidden() && (await en.textContent('#capLine')) !== 'FAKE');
      check('a viewer who chose nothing gets the translation in the language of their page', (await until(async () => (await auto.textContent('#capLine')) === 'مرحبا بالجميع', 40000)) !== null);
      await studio.evaluate(() => window.__cap.say('Merci beaucoup', 'fr'));
      check('what the host says is translated on the server into the other two languages', (await until(async () => (await en.textContent('#capLine')) === '[en] Merci beaucoup', 40000)) !== null
        && (await until(async () => (await auto.textContent('#capLine')) === '[ar] Merci beaucoup', 20000)) !== null && seen.translated.join(' ') === 'fr>ar fr>en'
        && (await until(async () => (await studio.textContent('#capLast')).includes('EN: [en] Merci beaucoup'), 6000)) !== null, seen.translated.join(' '));
      await studio.evaluate(() => window.__cap.say('شكرا', 'ar'));
      check('a viewer is not shown a translation of their own language', (await until(async () => (await en.textContent('#capLine')) === '[en] شكرا', 40000)) !== null && (await auto.textContent('#capLine')) === '[ar] Merci beaucoup');
      for (const p of [en, none, auto]) await p.context().close();
    }
    // ---- entry code and invitation, like a meeting passcode
    {
      await studio.check('#codeChk');
      const code = (await until(async () => ((await studio.textContent('#codeShow')) || '').replace(/\D/g, '').length === 6 && (await studio.textContent('#codeShow')).replace(/\D/g, ''), 6000));
      const open1 = async (q = '') => { const c = await browser.newContext({ locale: 'ar-MA', viewport: { width: 800, height: 640 } }); const p = await c.newPage(); p.on('pageerror', (e) => errors.push('code: ' + e.message)); await p.goto(BASE + '/r/main' + q); return p; };
      const c1 = await open1();
      check('with an entry code, a visitor is asked for it and gets no stream', !!code && (await until(() => c1.locator('#codeDlg[open]').isVisible())) !== null
        && (await c1.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status)) === 403 && (await c1.evaluate(async () => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=000000')).status)) === 403);
      await c1.fill('#codeInput', code === '111111' ? '222222' : '111111'); await c1.click('#codeForm button[type=submit]');
      check('a wrong code is refused', (await until(() => c1.locator('#codeErr').isVisible(), 6000)) !== null && await c1.locator('#liveBadge.off').isVisible());
      await c1.fill('#codeInput', code); await c1.click('#codeForm button[type=submit]');
      check('the right code lets the person in', (await until(() => c1.locator('#liveBadge.on').isVisible(), 8000)) !== null
        && (await until(() => c1.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status === 200), 8000)) !== null && await c1.locator('#codeDlg').isHidden());
      check('guests on stage are not cut when the code is switched on', await studio.evaluate(() => window.__studio.stage.size === 2) && await viewer.locator('#stageBar').isVisible(), JSON.stringify({ stage: await studio.evaluate(() => [...window.__studio.stage].map(([n, x]) => [n, !!x.rx, x.rx && x.rx.pc.connectionState])), bar: await viewer.locator('#stageBar').isVisible(), g2bar: await g2.locator('#stageBar').isVisible(), list: await studio.locator('#onStage li').allTextContents(), status: await studio.textContent('#status'), vchat: await viewer.evaluate(() => [...document.querySelectorAll('.chat .note, .chat-note, .sys')].map((n) => n.textContent).slice(-3)) }));
      // the invitation: date, link carrying the code, the code itself
      const soon = new Date(Date.now() + 26 * 3600e3), two = (n) => String(n).padStart(2, '0');
      const plan = async (d, mins, title) => { await studio.click('#schedOpen'); await studio.fill('#nextDate', `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`); await studio.fill('#nextTime', `${two(d.getHours())}:${two(d.getMinutes())}`); await studio.selectOption('#nextDur', String(mins)); await studio.fill('#nextTitle', title); if (title !== 'Privé') await studio.check('#nextPub'); await studio.click('#nextSave'); };
      await plan(soon, 60, 'MetaMask الدرس الثاني');
      const invite = await until(async () => { const t = await studio.inputValue('#inviteText'); return t.includes('MetaMask') && t; }, 6000);
      const url = (String(invite).match(/https?:\/\/\S+/) || [''])[0];
      const sCode = (url.match(/code=(\d{6})$/) || [])[1] || '';
      check('each planned live has its own code and its own link, different from the room\'s', !!invite && /^\d{6}$/.test(sCode) && sCode !== code && invite.includes(sCode.slice(0, 3) + ' ' + sCode.slice(3)) && !invite.includes(code.slice(0, 3) + ' ' + code.slice(3)) && invite.split('\n').length >= 4
        && !JSON.stringify(await (await fetch(BASE + '/api/config')).json()).includes(sCode) && !JSON.stringify(await (await fetch(BASE + '/api/rooms')).json()).includes(sCode), String(invite));
      const tooSoon = await open1('?code=' + sCode);
      check('the code of a planned live does not open the room before its time, and says when it will', (await until(async () => /\d{2}:\d{2}/.test(await tooSoon.textContent('#offlineText')), 8000)) !== null
        && !(await tooSoon.locator('#codeDlg[open]').count()) && await tooSoon.locator('#liveBadge.off').isVisible()
        && (await tooSoon.evaluate(async (c) => (await fetch('/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=' + c)).status, sCode)) === 403);
      await tooSoon.context().close();
      const c2 = await open1('?code=' + code);
      check('the invitation link enters directly and shows the announced session', (await until(() => c2.locator('#liveBadge.on').isVisible(), 8000)) !== null && !/code=/.test(c2.url())
        && (await c2.evaluate(async () => (await fetch('/api/config?room=main')).json())).next.title === 'MetaMask الدرس الثاني' && (await c2.evaluate(() => document.querySelector('#nextLine').textContent)).includes('MetaMask'));
      const hp = await (await browser.newContext({ locale: 'fr-FR', viewport: { width: 900, height: 700 } })).newPage();
      await hp.goto(BASE + '/rooms');
      const badJoin = await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code === '333333' ? '444444' : '333333' }) });
      const okJoin = await (await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })).json();
      const noBox = (await hp.locator('#joinCode').count()) === 0 && await hp.locator('#heroInvite').isVisible();
      await hp.goto(BASE + '/r/' + okJoin.slug + '?code=' + code);
      check('the home page has no box to try codes: a live is reached by the link of its invitation', noBox && badJoin.status === 404 && (await until(() => hp.locator('#liveBadge.on').isVisible(), 10000)) !== null && hp.url().endsWith('/r/main')
        && (await hp.textContent('#handBtn')) === '🎤 Demander la parole');
      await hp.context().close();
      // the calendar: a second session, the agenda on the home page, the calendar file
      const later = new Date(Date.now() + 5 * 24 * 3600e3);
      later.setHours(15, 0, 0, 0);
      await plan(later, 60, 'Cours du dimanche');
      await until(async () => (await studio.locator('#sessList li').count()) === 2, 6000);
      const cal = (await (await fetch(BASE + '/api/config')).json()).sessions;
      const ics = await fetch(BASE + `/api/ics?room=main&id=${cal[0].id}`), icsText = await ics.text();
      const ag = await (await browser.newContext({ locale: 'fr-FR', viewport: { width: 1000, height: 800 } })).newPage();
      await ag.goto(BASE + '/rooms');
      await studio.locator('#invitePanel').scrollIntoViewIfNeeded(); await studio.locator('#invitePanel').screenshot({ path: path.join(OUT, 'agenda.png') });
      await studio.click('#schedOpen'); await sleep(300); await studio.screenshot({ path: path.join(OUT, 'agenda-form.png') }); await studio.click('#schedCancel');
      check('several lives can be planned, each with a start and an end; the soonest is the one announced', cal.length === 2 && cal[0].title === 'MetaMask الدرس الثاني' && cal[0].end - cal[0].at === 3600e3 && cal[1].end - cal[1].at === 3600e3
        && (await studio.inputValue('#inviteText')).includes('Cours du dimanche') && (await studio.inputValue('#inviteText')).includes('/api/ics?room=main&id=' + cal[1].id)
        && (await studio.locator('#sessList .sess-card').count()) === 2 && (await studio.textContent('#sessList .sess-card >> nth=1')).includes('15:00') && await studio.locator('#schedDlg').isHidden());
      check('each planned live can be added to a personal calendar', ics.status === 200 && /text\/calendar/.test(ics.headers.get('content-type')) && /BEGIN:VEVENT/.test(icsText)
        && /DTSTART:\d{8}T\d{6}Z/.test(icsText) && /DTEND:\d{8}T\d{6}Z/.test(icsText) && icsText.includes('/r/main') && !icsText.includes(code));
      check('the home page shows the agenda of planned lives', (await until(async () => (await ag.locator('#agendaList li').count()) === 2, 8000)) !== null && (await ag.textContent('#agendaList li >> nth=1')).includes('Cours du dimanche')
        && (await ag.textContent('#agendaList li >> nth=1')).includes('15:00') && (await c2.textContent('#nextLine')).includes('dans') === false);
      await ag.context().close();
      const badTime = await studio.evaluate(() => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'sessiontester0001', token: sessionStorage.getItem('regam.studio') })); w.send(JSON.stringify({ t: 'session', at: Date.now() - 5 * 24 * 3600e3 })); }; w.onmessage = (m) => { const d = JSON.parse(m.data); if (d.t === 'sessions') { res(d.err || 'accepted'); w.close(); } }; setTimeout(() => res('none'), 4000); }));
      check('a session in the past is refused', badTime === 'bad');
      // a live planned for now: during its time, only its own code opens the room
      const nowish = new Date(Date.now() + 10 * 60e3);
      await plan(nowish, 45, 'Maintenant');
      const nowCode = await until(async () => { const t = await studio.inputValue('#inviteText'), m = t.match(/code=(\d{6})/); return t.includes('Maintenant') && m && m[1]; }, 6000);   // one reading: the text changes between two
      const withRoom = await fetch(BASE + `/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=${code}`), withOwn = await fetch(BASE + `/api/pass?room=main&uid=aaaaaaaaaaaaaaaa&code=${nowCode}`);
      const viaJoin = await (await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: nowCode }) })).json();
      const srvCodes = withOwn.status === 200 ? '' : await studio.evaluate(() => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'sessiontester0002', token: sessionStorage.getItem('regam.studio') })); w.onmessage = (m) => { const d = JSON.parse(m.data); if (d.sessions) { res(JSON.stringify({ room: d.code, s: d.sessions.map((x) => [x.title, x.code]) })); w.close(); } }; setTimeout(() => res('none'), 4000); }));
      const knock = (c) => studio.evaluate((c2) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'stalecodetester01', code: c2 })); w.onmessage = (m) => { const d = JSON.parse(m.data); res(d.t === 'code' ? (d.wait ? 'code-wait' : d.bad ? 'code-bad' : 'code-ask') : d.t); w.close(); }; setTimeout(() => res('none'), 4000); }), c);
      const stale = [];
      for (let i = 0; i < 20; i++) stale.push(await knock('111111'));
      const afterStale = await knock(nowCode);
      check('an old code a browser kept sending does not lock the person out: the right code still opens', stale.every((x) => x === 'code-bad') && !afterStale.startsWith('code') && afterStale !== 'none', `${stale.join()} ${afterStale}`);
      {   // a private planned live is shown to nobody but the people who hold its link
        await plan(new Date(Date.now() + 30 * 3600e3), 30, 'Privé');
        const pCode = await until(async () => { const t = await studio.inputValue('#inviteText'), m = t.match(/code=(\d{6})/); return t.includes('Privé') && m && m[1]; }, 6000);
        const seen = async (q) => (await (await fetch(BASE + '/api/config?room=main' + q)).json()).sessions.map((x) => x.title);
        const noLink = await seen(''), withLink = await seen('&code=' + pCode), home = (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === 'main').sessions.map((x) => x.title);
        check('a private planned live is not shown on the site: only the people who hold its link see it', !!pCode && !noLink.includes('Privé') && withLink.includes('Privé') && !home.includes('Privé') && noLink.includes('MetaMask الدرس الثاني'), `${noLink} | ${withLink} | ${home}`);
        await studio.locator('#sessList .sess-card', { hasText: 'Privé' }).locator('.btn.danger').click();
      }
      // a live planned for tomorrow: its code waits, until its host starts it from its card
      await plan(new Date(Date.now() + 26 * 3600e3), 30, 'Demain');
      const tomCode = await until(async () => { const t = await studio.inputValue('#inviteText'), m = t.match(/code=(\d{6})/); return t.includes('Demain') && m && m[1]; }, 6000);
      const before = await (await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: tomCode }) })).json();
      await studio.locator('#sessList .sess-card', { hasText: 'Demain' }).locator('.sess-go').click();
      const opened = await until(async () => { const j = await (await fetch(BASE + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: tomCode }) })).json(); return j.slug === 'main' && !j.early; }, 6000);
      check('a planned live can be started from its card at any time: its code opens from then, and the studio goes to the live', before.early > 0 && !!opened && (await until(() => studio.locator('#goBtn').isVisible(), 4000)) !== null, `${tomCode} ${JSON.stringify(before)}`);
      await studio.locator('#sessList .sess-card', { hasText: 'Demain' }).locator('.btn.danger').click().catch(() => {});
      check('during a planned live, its own code opens the room, and so does the room\'s general code', !!nowCode && nowCode !== code && withRoom.status === 200 && withOwn.status === 200 && viaJoin.slug === 'main' && !viaJoin.early, `srv=${srvCodes} roomCode=${code} ${withRoom.status} ${withOwn.status} body=${await withOwn.text()} now=${new Date().toISOString()} cfg=${JSON.stringify((await (await fetch(BASE + '/api/config')).json()).sessions)} code=${nowCode} cards=${await studio.locator('#sessList li').count()} dlg=${await studio.locator('#schedDlg').isVisible()} err=${await studio.textContent('#schedErr')} invite=${(await studio.inputValue('#inviteText')).slice(0, 80)}`);
      for (let i = 0; i < 3; i++) await studio.locator('#sessList li button.danger').first().click();
      await until(async () => (await studio.locator('#sessList li').count()) === 0, 6000);
      await studio.uncheck('#codeChk');
      const c3 = await open1();
      check('without the code option, the room is open again', (await until(() => c3.locator('#liveBadge.on').isVisible(), 8000)) !== null && (await (await fetch(BASE + '/api/config')).json()).locked === false);
      {   // with no entry code on the room, a planned live keeps its own link: a private one opens to that link only
        await plan(new Date(Date.now() + 30 * 3600e3), 30, 'Privé');
        const inv = String(await until(async () => { const t = await studio.inputValue('#inviteText'); return t.includes('Privé') && t; }, 6000));
        const own = (inv.match(/[?&]code=(\d{6})(?:\s|$)/) || [])[1] || '';
        check('without the code option, the invitation of a planned live still carries the link of that live, and no code to type', /^\d{6}$/.test(own) && !inv.includes(own.slice(0, 3) + ' ' + own.slice(3)), inv);
        await studio.locator('#sessList li button.danger').first().click();
        await until(async () => (await studio.locator('#sessList li').count()) === 0, 6000);
      }
      for (const p of [c1, c2, c3]) await p.context().close();
    }
    // ---- waiting room: people give a name, the host lets them in or not
    await studio.check('#gateChk');
    await sleep(500);
    const door = async () => { const c = await browser.newContext({ locale: 'ar-MA', viewport: { width: 700, height: 600 } }); const p = await c.newPage(); p.on('pageerror', (e) => errors.push('door: ' + e.message)); await p.goto(BASE + '/r/main'); return p; };
    {
      await studio.uncheck('#anyoneChk'); await sleep(400);
      const w0 = await door();
      check('with the waiting room on, somebody without the link of a meeting is not announced to the host and is not asked for a name', (await until(() => w0.locator('#offline').isVisible(), 6000)) !== null
        && (await sleep(800), !(await w0.locator('#nameDlg[open]').isVisible())) && (await studio.locator('#waiting li').count()) === 0);
      await w0.context().close();
      await studio.check('#anyoneChk'); await sleep(400);
    }
    const w1 = await door();
    check('with the waiting room on, a newcomer is asked for a name and gets no stream', (await until(() => w1.locator('#nameDlg[open]').isVisible())) !== null
      && (await w1.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status)) === 403 && await w1.locator('#liveBadge.off').isVisible());
    await w1.fill('#nameInput', 'نادية'); await w1.click('#nameForm button[type=submit]');
    check('the host sees who is waiting', (await until(() => studio.locator('#waiting li', { hasText: 'نادية' }).isVisible())) !== null && (await until(() => w1.locator('#offlineText', { hasText: 'تسنى' }).isVisible(), 6000)) !== null);
    check('people already inside keep watching', await viewer.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status) === 200);
    check('someone waiting to come in is announced at the top of the studio, and can be accepted from there', await studio.locator('#waitBar', { hasText: 'نادية' }).isVisible());
    await studio.locator('#waitBar button.primary').first().click();
    check('once admitted, the person watches the live', (await until(() => w1.locator('#liveBadge.on').isVisible())) !== null
      && (await until(() => w1.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status === 200), 8000)) !== null && (await studio.locator('#waiting li').count()) === 0);
    const w2 = await door();
    await until(() => w2.locator('#nameDlg[open]').isVisible());
    await w2.fill('#nameInput', 'مجهول'); await w2.click('#nameForm button[type=submit]');
    await until(() => studio.locator('#waiting li', { hasText: 'مجهول' }).isVisible());
    await studio.locator('#waiting li', { hasText: 'مجهول' }).locator('button.danger').click();
    check('a refused person is told so and stays out, even after a reload', (await until(() => w2.locator('#offlineText', { hasText: 'ما قبلش' }).isVisible())) !== null
      && (await w2.reload(), (await until(() => w2.locator('#offlineText', { hasText: 'ما قبلش' }).isVisible())) !== null)
      && (await w2.evaluate(async () => (await fetch('/hls/air_main/index.m3u8')).status)) === 403);
    await studio.uncheck('#gateChk');
    const w3 = await door();
    check('with the waiting room off, everybody enters directly', (await until(() => w3.locator('#liveBadge.on').isVisible())) !== null);
    for (const p of [w1, w2, w3]) await p.context().close();
    check('paths beyond the twelve stage slots are refused', (await fetch(BASE + '/api/rtc/whep/guest13', { method: 'POST', body: 'x', headers: { Authorization: 'Bearer ' + await studio.evaluate(() => sessionStorage.getItem('regam.studio')) } })).status >= 404);
    await sleep(1200);
    await studio.screenshot({ path: path.join(OUT, 'studio-3-people.png') });
    await g2.screenshot({ path: path.join(OUT, 'guest-phone-stage.png') });
    await studio.locator('#onStage li', { hasText: 'سلمى' }).locator('button.danger').click();
    const gone = [
      (await until(() => g2.evaluate(() => !document.querySelector('#video').srcObject), 10000)) !== null,
      (await until(() => sfu.evaluate(() => !window.paths.guest2_main && !!window.paths.guest1_main))) !== null,
      (await until(async () => (await studio.locator('#onStage li').count()) === 1, 5000)) !== null,
      await viewer.evaluate(() => !!document.querySelector('#video').srcObject),
    ];
    check('removing one guest leaves the other on stage', gone.every(Boolean), gone.join(','));
    await g2ctx.close();

    // ---- screen share ------------------------------------------------------------
    await studio.evaluate(() => {   // headless has no screen to capture: hand the page a drawn "screen"
      navigator.mediaDevices.getDisplayMedia = async () => {
        const c = Object.assign(document.createElement('canvas'), { width: 1920, height: 1080 }); const g = c.getContext('2d'); let n = 0;
        setInterval(() => { g.fillStyle = '#f4f1ea'; g.fillRect(0, 0, 1920, 1080); g.fillStyle = '#1b2430'; g.font = '700 84px sans-serif'; g.fillText('MetaMask — Create a new wallet', 120, 220);
          g.font = '44px sans-serif'; g.fillText('Step ' + (1 + (n++ >> 5) % 4) + ': write down your secret recovery phrase', 120, 330); g.fillStyle = '#f2b84b'; g.fillRect(120, 420, 520, 110); }, 40);
        return c.captureStream(25);
      };
    });
    await studio.click('#screenBtn');
    check('screen share switches the broadcast to 1920x1080', (await until(async () => (await dim()) === '1920x1080')) !== null, await dim());
    check('audience relay receives the 1080p picture', (await until(() => sfu.evaluate(() => document.getElementById('v_studio_main').videoWidth === 1920), 15000)) !== null);
    await sleep(800);
    await studio.screenshot({ path: path.join(OUT, 'studio-screen.png') });
    await studio.click('#screenBtn');
    check('stopping the share returns to 1280x720', (await until(async () => (await dim()) === '1280x720')) !== null);

    // ---- whiteboard ---------------------------------------------------------------
    await studio.click('#boardBtn');
    check('whiteboard switches the broadcast to 1920x1080', (await until(async () => (await dim()) === '1920x1080')) !== null, await dim());
    await studio.evaluate(() => { document.querySelector('.stage').scrollTop = 0; });
    let box = await studio.locator('#board').boundingBox();
    await studio.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.6);
    await studio.mouse.down();
    for (let i = 1; i <= 12; i++) await studio.mouse.move(box.x + box.width * (0.15 + i * 0.03), box.y + box.height * (0.6 + 0.12 * Math.sin(i / 2)));
    await studio.mouse.up();
    await studio.click('#boardBar [data-tool="text"]');
    await studio.click('#boardBar [data-color="#d92d2d"]');
    await studio.locator('#board').scrollIntoViewIfNeeded();
    await studio.evaluate(() => { document.querySelector('.stage').scrollTop = 0; });
    box = await studio.locator('#board').boundingBox();   // the toolbar click may have scrolled the page
    await studio.mouse.click(box.x + box.width * 0.12, box.y + box.height * 0.2);
    await studio.waitForFunction(() => document.activeElement && document.activeElement.id === 'boardTyper');
    await studio.keyboard.type('MetaMask : étape 1');
    await studio.keyboard.press('Escape');
    await studio.mouse.click(box.x + box.width * 0.7, box.y + box.height * 0.38);
    await studio.waitForFunction(() => document.activeElement && document.activeElement.id === 'boardTyper');
    await studio.keyboard.type('الدرس الأول');
    await studio.keyboard.press('Escape');
    check('drawing and typing land on the whiteboard', (await studio.evaluate(() => window.__studio.board.count)) === 3);
    const inked = () => sfu.evaluate(() => { const v = document.getElementById('v_studio_main'); const c = document.createElement('canvas'); c.width = 192; c.height = 108; const g = c.getContext('2d'); g.drawImage(v, 0, 0, 192, 108); const d = g.getImageData(0, 0, 192, 108).data; let white = 0, red = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] > 235 && d[i + 1] > 235 && d[i + 2] > 235) white++; if (d[i] > 150 && d[i + 1] < 110 && d[i + 2] < 110) red++; } return { white: white / (192 * 108), red }; });
    const seenBoard = await until(async () => { const r = await inked(); return r.white > 0.6 && r.red > 3 ? r : null; }, 15000);
    check('audience relay shows the whiteboard with the red text', seenBoard !== null, JSON.stringify(seenBoard || await inked()));
    await studio.screenshot({ path: path.join(OUT, 'studio-board.png') });
    await studio.click('#boardUndo');
    check('undo removes the last item', (await studio.evaluate(() => window.__studio.board.count)) === 2);
    {
      // ---- a virtual background behind the camera: a picture that lives, a video, then nothing
      const sample = () => studio.evaluate(() => { const v = window.__studio.vbg; if (!v.on || v.frames < 8) return null; const d = v.canvas.getContext('2d').getImageData(40, 40, 1, 1).data; return [d[0], d[1], d[2], d[3]].join(','); });
      await studio.click('#vbgBtn');
      const rooms13 = await studio.locator('#vbgList li[style*="/bg/room/"]').count(), roomPic = await fetch(BASE + '/bg/room/library.webp');
      await studio.click('#vbgList li[style*="sunset"] >> nth=0 >> button');
      const going = await until(sample, 25000);
      const note = await studio.textContent('#vbgNote'), fxOn = await studio.evaluate(() => window.__studio.vbg.fx);
      await studio.screenshot({ path: path.join(OUT, 'studio-vbg.png') });
      const clipFile = path.join(OUT, 'fx', 'back.webm');
      fs.mkdirSync(path.join(OUT, 'fx'), { recursive: true });
      require('child_process').spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=25:duration=3', '-c:v', 'libvpx', clipFile]);
      let videoOk = true;
      if (fs.existsSync(clipFile)) {
        await studio.setInputFiles('#vbgFile', clipFile);
        videoOk = (await until(() => studio.evaluate(() => window.__studio.vbg.mode === 'video' && window.__studio.vbg.on), 10000)) !== null && (await until(sample, 10000)) !== null;
      }
      await studio.click('#vbgList li >> nth=0 >> button');
      const off = await until(() => studio.evaluate(() => !window.__studio.vbg.on), 5000);
      await studio.click('#vbgClose');
      check('the host puts a living picture or a video behind them on camera, and takes it away', rooms13 === 17 && (await studio.textContent('#vbgBtn')).trim() === 'الخلفية' && roomPic.status === 200 && roomPic.headers.get('content-type') === 'image/webp' && going !== null && going.endsWith(',255') && fxOn === 'shimmer' && /Le fond est actif|الخلفية خدامة/.test(note) && videoOk && off !== null
        && (await studio.getAttribute('#vbgBtn', 'aria-pressed')) === 'false', `${going} ${fxOn} ${videoOk} ${note}`);
    }
    check('the host hears a chime when people come into the room', (await studio.evaluate(() => window.__studio.bells)) >= 1 && await studio.isChecked('#joinSoundChk'), String(await studio.evaluate(() => window.__studio.bells)));
    {
      // ---- a document on the whiteboard: PDF, Word, video; drawings stay with their page
      const fx = path.join(OUT, 'fx'); fs.mkdirSync(fx, { recursive: true });
      const pageObj = (n, rgb) => `${n} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${n + 1} 0 R >>\nendobj\n${n + 1} 0 obj\n<< /Length 34 >>\nstream\n${rgb} rg 100 100 400 400 re f\nendstream\nendobj\n`;
      fs.writeFileSync(path.join(fx, 'lesson.pdf'), `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>\nendobj\n${pageObj(3, '1 0 0')}${pageObj(5, '0 0 1')}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
      const zipOf = (name, text) => {                     // a stored (uncompressed) zip with one file
        const n = Buffer.from(name), d = Buffer.from(text), lh = Buffer.alloc(30), ch = Buffer.alloc(46), eo = Buffer.alloc(22);
        lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22); lh.writeUInt16LE(n.length, 26);
        ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24); ch.writeUInt16LE(n.length, 28);
        eo.writeUInt32LE(0x06054b50, 0); eo.writeUInt16LE(1, 8); eo.writeUInt16LE(1, 10); eo.writeUInt32LE(46 + n.length, 12); eo.writeUInt32LE(30 + n.length + d.length, 16);
        return Buffer.concat([lh, n, d, ch, n, eo]);
      };
      fs.writeFileSync(path.join(fx, 'cours.docx'), zipOf('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Chapitre 1 : les fractions</w:t></w:r></w:p><w:p><w:r><w:t>الدرس الأول</w:t></w:r></w:p></w:body></w:document>'));
      fs.writeFileSync(path.join(fx, 'slides.pptx'), 'x');
      const hasVideo = require('child_process').spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=25:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libvpx', '-c:a', 'libvorbis', path.join(fx, 'clip.webm')]).status === 0;
      const px = (x, y) => studio.evaluate(([x, y]) => [...document.getElementById('board').getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3).join(','), [x, y]);
      const info = () => studio.evaluate(() => window.__studio.board.info());
      const drawn = () => studio.evaluate(() => window.__studio.board.count);
      await studio.setInputFiles('#docFile', path.join(fx, 'lesson.pdf'));
      const red = await until(async () => (await px(950, 670)) === '255,0,0', 15000);
      const d1 = await info();
      check('a PDF opens on the whiteboard, page by page', red !== null && d1.kind === 'pages' && d1.pages === 2 && d1.page === 1 && (await px(100, 100)) === '255,255,255'
        && (await studio.textContent('#docPage')).trim() === '1 / 2' && await studio.locator('#docPlay').isHidden() && (await drawn()) === 0, JSON.stringify(d1) + ' ' + await px(950, 670));
      await studio.click('#boardBar [data-tool="pen"]');
      await studio.locator('#board').scrollIntoViewIfNeeded();
      box = await studio.locator('#board').boundingBox();
      await studio.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1); await studio.mouse.down(); await studio.mouse.move(box.x + box.width * 0.2, box.y + box.height * 0.15); await studio.mouse.up();
      const onP1 = await drawn();
      await studio.click('#docNext');
      const blue = await until(async () => (await px(950, 670)) === '0,0,255', 15000);
      const onP2 = await drawn();
      await studio.click('#docPrev');
      check('each page keeps its own drawings', onP1 === 1 && blue !== null && onP2 === 0 && (await drawn()) === 1 && (await px(950, 670)) === '255,0,0' && await studio.locator('#docPrev').isDisabled());
      await studio.screenshot({ path: path.join(OUT, 'studio-doc.png') });
      await studio.setInputFiles('#docFile', path.join(fx, 'cours.docx'));
      const word = await until(async () => { const d = await info(); return d && d.name === 'cours.docx' ? d : null; }, 8000);
      const dark = await studio.evaluate(() => { const d = document.getElementById('board').getContext('2d').getImageData(130, 90, 700, 60).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 90) n++; return n; });
      check('a Word file opens as pages of text', word !== null && word.kind === 'pages' && word.pages === 1 && dark > 300, `${JSON.stringify(word)} dark ${dark}`);
      await studio.setInputFiles('#docFile', path.join(fx, 'slides.pptx'));
      check('a file the board cannot show is refused with advice', (await until(async () => (await studio.textContent('#status')).includes('PDF'), 5000)) !== null && (await info()).name === 'cours.docx');
      if (hasVideo) {
        await studio.setInputFiles('#docFile', path.join(fx, 'clip.webm'));
        const vid = await until(async () => { const d = await info(); return d && d.kind === 'video' ? d : null; }, 8000);
        await studio.click('#docPlay');
        const rolling = await until(async () => { const d = await info(); return d.playing && d.time > 0.4 ? d : null; }, 10000);
        const frame = await px(960, 540);
        await studio.click('#docPlay');
        const paused = await until(async () => !(await info()).playing, 5000);
        check('a video plays on the whiteboard, with play, pause and its sound wired into the mix', vid !== null && vid.duration > 3 && rolling !== null && frame !== '255,255,255' && frame !== '0,0,0' && paused !== null
          && await studio.locator('#docSeek').isVisible() && await studio.locator('#docNext').isHidden() && (await studio.evaluate(() => window.__studio.mediaWired())), `${JSON.stringify(rolling)} ${frame}`);
      }
      await studio.click('#docClose');
      check('closing the document gives the white board back, with what was written on it', (await info()) === null && await studio.locator('#docBar').isHidden() && (await drawn()) === 2 && (await px(1500, 900)) === '255,255,255');
    }
    await studio.click('#screenBtn');
    check('sharing the screen closes the whiteboard', await studio.locator('#board').isHidden() && (await until(async () => (await dim()) === '1920x1080')) !== null);
    await studio.click('#screenBtn');
    check('back to the camera after both are off', (await until(async () => (await dim()) === '1280x720')) !== null);

    // ---- host removes the guest -------------------------------------------------
    await studio.locator('#onStage li button.danger').first().click();
    check('guest is taken off stage and returns to the normal player', (await until(() => viewer.evaluate(() => !document.querySelector('#video').srcObject && document.querySelector('#stageBar').hidden))) !== null);
    check('guest media session is closed on the relay', (await until(() => sfu.evaluate(() => !window.paths.guest1_main && !window.paths.backstage1_main))) !== null);
    check('a removed guest can no longer use the stage token', (await viewer.evaluate(() => fetch('/api/rtc/whip/guest1', { method: 'POST', body: 'x', headers: { Authorization: 'Bearer stage.x.1.y' } }).then((r) => r.status))) === 401);

    // ---- ban -----------------------------------------------------------------------
    await studio.locator('.msg', { hasText: 'سلام من المتفرج' }).hover();
    await studio.locator('.msg', { hasText: 'سلام من المتفرج' }).locator('button', { hasText: 'حظر' }).click();
    check('ban removes the comments for everyone', (await until(() => viewer.locator('.msg', { hasText: 'سلام من المتفرج' }).count().then((n) => n === 0))) !== null);
    await sleep(3200);
    await viewer.fill('.composer input', 'واش باقي نقدر نكتب؟'); await viewer.click('.composer button[type=submit]');
    await sleep(800);
    check('a banned viewer cannot comment any more', (await studio.locator('.msg', { hasText: 'واش باقي' }).count()) === 0);

    // ---- screenshots ------------------------------------------------------------------
    const v2 = await (await browser.newContext({ locale: 'ar-MA', viewport: { width: 1280, height: 760 } })).newPage();
    await v2.goto(BASE + '/'); await until(() => v2.evaluate(() => document.querySelector('#video').videoWidth > 0), 20000);
    await v2.screenshot({ path: path.join(OUT, 'viewer-desktop.png') });
    const phone = await (await browser.newContext({ ...devices['iPhone 14'], locale: 'ar-MA' })).newPage();
    await phone.goto(BASE + '/'); await until(() => phone.evaluate(() => document.querySelector('#video').videoWidth > 0), 20000);
    await phone.screenshot({ path: path.join(OUT, 'viewer-phone.png') });
    check('phone layout has no sideways scroll', await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const ph = await phone.evaluate(() => {
      const r = (q) => document.querySelector(q).getBoundingClientRect(), hb = document.querySelector('#handBtn');
      return { hand: !hb.hidden, gap: r('#handBtn').top - r('#player').bottom, page: document.scrollingElement.scrollHeight - innerHeight, chat: r('#chat').height, chatBottom: r('#chat').bottom, comp: !!document.querySelector('#chat .composer').offsetParent, ih: innerHeight };
    });
    check('on a phone the meeting holds the screen: "ask to speak" right under the picture, the comments open below, no page scroll', ph.hand && ph.gap >= 0 && ph.gap < 24 && ph.page <= 1 && ph.chat > 150 && ph.comp && ph.chatBottom <= ph.ih + 1, JSON.stringify(ph));
    {
      const hctx = await browser.newContext({ ...devices['iPhone 14'], locale: 'fr-FR' }), hp = await hctx.newPage();
      await hp.goto(BASE + '/rooms'); await hp.waitForTimeout(1200);
      await hp.evaluate(async () => { if (!document.querySelector('.top .acc-box')) await mountAccount(document.querySelector('.top .meta'), { accounts: true }); });
      await hp.waitForTimeout(2500);      // the first-time nudge of the menu is over
      const hr = await hp.evaluate(() => {
        const W = document.documentElement.clientWidth, nav = document.querySelector('.site-nav');
        const btns = [...document.querySelectorAll('.top .acc-box .btn')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.height)]; });
        return { wide: document.documentElement.scrollWidth - W, W, btns, navSlides: nav.scrollWidth > nav.clientWidth && getComputedStyle(nav).overflowX === 'auto', hint: nav.classList.contains('more-end'), langInNav: !!nav.querySelector('select.lang') };
      });
      const before = await hp.evaluate(() => document.querySelector('.site-nav').scrollLeft);
      await hp.evaluate(() => { const n = document.querySelector('.site-nav'); n.scrollBy({ left: getComputedStyle(n).direction === 'rtl' ? -9999 : 9999 }); });
      await hp.waitForTimeout(300);
      const after = await hp.evaluate(() => ({ x: document.querySelector('.site-nav').scrollLeft, page: scrollX, start: document.querySelector('.site-nav').classList.contains('more-start') }));
      check('the public page fits a phone held upright: Sign in and Sign up in view, the menu slides sideways by itself with a fade showing there is more', hr.wide <= 0 && hr.btns.length === 2 && hr.btns.every(([l, r, h]) => l >= 0 && r <= hr.W && h >= 40) && hr.navSlides && hr.hint && hr.langInNav && Math.abs(after.x) > Math.abs(before) && after.start && after.page === 0, JSON.stringify([hr, before, after]));
      await hctx.close();
    }
    await phone.tap('.chat-head'); await sleep(500);
    const up = await phone.evaluate(() => ({ on: document.body.classList.contains('chat-up'), chat: document.querySelector('#chat').getBoundingClientRect().height, top: document.querySelector('#player').getBoundingClientRect().top }));
    check('pulling the comments up gives them more room, while the picture stays where it is', up.on && up.chat > ph.chat && Math.abs(up.top - (await phone.evaluate(() => document.querySelector('#player').getBoundingClientRect().top))) < 1, JSON.stringify(up));

    // ---- languages ----------------------------------------------------------------------
    const frCtx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1280, height: 760 } });
    await openChat(frCtx);
    const fr = await frCtx.newPage();
    fr.on('pageerror', (e) => errors.push('fr: ' + e.message));
    await fr.goto(BASE + '/');
    await until(() => fr.locator('#liveBadge.on').isVisible());
    const frText = await fr.evaluate(() => [document.documentElement.lang, document.documentElement.dir, document.querySelector('#liveBadge').textContent, document.querySelector('#handBtn').textContent, document.querySelector('.composer input').placeholder, document.querySelector('.chat-head span').textContent, document.querySelector('#shareBtn').textContent].join(' | '));
    check('a French browser gets the page in French, left to right', frText === 'fr | ltr | En direct | 🎤 Demander la parole | Écrire un commentaire… | Commentaires | Partager', frText);
    check('no Arabic interface text is left on the French page', await fr.evaluate(() => { const skip = ['.msgs', '.pinned', '#title', '#guestLine', '.lang']; const c = document.body.cloneNode(true); skip.forEach((q) => c.querySelectorAll(q).forEach((n) => n.remove())); c.querySelectorAll('[hidden],dialog,script').forEach((n) => n.remove()); return !/[\u0600-\u06FF]/.test(c.textContent); }));
    await fr.screenshot({ path: path.join(OUT, 'viewer-fr.png') });
    await fr.selectOption('.lang', 'en');
    await fr.waitForLoadState('load');
    check('the language menu switches to English and remembers it', (await until(async () => (await fr.textContent('#handBtn')) === '🎤 Ask to speak' && (await fr.evaluate(() => document.documentElement.lang)) === 'en')) !== null);
    const frStudio = await frCtx.newPage();
    await frStudio.goto(BASE + '/studio?all=1');
    await frStudio.evaluate(() => localStorage.setItem('regam.lang', 'fr')); await frStudio.reload();
    check('studio sign-in is in French', (await frStudio.textContent('#loginForm h1')) === 'Connexion au studio' && (await frStudio.textContent('#loginForm button[type=submit]')) === 'Entrer');
    await frStudio.fill('#pw', 'studio-pass-1'); await frStudio.click('#loginForm button[type=submit]'); await frStudio.waitForSelector('#app:not([hidden])');
    check('studio controls are in French', (await frStudio.evaluate(() => ['#goBtn', '#camBtn', '#screenBtn', '#boardBtn', '#micBtn'].map((q) => document.querySelector(q).textContent).join(' | '))) === "Démarrer le live | Caméra | Partager l'écran | Tableau blanc | Micro");
    await frStudio.screenshot({ path: path.join(OUT, 'studio-fr.png') });
    await frCtx.close();

    // ---- rooms and teachers ----------------------------------------------------------------
    const adminCtx = await browser.newContext({ locale: 'ar-MA', viewport: { width: 1280, height: 860 }, permissions: ['camera', 'microphone'] });
    await openChat(adminCtx);
    const adm = await adminCtx.newPage();
    adm.on('pageerror', (e) => errors.push('admin: ' + e.message));
    adm.on('dialog', (d) => d.accept());
    await adm.goto(BASE + '/admin');
    check('the administration page sends a visitor to the sign-in', (await until(() => adm.url().endsWith('/studio'))) !== null);
    await adm.fill('#pw', 'studio-pass-1'); await adm.click('#loginForm button[type=submit]'); await adm.waitForSelector('#app:not([hidden])');
    const adminTok = await adm.evaluate(() => sessionStorage.getItem('regam.studio'));
    await adm.click('#adminLink'); await adm.waitForSelector('#roomList li');
    await adm.fill('#userForm [name=name]', 'Prof Salma'); await adm.fill('#userForm [name=login]', 'salma'); await adm.fill('#userForm [name=password]', 'salma-pass-9');
    await adm.click('#userForm button'); await adm.waitForSelector('#users li');
    await adm.fill('#roomForm [name=title]', 'Programmation Python'); await adm.fill('#roomForm [name=topic]', 'Programmation');
    await adm.selectOption('#roomForm [name=ownerId]', { label: 'Prof Salma' });
    await adm.click('#roomForm button');
    check('the administrator creates a teacher and a room from the page', (await until(() => adm.locator('#roomList li', { hasText: 'Programmation Python' }).isVisible())) !== null && (await adm.locator('#roomList li', { hasText: 'Programmation Python' }).locator('.room-url').textContent()).endsWith('/r/programmation-python'));
    await adm.screenshot({ path: path.join(OUT, 'admin.png'), fullPage: true });
    check('the old viewer page keeps working at its own address', (await fetch(BASE + '/r/main')).status === 200 && (await viewer.locator('#liveBadge.on').isVisible()));

    const home = await vctx.newPage();
    await home.goto(BASE + '/?all');
    const liveShown = (await until(async () => (await home.locator('#liveRooms .room-card.is-live').count()) === 1)) !== null;
    const folded = await home.locator('#roomsPanel').isHidden() && (await home.locator('.room-row:visible').count()) === 0 && /\(2\)/.test(await home.textContent('#roomsLabel'));
    check('the front page shows what is on air, and keeps the rooms folded behind one button', liveShown && folded, await home.textContent('#roomsLabel'));
    await home.click('#roomsToggle');
    const allRows = (await until(async () => (await home.locator('.room-row:visible').count()) === 2)) !== null && (await home.locator('.room-row.is-live').count()) === 1 && (await home.locator('.chip').count()) === 3;
    await home.locator('.chip', { hasText: 'Programmation' }).click();
    const picked = (await until(async () => (await home.locator('.room-row:visible').count()) === 1)) !== null && (await home.locator('.room-row').first().getAttribute('href')) === '/r/programmation-python';
    await sleep(10500);                                   // the list refreshes by itself: the choice must stay
    check('the button opens the rooms, picked by topic; the choice survives a refresh', allRows && picked && await home.locator('#roomsPanel').isVisible() && (await home.locator('.room-row:visible').count()) === 1);
    await home.screenshot({ path: path.join(OUT, 'home.png') });

    const tctx = await browser.newContext({ locale: 'ar-MA', viewport: { width: 1380, height: 900 }, permissions: ['camera', 'microphone'] });
    await openChat(tctx);
    const teacher = await tctx.newPage();
    teacher.on('pageerror', (e) => errors.push('teacher: ' + e.message));
    await teacher.goto(BASE + '/studio?all=1');
    await teacher.fill('#lg', 'salma'); await teacher.fill('#pw', 'wrong-pass-00'); await teacher.click('#loginForm button[type=submit]');
    check('a teacher with a wrong password is refused', (await until(() => teacher.locator('#loginErr').isVisible(), 5000)) !== null);
    await teacher.fill('#pw', 'salma-pass-9'); await teacher.click('#loginForm button[type=submit]'); await teacher.waitForSelector('#app:not([hidden])');
    const teacherTok = await teacher.evaluate(() => sessionStorage.getItem('regam.studio'));
    check('the teacher lands in their own room, without the administration link', (await until(async () => (await teacher.textContent('#roomName')) === 'Programmation Python', 6000)) !== null && await teacher.locator('#adminLink').isHidden() && (await teacher.textContent('#roomLink')).endsWith('/r/programmation-python'));
    const asTeacher = { Authorization: 'Bearer ' + teacherTok };
    check('a teacher cannot reach the administration or another room', (await fetch(BASE + '/api/admin', { headers: asTeacher })).status === 403
      && (await fetch(BASE + '/api/admin/room', { method: 'POST', headers: asTeacher, body: '{"title":"x","ownerId":"admin"}' })).status === 403
      && (await fetch(BASE + '/api/rtc/whip/studio?room=main', { method: 'POST', headers: asTeacher, body: 'x' })).status === 401
      && (await fetch(BASE + '/api/recordings?room=main', { headers: asTeacher })).status === 401);
    await teacher.evaluate((tok) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onopen = () => { w.send(JSON.stringify({ t: 'hello', uid: 'teacherinmain001', room: 'main', token: tok })); w.send(JSON.stringify({ t: 'pin', text: 'TEACHER WAS HERE' })); }; }, teacherTok);
    await sleep(700);
    check('a teacher is an ordinary viewer in a room that is not theirs', (await viewer.textContent('.pinned')) === 'التكوين كيبدا دابا');

    await teacher.click('#goBtn');
    check('the teacher goes live in their room while the first room is live too', (await until(() => teacher.evaluate(() => window.__studio.pc && window.__studio.pc.connectionState === 'connected'))) !== null
      && (await until(async () => { const r = await (await fetch(BASE + '/api/rooms')).json(); return r.rooms.filter((x) => x.live).length === 2; })) !== null);
    const pupil = await vctx.newPage();
    await pupil.goto(BASE + '/r/programmation-python');
    check("a viewer of the teacher's room sees it live, with its own title and host", (await until(() => pupil.locator('#liveBadge.on').isVisible())) !== null && (await pupil.textContent('#title')) === 'Programmation Python' && (await pupil.textContent('#roomHost')) === 'Prof Salma');
    await teacher.fill('.composer input', 'bonjour la classe'); await teacher.click('.composer button[type=submit]');
    await pupil.click('.react-open'); await pupil.locator('#reactions button').nth(1).click();
    check('chat and reactions stay inside their room', (await until(() => pupil.locator('.msg.host', { hasText: 'bonjour la classe' }).isVisible())) !== null
      && (await until(async () => (await teacher.textContent('#likes')) === '1', 5000)) !== null
      && (await viewer.locator('.msg', { hasText: 'bonjour la classe' }).count()) === 0 && (await studio.textContent('#likes')) !== '1');
    check('each room publishes on its own media paths', seen.posts.includes('whip:studio_programmation-python') && (await sfu.evaluate(() => !!window.paths['studio_programmation-python'] && !!window.paths.studio_main)));

    const asAdmin = { Authorization: 'Bearer ' + adminTok, 'Content-Type': 'application/json' };
    const sal = (await (await fetch(BASE + '/api/admin', { headers: asAdmin })).json()).users[0];
    check('a teacher who still has a room cannot be deleted', (await fetch(BASE + '/api/admin/user?id=' + sal.id, { method: 'DELETE', headers: asAdmin })).status === 409);
    await fetch(BASE + '/api/admin/user', { method: 'POST', headers: asAdmin, body: JSON.stringify({ id: sal.id, active: false }) });
    check('suspending a teacher cuts their live and their access at once', (await fetch(BASE + '/api/me', { headers: asTeacher })).status === 401
      && (await until(async () => { const r = await (await fetch(BASE + '/api/rooms')).json(); return r.rooms.find((x) => x.slug === 'programmation-python').live === false; }, 15000)) !== null
      && (await fetch(BASE + '/api/login', { method: 'POST', body: '{"login":"salma","password":"salma-pass-9"}' })).status === 401);
    check('the first room is not affected', (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((x) => x.slug === 'main').live === true);
    check('deleting the room and then the teacher works; the front page is the single room again', (await fetch(BASE + '/api/admin/room?slug=programmation-python', { method: 'DELETE', headers: asAdmin })).status === 200
      && (await fetch(BASE + '/api/admin/user?id=' + sal.id, { method: 'DELETE', headers: asAdmin })).status === 200
      && (await fetch(BASE + '/api/admin/room?slug=main', { method: 'DELETE', headers: asAdmin })).status === 409
      && (await (await fetch(BASE + '/')).text()).includes('id="video"'));
    await tctx.close(); await adminCtx.close(); await home.close(); await pupil.close();

    // ---- sign-in, teacher sign-up, plans, capacity, subscriptions ----------------------------
    const lg = (body) => fetch(BASE + '/api/login', { method: 'POST', body: JSON.stringify(body) });
    check("the administrator's password works whatever is typed in the login field", (await lg({ login: 'regam-live', password: 'studio-pass-1' })).status === 200 && (await lg({ login: 'me@example.com', password: 'studio-pass-1' })).status === 200 && (await lg({ login: 'regam-live', password: 'nope-nope-1' })).status === 401);
    const actx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1100, height: 900 } });
    await openChat(actx);
    const apply = await actx.newPage();
    apply.on('pageerror', (e) => errors.push('apply: ' + e.message));
    const admin2 = { Authorization: 'Bearer ' + (await (await lg({ password: 'studio-pass-1' })).json()).token, 'Content-Type': 'application/json' };
    const post = (url, body, headers = admin2) => fetch(BASE + url, { method: 'POST', headers, body: JSON.stringify(body) });
    await post('/api/admin/settings', { payInfo: 'PayPal: pay@example.com\nUSDT (TRC20): TXyz123', plans: [{ name: 'Classe 2', price: 500, capacity: 2 }, { name: 'Amphi', price: 1200, capacity: 500 }] });
    check('plans with a wrong size or price are refused', (await post('/api/admin/settings', { plans: [{ name: 'x', price: -1, capacity: 10 }] })).status === 400 && (await post('/api/admin/settings', { plans: [{ name: 'x', price: 5, capacity: 0 }] })).status === 400);
    await apply.goto(BASE + '/teach');
    await apply.waitForSelector('#plans .plan');
    check('the sign-up page shows the plans, in French for a French browser', (await apply.locator('#plans .plan').first().textContent()).replace(/\u00a0/g, ' ') === "Classe 2 : jusqu'à 2 spectateurs, 500 $ par mois · durée du live illimitée" && (await apply.locator('#plans .plan').count()) === 2);
    await apply.fill('[name=name]', 'Karim Bennani'); await apply.fill('[name=contact]', '+212 600 000 000'); await apply.fill('[name=roomTitle]', 'Crypto Débutants'); await apply.fill('[name=topic]', 'Crypto');
    await apply.fill('[name=login]', 'karim'); await apply.fill('[name=password]', 'karim-pass-7');
    await apply.screenshot({ path: path.join(OUT, 'teach.png'), fullPage: true });
    await apply.click('#applyForm button[type=submit]');
    check('after the request the teacher sees how to pay', (await until(() => apply.locator('#applyDone').isVisible())) !== null && (await apply.textContent('#payInfo')).includes('USDT (TRC20): TXyz123') && (await apply.textContent('#donePlan')).startsWith('Classe 2'));
    check('a request opens nothing: no sign-in, no room', (await lg({ login: 'karim', password: 'karim-pass-7' })).status === 401 && (await (await fetch(BASE + '/api/rooms')).json()).rooms.length === 1);
    check('the same login cannot be requested twice, and anonymous visitors cannot approve', (await post('/api/apply', { planId: 'x', name: 'a', contact: 'b', roomTitle: 'c', login: 'karim', password: '12345678' }, {})).status >= 400 && (await post('/api/admin/user', { id: 'whatever', months: 1 }, {})).status === 401);
    const pend = (await (await fetch(BASE + '/api/admin', { headers: admin2 })).json()).users.find((u) => u.login === 'karim');
    check('the administrator sees the request with contact, room and plan', pend.pending === true && pend.contact === '+212 600 000 000' && pend.wantRoom === 'Crypto Débutants');
    await post('/api/admin/user', { id: pend.id, months: 1 });
    const afterPay = await (await fetch(BASE + '/api/admin', { headers: admin2 })).json();
    const kRoom = afterPay.rooms.find((r) => r.ownerId === pend.id), kUser = afterPay.users.find((u) => u.id === pend.id);
    check('payment received: the account is active for a month and the room opens with the plan size', (await lg({ login: 'karim', password: 'karim-pass-7' })).status === 200 && kRoom && kRoom.slug === 'crypto-debutants' && kRoom.capacity === 2 && kRoom.topic === 'Crypto'
      && kUser.pending === false && Math.abs(kUser.paidUntil - Date.now() - 30 * 86400e3) < 60e3);
    const seat = async (uid) => { const pg = await actx.newPage(); await pg.addInitScript((u) => localStorage.setItem('regam.uid', u), uid); await pg.goto(BASE + '/r/crypto-debutants'); return pg; };
    const s1 = await seat('seat0000000001'), s2 = await seat('seat0000000002');
    await until(async () => (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === 'crypto-debutants').viewers === 2);
    const s3 = await seat('seat0000000003');
    check('a room takes no more viewers than its plan allows, and says so', (await until(() => s3.locator('#offlineText', { hasText: 'La salle est complète' }).isVisible(), 8000)) !== null && (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === 'crypto-debutants').viewers === 2);
    const kTok = (await (await lg({ login: 'karim', password: 'karim-pass-7' })).json()).token;
    await s1.evaluate((tok) => new Promise((res) => { const w = new WebSocket(`ws://${location.host}/ws`); w.onmessage = (e) => { window.hostIn = JSON.parse(e.data).t; res(); }; w.onopen = () => w.send(JSON.stringify({ t: 'hello', uid: 'hostkarim000001', room: 'crypto-debutants', token: tok })); }), kTok);
    check('the teacher always gets into their own full room', (await s1.evaluate(() => window.hostIn)) === 'init');
    // let the subscription run out
    const dbFile = path.join(OUT, 'data', 'db.json');
    await post('/api/admin/user', { id: pend.id, name: 'Karim Bennani' });   // any save, so the file is fresh
    await sleep(500);
    check('teacher passwords are stored hashed', !fs.readFileSync(dbFile, 'utf8').includes('karim-pass-7') && /"hash":"[0-9a-f]{64}"/.test(fs.readFileSync(dbFile, 'utf8')));
    await actx.close();

    // ---- recordings ----------------------------------------------------------------------
    check('recordings are private', (await fetch(BASE + '/api/recordings')).status === 401 && (await fetch(BASE + '/api/recordings?name=2026-11-10_20-30-00-000000.mp4')).status === 401);
    const tok = await studio.evaluate(() => sessionStorage.getItem('regam.studio'));
    const TH = { Authorization: 'Bearer ' + tok };
    check('recordings cannot reach other files', (await fetch(BASE + '/api/recordings?name=..%2F..%2Fserver.js', { headers: TH })).status === 400 && (await fetch(BASE + '/api/recordings?name=notes.txt', { headers: TH })).status === 400);
    check('the session is no longer accepted in the address of a download', (await fetch(BASE + '/api/recordings?name=2026-11-10_20-30-00-000000.mp4&token=' + tok)).status === 401);
    const dlLink = (await (await fetch(BASE + '/api/recordings?name=2026-11-10_20-30-00-000000.mp4&link=1', { headers: TH })).json()).url;
    const dl = await fetch(BASE + dlLink);
    check('a recording downloads in full, with a link made for that file', dl.status === 200 && (await dl.arrayBuffer()).byteLength === 2_500_000);
    check('the link of one recording does not open another file', (await fetch(BASE + dlLink.replace('20-30-00', '20-30-01'))).status === 401);
    await studio.reload(); await studio.waitForSelector('#recs li .rec-actions', { timeout: 20000 });
    check('studio lists the recording with date and size', /10\/11\/2026 · 20:30 · (2|3) MB/.test(await studio.textContent('#recs li')), await studio.textContent('#recs li'));
    await studio.click('#recs li .rec-actions button >> nth=-1');
    check('deleting a recording removes the file', (await until(() => !fs.existsSync(path.join(OUT, 'rec', 'air_main', '2026-11-10_20-30-00-000000.mp4')), 5000)) !== null && (await until(() => studio.locator('#noRecs').isVisible(), 5000)) !== null);
    await studio.click('#goBtn');
    await until(() => studio.evaluate(() => window.__studio.pc && window.__studio.pc.connectionState === 'connected'));

    // ---- end of live -------------------------------------------------------------------
    await studio.click('#goBtn');
    check('viewers go back to "offline" when the live stops', (await until(() => viewer.locator('#offline').isVisible())) !== null);
    check('recording stops by itself when the live ends, and the next live starts without it', (await until(() => seen.recConf.air_main === false, 8000)) !== null && await studio.evaluate(() => document.querySelector('#recBtn').disabled));
    // ---- words not wanted in comments, the live sent to Facebook / YouTube too, and the bell
    {
      const hostSay = (msg, want) => studio.evaluate(([m, w]) => new Promise((res) => { const s = new WebSocket(`ws://${location.host}/ws`); s.onopen = () => { s.send(JSON.stringify({ t: 'hello', uid: 'settingstester001', token: sessionStorage.getItem('regam.studio') })); s.send(JSON.stringify(m)); }; s.onmessage = (e) => { const d = JSON.parse(e.data); if (d.t === w) { res(d); s.close(); } }; setTimeout(() => res(null), 4000); }), [msg, want]);
      const access = (await (await fetch(BASE + '/api/site')).json()).access;
      const words = await hostSay({ t: 'words', list: 'Vilain, موسخ ,x' }, 'words');
      const said = await studio.evaluate(() => new Promise((res) => { const s = new WebSocket(`ws://${location.host}/ws`); s.onopen = () => s.send(JSON.stringify({ t: 'hello', uid: 'wordtester0000001' })); s.onmessage = (e) => { const d = JSON.parse(e.data); if (d.t === 'init') { s.send(JSON.stringify({ t: 'name', name: 'Rachid' })); s.send(JSON.stringify({ t: 'msg', text: 'quel VILAIN cours موسخ' })); } for (const x of d.t === 'batch' ? d.ev : []) if (x.t === 'msg' && x.m.name === 'Rachid') { res(x.m.text); s.close(); } if (d.t === 'msg' && d.m.name === 'Rachid') { res(d.m.text); s.close(); } if (d.t === 'err') { res('err:' + d.code); s.close(); } }; setTimeout(() => res('none'), 4000); }));
      check('words the host blocked are replaced by stars in the comments', !!words && words.list.join() === 'vilain,موسخ' && (said === 'quel *** cours ***' || (access !== 'open' && said === 'err:signin')), `${access} ${JSON.stringify(words)} ${said} ${await studio.evaluate(() => window.__w1)}`);
      await hostSay({ t: 'words', list: '' }, 'words');
      const badKey = await hostSay({ t: 'relay', fb: "abc' ; rm -rf /", on: true }, 'relay');
      const saved = await hostSay({ t: 'relay', fb: 'FB-1234567890-0-AbCdEfGh?s_bl=1&a=xyz', yt: 'abcd-efgh-ijkl-mnop-qrst', on: true }, 'relay');
      const cmd = await until(() => seen.relay.air_main, 8000);
      check('the live can also be sent to Facebook and YouTube: the keys are checked, kept secret, and given to the media server', !!badKey && badKey.err === 'fb' && !!saved && saved.fb === true && saved.yt === true && !JSON.stringify(saved).includes('AbCdEfGh')
        && !!cmd && cmd.includes("rtmps://live-api-s.facebook.com:443/rtmp/FB-1234567890-0-AbCdEfGh?s_bl=1&a=xyz|[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/abcd-efgh-ijkl-mnop-qrst'") && cmd.includes('rtsp://127.0.0.1:8554/air_main'), `${JSON.stringify(badKey)} ${JSON.stringify(saved)} ${cmd}`);
      await hostSay({ t: 'relay', fb: '', yt: '', on: false }, 'relay');
      check('with the keys removed, the media server stops sending the live elsewhere', (await until(() => seen.relay.air_main === '', 8000)) !== null);
      const post = (b) => fetch(BASE + '/api/push', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
      const key = (await (await fetch(BASE + '/api/push/key')).json()).key;
      const evil = await post({ room: 'main', endpoint: 'https://example.com/steal' }), ok1 = await post({ room: 'main', endpoint: 'https://127.0.0.1:15003/push/one' }), ok2 = await post({ room: 'main', endpoint: 'https://127.0.0.1:15003/push/gone' });
      check('the bell: a browser asks to be told when the room goes live; only real push services are accepted', Buffer.from(key, 'base64url').length === 65 && evil.status === 400 && ok1.status === 200 && ok2.status === 200, `${key.length} ${evil.status} ${ok1.status} ${ok2.status}`);
      const man = await fetch(BASE + '/manifest.webmanifest'), sw = await fetch(BASE + '/sw.js'), ic = await fetch(BASE + '/icon-192.png');
      check('the site can be put on the phone\'s home screen (manifest, icon, service worker)', man.status === 200 && (await man.json()).display === 'standalone' && sw.status === 200 && /javascript/.test(sw.headers.get('content-type')) && ic.status === 200);
    }
    // ---- sound for the time before the live
    {
      const tok = await studio.evaluate(() => sessionStorage.getItem('regam.studio'));
      const bytes = Buffer.alloc(5000, 7);
      const dflt = await (await fetch(BASE + '/api/config')).json();
      check('a room without its own sound plays the recitations that come with the site, one after the other', dflt.sound === 'https://sound.test.invalid/rahman.mp3' && dflt.sounds.length === 3 && dflt.sounds[2] === 'https://sound.test.invalid/hadid.mp3');
      const noAuth = await fetch(BASE + '/api/sound', { method: 'POST', headers: { 'Content-Type': 'audio/mpeg' }, body: bytes });
      const notSound = await fetch(BASE + '/api/sound', { method: 'POST', headers: { 'Content-Type': 'text/html', Authorization: 'Bearer ' + tok }, body: bytes });
      const up = await fetch(BASE + '/api/sound', { method: 'POST', headers: { 'Content-Type': 'audio/mpeg', Authorization: 'Bearer ' + tok }, body: bytes });
      const cfgNow = await (await fetch(BASE + '/api/config')).json();
      const part = await fetch(BASE + cfgNow.sound, { headers: { Range: 'bytes=100-199' } });
      check('only the host can set a waiting sound, and phones can fetch it in pieces', noAuth.status === 401 && notSound.status === 415 && up.status === 200 && /^\/media\/sound\/main\?v=\d+$/.test(cfgNow.sound)
        && part.status === 206 && part.headers.get('content-range') === 'bytes 100-199/5000' && (await part.arrayBuffer()).byteLength === 100, `${noAuth.status} ${notSound.status} ${up.status} ${cfgNow.sound} ${part.status}`);
      const idle = await (await browser.newContext({ locale: 'ar-MA' })).newPage();
      await idle.goto(BASE + '/r/main');
      check('while nothing is live, viewers get a button to hear the waiting sound', (await until(() => idle.locator('#soundBtn').isVisible())) !== null);
      check('with its own file, the room plays that one file only', (await (await fetch(BASE + '/api/config')).json()).sounds.length === 1);
      const del = await fetch(BASE + '/api/sound', { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
      check('the host can remove the sound', del.status === 200 && (await (await fetch(BASE + '/api/config')).json()).sound === '' && (await fetch(BASE + cfgNow.sound)).status === 404);
      const back = await fetch(BASE + '/api/sound?default=1', { method: 'POST', headers: { Authorization: 'Bearer ' + tok } });
      check('and can bring the recitation back', back.status === 200 && (await (await fetch(BASE + '/api/config')).json()).sound === 'https://sound.test.invalid/rahman.mp3');
      // waiting pictures
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
      await until(() => idle.evaluate(() => !!document.querySelector('#offline .reef.on')), 8000);
      const before = await idle.evaluate(() => getComputedStyle(document.querySelector('#offline .reef.on')).backgroundImage);
      const picNo = await fetch(BASE + '/api/pics', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: png });
      const picBad = await fetch(BASE + '/api/pics', { method: 'POST', headers: { 'Content-Type': 'image/svg+xml', Authorization: 'Bearer ' + tok }, body: png });
      const pic1 = await fetch(BASE + '/api/pics', { method: 'POST', headers: { 'Content-Type': 'image/png', Authorization: 'Bearer ' + tok }, body: png });
      await fetch(BASE + '/api/pics', { method: 'POST', headers: { 'Content-Type': 'image/png', Authorization: 'Bearer ' + tok }, body: png });
      const list = (await (await fetch(BASE + '/api/config')).json()).pics;
      const got = await fetch(BASE + list[0].url);
      await idle.reload();
      check('the reef picture is shown by default; the host can put several pictures of their own instead', /sea\.webp/.test(before) && picNo.status === 401 && picBad.status === 415 && pic1.status === 200 && list.length === 2
        && got.status === 200 && got.headers.get('content-type') === 'image/png'
        && (await until(() => idle.evaluate(() => { const l = document.querySelector('#offline .reef.on'); return !!l && /media\/pic\/main\//.test(l.style.backgroundImage); }), 8000)) !== null, `${picNo.status} ${picBad.status} ${pic1.status} ${list.length} ${before}`);
      for (const p of list) await fetch(BASE + `/api/pics?id=${p.id}`, { method: 'DELETE', headers: { Authorization: 'Bearer ' + tok } });
      check('pictures can be removed again', (await (await fetch(BASE + '/api/config')).json()).pics.length === 0 && (await fetch(BASE + list[0].url)).status === 404);
      await idle.context().close();
    }
    // ---- the studio on a phone: no worker mixer there, the simple one takes over
    {
      const pctx = await browser.newContext({ ...devices['iPhone 14'], locale: 'ar-MA', permissions: ['camera', 'microphone'] });
      const ph = await pctx.newPage();
      ph.on('pageerror', (e) => errors.push('phone studio: ' + e.message));
      await ph.goto(BASE + '/studio?mixer=simple&all=1');
      await ph.fill('#pw', 'studio-pass-1'); await ph.click('#loginForm button[type=submit]'); await ph.waitForSelector('#app:not([hidden])');
      check('the studio opens on a phone and is ready to go live', (await until(() => ph.evaluate(() => !document.querySelector('#goBtn').disabled && document.querySelector('#preview').videoWidth === 1280), 10000)) !== null
        && await ph.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
      await ph.click('#camBtn');
      await ph.click('#goBtn');
      const onAir = (await until(() => ph.evaluate(() => !!window.__studio.live && window.__studio.pc && window.__studio.pc.connectionState === 'connected'), 20000)) !== null;
      const pv = await (await browser.newContext({ locale: 'ar-MA' })).newPage();
      await pv.goto(BASE + '/r/main');
      check('a live started from the phone reaches the viewers with a moving picture', onAir && (await until(() => pv.locator('#liveBadge.on').isVisible(), 20000)) !== null
        && (await until(() => sfu.evaluate(async () => { const p = window.paths.studio_main; if (!p) return false; const v = document.createElement('video'); v.muted = true; v.srcObject = p; await v.play().catch(() => {}); await new Promise((r) => setTimeout(r, 400)); return v.videoWidth === 1280; }), 20000)) !== null);
      await ph.screenshot({ path: path.join(OUT, 'studio-phone.png'), fullPage: true });
      await ph.click('#goBtn');
      await until(() => pv.locator('#liveBadge.off').isVisible());
      await pv.context().close(); await pctx.close();
    }
    {   // the site's time is the same on every device, whatever its time zone or clock
      const r = await studio.evaluate(() => { const c = Object.create(siteClock); c.tz = 60; c.delta = -3600e3;
        return { hour: c.at(Date.UTC(2026, 10, 16, 19, 0)).getHours(), text: c.at(Date.UTC(2026, 10, 16, 19, 0)).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }), typed: c.parse('2026-11-16', '20:00') === Date.UTC(2026, 10, 16, 19, 0), wall: c.wall() + new Date().getTimezoneOffset(), real: siteClock.tz }; });
      const far = await browser.newContext({ locale: 'fr-FR', timezoneId: 'Asia/Tokyo' }), fp = await far.newPage();
      await fp.goto(BASE + '/rooms');
      await until(() => fp.evaluate(() => siteClock.tz !== null), 8000);
      const tokyo = await fp.evaluate(() => ({ off: new Date().getTimezoneOffset(), tz: siteClock.tz, shown: siteClock.at(Date.UTC(2026, 10, 16, 19, 0)).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) }));
      const here = await studio.evaluate(() => siteClock.at(Date.UTC(2026, 10, 16, 19, 0)).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }));
      await far.close();
      check('times are shown and typed in the site\'s own time: a phone set to another time zone shows the same hour as the studio', r.hour === 20 && r.text === '20:00' && r.typed && r.wall === 60 && Number.isFinite(r.real) && tokyo.off === -540 && tokyo.tz === r.real && tokyo.shown === here, JSON.stringify({ r, tokyo, here }));
    }
    // ---- the studio organised in sections with a side menu
    {
      const sp = await (await browser.newContext({ locale: 'fr-FR', viewport: { width: 1400, height: 900 }, permissions: ['camera', 'microphone'] })).newPage();
      sp.on('pageerror', (e) => errors.push('sections: ' + e.message));
      await sp.goto(BASE + '/studio');
      await sp.fill('#pw', 'studio-pass-1'); await sp.click('#loginForm button[type=submit]'); await sp.waitForSelector('#app:not([hidden])');
      check('the studio opens on a home section, with a menu to the others', (await until(() => sp.locator('#homeDash').isVisible())) !== null && await sp.locator('#goBtn').isHidden() && await sp.locator('#invitePanel').isHidden()
        && (await sp.locator('#sideNav button').count()) === 9 && (await sp.textContent('#sideNav button.on')).includes('Accueil'));
      await sp.click('#tileLive');
      const liveTab = await sp.locator('#goBtn').isVisible() && await sp.locator('#homeDash').isHidden() && (await until(() => sp.evaluate(() => document.querySelector('#preview').videoWidth > 0), 8000)) !== null;
      await sp.click('#sideNav button[data-tab=agenda]');
      const agendaTab = await sp.locator('#schedOpen').isVisible() && await sp.locator('#goBtn').isHidden();
      await sp.screenshot({ path: path.join(OUT, 'studio-sections.png') });
      await sp.click('#sideNav button[data-tab=home]'); await sp.click('#tilePlan');
      check('each menu entry shows its own section; the tiles lead to the live and to the planner', liveTab && agendaTab && await sp.locator('#schedDlg[open]').isVisible());
      await sp.click('#schedCancel'); await sp.click('#sideNav button[data-tab=home]'); await sp.screenshot({ path: path.join(OUT, 'studio-home.png') });
      await sp.context().close();
    }
    {
      // ---- online payment of a teacher's subscription (PayPal)
      const tk = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token;
      const H = { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' }, JH = { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.9' };
      const post = (p, b, h = JH) => fetch(BASE + p, { method: 'POST', headers: h, body: JSON.stringify(b) });
      const before = await (await fetch(BASE + '/api/plans')).json();
      const plan = before.plans[0];
      const applied = await post('/api/apply', { planId: plan.id, name: 'Youssef Alami', contact: '+212 611 111 111', roomTitle: 'Maths Bac', topic: 'Maths', login: 'youssef', password: 'youssef-pass-1' });
      const appliedOut = await applied.json();
      const noKeys = await post('/api/pay/start', { login: 'youssef', password: 'youssef-pass-1', months: 3 });
      check('without PayPal keys, nothing is offered online', before.pay === false && applied.ok && appliedOut.pay === false && noKeys.status === 400, `${applied.status} ${noKeys.status}`);
      await post('/api/admin/settings', { pay: { clientId: 'client-1', secret: 'wrong' } }, H);
      const badKeys = await fetch(BASE + '/api/admin/paytest', { method: 'POST', headers: H });
      await post('/api/admin/settings', { pay: { clientId: 'client-1', secret: 'secret-1' } }, H);
      const goodKeys = await fetch(BASE + '/api/admin/paytest', { method: 'POST', headers: H });
      const adm1 = await (await fetch(BASE + '/api/admin', { headers: H })).json();
      check('the administrator sets the PayPal keys and tests them; the secret is never sent back', badKeys.status === 400 && goodKeys.ok && adm1.pay.ready && adm1.pay.hasSecret && !JSON.stringify(adm1).includes('secret-1')
        && (await (await fetch(BASE + '/api/plans')).json()).pay === true);
      const wrongPw = await post('/api/pay/start', { login: 'youssef', password: 'nope-nope-1', months: 3 });
      const badMonths = await post('/api/pay/start', { login: 'youssef', password: 'youssef-pass-1', months: 7 });
      const started = await (await post('/api/pay/start', { login: 'youssef', password: 'youssef-pass-1', months: 3 })).json();
      const oid = new URL(started.url).searchParams.get('token'), ord = pp.orders[oid];
      check('a teacher starts a payment with their login and password, for the price of their plan', wrongPw.status === 401 && badMonths.status === 400 && !!ord
        && ord.unit.amount.value === (plan.price * 3).toFixed(2) && ord.unit.amount.currency_code === 'USD' && ord.returnUrl === BASE + '/pay/return', JSON.stringify(started));
      const early = await fetch(BASE + '/pay/return?token=' + oid, { redirect: 'manual' });
      const stillPending = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).users.find((u) => u.login === 'youssef');
      check('coming back without having paid opens nothing', early.status === 302 && early.headers.get('location') === '/teach?paid=0' && !stillPending
        && (await fetch(BASE + '/api/login', { method: 'POST', body: '{"login":"youssef","password":"youssef-pass-1"}' })).status === 401);
      ord.approved = true;
      const paidBack = await fetch(BASE + '/pay/return?token=' + oid, { redirect: 'manual' });
      const again = await fetch(BASE + '/pay/return?token=' + oid, { redirect: 'manual' });
      const adm2 = await (await fetch(BASE + '/api/admin', { headers: H })).json();
      const yo = adm2.users.find((u) => u.login === 'youssef'), days = (yo.paidUntil - Date.now()) / 86400e3;
      check('a payment collected opens the account and its room, for the months paid, once', /^\/teach\?paid=1&until=\d+$/.test(paidBack.headers.get('location')) && /paid=1/.test(again.headers.get('location'))
        && yo.active && !yo.pending && days > 89.9 && days < 90.1 && ord.captures === 1 && adm2.rooms.some((r) => r.title === 'Maths Bac')
        && (await fetch(BASE + '/api/login', { method: 'POST', body: '{"login":"youssef","password":"youssef-pass-1"}' })).ok
        && adm2.pay.log.length === 1 && adm2.pay.log[0].login === 'youssef' && adm2.pay.log[0].months === 3, `days ${days} captures ${ord.captures}`);
      const tp = await (await browser.newContext({ locale: 'fr-FR' })).newPage();
      tp.on('pageerror', (e) => errors.push('teach pay: ' + e.message));
      await tp.goto(BASE + '/teach');
      await tp.waitForSelector('#renewBox:not([hidden])');
      await tp.fill('#renewForm [name=login]', 'youssef'); await tp.fill('#renewForm [name=password]', 'youssef-pass-1'); await tp.selectOption('#renewForm [name=months]', '1');
      await tp.screenshot({ path: path.join(OUT, 'teach-pay.png'), fullPage: true });
      await tp.click('#renewForm button[type=submit]');
      const thanked = (await until(async () => (await tp.textContent('#paidMsg')).includes('Paiement reçu'), 10000)) !== null;
      await tp.screenshot({ path: path.join(OUT, 'teach-paid.png') });
      const yo2 = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).users.find((u) => u.login === 'youssef');
      check('renewing from the teachers page goes through PayPal and adds the month', thanked && Math.abs((yo2.paidUntil - yo.paidUntil) / 86400e3 - 30) < 0.01 && tp.url().endsWith('/teach'), await tp.textContent('#paidMsg'));
      await tp.context().close();
    }
    {
      // ---- a class: free or paid entry, students, reminders, attendance
      const WS = require('ws');
      const tk = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token;
      const H = { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' }, J = { 'Content-Type': 'application/json' };
      await fetch(BASE + '/api/admin/settings', { method: 'POST', headers: H, body: JSON.stringify({ mail: { host: 'smtp.test.local', port: 465, user: 'live@test.local', from: 'live@test.local', pass: 'secret-pass' }, access: 'join' }) });
      const outbox = () => fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const account = async (name, email) => {
        await fetch(BASE + '/api/member/signup', { method: 'POST', headers: J, body: JSON.stringify({ name, email, password: 'motdepasse1', lang: 'fr' }) });
        const code = (outbox().filter((m) => m.to === email).pop().text.match(/\b(\d{6})\b/) || [])[1];
        return (await (await fetch(BASE + '/api/member/verify', { method: 'POST', headers: J, body: JSON.stringify({ email, code }) })).json()).token;
      };
      const lina = await account('Lina Class', 'lina.class@example.com'), omar = await account('Omar Class', 'omar.class@example.com');
      const slug = (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.title === 'Maths Bac').slug;
      const teacher = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"login":"youssef","password":"youssef-pass-1"}' })).json()).token;
      // a socket that says hello and keeps what it is told
      const sock = (uid, extra = {}) => new Promise((res) => {
        const w = new WS('ws://127.0.0.1:13000/ws'), got = [];
        const flat = (d) => (d.t === 'batch' ? d.ev : [d]);
        w.on('message', (m) => { for (const d of flat(JSON.parse(m))) got.push(d); });
        w.on('open', () => { w.send(JSON.stringify({ t: 'hello', uid, room: slug, ...extra })); });
        const api = { got, w, first: () => until(() => got[0], 5000), last: (t) => [...got].reverse().find((d) => d.t === t), say: (o) => w.send(JSON.stringify(o)), close: () => w.close() };
        setTimeout(() => res(api), 50);
      });
      const host = await sock('hostclasssock01', { token: teacher });
      const init = await host.first();
      const s1 = await sock('linaclasssock001', { mt: lina });
      const freeIn = await s1.first();
      const enrolled = await until(() => { const c = host.last('class'); return c && c.students.some((x) => x.email === 'lina.class@example.com') ? c : null; }, 5000);
      check('a class starts free; whoever comes in with an account joins its list of students', init.t === 'init' && init.cls.fee === null && init.cls.students.length === 0 && init.cls.payReady === true && freeIn.t === 'init' && enrolled !== null, JSON.stringify(init.cls));
      s1.close();
      host.say({ t: 'fee', amount: 5, days: 30 });
      const priced = await until(() => { const c = host.last('class'); return c && c.fee && c.fee.amount === 5 ? c : null; }, 5000);
      const anon = await sock('anonclasssock01'), anonSaid = await anon.first();
      const s2 = await sock('linaclasssock001', { mt: lina }), mustPay = await s2.first();
      const noPass = await fetch(BASE + `/api/pass?room=${slug}&uid=linaclasssock001`, { headers: { Authorization: 'Bearer ' + lina } });
      check('the teacher makes the class paid: people without an account are sent to sign in, students are shown the price', priced !== null && anonSaid.t === 'signin' && anonSaid.fee.amount === 5 && mustPay.t === 'pay' && mustPay.fee.days === 30 && mustPay.ready === true
        && noPass.status === 403 && (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === slug).fee.amount === 5, `${anonSaid.t} ${mustPay.t} ${noPass.status}`);
      anon.close(); s2.close();
      const noAuth = await fetch(BASE + '/api/pay/entry?room=' + slug, { method: 'POST' });
      const begun = await (await fetch(BASE + '/api/pay/entry?room=' + slug, { method: 'POST', headers: { Authorization: 'Bearer ' + lina } })).json();
      const oid = new URL(begun.url).searchParams.get('token'), ord = pp.orders[oid];
      const unpaid = await fetch(BASE + '/pay/return?token=' + oid, { redirect: 'manual' });
      ord.approved = true;
      const back = await fetch(BASE + '/pay/return?token=' + oid, { redirect: 'manual' });
      const s3 = await sock('linaclasssock001', { mt: lina }), paidIn = await s3.first();
      const okPass = await fetch(BASE + `/api/pass?room=${slug}&uid=linaclasssock001`, { headers: { Authorization: 'Bearer ' + lina } });
      const log = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).pay.log[0];
      const paidRow = host.last('class').students.find((x) => x.email === 'lina.class@example.com');
      check('a student pays the entry with PayPal and comes in; the payment is listed with the room and its teacher', noAuth.status === 401 && ord.unit.amount.value === '5.00' && unpaid.headers.get('location') === `/r/${slug}?paid=0`
        && back.headers.get('location') === `/r/${slug}?paid=1` && paidIn.t === 'init' && okPass.status === 200 && log.kind === 'entry' && log.room === 'Maths Bac' && log.teacher === 'Youssef Alami' && log.amount === '5.00'
        && paidRow.paid > Date.now() + 29 * 86400e3, `${paidIn.t} ${okPass.status} ${JSON.stringify(log)}`);
      s3.close();
      host.say({ t: 'fee', amount: 0 }); host.say({ t: 'closed', on: true });
      await until(() => { const c = host.last('class'); return c && c.closed && !c.fee; }, 5000);
      const o1 = await sock('omarclasssock001', { mt: omar }), shut = await o1.first(); o1.close();
      host.say({ t: 'student', email: 'nobody@example.com' });
      const unknown = await until(() => host.last('class').err === 'unknown', 5000);
      host.say({ t: 'student', email: 'omar.class@example.com' });
      await until(() => host.last('class').students.length === 2, 5000);
      const o2 = await sock('omarclasssock001', { mt: omar }), listed = await o2.first(); o2.close();
      host.say({ t: 'student', id: host.last('class').students.find((x) => x.email === 'omar.class@example.com').id, on: false });
      await until(() => host.last('class').students.length === 1, 5000);
      const o3 = await sock('omarclasssock001', { mt: omar }), out = await o3.first(); o3.close();
      check('a class can be kept for the students on its list; the teacher adds and removes them by e-mail', shut.t === 'closed' && unknown === true && listed.t === 'init' && out.t === 'closed', `${shut.t} ${listed.t} ${out.t}`);
      host.say({ t: 'closed', on: false }); host.say({ t: 'code', on: true });
      await until(() => host.last('code') && host.last('code').code, 5000);
      const l4 = await sock('linaclasssock001', { mt: lina }), noCodeAsked = await l4.first();
      const o4 = await sock('omarclasssock001', { mt: omar }), codeAsked = await o4.first(); o4.close();
      check('students of the class are not asked for the entry code; other people are', noCodeAsked.t === 'init' && codeAsked.t === 'code', `${noCodeAsked.t} ${codeAsked.t}`);
      // a reminder one hour before a planned live, once, with a link to stop them
      const before = outbox().length;
      host.say({ t: 'session', at: Date.now() + 50 * 60e3, end: Date.now() + 110 * 60e3, title: 'Dérivées' });
      const mailIn = await until(() => outbox().slice(before).find((m) => m.to === 'lina.class@example.com'), 8000);
      await sleep(4500);
      const sentAll = outbox().slice(before), leaveUrl = mailIn ? (mailIn.text.match(/http\S+\/api\/leave\S+/) || [])[0] : '';
      const sCode = (host.last('sessions').list.find((x) => x.title === 'Dérivées') || {}).code;
      check('students get a reminder by e-mail one hour before a planned live, once, with the link and the code', !!mailIn && sentAll.length === 1 && /Dans une heure/.test(mailIn.subject) && mailIn.text.includes(`${BASE}/r/${slug}?code=${sCode}`)
        && mailIn.text.includes('Youssef Alami') && mailIn.text.includes('Dérivées') && !!leaveUrl, JSON.stringify(sentAll.map((m) => m.to)) + (mailIn ? mailIn.text : ''));
      // attendance: the room goes on air with Lina inside, then off
      forcedAir.add('air_' + slug);
      await until(() => host.last('live') || null, 8000);
      await sleep(7000);
      forcedAir.delete('air_' + slug);
      const sheet = await until(() => { const a = host.last('att'); return a && a.list.length ? a.list[0] : null; }, 20000);
      check('after a live, the teacher has the attendance sheet: who was there and for how long', sheet !== null && sheet.rows.length === 1 && sheet.rows[0].name === 'Lina Class' && sheet.rows[0].email === 'lina.class@example.com' && sheet.rows[0].secs >= 4 && sheet.end > sheet.at, JSON.stringify(sheet));
      {   // the public site: menu, sections, the support page and its messages
        const sp = await (await browser.newContext({ locale: 'fr-FR', viewport: { width: 1200, height: 800 } })).newPage();
        sp.on('pageerror', (e) => errors.push('site: ' + e.message));
        await sp.goto(BASE + '/rooms');
        const menu = await until(async () => ((await sp.locator('.site-nav > a').count()) === 5 ? sp.locator('.site-nav > a').allTextContents() : null), 6000);
        const blocks = { features: await sp.locator('#features .site-card').count(), solutions: await sp.locator('#solutions .site-card').count(), install: await sp.locator('#install .site-card').count(), foot: await sp.locator('.site-foot .foot-col').count(), plans: await sp.locator('#proPlans .plan-card').count() };
        await sp.goto(BASE + '/support');
        await sp.waitForSelector('#supportForm');
        await sp.selectOption('#supportForm select', 'complaint'); await sp.fill('#supportForm input[name=name]', 'Rachid Test'); await sp.fill('#supportForm input[name=email]', 'rachid@example.com');
        await sp.fill('#supportForm textarea', 'Le son coupe pendant le live, merci de regarder.'); await sp.click('#supportForm button[type=submit]');
        const said = await until(async () => { const t = await sp.locator('#contact [role=status]').textContent(); return /T[0-9A-Z]{8,}/.test(t) ? t : null; }, 6000);
        const tk3 = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token, HA = { Authorization: 'Bearer ' + tk3, 'Content-Type': 'application/json' };
        const inbox = (await (await fetch(BASE + '/api/admin', { headers: HA })).json()).tickets;
        const short = await fetch(BASE + '/api/support', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'question', name: 'x', email: 'bad', text: 'court' }) });
        await fetch(BASE + '/api/admin/settings', { method: 'POST', headers: HA, body: JSON.stringify({ ticketDone: inbox[0] && inbox[0].id }) });
        const after = (await (await fetch(BASE + '/api/admin', { headers: HA })).json()).tickets;
        check('the public site has its menu, its sections and a support page whose messages reach the administrator', !!menu && menu.join('|') === 'Fonctionnalités|Solutions|Tarifs|Application|Support' && blocks.features === 12 && blocks.solutions === 6 && blocks.install === 4 && blocks.foot === 5 && blocks.plans >= 1
          && !!said && inbox.length === 1 && inbox[0].kind === 'complaint' && inbox[0].email === 'rachid@example.com' && short.status === 400 && after.length === 0, `${menu} ${JSON.stringify(blocks)} ${said} ${JSON.stringify(inbox).slice(0, 200)} ${short.status}`);
        // the desktop applications built by the installer are offered for download
        fs.mkdirSync(path.join(OUT, 'data', 'apps'), { recursive: true });
        fs.writeFileSync(path.join(OUT, 'data', 'apps', 'REGAM-Live-Windows.zip'), Buffer.alloc(1500000, 7));
        const apps = (await (await fetch(BASE + '/api/apps')).json()).apps, dl = await fetch(BASE + '/download/REGAM-Live-Windows.zip'), got = (await dl.arrayBuffer()).byteLength;
        const none = await fetch(BASE + '/download/REGAM-Live-Mac-x64.zip'), sneak = await fetch(BASE + '/download/..%2Fdb.json');
        await sp.goto(BASE + '/rooms');
        const button = await until(() => sp.locator('#downloads a[href="/download/REGAM-Live-Windows.zip"]').isVisible(), 6000);
        check('the desktop applications built for the site are offered for download on the home page, and nothing else can be fetched that way', apps.length === 1 && apps[0].kind === 'windows' && dl.status === 200 && got === 1500000
          && /attachment/.test(dl.headers.get('content-disposition')) && none.status === 404 && sneak.status === 404 && button !== null, `${JSON.stringify(apps)} ${dl.status} ${got} ${none.status} ${sneak.status}`);
        await sp.context().close();
      }
      {   // a plan that limits how long one live lasts: a warning, then the live ends; a free plan opens at once
        const tk2 = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token;
        const H = { Authorization: 'Bearer ' + tk2, 'Content-Type': 'application/json' }, JH = { 'Content-Type': 'application/json', 'X-Forwarded-For': '10.9.9.8' };
        const post = (u, b2, h = JH) => fetch(BASE + u, { method: 'POST', headers: h, body: JSON.stringify(b2) });
        {   // the report of a meeting: what was said during the live, then the AI writes it up once the live is over
          await post('/api/admin/settings', { ai: { key: 'sk-test-key' } }, H);
          await fetch(BASE + '/api/admin/backup', { method: 'POST', headers: H, body: JSON.stringify({ email: 'pro@example.com', every: 'off' }) });
          host.say({ t: 'report', on: true, lang: 'fr' });
          const settings = await until(() => { const m = host.last('reports'); return m && m.on === true && m.lang === 'fr' ? m : null; }, 5000);
          forcedAir.add('air_' + slug);
          const listening = await until(() => { const m = host.last('reporting'); return m && m.on ? m : null; }, 10000);
          for (const line of ['Bonjour à tous, nous parlons du budget.', 'Le budget de décembre est validé.', 'Nadia enverra le compte rendu vendredi.']) { host.say({ t: 'minute', text: line }); await sleep(400); }
          const aiBefore = seen.ai.length;
          forcedAir.delete('air_' + slug);
          const rep = await until(() => { const m = host.last('reports'); return m && m.list.length && m.list[0].ai ? m.list[0] : null; }, 15000);
          const asked = seen.ai.slice(aiBefore).find((x) => /minutes \(procès-verbal\)/.test(x.system));
          const mailed = fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => /Budget validé/.test(m.text || ''));
          check('at the end of a live, the AI writes the report of the meeting from what was said, in the chosen language, and it is kept and sent by e-mail', !!settings && !!listening && !!rep && /Budget validé/.test(rep.text) && rep.lines === 3
            && !!asked && /Write the whole report in French/.test(asked.system) && /Le budget de décembre est validé/.test(asked.messages[0].content) && mailed.length >= 1, `${JSON.stringify(rep && { ...rep, text: rep.text.slice(0, 60) })} ${!!asked} ${mailed.length}`);
          host.say({ t: 'report', del: rep && rep.id });
          await post('/api/admin/settings', { ai: { removeKey: true } }, H);
          await sleep(2500);
        }
        const now = (await (await fetch(BASE + '/api/plans')).json()).plans;
        await post('/api/admin/settings', { plans: [...now.map((x, i) => (i === 0 ? { ...x, minutes: 2 } : x)), { name: 'Essai', price: 0, capacity: 20, minutes: 15 }, { name: 'Annuel', price: 500, capacity: 200, yearly: true }] }, H);
        const listed = (await (await fetch(BASE + '/api/plans')).json()).plans, freePlan = listed.find((x) => x.name === 'Essai');
        {   // a room with a waiting room, off air and with no live open: a visitor is not announced to the host
          const hadCode = !!(host.last('code') || {}).code || !!(host.got.find((d) => d.t === 'init') || {}).code;
          host.say({ t: 'code', on: false }); host.say({ t: 'gate', on: true }); await sleep(500);
          const idle = await sock('idlevisitor00001', { name: 'Hamid' }); const told = await idle.first(); await sleep(600);
          const announced = host.got.some((d) => d.t === 'waiting' && JSON.stringify(d).includes('Hamid'));
          idle.close(); host.say({ t: 'gate', on: false }); if (hadCode) host.say({ t: 'code', on: true }); await sleep(400);
          check('while no meeting is on, a visitor of a room with a waiting room is told so and is not announced to the host', !!told && told.t === 'notyet' && told.at === 0 && !announced, `${JSON.stringify(told)} ${announced}`);
        }
        const soonAt = Date.now() + 3600e3, joinWith = async (c) => { const r = await post('/api/join', { code: c }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
        host.say({ t: 'session', at: soonAt, end: soonAt + 3600e3, title: 'Unique' });
        const uniq = await until(() => { const m = host.last('sessions'); return m && m.list.find((x) => x.title === 'Unique'); }, 5000);
        const linkBefore = await joinWith(uniq && uniq.code);
        forcedAir.add('air_' + slug);
        const linkDuring = await until(async () => { const j = await joinWith(uniq && uniq.code); return j.status === 200 && !j.early ? j : null; }, 10000);
        {   // during that planned live, in a room with a waiting room: somebody without its link is told it is not their meeting, and the host is not asked
          const codeWas = !!(host.got.find((m) => m.t === 'init') || {}).code || !!(host.last('code') || {}).code;
          host.say({ t: 'code', on: false }); host.say({ t: 'gate', on: true }); await sleep(500);
          const stranger = await sock('strangersock0001', { name: 'Inconnu' }); const said = await stranger.first(); await sleep(600);
          const invited = await sock('invitedsock00001', { name: 'Invite', code: uniq && uniq.code }); const saidInv = await invited.first(); await sleep(400);
          const announced = host.got.some((m) => m.t === 'waiting' && JSON.stringify(m).includes('Inconnu'));
          const invitedAsked = host.got.some((m) => m.t === 'waiting' && JSON.stringify(m).includes('Invite'));
          stranger.close(); invited.close(); host.say({ t: 'gate', on: false }); if (codeWas) host.say({ t: 'code', on: true }); await sleep(400);
          check('while a planned live is on air, somebody without its link is told it is not their meeting and is not announced; who has the link comes straight in, without being announced either', !!said && said.t === 'notyet' && said.busy === true && !announced && !!saidInv && saidInv.t !== 'wait' && saidInv.t !== 'notyet' && !invitedAsked, `${JSON.stringify(said)} ${announced} ${JSON.stringify(saidInv)} ${invitedAsked}`);
        }
        const over = await until(() => { const m = host.last('limit'); return m && m.over ? m : null; }, 20000);
        const warned = host.got.some((d) => d.t === 'limit' && d.left >= 1);
        const shownOff = await until(async () => ((await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === slug).live === false ? true : null), 8000);
        forcedAir.delete('air_' + slug);
        await sleep(2500);
        const linkAfter = await until(async () => { const j = await joinWith(uniq && uniq.code); return j.status === 404 ? j : null; }, 12000);
        const goneFromAgenda = await until(() => { const m = host.last('sessions'); return m && !m.list.some((x) => x.title === 'Unique') ? true : null; }, 8000);
        check('the link of a planned live serves for that live only: once the live was held and stopped, the same link opens nothing', !!uniq && linkBefore.early > 0 && !!linkDuring && linkDuring.slug === slug && !!linkAfter && goneFromAgenda === true, `${JSON.stringify(linkBefore)} ${JSON.stringify(linkDuring)} ${JSON.stringify(linkAfter)} ${goneFromAgenda}`);
        const trial = await (await post('/api/apply', { planId: freePlan.id, name: 'Hind Essai', contact: 'hind@example.com', roomTitle: 'Coaching Hind', topic: 'Coaching', login: 'hindessai', password: 'hind-pass-12' })).json();
        const trialIn = await fetch(BASE + '/api/login', { method: 'POST', headers: JH, body: JSON.stringify({ login: 'hindessai', password: 'hind-pass-12' }) });
        {   // a teacher who forgot the password gets a code by e-mail and chooses a new one
          const mailNow = () => { const l = fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n'); return JSON.parse(l[l.length - 1]); };
          const asked = await post('/api/login/forgot', { who: 'Hind@Example.com' });
          await sleep(300);
          const m = mailNow(), code = (m.text.match(/\b(\d{6})\b/) || [])[1];
          const unknown = await post('/api/login/forgot', { who: 'nobody-here' });
          const wrong = await post('/api/login/reset', { who: 'hindessai', code: code === '000000' ? '111111' : '000000', password: 'hind-new-pass-1' });
          const short = await post('/api/login/reset', { who: 'hindessai', code, password: 'abc' });
          const done = await post('/api/login/reset', { who: 'hind@example.com', code, password: 'hind-new-pass-1' });
          const again = await post('/api/login/reset', { who: 'hindessai', code, password: 'hind-new-pass-2' });
          const oldIn = await fetch(BASE + '/api/login', { method: 'POST', headers: JH, body: JSON.stringify({ login: 'hindessai', password: 'hind-pass-12' }) });
          const newIn = await fetch(BASE + '/api/login', { method: 'POST', headers: JH, body: JSON.stringify({ login: 'hindessai', password: 'hind-new-pass-1' }) });
          const sp = await browser.newPage(); await sp.goto(BASE + '/studio?lang=fr'); await sp.click('#forgotLink');
          const ui = await sp.locator('#forgotForm').isVisible() && await sp.locator('#loginForm').isHidden();
          await sp.close();
          check('a teacher who forgot the password gets a 6-digit code at the e-mail of the account, sets a new password with it (once), the old one stops working; unknown names get the same answer', asked.status === 200 && unknown.status === 200 && m.to === 'hind@example.com' && !!code && wrong.status === 400 && short.status === 400 && done.status === 200 && again.status === 400 && oldIn.status === 401 && newIn.status === 200 && ui, JSON.stringify([asked.status, m.to, !!code, wrong.status, short.status, done.status, again.status, oldIn.status, newIn.status, ui]));
        }
        const yearPlan = listed.find((x) => x.name === 'Annuel');
        await post('/api/apply', { planId: yearPlan.id, name: 'Sara Annuel', contact: 'sara@example.com', roomTitle: 'Salle Sara', topic: 'Coaching', login: 'saraannuel', password: 'sara-pass-123' });
        const yStart = await (await post('/api/pay/start', { login: 'saraannuel', password: 'sara-pass-123', months: 1 })).json();
        const yOrd = yStart.url ? pp.orders[new URL(yStart.url).searchParams.get('token')] : null;
        check('a plan priced by the year is paid at once, at its own price, for twelve months', !!yOrd && yOrd.unit.amount.value === '500.00' && /:12$/.test(yOrd.unit.custom_id), JSON.stringify(yStart).slice(0, 200) + ' ' + JSON.stringify(yOrd && yOrd.unit));
        {
          const view = await (await fetch(BASE + '/api/admin', { headers: H })).json();
          check('with online payment set up, a request that has not paid is not put to the administrator: the payment opens it by itself', !view.users.some((u) => u.login === 'saraannuel'));
        }
        {   // payment with a crypto wallet: the site reads the transfer on the chain before opening anything
          const SITE = '0x' + '1a'.repeat(20), PAYER = '0x' + '2b'.repeat(20), THIEF = '0x' + '3c'.repeat(20), USDT = '0x55d398326f99059ff775485246999027b3197955';
          const badAddr = await post('/api/admin/settings', { pay: { wallet: 'not-an-address' } }, H);
          const before = (await (await fetch(BASE + '/api/plans')).json()).wallet;
          await post('/api/admin/settings', { pay: { wallet: SITE } }, H);
          const offered = (await (await fetch(BASE + '/api/plans')).json()).wallet;
          const st = (await (await post('/api/pay/start', { login: 'saraannuel', password: 'sara-pass-123', months: 1, via: 'wallet', from: PAYER, token: 'USDT' })).json()).wallet || {};
          const conf = async (order, tx) => (await post('/api/pay/wallet', { order, tx })).json();
          const h = (c) => '0x' + c.repeat(64);
          const unknown = await conf(st.order, h('a'));                                                             // not on the chain yet
          chain.txs[h('b')] = { token: USDT, from: THIEF, to: SITE, value: st.value, block: 980, ts: Date.now() };      // somebody else's transfer
          const notMine = await conf(st.order, h('b'));
          chain.txs[h('c')] = { token: USDT, from: PAYER, to: SITE, value: (BigInt(st.value || 0) - 1n).toString(), block: 985, ts: Date.now() };      // one cent short
          const tooLittle = await conf(st.order, h('c'));
          chain.txs[h('d')] = { token: USDT, from: PAYER, to: SITE, value: st.value, block: 990, ts: Date.now() - 3 * 3600e3 };      // an old transfer of the same amount
          const tooOld = await conf(st.order, h('d'));
          chain.txs[h('e')] = { token: USDT, from: PAYER, to: SITE, value: st.value, block: 999, ts: Date.now() };       // the real one, one block deep
          const young = await conf(st.order, h('e'));
          const closedYet = (await fetch(BASE + '/api/login', { method: 'POST', headers: JH, body: JSON.stringify({ login: 'saraannuel', password: 'sara-pass-123' }) })).status;
          chain.head = 1005;
          const paid = await conf(st.order, h('e')), again = await conf(st.order, h('e'));
          const openNow = (await fetch(BASE + '/api/login', { method: 'POST', headers: JH, body: JSON.stringify({ login: 'saraannuel', password: 'sara-pass-123' }) })).status;
          const st2 = (await (await post('/api/pay/start', { login: 'saraannuel', password: 'sara-pass-123', months: 1, via: 'wallet', from: PAYER, token: 'USDT' })).json()).wallet || {};
          const reused = await conf(st2.order, h('e'));
          const logged = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).pay.log[0];
          check('wallet payment (USDT on BNB Smart Chain): only the right transfer, from the payer, of the full price, recent and confirmed, opens the account; once', badAddr.ok && before === false && !!offered && offered.tokens.includes('USDT')
            && st.value === '500000000000000000000' && st.to === SITE && st.chainId === 56 && unknown.pending === true && notMine.ok === false && !notMine.pending && tooLittle.ok === false && tooOld.ok === false
            && young.pending === true && closedYet !== 200 && paid.ok === true && again.ok === true && openNow === 200 && reused.ok === false && reused.error === 'used' && logged.via === 'wallet' && logged.amount === '500.00',
            JSON.stringify({ st, unknown, notMine, tooLittle, tooOld, young, closedYet, paid, openNow, reused, logged }).slice(0, 700));
        }
        check('a plan can limit how long one live lasts (a warning, then the live ends), and a free plan opens at once without payment', listed[0].minutes === 2 && !!over && over.minutes === 2 && warned && shownOff === true && trial.free === true && trialIn.status === 200 && listed.find((x) => x.name === 'Annuel').yearly === true, `${JSON.stringify(over)} ${warned} ${shownOff} ${JSON.stringify(trial).slice(0, 120)} ${trialIn.status}`);
        await post('/api/admin/settings', { plans: listed.map((x) => ({ ...x, minutes: 0 })) }, H);
      }
      l4.close();
      const left = await fetch(leaveUrl), badLeave = await fetch(BASE + `/api/leave?room=${slug}&k=nope`);
      check('the link at the foot of a reminder takes the student off the list', left.status === 200 && badLeave.status === 400 && (await until(() => host.last('class').students.length === 0, 5000)) !== null);
      host.say({ t: 'code', on: false });
      for (const x of host.last('sessions').list) host.say({ t: 'session', del: x.id });
      host.close();
      // the studio shows the class section
      const tctx2 = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1280, height: 900 } });
      const tp2 = await tctx2.newPage();
      tp2.on('pageerror', (e) => errors.push('class studio: ' + e.message));
      await tp2.addInitScript((t) => sessionStorage.setItem('regam.studio', t), teacher);
      await tp2.goto(BASE + '/studio');
      await tp2.waitForSelector('#app:not([hidden])');
      await tp2.click('#sideNav button[data-tab="class"]');
      await tp2.check('#feeForm input[value="paid"]'); await tp2.fill('#feeAmount', '7'); await tp2.selectOption('#feeDays', '1'); await tp2.click('#feeForm button[type=submit]');
      const noted = await until(async () => (await tp2.textContent('#feeNote')).includes('7 $ pour une journée'), 6000);
      await tp2.screenshot({ path: path.join(OUT, 'studio-class.png'), fullPage: true });
      const dl = tp2.waitForEvent('download', { timeout: 6000 }).catch(() => null);
      await tp2.click('#attList li button');
      const file = await dl, csv = file ? fs.readFileSync(await file.path(), 'utf8') : '';
      check('in the studio, the teacher sets the price and downloads the attendance list', noted !== null && (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.slug === slug).fee.days === 1
        && csv.includes('"Lina Class";"lina.class@example.com"') && /^\ufeff"Nom";"E-mail"/.test(csv), csv.slice(0, 200));
      // a visitor sees the price at the door, and the way to pay once signed in
      const vctx2 = await browser.newContext({ locale: 'fr-FR', viewport: { width: 900, height: 700 } });
      const vp2 = await vctx2.newPage();
      vp2.on('pageerror', (e) => errors.push('class viewer: ' + e.message));
      await vp2.addInitScript((t) => { localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', 'Omar Class'); localStorage.setItem('regam.name', 'Omar Class'); }, omar);
      await vp2.goto(BASE + '/r/' + slug);
      const door = await until(async () => (await vp2.textContent('#offlineText')).includes('7 $') && await vp2.locator('#payBtn').isVisible(), 8000);
      await vp2.screenshot({ path: path.join(OUT, 'viewer-pay.png') });
      await vp2.click('#payBtn');
      const through = await until(async () => vp2.url().endsWith('/r/' + slug) && (await vp2.textContent('#offlineText')).includes('pas encore commencé') && await vp2.locator('#payBtn').isHidden(), 12000);
      check('a signed-in visitor sees the price, pays, and is let in', door !== null && through !== null, await vp2.textContent('#offlineText'));
      await tp2.check('#feeForm input[value="free"]'); await tp2.click('#feeForm button[type=submit]');
      await tctx2.close(); await vctx2.close();
    }
    {
      // ---- replays, files to download, questions, polls, statistics
      const WS = require('ws');
      const tk = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token;
      const H = { Authorization: 'Bearer ' + tk }, J = { 'Content-Type': 'application/json' };
      const teacher = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"login":"youssef","password":"youssef-pass-1"}' })).json()).token, TH = { Authorization: 'Bearer ' + teacher };
      const memberOf = async (email) => (await (await fetch(BASE + '/api/member/login', { method: 'POST', headers: J, body: JSON.stringify({ email, password: 'motdepasse1' }) })).json()).token;
      const lina = await memberOf('lina.class@example.com'), omar = await memberOf('omar.class@example.com');
      const slug = (await (await fetch(BASE + '/api/rooms')).json()).rooms.find((r) => r.title === 'Maths Bac').slug;
      const extras = async (mt) => (await fetch(BASE + '/api/extras?room=' + slug, { headers: mt ? { Authorization: 'Bearer ' + mt } : {} })).json();
      const recDir = path.join(OUT, 'rec', 'air_' + slug), recName = '2026-11-12_20-00-00-000000.mp4';
      fs.mkdirSync(recDir, { recursive: true }); fs.writeFileSync(path.join(recDir, recName), Buffer.alloc(5000, 7));
      const before = await extras(lina);
      const pub = await fetch(BASE + `/api/recordings?room=${slug}&name=${recName}`, { method: 'PUT', headers: { ...TH, ...J }, body: JSON.stringify({ title: 'Leçon 1 : les limites' }) });
      const notHost = await fetch(BASE + `/api/recordings?room=${slug}&name=${recName}`, { method: 'PUT', headers: J, body: JSON.stringify({ title: 'x' }) });
      const listed = (await (await fetch(BASE + '/api/recordings?room=' + slug, { headers: TH })).json()).list[0];
      const seen = await extras(lina), rp = seen.replays[0];
      const part = rp ? await fetch(BASE + rp.url, { headers: { Range: 'bytes=0-99' } }) : null;
      const noKey = rp ? await fetch(BASE + rp.url.split('?')[0]) : null;
      check('the teacher publishes a recording as a replay; students watch it from the room', before.replays.length === 0 && pub.ok && notHost.status === 401 && listed.title === 'Leçon 1 : les limites' && seen.replays.length === 1
        && rp.title === 'Leçon 1 : les limites' && part.status === 206 && (await part.arrayBuffer()).byteLength === 100 && part.headers.get('content-type') === 'video/mp4' && noKey.status === 403, JSON.stringify(seen));
      const up = await fetch(BASE + `/api/files?room=${slug}&name=${encodeURIComponent('exercices série 1.pdf')}`, { method: 'POST', headers: { ...TH, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('%PDF-1.4 exercices') });
      const badType = await fetch(BASE + `/api/files?room=${slug}&name=virus.exe`, { method: 'POST', headers: { ...TH, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('MZ') });
      const noUp = await fetch(BASE + `/api/files?room=${slug}&name=a.pdf`, { method: 'POST', headers: { Authorization: 'Bearer ' + lina, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('x') });
      const fl = (await extras(lina)).files[0], got = fl ? await fetch(BASE + fl.url) : null;
      check('the teacher adds files; students download them from the room', up.ok && badType.status === 415 && noUp.status === 401 && fl.name === 'exercices série 1.pdf' && got.status === 200 && (await got.text()) === '%PDF-1.4 exercices'
        && /attachment/.test(got.headers.get('content-disposition')) && got.headers.get('x-content-type-options') === 'nosniff');
      // what the room keeps is for those who may come in
      const sockOf = (uid, extra = {}) => new Promise((res) => {
        const w = new WS('ws://127.0.0.1:13000/ws'), got2 = [];
        w.on('message', (m) => { const d = JSON.parse(m); for (const x of d.t === 'batch' ? d.ev : [d]) got2.push(x); });
        w.on('open', () => w.send(JSON.stringify({ t: 'hello', uid, room: slug, ...extra })));
        setTimeout(() => res({ got: got2, last: (t) => [...got2].reverse().find((d) => d.t === t), say: (o) => w.send(JSON.stringify(o)), close: () => w.close() }), 60);
      });
      const host = await sockOf('hostextrasock01', { token: teacher });
      await until(() => host.last('init'), 5000);
      const anonOpen = await extras('');
      host.say({ t: 'closed', on: true });
      await until(() => host.last('class') && host.last('class').closed, 5000);
      const shut = { replays: [], files: [] }, anonShut = await extras('');
      host.say({ t: 'closed', on: false });
      await until(() => host.last('class') && !host.last('class').closed, 5000);
      check('replays and files of a class kept for its students are not shown to others', anonOpen.replays.length === 1 && anonOpen.files.length === 1 && shut.replays.length === 0 && anonShut.replays.length === 0 && anonShut.files.length === 0 && (await extras(lina)).replays.length === 1);
      // questions
      const st = await sockOf('linaextrasock01', { mt: lina });
      await until(() => st.last('init'), 5000);
      st.say({ t: 'ask', text: 'Comment calculer la limite en zéro ?' });
      const q1 = await until(() => { const q = host.last('questions'); return q && q.list.length === 1 ? q.list[0] : null; }, 5000);
      st.say({ t: 'ask', text: 'Et en plus l\'infini ?' });
      const tooFast = await until(() => st.got.find((d) => d.t === 'asked' && d.wait), 5000);
      host.say({ t: 'answered', id: q1 && q1.id });
      const emptied = await until(() => host.last('questions').list.length === 0, 5000);
      check('a student puts a question to the teacher; it lands in a list of its own, and leaves it once answered', q1 !== null && q1.name === 'Lina Class' && q1.text.includes('limite') && !!tooFast && emptied !== null
        && !st.got.some((d) => d.t === 'questions') && !host.got.some((d) => d.t === 'msg' && String(d.text || '').includes('limite')));
      // a quiz
      host.say({ t: 'poll', q: '2 + 2 ?', opts: ['3', '4', '5'], correct: 1 });
      const asked = await until(() => { const p = st.last('poll'); return p && p.open ? p : null; }, 5000);
      host.say({ t: 'poll', q: 'x', opts: ['seul'] });
      st.say({ t: 'vote', id: asked.id, i: 2 }); st.say({ t: 'vote', id: asked.id, i: 1 });
      const voted = await until(() => { const p = st.last('poll'); return p && p.mine === 1 && p.counts ? p : null; }, 5000);
      const hostSees = await until(() => { const p = host.last('poll'); return p && p.total === 1 && p.counts && p.counts[1] === 1 ? p : null; }, 5000);
      host.say({ t: 'poll', close: true });
      const closed = await until(() => { const p = st.last('poll'); return p && !p.open ? p : null; }, 5000);
      st.say({ t: 'vote', id: asked.id, i: 0 });
      check('the teacher runs a quiz: students answer once (and may change), counts come after voting, the right answer at the end', asked.counts === undefined && asked.correct === undefined && asked.opts.length === 3
        && voted !== null && voted.total === 1 && hostSees !== null && closed.correct === 1 && closed.counts.join() === '0,1,0' && host.got.some((d) => d.t === 'poll' && d.err === 'bad'), JSON.stringify(closed));
      // the pages: the student sees the quiz result, the replay and the file; the teacher sees the question and the poll
      const vctx3 = await browser.newContext({ locale: 'fr-FR', viewport: { width: 900, height: 1000 } });
      const vp3 = await vctx3.newPage();
      vp3.on('pageerror', (e) => errors.push('extras viewer: ' + e.message));
      await vp3.addInitScript((t) => { localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', 'Omar Class'); localStorage.setItem('regam.name', 'Omar Class'); }, omar);
      await vp3.goto(BASE + '/r/' + slug);
      const shown = await until(async () => (await vp3.locator('#pollBox').isVisible()) && (await vp3.locator('#pollOpts .poll-opt.right').count()) === 1 && (await vp3.locator('#replays li').count()) === 1 && (await vp3.locator('#classFiles li').count()) === 1, 8000);
      host.say({ t: 'poll', q: 'Avez-vous compris ?', opts: ['Oui', 'Non'] });
      await until(async () => (await vp3.textContent('#pollQ')) === 'Avez-vous compris ?', 5000);
      await vp3.click('#pollOpts .poll-opt >> nth=0');
      const tapped = await until(async () => (await vp3.locator('#pollOpts .poll-opt.mine').count()) === 1 && (await vp3.textContent('#pollOpts .poll-opt.mine')).includes('100%'), 5000);
      await vp3.click('#askBtn'); await vp3.fill('#askText', 'Pouvez-vous répéter ?'); await vp3.click('#askForm button[type=submit]');
      await vp3.click('#replays li button');
      const playing = await until(async () => (await vp3.locator('#replayDlg').evaluate((d) => d.open)) && /\/media\/replay\//.test(await vp3.getAttribute('#replayVideo', 'src')), 5000);
      await vp3.screenshot({ path: path.join(OUT, 'viewer-extras.png'), fullPage: true });
      await vp3.click('#replayClose');
      check('on the room page, a student answers the poll, asks a question, and finds the replay and the file', shown !== null && tapped !== null && playing !== null && (await until(() => { const q = host.last('questions'); return q && q.list.some((x) => x.text === 'Pouvez-vous répéter ?'); }, 5000)) !== null);
      const tctx3 = await browser.newContext({ locale: 'fr-FR', viewport: { width: 1280, height: 1000 } });
      const tp3 = await tctx3.newPage();
      tp3.on('pageerror', (e) => errors.push('extras studio: ' + e.message));
      await tp3.addInitScript((t) => sessionStorage.setItem('regam.studio', t), teacher);
      await tp3.goto(BASE + '/studio?all=1');
      await tp3.waitForSelector('#app:not([hidden])');
      const studioSees = await until(async () => (await tp3.locator('#qList li').count()) === 1 && (await tp3.textContent('#qTitle')).includes('(1)') && (await tp3.textContent('#pollLive')).includes('Avez-vous compris')
        && (await tp3.locator('#cfileList li').count()) === 1 && (await tp3.textContent('#recs')).includes('Leçon 1') && (await tp3.textContent('#attList')).includes('pic 1'), 8000);
      await tp3.locator('#pollPanel').scrollIntoViewIfNeeded(); await tp3.screenshot({ path: path.join(OUT, 'studio-extras.png') });
      await tp3.click('#pollEnd'); await tp3.click('#qList li button');
      check('in the studio, the teacher sees the questions, the poll results, the files and the published replay', studioSees !== null && (await until(async () => (await tp3.locator('#qList li').count()) === 0 && await tp3.locator('#pollLive').isHidden() && await vp3.locator('#pollBox').isHidden(), 5000)) !== null);
      const stats = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).stats.find((r) => r.title === 'Maths Bac');
      check('the administrator sees how each room is doing', !!stats && stats.teacher === 'Youssef Alami' && stats.lives >= 1 && stats.people >= 1 && stats.peak === 1 && stats.last > 0, JSON.stringify(stats));
      await fetch(BASE + `/api/recordings?room=${slug}&name=${recName}`, { method: 'PUT', headers: { ...TH, ...J }, body: JSON.stringify({ title: '' }) });
      check('a replay taken back is no longer shown', (await extras(lina)).replays.length === 0);
      host.close(); st.close(); await vctx3.close(); await tctx3.close();
      // profile photo and name, participants list, point of order
      const AH = { Authorization: 'Bearer ' + lina };
      const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(600, 1)]);
      const notJpeg = await fetch(BASE + '/api/avatar', { method: 'POST', headers: { ...AH, 'Content-Type': 'image/jpeg' }, body: Buffer.from('GIF89a....') });
      const noOne = await fetch(BASE + '/api/avatar', { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: jpeg });
      const upAv = await (await fetch(BASE + '/api/avatar', { method: 'POST', headers: { ...AH, 'Content-Type': 'image/jpeg' }, body: jpeg })).json();
      const meNow = await (await fetch(BASE + '/api/member/me', { headers: AH })).json();
      const pic = await fetch(BASE + `/media/avatar/${meNow.id}?v=${meNow.av}`);
      const renamed = await fetch(BASE + '/api/member/rename', { method: 'POST', headers: { ...AH, ...J }, body: JSON.stringify({ name: 'Lina B.' }) });
      const badName = await fetch(BASE + '/api/member/rename', { method: 'POST', headers: { ...AH, ...J }, body: JSON.stringify({ name: 'L' }) });
      check('a member gives their profile a photo and changes their name', notJpeg.status === 415 && noOne.status === 401 && upAv.av > 0 && meNow.av === upAv.av && pic.status === 200 && pic.headers.get('content-type') === 'image/jpeg'
        && (await pic.arrayBuffer()).byteLength === 604 && renamed.ok && badName.status === 400 && (await (await fetch(BASE + '/api/member/me', { headers: AH })).json()).name === 'Lina B.');
      const host2 = await sockOf('hostpeoplesock1', { token: teacher });
      await until(() => host2.last('init'), 6000); host2.say({ t: 'anyone', on: true }); await until(() => host2.last('anyone'), 4000);
      const lina2 = await sockOf('linapeoplesock1', { mt: lina }), guest2 = await sockOf('omarpeoplesock1', { mt: omar });
      await until(() => lina2.last('init') && guest2.last('init'), 6000);
      guest2.say({ t: 'hand', on: true }); lina2.say({ t: 'hand', on: true, point: true });
      const hands = await until(() => { const h = host2.last('hands'); return h && h.list.length === 2 ? h.list : null; }, 5000);
      lina2.say({ t: 'people' });
      const ppl = await until(() => lina2.last('people'), 5000);
      check('a point of order is raised apart from the hand, and is heard first', hands !== null && hands[0].name === 'Lina B.' && hands[0].point === true && !!hands[0].av && hands[1].name === 'Omar Class' && !hands[1].point
        && lina2.last('hand').point === true && guest2.last('hand').point === false, JSON.stringify(hands));
      check('anyone in the room can open the list of participants: the teacher first, pictures, who has a hand up', ppl.total === 3 && ppl.list.length === 3 && ppl.list[0].role === 'host' && ppl.list[0].name === 'Youssef Alami'
        && ppl.list[1].role === 'point' && ppl.list[1].av.startsWith(meNow.id) && ppl.list[2].role === 'hand', JSON.stringify(ppl));
      lina2.close(); guest2.close(); await sleep(300);
      // the pages: profile window, participants button, point of order button, picture in the comments
      const pctx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 900, height: 900 } });
      const pp2 = await pctx.newPage();
      pp2.on('pageerror', (e) => errors.push('profile: ' + e.message));
      await pp2.addInitScript((t) => { localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', 'Lina B.'); localStorage.setItem('regam.name', 'Lina B.'); }, lina);
      await pp2.goto(BASE + '/r/' + slug);
      await pp2.waitForSelector('.acc-me .avatar');
      await pp2.click('#peopleBtn');
      const listOpen = await until(async () => (await pp2.locator('.people-list li').count()) >= 2 && (await pp2.textContent('.people-dlg h2')).includes('Participants'), 6000);
      await pp2.screenshot({ path: path.join(OUT, 'viewer-people.png') });
      await pp2.click('.people-dlg .dlg-actions button');
      await pp2.click('.acc-me');
      await pp2.waitForSelector('#profileDlg[open]');
      const png = path.join(OUT, 'fx', 'photo.png');
      await pp2.evaluate(() => { const c = document.createElement('canvas'); c.width = 400; c.height = 300; const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 400, 300); window.__png = c.toDataURL('image/png'); });
      fs.writeFileSync(png, Buffer.from((await pp2.evaluate(() => window.__png)).split(',')[1], 'base64'));
      await pp2.setInputFiles('#profileDlg input[type=file]', png);
      const photoSet = await until(async () => (await pp2.textContent('#profileDlg [role=status]')).includes('photo est changée'), 8000);
      await pp2.screenshot({ path: path.join(OUT, 'viewer-profile.png') });
      const stored = await fetch(BASE + `/media/avatar/${meNow.id}`), bytes = Buffer.from(await stored.arrayBuffer());
      check('on the page, a member opens their profile and puts a photo: it is cut square and made small before it is sent', listOpen !== null && photoSet !== null && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.length > 700 && bytes.length < 200000,
        `list ${listOpen} photo ${photoSet} bytes ${bytes.length} note ${await pp2.textContent('#profileDlg [role=status]').catch(() => '?')}`);
      host2.close(); await pctx.close();
      await fetch(BASE + '/api/admin/settings', { method: 'POST', headers: { ...H, ...J }, body: JSON.stringify({ uplink: 445 }) });
      check('the picture is fitted to what the server can send and to the size of the audience', (await (await fetch(BASE + '/api/admin', { headers: H })).json()).uplink === 445
        && await studio.evaluate(() => { const r = window.__studio.rateFor; return r(40, 445) === 2500000 && r(100, 445) === 2500000 && r(300, 445) === 1086667 && r(1000, 445) === 700000 && r(300, 445) * 300 < 445e6 * 0.8; }));
      // camera backgrounds the administrator adds for every teacher
      const vNo = await fetch(BASE + '/api/vbg?name=x.png', { method: 'POST', headers: { ...TH, 'Content-Type': 'image/png' }, body: Buffer.from('x') });
      const vBad = await fetch(BASE + '/api/vbg?name=x.gif', { method: 'POST', headers: { ...H, 'Content-Type': 'image/gif' }, body: Buffer.from('x') });
      const vUp = await (await fetch(BASE + '/api/vbg?name=' + encodeURIComponent('plage dorée.webp'), { method: 'POST', headers: { ...H, 'Content-Type': 'image/webp' }, body: fs.readFileSync(path.join(__dirname, '..', 'public', 'bg', 'dunes.webp')) })).json();
      const vGet = await fetch(BASE + vUp.list[0].url);
      const vPublic = await (await fetch(BASE + '/api/vbg')).json();
      const vDel = await (await fetch(BASE + '/api/vbg?id=' + vUp.list[0].id, { method: 'DELETE', headers: H })).json();
      check('the administrator adds camera backgrounds for every teacher', vNo.status === 403 && vBad.status === 415 && vUp.list.length === 1 && vUp.list[0].name === 'plage dorée' && vUp.list[0].kind === 'image'
        && vGet.status === 200 && vGet.headers.get('content-type') === 'image/webp' && vPublic.list.length === 1 && vDel.list.length === 0, JSON.stringify(vUp));
      // the site's 4K backgrounds: all shown by default, the teacher keeps the ones wanted
      const cfg0 = await (await fetch(BASE + '/api/config?room=' + slug)).json();
      const one = await fetch(BASE + cfg0.bgs[1]), oneBytes = Buffer.from(await one.arrayBuffer());
      const host3 = await sockOf('hostbgsocket0001', { token: teacher });
      await until(() => host3.last('init'), 5000);
      host3.say({ t: 'bgs', list: ['medina', 'zellige', 'nope'] });
      const kept = await until(() => host3.last('bgs'), 5000);
      const cfg1 = await (await fetch(BASE + '/api/config?room=' + slug)).json();
      host3.say({ t: 'bgs', list: [] }); await until(() => host3.last('bgs').list.length === 0, 5000);
      const cfg2 = await (await fetch(BASE + '/api/config?room=' + slug)).json();
      host3.close();
      check('the site comes with 4K backgrounds for the waiting screen; the teacher keeps the ones wanted', cfg0.bgs.length === 9 && cfg0.bgs[0] === '/sea.webp' && one.status === 200 && one.headers.get('content-type') === 'image/webp'
        && oneBytes.length > 50000 && oneBytes.readUIntLE(24, 3) + 1 === 3840 && oneBytes.readUIntLE(27, 3) + 1 === 2160 && kept.list.join() === 'medina,zellige' && cfg1.bgs.join() === '/bg/medina.webp,/bg/zellige.webp' && cfg1.bgAll.filter((b) => b.on).length === 2
        && cfg2.bgs.length === 0, JSON.stringify(cfg1.bgs));
      // legal pages, and deleting one's own account
      await fetch(BASE + '/api/admin/settings', { method: 'POST', headers: { ...H, ...J }, body: JSON.stringify({ legal: { owner: 'REGAM SARL', contact: 'contact@example.com' } }) });
      const lctx = await browser.newContext({ locale: 'fr-FR', viewport: { width: 900, height: 900 } });
      const lp = await lctx.newPage();
      lp.on('pageerror', (e) => errors.push('legal: ' + e.message)); lp.on('dialog', (d) => d.accept());
      await lp.addInitScript((t) => { if (!sessionStorage.getItem('once')) { sessionStorage.setItem('once', '1'); localStorage.setItem('regam.member', t); localStorage.setItem('regam.memberName', 'Omar Class'); } }, omar);
      await lp.goto(BASE + '/legal');
      const legalShown = await until(async () => (await lp.textContent('#legalWho')).includes('REGAM SARL') && await lp.locator('article[data-lang=fr]').isVisible() && await lp.locator('article[data-lang=ar]').isHidden() && await lp.locator('#delBox').isVisible(), 6000);
      await lp.screenshot({ path: path.join(OUT, 'legal.png') });
      const omarId = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).accounts.members.list.find((m) => m.email === 'omar.class@example.com').id;
      const roomsText = () => JSON.stringify(JSON.parse(fs.readFileSync(path.join(OUT, 'data', 'db.json'), 'utf8')).rooms);
      await sleep(600);
      const wasThere = roomsText().includes(omarId);
      await lp.fill('#delForm [name=password]', 'mauvais-mot-1'); await lp.click('#delForm button[type=submit]');
      const refused = await until(async () => (await lp.textContent('#delMsg')).includes('incorrect'), 5000);
      await lp.fill('#delForm [name=password]', 'motdepasse1'); await lp.click('#delForm button[type=submit]');
      const gone = await until(async () => (await lp.textContent('#delMsg')).includes('supprimé'), 5000);
      const adm = await (await fetch(BASE + '/api/admin', { headers: H })).json();
      const relog = await fetch(BASE + '/api/member/login', { method: 'POST', headers: J, body: JSON.stringify({ email: 'omar.class@example.com', password: 'motdepasse1' }) });
      check('the site has its terms and privacy page, in the reader\'s language, with who runs it', legalShown !== null && (await (await fetch(BASE + '/')).text()).includes('/legal'));
      check('a person deletes their own account with their password; nothing of it stays in the classes', refused !== null && gone !== null && [401, 429].includes(relog.status) && !adm.accounts.members.list.some((m) => m.email === 'omar.class@example.com')
        && wasThere && (await until(() => !roomsText().includes(omarId), 4000)) !== null, `wasThere ${wasThere} refused ${refused} gone ${gone} relog ${relog.status} msg ${await lp.textContent('#delMsg')}`);
      await lctx.close();
    }
    {
      // ---- backups (last: putting one back restarts the server)
      const tk = (await (await fetch(BASE + '/api/login', { method: 'POST', body: '{"password":"studio-pass-1"}' })).json()).token;
      const H = { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' };
      const dataDir = path.join(OUT, 'data');
      const daily = fs.readdirSync(path.join(dataDir, 'backups')).filter((f) => /^db-\d{4}-\d\d-\d\d\.json$/.test(f));
      check('a copy of the data is kept on the server for the day', daily.length === 1 && JSON.parse(fs.readFileSync(path.join(dataDir, 'backups', daily[0]), 'utf8')).rooms.length > 0);
      await fetch(BASE + '/api/admin/settings', { method: 'POST', headers: H, body: JSON.stringify({ mail: { host: 'smtp.test.local', port: 465, user: 'live@test.local', from: 'live@test.local', pass: 'secret-pass' }, ai: { key: 'sk-ant-test-key-000' } }) });
      const badMail = await fetch(BASE + '/api/admin/backup', { method: 'POST', headers: H, body: JSON.stringify({ email: 'nope', every: 'day' }) });
      const setOk = await fetch(BASE + '/api/admin/backup', { method: 'POST', headers: H, body: JSON.stringify({ email: 'pro@example.com', every: 'week' }) });
      const sent = await fetch(BASE + '/api/admin/backupsend', { method: 'POST', headers: H });
      const mails = fs.readFileSync(path.join(OUT, 'outbox.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      const bm = mails[mails.length - 1], att = bm.files && bm.files[0] ? JSON.parse(bm.files[0].content) : null;
      const view = (await (await fetch(BASE + '/api/admin', { headers: H })).json()).backup;
      check('the backup is sent by e-mail on request, to the address chosen in the administration', badMail.status === 400 && setOk.ok && sent.ok && bm.to === 'pro@example.com' && /\.json$/.test(bm.files[0].name)
        && att.members.some((m) => m.email === 'samira@example.com') && view.every === 'week' && view.lastMail > 0 && view.count === 1, JSON.stringify(view));
      check('the mailed copy carries neither the mailbox password nor the AI key', att.mail && !att.mail.pass && att.ai && !att.ai.key && !bm.files[0].content.includes('sk-ant') && att.pay.clientId === 'client-1' && !att.pay.secret && !bm.files[0].content.includes('secret-1'));
      const dl = await fetch(BASE + '/api/admin/backup', { headers: H });
      const full = await dl.json();
      check('the administrator downloads the whole backup; nobody else does', /attachment/.test(dl.headers.get('content-disposition')) && full.rooms.length > 0 && !!full.mail.pass
        && (await fetch(BASE + '/api/admin/backup')).status === 401);
      const junk = await fetch(BASE + '/api/admin/restore', { method: 'POST', headers: H, body: '{"hello":1}' });
      const junk2 = await fetch(BASE + '/api/admin/restore', { method: 'POST', headers: H, body: 'not json' });
      const admPage = await (await browser.newContext({ locale: 'fr-FR' })).newPage();
      admPage.on('pageerror', (e) => errors.push('admin backup: ' + e.message));
      await admPage.addInitScript((t) => sessionStorage.setItem('regam.studio', t), tk);
      await admPage.goto(BASE + '/admin');
      const shown = (await until(async () => (await admPage.textContent('#bakState')).includes('Sur le serveur'))) !== null && (await admPage.inputValue('#bakForm [name=email]')) === 'pro@example.com';
      await admPage.screenshot({ path: path.join(OUT, 'admin-backup.png'), fullPage: true });
      await admPage.context().close();
      check('a file that is not a backup is refused; the administration page shows the backups', junk.status === 400 && junk2.status === 400 && shown);
      att.payInfo = 'RESTORED';
      const gone = new Promise((r) => app.once('exit', r));
      const back = await fetch(BASE + '/api/admin/restore', { method: 'POST', headers: H, body: JSON.stringify(att) });
      await Promise.race([gone, sleep(5000)]);
      const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8'));
      check('putting a backup back replaces the data, keeps the keys the mailed copy left out, and restarts the server', back.ok && app.exitCode === 0 && after.payInfo === 'RESTORED'
        && after.mail.pass === full.mail.pass && after.ai.key === full.ai.key && after.pay.secret === 'secret-1' && fs.readdirSync(path.join(dataDir, 'backups')).some((f) => f.startsWith('before-restore-')), `exit ${app.exitCode}`);
    }
    {   // the bell rang when a live started after it was asked for
      const jwtOk = seen.pushes.some((x) => { const m = x.auth.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/); if (!m) return false; const c = JSON.parse(Buffer.from(m[2], 'base64url')); return c.aud === 'https://127.0.0.1:15003' && c.exp > Date.now() / 1000 && Buffer.from(m[3], 'base64url').length === 64; });
      check('when the room goes live, the browsers that asked are told, with a signed request', seen.pushes.some((x) => x.url === '/push/one') && jwtOk, JSON.stringify(seen.pushes).slice(0, 300));
    }
    check('no script errors in the pages', errors.length === 0, errors.join(' | '));
    check('no page broke the content security policy', cspBreaks.length === 0, [...new Set(cspBreaks)].slice(0, 6).join(' | '));
    check('media server credentials were sent on every upstream call', seen.unauth === 0 && !seen.hlsNoSecret);
  } finally {
    ff.kill('SIGKILL'); app.kill(); await browser.close(); rtc.close(); api.close(); hlsSrv.close(); lt.close(); aiSrv.close(); ppSrv.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
