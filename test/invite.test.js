'use strict';
// The link of a planned live, in a room that asks nobody for an entry code (the usual setting).
// A private live opens to its own link only: its calendar entry and its reminders must carry that link,
// like its invitation, or the people invited are kept out of their own meeting.

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const { mkdtemp, rm } = require('node:fs/promises');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocket } = require('ws');

// The real server, with a stand-in for the video server: it says the room is on air when the test says so.
async function start(t, env = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'regam-live-invite-'));
  const outbox = join(dataDir, 'outbox.jsonl');
  let onAir = false;
  const video = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ items: onAir ? [{ name: 'air_main', ready: true }] : [] })); });
  video.listen(0, '127.0.0.1');
  await once(video, 'listening');
  const password = 'Entry-' + Math.random().toString(36).slice(2) + '-9z';
  const child = spawn(process.execPath, [join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: '0', LISTEN_HOST: '127.0.0.1', DATA_DIR: dataDir, ADMIN_PASSWORD: password, HOST_NAME: 'Studio', MTX_API: `http://127.0.0.1:${video.address().port}`, MAIL_OUTBOX: outbox, ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const stopped = once(child, 'close');
  const sockets = [];
  t.after(async () => {
    for (const s of sockets) s.terminate();
    child.kill(); video.close();
    await stopped;
    await rm(dataDir, { recursive: true, force: true });
  });
  const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  const port = /listening on :(\d+)/.exec(line.toString())?.[1];
  assert.ok(port, 'the server reports its assigned port');
  const base = `http://127.0.0.1:${port}`;
  const post = async (path, body, token) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const admin = (await post('/api/login', { password })).data.token;
  assert.ok(admin, 'the administrator signs in');

  let n = 0;
  // One person opening the room's page: what the door answers first, and what comes after.
  async function open({ token, mt, code } = {}) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(socket);
    const events = [];
    socket.on('message', (data) => { const e = JSON.parse(data); events.push(...(e.t === 'batch' ? e.ev : [e])); });
    await once(socket, 'open', { signal: AbortSignal.timeout(3000) });
    const send = (e) => socket.send(JSON.stringify(e));
    async function receive(types, ms = 4000) {
      const end = Date.now() + ms;
      do {
        const i = events.findIndex((e) => types.includes(e.t));
        if (i >= 0) return events.splice(i, 1)[0];
        await delay(15);
      } while (Date.now() < end);
      assert.fail(`Expected one of ${types}`);
    }
    send({ t: 'hello', uid: 'invitetest' + String(++n).padStart(6, '0'), name: 'Guest', token, mt, code, room: 'main' });
    const door = await receive(['init', 'signin', 'notyet', 'code', 'wait', 'refused', 'pay', 'closed', 'full']);
    return { send, receive, door };
  }
  const host = await open({ token: admin });
  assert.equal(host.door.t, 'init');
  assert.equal(host.door.code, '', 'the room asks nobody for an entry code');
  // The host plans a live that began five minutes ago, starts it from its card, and goes on air.
  async function hold(options) {
    const at = Date.now() - 5 * 60e3;
    host.send({ t: 'session', at, end: at + 90 * 60e3, title: 'Meeting', ...options });
    const planned = (await host.receive(['sessions'])).list.find((x) => x.title === 'Meeting');
    assert.match(planned.code, /^\d{6}$/, 'a planned live has its own code');
    host.send({ t: 'session', open: planned.id });
    onAir = true;
    let live;
    do live = await host.receive(['live'], 8000); while (!live.on);
    return planned;
  }
  return { base, post, admin, host, open, hold, outbox };
}

test('a private planned live opens to its own link, in a room without entry code', { timeout: 30000 }, async (t) => {
  const { base, open, hold } = await start(t);
  const live = await hold({});

  const stranger = await open();
  assert.equal(stranger.door.t, 'notyet', 'the plain address of the room does not open a private live');
  assert.equal(stranger.door.busy, true);
  const other = await open({ code: live.code === '111111' ? '222222' : '111111' });
  assert.equal(other.door.t, 'notyet', 'nor does another code');

  const invited = await open({ code: live.code });
  assert.equal(invited.door.t, 'init', 'the link of the live opens it');
  assert.equal(invited.door.live, true);

  // the calendar entry of the live leads into it, like the invitation
  const ics = await (await fetch(`${base}/api/ics?room=main&id=${live.id}`)).text();
  assert.ok(ics.includes(`/r/main?code=${live.code}\r\n`), 'the calendar entry carries the link of the live');
  assert.equal((await fetch(`${base}/api/ics?room=main&id=s0000000000`)).status, 404, 'and is given to nobody who was not shown that live');

  // nothing the site shows to everybody gives the code away
  for (const path of ['/api/config?room=main', '/api/rooms']) {
    const body = await (await fetch(base + path)).text();
    assert.ok(!body.includes(live.code) && !body.includes(live.id), `${path} says nothing of a private live`);
  }
});

test('a public planned live opens to the plain address of the room', { timeout: 30000 }, async (t) => {
  const { base, open, hold } = await start(t);
  const live = await hold({ pub: true });

  const visitor = await open();
  assert.equal(visitor.door.t, 'init');
  assert.equal(visitor.door.live, true);
  const invited = await open({ code: live.code });
  assert.equal(invited.door.t, 'init', 'its own link opens it too');

  // a public live is listed for everybody: its calendar entry keeps the plain address and gives no code away
  const ics = await (await fetch(`${base}/api/ics?room=main&id=${live.id}`)).text();
  assert.ok(ics.includes('/r/main\r\n') && !ics.includes(live.code));
});

test('the reminder of a planned live carries its own link, in a room without entry code', { timeout: 30000 }, async (t) => {
  const { base, post, admin, host, open, outbox } = await start(t, { REMIND_EVERY_MS: '200', REMIND_GAP_MS: '0' });
  const mails = () => { try { return readFileSync(outbox, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  // the mailbox is set (as the administrator, from the site's own address), and one person signs up and comes into the room: a student of the class
  const set = await fetch(base + '/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + admin }, body: JSON.stringify({ access: 'open', mail: { host: 'smtp.example.com', port: 465, user: 'box', pass: 'box-secret', from: 'contact@example.com' } }) });
  assert.equal(set.status, 200);
  await post('/api/member/signup', { name: 'Salma', email: 'salma@example.com', password: 'a-long-password' });
  const signup = mails().filter((m) => m.to === 'salma@example.com').pop();
  const mt = (await post('/api/member/verify', { email: 'salma@example.com', code: /\b(\d{6})\b/.exec(signup.text)[1] })).data.token;
  assert.ok(mt, 'the account opens');
  assert.equal((await open({ mt })).door.t, 'init');

  // a private live planned for in half an hour: the reminder of the last hour goes out
  const at = Date.now() + 30 * 60e3;
  host.send({ t: 'session', at, end: at + 60 * 60e3, title: 'Lesson' });
  const planned = (await host.receive(['sessions'])).list.find((x) => x.title === 'Lesson');
  let reminder;
  for (let i = 0; i < 100 && !reminder; i++) { await delay(100); reminder = mails().find((m) => m.to === 'salma@example.com' && /Lesson/.test(m.subject)); }
  assert.ok(reminder, 'the student is reminded');
  assert.ok(reminder.text.includes(`/r/main?code=${planned.code}\n`), 'with the link that opens that live');
  assert.ok(!/Code d'entrée/.test(reminder.text), 'and no code to type, since the room asks for none');
});
