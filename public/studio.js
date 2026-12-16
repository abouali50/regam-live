// REGAM Live - studio: camera + screen share + guest, mixed into one broadcast.
'use strict';
(function () {
  const TOKEN_KEY = 'regam.studio';
  let token = sessionStorage.getItem(TOKEN_KEY) || '';
  const status = (t) => { $('#status').textContent = t; };
  // A fault in the page itself is shown on the page (with where it happened), so it can be reported from a phone.
  const fault = (what) => { const box = $('#fault'); box.hidden = false; box.textContent = (box.textContent ? box.textContent + '\n' : '') + what; };
  addEventListener('error', (e) => fault(`[page] ${e.message} (${String(e.filename || '').split('/').pop()}:${e.lineno})`));
  addEventListener('unhandledrejection', (e) => fault(`[page] ${String((e.reason && (e.reason.message || e.reason.name)) || e.reason).slice(0, 160)}`));

  // --------------------------------------------------------------- login --
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: $('#lg').value.trim(), password: $('#pw').value }) });
    $('#loginErr').classList.remove('ok');
    if (!r.ok) {
      $('#loginErr').hidden = false;
      $('#loginErr').textContent = T(r.status === 429 ? 'محاولات بزاف. تسنى ربع ساعة وعاود.' : 'اسم الدخول ولا كلمة السر غالطين.');
      return;
    }
    token = (await r.json()).token;
    sessionStorage.setItem(TOKEN_KEY, token);
    start();
  };
  if (token) start();

  // ---- forgotten password: a code by e-mail, then a new password
  {
    const lf = $('#loginForm'), ff = $('#forgotForm');
    const say = (msg, err) => { $('#fgMsg').hidden = !msg || err; $('#fgErr').hidden = !msg || !err; (err ? $('#fgErr') : $('#fgMsg')).textContent = msg || ''; };
    const step = (two) => { $('#fgStep2').hidden = !two; $('#fgCode').required = two; $('#fgPass').required = two; $('#fgBtn').textContent = T(two ? 'بدل كلمة السر' : 'صيفط ليا الكود'); };
    $('#forgotLink').onclick = () => { lf.hidden = true; ff.hidden = false; step(false); say(''); $('#fgWho').value = $('#lg').value.trim(); $('#fgWho').focus(); };
    $('#fgBack').onclick = () => { ff.hidden = true; lf.hidden = false; };
    const post = (what, body) => fetch('/api/login/' + what, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    ff.onsubmit = async (e) => {
      e.preventDefault();
      const who = $('#fgWho').value.trim();
      $('#fgBtn').disabled = true;
      try {
        if ($('#fgStep2').hidden) {
          const r = await post('forgot', { who });
          if (r.status === 429) return say(T('محاولات بزاف. تسنى ربع ساعة وعاود.'), true);
          step(true); $('#fgCode').focus();
          say(T('إلا كان هاد الحساب عندو إيميل، راه وصلو كود فيه 6 أرقام (شوف حتى فالسبام). إلا ما عندوش إيميل، طلب من المدير كلمة سر جديدة.'));
        } else {
          const r = await post('reset', { who, code: $('#fgCode').value, password: $('#fgPass').value });
          if (!r.ok) return say(T(r.status === 429 ? 'محاولات بزاف. تسنى ربع ساعة وعاود.' : r.status === 400 && $('#fgPass').value.length < 8 ? 'كلمة السر خاصها 8 حروف على الأقل.' : 'الكود غالط ولا سالا. طلب كود جديد.'), true);
          const d = await r.json();
          ff.hidden = true; lf.hidden = false;
          $('#lg').value = d.login || who; $('#pw').value = ''; $('#pw').focus();
          $('#loginErr').hidden = false; $('#loginErr').classList.add('ok'); $('#loginErr').textContent = T('تبدلات كلمة السر. دخل دابا بكلمة السر الجديدة.');
        }
      } finally { $('#fgBtn').disabled = false; }
    };
  }

  // while the audience sees the flag and hears the anthem, the host sees and hears them too, standing with them; his
  // microphone stays silent until the end (or until he skips), so the anthem is never sent twice nor his voice over it
  let hostOpening = false;
  function openingNote() {
    fetch('/api/opening', { cache: 'no-store' }).then((r) => r.json()).then((o) => {
      if (!o.on || hostOpening) return;
      if (window.RegamOpening) {
        hostOpening = true;
        if (window.__studioMicHold) window.__studioMicHold(true);
        const back = () => { hostOpening = false; if (window.__studioMicHold) window.__studioMicHold(false); };
        RegamOpening.play().then(back, back);
        return;
      }
      if (document.querySelector('.opening-note')) return;
      const n = el('div', { class: 'opening-note', role: 'status' });
      document.body.append(n);
      const audio = new Audio('/opening/hymne.mp3');
      audio.addEventListener('loadedmetadata', () => { left = Math.round(audio.duration || left); }, { once: true });
      let left = 68;
      const tick = () => {
        if (left < 0) { n.remove(); clearInterval(t); return; }
        n.textContent = T('الجمهور كيشوف دابا العلم المغربي ويسمع النشيد الوطني: {s} ثانية. بدا الهضرة من بعد.', { s: left });
        left -= 1;
      };
      const t = setInterval(tick, 1000); tick();
      n.onclick = () => { n.remove(); clearInterval(t); };
    }).catch(() => {});
  }

  function logout() {
    sessionStorage.removeItem(TOKEN_KEY);
    location.reload();
  }

  async function start() {
    // who am I, and which rooms may I broadcast in?
    const meRes = await fetch('/api/me', { headers: { Authorization: 'Bearer ' + token } });
    if (!meRes.ok) return logout();
    const me = await meRes.json();
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#logoutBtn').onclick = logout;
    $('#adminLink').hidden = me.user.role !== 'admin';
    fetch('/api/site').then((r) => r.json()).then((site) => { $('#setupNote').hidden = me.user.role !== 'admin' || site.accounts; $('#build').textContent = 'v ' + site.build + ' UTC · ' + (('MediaStreamTrackProcessor' in window) ? 'A' : 'B'); }).catch(() => {});
    if (!me.rooms.length) {
      status(T('ما عندك حتى قاعة. طلب من المدير يعطيك قاعة.'));
      $('#goBtn').disabled = true;
      return;
    }
    const wanted = new URLSearchParams(location.search).get('room');
    const mine = me.rooms.find((r) => r.slug === wanted) || me.rooms[0];
    window.REGAM_ROOM = mine.slug;
    const cfg = await fetch('/api/config?room=' + mine.slug).then((r) => r.json());
    const viewerUrl = location.origin + (cfg.rooms === 1 && !cfg.accounts ? '/' : '/r/' + mine.slug);
    $('#roomName').textContent = mine.title;
    $('#roomLink').textContent = viewerUrl.replace(/^https?:\/\//, ''); $('#roomLink').href = viewerUrl;
    $('#copyLink').onclick = async () => { try { await navigator.clipboard.writeText(viewerUrl); status(T('تنسخ الرابط. لصقو فين بغيتي.')); } catch { status(viewerUrl); } };
    if (me.rooms.length > 1) {
      $('#roomSel').hidden = false; $('#roomName').hidden = true;
      $('#roomSel').replaceChildren(...me.rooms.map((r) => el('option', { value: r.slug, selected: r.slug === mine.slug }, r.title)));
      $('#roomSel').onchange = () => { location.search = '?room=' + $('#roomSel').value; };
    }
    const recUrl = (extra = '') => `/api/recordings?room=${mine.slug}${extra}`;
    const link = createLink({ token, room: mine.slug });
    $('#anthemBtn').onclick = () => link.send({ t: 'opening' });      // the flag and the anthem for the audience, whenever the host wants during the live
    mountChat($('#chat'), link);
    mountReactions($('#reactions'), $('#hearts'), link, { totalEl: $('#likes') });

    // --------------------------------------------------------- the mixer --
    // Computers (Chrome, Edge): the picture is mixed in a worker, which keeps going while
    // another window is in front (needed for screen sharing). Phones, tablets and Safari:
    // a simple mixer on the page itself, which works as long as the page stays on screen.
    const fast = 'MediaStreamTrackProcessor' in window && 'MediaStreamTrackGenerator' in window && new URLSearchParams(location.search).get('mixer') !== 'simple';
    const simple = !fast && !!HTMLCanvasElement.prototype.captureStream && !!window.RTCPeerConnection;
    if (!fast && !simple) {
      status(T('هاد المتصفح ما كيقدرش يبث. جرب Chrome ولا Safari محدث.'));
      $('#goBtn').disabled = true;
      return;
    }
    let worker, mixed, setInput, replaySources = () => {};
    if (fast) {
      worker = new Worker('/compositor.worker.js');
      mixed = new MediaStreamTrackGenerator({ kind: 'video' });
      worker.postMessage({ type: 'init', writable: mixed.writable, brand: cfg.title }, [mixed.writable]);
      setInput = (name, track) => {
        if (!track || track.readyState === 'ended') return worker.postMessage({ type: 'remove', name });     // a source closed before it was handed over
        const proc = new MediaStreamTrackProcessor({ track, maxBufferSize: 2 });
        worker.postMessage({ type: 'input', name, readable: proc.readable }, [proc.readable]);
      };
    } else {
      const cv = el('canvas', { width: 1280, height: 720 });
      const painter = createPainter(cv, { brand: cfg.title, fixed: true });
      const holder = el('div', { class: 'mix-sources', 'aria-hidden': 'true' });
      document.body.append(holder);
      const vids = {};
      setInput = (name, track) => {
        if (vids[name]) { vids[name].srcObject = null; vids[name].remove(); delete vids[name]; }
        if (!track) return;
        const v = el('video', { playsinline: '', 'webkit-playsinline': '', autoplay: '', muted: '' });
        v.muted = true; v.defaultMuted = true; v.srcObject = new MediaStream([track]);
        holder.append(v); v.play().catch(() => {});
        v.addEventListener('loadedmetadata', () => v.play().catch(() => {}));
        vids[name] = v;
      };
      // phones start a video only after a tap: every tap gives the sources another chance
      replaySources = () => { for (const v of Object.values(vids)) if (v.paused) v.play().catch(() => {}); };
      document.addEventListener('pointerdown', replaySources);
      worker = { postMessage(d) { if (d.type === 'guestName') painter.state.names[d.slot] = d.name || ''; else if (d.type === 'guestCam') painter.state.off[d.slot] = !d.on; else if (d.type === 'page') painter.state.page = d.n; } };
      const frameOf = (name) => { const v = vids[name]; return v && v.readyState >= 2 && v.videoWidth ? v : null; };
      painter.paint(frameOf);
      setInterval(() => painter.paint(frameOf), 40);
      mixed = cv.captureStream(25).getVideoTracks()[0];
      document.addEventListener('visibilitychange', () => { if (document.hidden && liveOn) status(T('خلي هاد الصفحة مفتوحة قدامك: إلا خرجتي منها اللايف كيوقف.')); });
    }
    $('#screenBtn').hidden = !(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);   // phones cannot share their screen from a web page
    $('#preview').srcObject = new MediaStream([mixed]);

    // ----------------------------------------------------------- sources --
    let camTrack = null, screenTrack = null, micTrack = null, micOn = true;
    let audioCtx = null, mixOut = null, micGain = null;
    let pc = null, liveOn = false;             // main broadcast
    // Every viewer receives the picture at the rate the studio sends it, so the rate follows the size of the
    // audience: full quality for a small room, lighter as hundreds come in, to stay within what the server can send.
    // The server's sending speed (measured, set in the administration) is shared between the viewers, keeping a fifth in reserve.
    let uplink = 400;                          // Mbit/s
    const rateFor = (n, up = uplink) => Math.round(Math.max(700_000, Math.min(2_500_000, (up * 1e6 * 0.8) / Math.max(1, n) - 100_000)));
    let rateNow = 0;
    function fitBitrate(n) {
      const want = rateFor(Number(n) || 0);
      if (!pc || !liveOn || Math.abs(want - rateNow) < 150_000) return;       // small moves in the audience change nothing
      const sender = pc.getSenders().find((x) => x.track && x.track.kind === 'video');
      if (!sender) return;
      try {
        const p = sender.getParameters();
        if (!p.encodings || !p.encodings.length) return;
        p.encodings[0].maxBitrate = want;
        sender.setParameters(p).then(() => { rateNow = want; }).catch(() => {});
      } catch { /* the browser keeps its rate */ }
    }
    let guests = [], maxGuests = 12;           // who the server says is on stage
    const onStage = new Map();                 // slot -> what we have set up for that guest
    const buses = {};                          // slot -> the sound mix sent to that guest

    const press = (btn, on) => btn.setAttribute('aria-pressed', on ? 'true' : 'false');

    // what the browser answered, and what to do about it when the site was refused the camera and microphone
    const why = (e, what) => ` [${what}: ${String((e && (e.name || e.message)) || e).slice(0, 40)}]`
      + (e && e.name === 'NotAllowedError' ? ' ' + T('الكاميرا والميكرو ممنوعين على هاد الموقع. فالأيفون: الإعدادات ← التطبيقات ← Safari ← الكاميرا والميكروفون ← «السماح»، ومن بعد عاود حل الصفحة.') : '');
    async function camOn() {
      try {
        const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 25 }, facingMode: 'user' };
        const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
        let s;
        // Phones: camera and microphone are asked for together, in one go. Asking for the microphone
        // later, while the camera is already running, can freeze or cut the camera on iPhone.
        if (simple && !micTrack) { try { s = await navigator.mediaDevices.getUserMedia({ video, audio }); micTrack = s.getAudioTracks()[0] || null; } catch { s = null; } }
        if (!s) s = await navigator.mediaDevices.getUserMedia({ video });
        camTrack = s.getVideoTracks()[0];
        camTrack.onended = camOff;
        setInput('cam', await camFeed());
        press($('#camBtn'), true);
      } catch (e) { press($('#camBtn'), false); status(T('ما قدرناش نحلو الكاميرا. تأكد من الإذن فالمتصفح.') + why(e, 'cam')); }
    }
    // ---- a virtual background behind the person on camera (a picture, or their own room blurred)
    const vbg = createVirtualBg();
    let vbgPick = {};                           // {} none, or { kind, src, fx }
    try { vbgPick = JSON.parse(localStorage.getItem('regam.vbg2') || '{}') || {}; } catch {}
    const vbgOn = () => !!vbgPick.kind;
    // what the mixer is given as "the camera": the camera itself, or the camera with its background replaced
    async function camFeed() {
      if (!vbgOn()) return camTrack;
      try { await vbg.choose(vbgPick); return await vbg.start(camTrack); }
      catch (e) { console.error('virtual background', e); vbgPick = {}; paintVbg(); status(T('ما قدرناش نخدمو الخلفية فهاد المتصفح. الكاميرا خدامة بلا خلفية.')); return camTrack; }
    }
    const still = (name, label) => ({ kind: 'image', src: name === 'reef' ? '/sea.webp' : `/bg/${name}.webp`, label });
    const room = (name, label) => ({ kind: 'image', src: `/bg/room/${name}.webp`, label });
    const VBG = [{ label: 'بلا خلفية' }, { kind: 'blur', label: 'ضبابية' },
      // rooms and views to sit in front of
      room('library', 'مكتبة من خشب الجوز'), room('ivory', 'صالون عاجي'), room('lounge', 'صالون أزرق ليلي'), room('riad', 'رياض مغربي'), room('atrium', 'بهو عصري بالنباتات'), room('penthouse', 'صالون قدام البحر'),
      room('villa', 'فيلا متوسطية مع الغروب'), room('olives', 'حديقة الزيتون'), room('seasky', 'سما زرقا وبحر هادي'), room('lake', 'بحيرة الجبل'), room('valley', 'واد خضر'), room('meadow', 'مرج فالفجر'), room('forest', 'غابة الأرز'),
      room('waterfall', 'شلال فالغابة'), room('lagoon', 'بحيرة فيروزية بالنخل'), room('dawnbeach', 'فجر على الشاطئ'), room('oceandunes', 'كثبان على المحيط'),
      { ...still('sunset', 'غروب الشمس'), fx: 'shimmer', live: true }, { ...still('aurora', 'الشفق القطبي'), fx: 'twinkle', live: true }, { ...still('nebula', 'النجوم'), fx: 'twinkle', live: true },
      { ...still('bokeh', 'أضواء ذهبية'), fx: 'drift', live: true }, { ...still('mist', 'الجبال'), fx: 'fog', live: true }, { ...still('reef', 'البحر'), fx: 'bubbles', live: true },
      { ...still('medina', 'المدينة'), fx: 'twinkle', live: true }, { ...still('dunes', 'الكثبان'), fx: 'twinkle', live: true },
      still('sunset', 'غروب الشمس'), still('medina', 'المدينة'), still('zellige', 'الزليج'), still('dunes', 'الكثبان'), still('mist', 'الجبال'), still('aurora', 'الشفق القطبي'), still('nebula', 'النجوم'), still('bokeh', 'أضواء ذهبية'), still('reef', 'البحر')];
    let vbgSite = [];                           // backgrounds the administrator added for everybody
    fetch('/api/vbg').then((r) => r.json()).then((d) => { vbgSite = d.list || []; paintVbg(); }).catch(() => {});
    const same = (a, b) => (a.kind || '') === (b.kind || '') && (a.src || '') === (b.src || '') && (a.fx || '') === (b.fx || '');
    function paintVbg() {
      press($('#vbgBtn'), vbgOn());
      const tile = (o) => {
        const li = el('li', { class: same(o, vbgPick) ? 'on' : '' }, el('button', { type: 'button', class: 'vbg-pick', onclick: () => setVbg(o) }, (o.live || o.kind === 'video' ? '▶ ' : '') + (o.name || T(o.label))));
        if (o.kind === 'image') li.style.backgroundImage = `url("${o.src}")`; else li.classList.add(o.kind === 'blur' ? 'is-blur' : o.kind === 'video' ? 'is-video' : 'is-none');
        return li;
      };
      $('#vbgList').replaceChildren(...VBG.map(tile), ...vbgSite.map((v) => tile({ kind: v.kind, src: v.url, name: v.name })));
    }
    async function setVbg(o) {
      vbgPick = o.kind ? { kind: o.kind, src: o.src, fx: o.fx } : {};
      try { if (String(o.src || '').startsWith('blob:')) localStorage.removeItem('regam.vbg2'); else localStorage.setItem('regam.vbg2', JSON.stringify(vbgPick)); } catch {}
      paintVbg();
      $('#vbgNote').textContent = vbgOn() ? T('كنوجدو الخلفية…') : '';
      if (camTrack) {
        const feed = await camFeed();
        if (!vbgOn()) vbg.stop();
        setInput('cam', feed);
      }
      $('#vbgNote').textContent = !vbgOn() ? '' : T(camTrack ? 'الخلفية خدامة. المتابعين كيشوفوها دابا.' : 'الخلفية مختارة. غادي تبان ملي تشعل الكاميرا.');
    }
    $('#vbgBtn').onclick = () => { paintVbg(); $('#vbgDlg').showModal(); };
    $('#vbgClose').onclick = () => $('#vbgDlg').close();
    $('#vbgFile').onchange = () => {
      const f = $('#vbgFile').files[0]; $('#vbgFile').value = '';
      if (f) setVbg({ kind: f.type.startsWith('video/') ? 'video' : 'image', src: URL.createObjectURL(f) });
    };
    paintVbg();
    function camOff() {
      vbg.stop();
      if (camTrack) { camTrack.onended = null; camTrack.stop(); camTrack = null; }
      setInput('cam', null);
      press($('#camBtn'), false);
    }
    $('#camBtn').onclick = () => (camTrack ? camOff() : camOn());

    async function screenOn() {
      if (boardOn) boardOff();
      try {
        const s = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: 'monitor', frameRate: { ideal: 25, max: 30 }, width: { max: 1920 }, height: { max: 1080 } }, audio: false });
        screenTrack = s.getVideoTracks()[0];
        screenTrack.onended = screenOff;       // "Stop sharing" in the browser bar
        setInput('screen', screenTrack);
        press($('#screenBtn'), true);
        $('#screenBtn').textContent = T('وقف مشاركة الشاشة');
        tune();
      } catch { /* the user cancelled the picker */ }
    }
    function screenOff() {
      if (screenTrack) { screenTrack.onended = null; screenTrack.stop(); screenTrack = null; }
      setInput('screen', null);
      press($('#screenBtn'), false);
      $('#screenBtn').textContent = T('شارك الشاشة');
      tune();
    }
    $('#screenBtn').onclick = () => (screenTrack ? screenOff() : screenOn());

    // -------------------------------------------------------- whiteboard --
    // The board takes the place of a shared screen in the mixer: full picture,
    // with the camera (and the guest) in small tiles over it.
    const board = createBoard($('#board'), $('#boardTyper'));
    let boardOn = false;
    function boardStart() {
      if (screenTrack) screenOff();
      boardOn = true;
      setInput('screen', board.start());
      $('#board').hidden = false; $('#boardBar').hidden = false; $('#boardCam').hidden = false;
      press($('#boardBtn'), true);
      $('#board').scrollIntoView({ block: 'nearest' });   // keep the whole board on screen
      tune();
    }
    function boardOff() {
      boardOn = false;
      if (boardVoice) boardVoice.stop();
      board.stop();
      setInput('screen', null);
      $('#board').hidden = true; $('#boardBar').hidden = true; $('#boardCam').hidden = true;
      press($('#boardBtn'), false);
      tune();
    }
    $('#boardBtn').onclick = () => (boardOn ? boardOff() : boardStart());
    const pick = (group, btn) => group.forEach((b) => press(b, b === btn));
    const toolBtns = [...document.querySelectorAll('#boardBar [data-tool]')];
    toolBtns.forEach((b) => { b.onclick = () => { board.setTool(b.dataset.tool); pick(toolBtns, b); }; });
    const colorBtns = [...document.querySelectorAll('#boardBar [data-color]')];
    colorBtns.forEach((b) => { b.onclick = () => { board.setColor(b.dataset.color); pick(colorBtns, b); }; });
    $('#boardSize').onchange = () => board.setSize(Number($('#boardSize').value));
    $('#boardUndo').onclick = () => board.undo();
    // speak, and the words are written on the board
    const boardVoice = makeDictation((fin, interim) => board.voice(fin, interim), (on) => { press($('#boardVoice'), on); board.voiceState(on); });
    $('#boardVoice').hidden = !boardVoice;
    $('#boardVoice').onclick = () => boardVoice && boardVoice.toggle();
    $('#boardClear').onclick = () => { if (confirm(T('تمسح السبورة كاملة؟'))) board.clear(); };
    // ---- a document on the board: PDF, picture, Word or text file, video, sound. It is read here, in the
    // browser; viewers get it as part of the picture, and the sound of a video or recording goes into the live.
    let mediaBus = null;                             // where the sound of a played file enters the mix
    const wired = new WeakSet();
    function wireMedia() {
      const m = board.media;
      if (!audioCtx || !m) return;
      if (!mediaBus) { mediaBus = audioCtx.createGain(); mediaBus.connect(audioCtx.destination); mediaBus.toMix = false; }      // the teacher hears it too
      if (mixOut && !mediaBus.toMix) { mediaBus.connect(mixOut); mediaBus.toMix = true; }
      for (const b of Object.values(buses)) if (b && !b.media) { mediaBus.connect(b.gain); b.media = true; }                  // and so do the guests on stage
      if (!wired.has(m)) { wired.add(m); try { audioCtx.createMediaElementSource(m).connect(mediaBus); } catch (e) { console.error('media sound', e); } }
    }
    const clock = (t) => { t = Math.max(0, Math.floor(t || 0)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
    board.onDoc = (d) => {
      $('#docBar').hidden = !d;
      if (!d) return;
      const paged = d.kind === 'pages', played = !paged;
      $('#docPrev').hidden = $('#docNext').hidden = $('#docPage').hidden = !paged || d.pages < 2;
      $('#docPlay').hidden = $('#docSeek').hidden = $('#docTime').hidden = !played;
      $('#docPage').textContent = `${d.page} / ${d.pages}`;
      $('#docPrev').disabled = d.page <= 1; $('#docNext').disabled = d.page >= d.pages;
      press($('#docPlay'), d.playing); $('#docPlay').textContent = T(d.playing ? '⏸ وقف' : '▶ شغل');
      if (document.activeElement !== $('#docSeek')) $('#docSeek').value = d.duration ? Math.round((d.time / d.duration) * 1000) : 0;
      $('#docTime').textContent = clock(d.time) + ' / ' + clock(d.duration);
    };
    $('#docOpen').onclick = () => {
      // the sound engine starts inside the click, so a video or recording can be heard and sent
      try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume().catch(() => {}); } catch {}
      $('#docFile').click();
    };
    $('#docFile').onchange = async () => {
      const file = $('#docFile').files[0];
      $('#docFile').value = '';
      if (!file) return;
      if (file.size > 500 * 1024 * 1024) { status(T('هاد الملف كبير بزاف (أكثر من 500 ميغا).')); return; }
      status(T('كنحلو الوثيقة…'));
      const bad = await board.open(file);
      if (bad) { status(T(bad === 'type' ? 'هاد النوع ما كيتحلش فالسبورة. حل PDF، صورة، Word (docx)، فيديو ولا صوت. PowerPoint و Excel: حولهم ل PDF أولا.' : 'ما قدرناش نحلو هاد الملف.')); return; }
      wireMedia();
      status(T('الوثيقة فالسبورة: {name}', { name: file.name }));
    };
    $('#docPrev').onclick = () => board.page(-1);
    $('#docNext').onclick = () => board.page(1);
    $('#docPlay').onclick = () => { wireMedia(); board.toggle(); };
    $('#docSeek').oninput = () => board.seek(Number($('#docSeek').value) / 1000);
    $('#docClose').onclick = () => board.closeDoc();

    async function ensureMic() {
      if (micTrack) return true;
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
        micTrack = s.getAudioTracks()[0];
        return true;
      } catch (e) { status(T('ما قدرناش نحلو الميكرو. تأكد من الإذن فالمتصفح.') + why(e, 'mic')); return false; }
    }
    let micHeld = false;           // during the anthem the host's microphone is silent, whatever the button says
    $('#micBtn').onclick = () => {
      micOn = !micOn;
      if (micGain) micGain.gain.value = micOn && !micHeld ? 1 : 0;
      press($('#micBtn'), micOn);
    };
    window.__studioMicHold = (hold) => { micHeld = !!hold; if (micGain) micGain.gain.value = micOn && !micHeld ? 1 : 0; };

    // When the connection is weak, drop frames rather than sharpness: the audience
    // gets a fixed picture size, and text on a shared screen must stay readable.
    // With the whiteboard or a shared screen on, the picture has two pages: the board, and the people.
    let page = 0;
    function showPage(n) {
      const can = !!(screenTrack || boardOn) && guests.length > 0;
      page = can ? n : 0;
      worker.postMessage({ type: 'page', n: page });
      $('#pageBar').hidden = !can;
      press($('#pageBoard'), page === 0); press($('#pagePeople'), page === 1);
    }
    $('#pageBoard').onclick = () => showPage(0);
    $('#pagePeople').onclick = () => showPage(1);
    function tune() {
      showPage(page);
      mixed.contentHint = (screenTrack || boardOn) ? 'detail' : 'motion';
      const sender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      if (!sender) return;
      const p = sender.getParameters();
      p.degradationPreference = 'maintain-resolution';
      sender.setParameters(p).catch(() => {});
    }

    // ----------------------------------------------------------- go live --
    async function goLive() {
      $('#goBtn').disabled = true;
      status(T('كنوجدو البث…'));
      let step = 'sound';                              // which part failed, shown with the error
      try {
        // iPhone: the sound engine must be created and started inside the tap itself, before anything is waited for
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
        const woke = audioCtx.resume().catch(() => {});
        replaySources();
        step = 'mic';
        // phones: when the camera did not open with the page, it is asked for again here, inside the tap, together with the microphone
        if (simple && !camTrack && !micTrack) await within(camOn(), 40000, 'cam');
        if (!(await within(ensureMic(), 40000, 'mic'))) return;
        await Promise.race([woke, new Promise((r) => setTimeout(r, 1500))]);
        step = 'mix';
        if (!mixOut) {
          mixOut = audioCtx.createMediaStreamDestination();
          micGain = audioCtx.createGain();
          micGain.gain.value = micOn && !micHeld ? 1 : 0;
          audioCtx.createMediaStreamSource(new MediaStream([micTrack])).connect(micGain).connect(mixOut);
        }
        wireMedia();                                 // a video or recording open on the board is heard in the live
        step = 'peer';
        pc = new RTCPeerConnection();
        pc.addTransceiver(mixOut.stream.getAudioTracks()[0], { direction: 'sendonly' });
        preferH264(pc.addTransceiver(mixed, { direction: 'sendonly', sendEncodings: [{ maxBitrate: 2_500_000, maxFramerate: 25 }] }));
        pc.onconnectionstatechange = () => {
          if (!pc) return;
          if (pc.connectionState === 'connected') status(T('نتا على الهواء. المتابعين كيشوفوك بتأخير ديال بضع ثواني.'));
          if (pc.connectionState === 'failed') { stopLive(); status(T('تقطع الاتصال بالسيرفر. تأكد من الأنترنيت وعاود بدا اللايف.')); }
        };
        step = 'server';
        await within(rtcNegotiate(pc, 'whip', 'studio', token), 20000, 'server');
        liveOn = true; rateNow = 2_500_000;
        try { tune(); } catch { /* a hint the browser does not know: the live goes on without it */ }
        $('#goBtn').textContent = T('وقف اللايف');
        lockLang(true); $('#roomSel').disabled = true;
        $('#goBtn').classList.add('danger');
        $('#onAir').hidden = false;
        status(T('كنتصلو…'));
        // a live that never connects is told so, with what the connection reported
        const mine = pc;
        setTimeout(() => { if (pc === mine && liveOn && mine.connectionState !== 'connected') status(T('اللايف ما قدرش يتصل بالسيرفر.') + ` [link: ${mine.connectionState}/${mine.iceConnectionState}]`); }, 15000);
        syncGuests();
      } catch (e) {
        if (pc) { pc.close(); pc = null; }
        status(T(e && e.status === 401 ? 'سالات الجلسة. عاود دخل.' : step === 'server' ? 'ما قدرناش نبداو اللايف. السيرفر ديال البث ما كيجاوبش.' : 'ما قدرناش نبداو اللايف من هاد الجهاز.')
          + ` [${step}${e && e.status ? ' ' + e.status : ''}: ${String((e && (e.name || e.message)) || e).slice(0, 60)}]`);
        if (e && e.status === 401) logout();
      } finally { $('#goBtn').disabled = false; }
    }
    function stopLive() {
      if (guests.length) link.send({ t: 'unstage' });
      for (const slot of [...onStage.keys()]) dropGuest(slot);
      if (pc) { rtcClose(pc, 'whip', 'studio', token); pc = null; }
      liveOn = false;
      $('#goBtn').textContent = T('ابدأ اللايف');
      lockLang(false); $('#roomSel').disabled = false;
      $('#goBtn').classList.remove('danger');
      $('#onAir').hidden = true;
      status(T('وقف اللايف.'));
    }
    $('#goBtn').onclick = () => (liveOn ? stopLive() : goLive());

    // ------------------------------------------------------------ guests --
    // Up to twelve guests. For each one:
    //  1) we publish a sound mix made for them on "backstage<n>": our voice and the
    //     other guests, without their own voice, so they hear everybody but no echo
    //  2) once they publish, we pull their camera + voice and add both to the broadcast
    function busFor(slot) {
      if (!buses[slot]) {
        const gain = audioCtx.createGain(), dest = audioCtx.createMediaStreamDestination();
        gain.connect(dest);
        micGain.connect(gain);
        for (const [other, st] of onStage) if (other !== slot && st.node) st.node.connect(gain);
        buses[slot] = { gain, dest };
        wireMedia();
      }
      return buses[slot];
    }
    function dropGuest(slot) {
      const st = onStage.get(slot);
      if (!st) return;
      onStage.delete(slot);
      setInput('guest' + slot, null);
      worker.postMessage({ type: 'guestName', slot, name: '' });
      if (st.node) st.node.disconnect();
      if (st.sink) { st.sink.pause(); st.sink.srcObject = null; }
      if (st.rx) rtcClose(st.rx.pc, 'whep', 'guest' + slot, token);
      if (st.back) rtcClose(st.back, 'whip', 'backstage' + slot, token);
    }
    // Bring our side in line with who is on stage. Several changes can arrive while one
    // is being handled (a guest is accepted, then becomes ready a second later), so a
    // run that is asked for during another one is done right after it, on fresh data.
    let syncing = false, syncAgain = false;
    async function syncGuests() {
      if (syncing) { syncAgain = true; return; }
      syncing = true;
      try { do { syncAgain = false; await syncOnce(); } while (syncAgain); } finally { syncing = false; }
    }
    async function syncOnce() {
      for (const slot of [...onStage.keys()]) {                       // left, or replaced by someone else
        const g = guests.find((x) => x.slot === slot);
        if (!g || g.uid !== onStage.get(slot).uid) dropGuest(slot);
      }
      if (!liveOn) return;
      for (const slot of guests.map((x) => x.slot)) {
        const now = () => guests.find((x) => x.slot === slot);        // the guest as the server sees them at this moment
        let g = now();
        if (!g) continue;
        let st = onStage.get(slot);
        if (!st) { st = { uid: g.uid, rx: null, node: null, sink: null, back: null }; onStage.set(slot, st); }
        try {
          if (!st.back) {
            const bpc = new RTCPeerConnection();
            st.back = bpc;
            bpc.addTransceiver(busFor(slot).dest.stream.getAudioTracks()[0], { direction: 'sendonly' });
            await rtcNegotiate(bpc, 'whip', 'backstage' + slot, token);
          }
          g = now();
          if (g && g.uid === st.uid && g.ready && !st.rx && onStage.get(slot) === st) {
            const rx = await rtcWatch('guest' + slot, token);
            if (onStage.get(slot) !== st || !liveOn) { rtcClose(rx.pc, 'whep', 'guest' + slot, token); continue; }
            st.rx = rx;
            const attach = () => {
              const v = rx.stream.getVideoTracks()[0], a = rx.stream.getAudioTracks()[0];
              if (v) setInput('guest' + slot, v);
              if (a && !st.node) {
                st.audio = a; a.enabled = !((now() || {}).muted);
                st.sink = new Audio(); st.sink.autoplay = true;          // so we hear the guest
                st.sink.srcObject = new MediaStream([a]); st.sink.play().catch(() => {});
                st.node = audioCtx.createMediaStreamSource(new MediaStream([a]));
                st.node.connect(mixOut);                                  // the audience hears the guest
                for (const [other, bus] of Object.entries(buses)) if (Number(other) !== slot) st.node.connect(bus.gain);   // and so do the other guests
              }
            };
            attach();
            rx.pc.addEventListener('track', () => setTimeout(attach, 0));
            status(T('{name} طلع معاك للمنصة. استعمل السماعات باش ما يكونش الصدى.', { name: g.name }));
          }
        } catch (e) {
          // leave this guest's set-up clean so the next change (or the next try) starts again
          if (st.back && st.back.connectionState !== 'connected') { rtcClose(st.back, 'whip', 'backstage' + slot, token); st.back = null; }
          // a connection that fails once is tried again by itself a few times before the host is told
          st.fails = (st.fails || 0) + 1;
          if (st.fails <= 8) setTimeout(syncGuests, 1500);
          else status(T('ما قدرناش نربطو الضيف. نزلو وعاود قبل الطلب ديالو.') + ` (${slot}: ${(e && (e.status || e.message)) || '?'})`);
        }
      }
    }
    function showGuests(list) {
      guests = list || [];
      $('#noGuests').hidden = guests.length > 0;
      $('#onStage').replaceChildren(...guests.map((g) => el('li', { class: 'guest-box' },
        el('span', {}, T(g.ready ? '{name} على المنصة' : 'كنتسناو {name} يدخل…', { name: g.name }) + (g.muted ? ' 🔇' : '') + (g.cam === false ? ' · ' + T('بلا كاميرا') : '')),
        el('span', { class: 'guest-acts' },
          el('button', { class: 'btn', type: 'button', onclick: () => link.send({ t: 'mute', uid: g.uid, on: !g.muted }) }, T(g.muted ? 'حل ليه الميكرو' : 'سد ليه الميكرو')),
          el('button', { class: 'btn danger', type: 'button', onclick: () => link.send({ t: 'unstage', uid: g.uid }) }, T('نزلو من المنصة'))))));
      showPage(page);
      $('#muteAll').hidden = guests.length < 2;
      $('#muteAll').textContent = T(guests.every((g) => g.muted) ? 'حل الميكرو للجميع' : 'سد الميكرو للجميع');
      $('#muteAll').onclick = () => link.send({ t: 'mute', on: !guests.every((g) => g.muted) });
      for (const g of guests) {
        worker.postMessage({ type: 'guestName', slot: g.slot, name: g.name });
        worker.postMessage({ type: 'guestCam', slot: g.slot, on: g.cam !== false });
        const st = onStage.get(g.slot);                       // a closed microphone is cut here too, whatever the guest's page does
        if (st && st.uid === g.uid && st.audio) st.audio.enabled = !g.muted;
      }
      syncGuests();
    }

    // ---- live translation: the host's speech is written down by the browser, translated on this
    // computer (Chrome's built-in translator), and sent to the viewers as text.
    const CAP_LANGS = ['ar', 'fr', 'en'], SPEECH = { ar: 'ar-MA', fr: 'fr-FR', en: 'en-US' };
    const SRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    let capOn = false, capRec = null, capSrc = 'ar', translators = {}, capQueue = Promise.resolve();
    let reportListen = false;                        // the live is on and its report is being written: listen even with the captions off
    const recWanted = () => capOn || reportListen;
    $('#capLang').value = CAP_LANGS.includes(LANG) ? LANG : 'ar';
    const capNote = (t) => { $('#capNote').textContent = t; };
    if (!SRec) { $('#capBtn').disabled = true; capNote(T('هاد المتصفح ما كيعرفش يكتب الهضرة. استعمل Google Chrome فالحاسوب.')); }
    async function capTranslators(src) {              // one translator per other language; the models download the first time
      translators = {};
      if (!('Translator' in self)) return false;
      let ok = true;
      for (const to of CAP_LANGS.filter((l) => l !== src)) {
        try {
          translators[to] = await Translator.create({ sourceLanguage: src, targetLanguage: to, monitor(m) { m.addEventListener('downloadprogress', (e) => capNote(T('كنحملو الترجمة ({lang}): {n}%', { lang: to, n: Math.round(e.loaded * 100) }))); } });
        } catch { ok = false; }
      }
      return ok;
    }
    function capSay(text) {                           // translate, then send; one sentence after the other
      capQueue = capQueue.then(async () => {
        const tx = { [capSrc]: text };
        for (const [to, tr] of Object.entries(translators)) { try { tx[to] = await tr.translate(text); } catch { /* that language is skipped */ } }
        link.send({ t: 'cap', src: capSrc, tx });
      });
    }
    function capListen() {
      capRec = new SRec();
      capRec.lang = SPEECH[capSrc]; capRec.continuous = true; capRec.interimResults = true;
      capRec.onresult = (e) => {
        let hearing = '';
        for (let i = e.resultIndex; i < e.results.length; i++) {
          const t = e.results[i][0].transcript.trim();
          if (e.results[i].isFinal) { if (t) { if (capOn) capSay(t); else { link.send({ t: 'minute', text: t }); $('#reportHearing').textContent = '✍ ' + t; } } } else hearing += t + ' ';
        }
        if (hearing) $('#capLast').textContent = '… ' + hearing;      // what is being heard right now
      };
      capRec.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { capStop(); capNote(T('خاصك تسمح للمتصفح باستعمال الميكرو باش تخدم الترجمة.')); } };
      capRec.onend = () => { capRec = null; if (recWanted()) setTimeout(() => { if (recWanted() && !capRec) { try { capListen(); } catch { /* tried again at the next pause */ } } }, 400); };   // the browser stops after a silence
      capRec.start();
    }
    function capStop() {
      capOn = false; press($('#capBtn'), false); $('#capBtn').textContent = T('شغل الترجمة'); $('#capLang').disabled = false;
      if (capRec && !reportListen) { try { capRec.stop(); } catch { /* already stopped */ } }
    }
    $('#capBtn').onclick = async () => {
      if (capOn) { capStop(); capNote(''); return; }
      capSrc = $('#capLang').value;
      capOn = true; press($('#capBtn'), true); $('#capBtn').textContent = T('وقف الترجمة'); $('#capLang').disabled = true;
      capNote(T('كنسمعك. هضر عادي، جملة بجملة، ووقف شوية بين الجمل.'));
      capTranslators(capSrc);                       // the browser's own translator helps when it has one; the server translates anyway
      try { if (capRec) { capRec.onend = null; capRec.stop(); capRec = null; } capListen(); } catch { capStop(); capNote(T('ما قدرناش نشغلو الترجمة. عاود جرب.')); }
    };
    // what went out, in the three languages, so the host sees that it works
    link.on('capinfo', (d) => {
      const got = CAP_LANGS.filter((l) => d.tx[l]);
      $('#capLast').textContent = got.map((l) => `${l.toUpperCase()}: ${d.tx[l]}`).join('   ·   ');
      if (capOn) capNote(T(got.length === 3 ? 'الترجمة خدامة: الناس كيقراو ويسمعو باللغة ديالهم.' : 'الهضرة ديالك كتكتب، ولكن الترجمة مازال ما واجداش فالسيرفر. إلا عاد دابا درتي التحديث، تسنى شي دقايق وعاود جرب.'));
    });
    // ---- the reports of the meetings
    function reportSync(on) {
      reportListen = !!on && !!SRec;
      $('#reportHearing').hidden = !reportListen;
      if (reportListen) { $('#reportHearing').textContent = T('كنكتبو الهضرة ديال الاجتماع للتقرير…'); if (!capRec) { capSrc = capOn ? capSrc : $('#capLang').value; try { capListen(); } catch { /* the browser refused */ } } }
      else if (capRec && !capOn) { capRec.onend = null; try { capRec.stop(); } catch { /* already stopped */ } capRec = null; }
    }
    link.on('reporting', (d) => reportSync(d.on));
    const reportHtml = (text) => {                  // the report as the AI wrote it: "# title", "## part", "- point"; nothing else is taken as markup
      const out = el('div', { class: 'report-doc', dir: 'auto' });
      let list = null;
      for (const raw of String(text).split('\n')) {
        const line = raw.trim();
        if (!line) { list = null; continue; }
        if (line.startsWith('- ')) { if (!list) { list = el('ul'); out.append(list); } list.append(el('li', {}, line.slice(2))); continue; }
        list = null;
        if (line.startsWith('## ')) out.append(el('h3', {}, line.slice(3)));
        else if (line.startsWith('# ')) out.append(el('h2', {}, line.slice(2)));
        else out.append(el('p', {}, line));
      }
      return out;
    };
    function openReport(r) {
      const dlg = el('dialog', { class: 'dlg report-dlg' }, reportHtml(r.text),
        el('div', { class: 'dlg-actions' },
          el('button', { class: 'btn primary', type: 'button', onclick: (e) => copyText(r.text, e.currentTarget) }, T('نسخ')),
          el('button', { class: 'btn', type: 'button', onclick: () => printReport(r) }, T('طباعة / PDF')),
          el('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, T('سد'))));
      dlg.addEventListener('close', () => dlg.remove());
      document.body.append(dlg); dlg.showModal();
    }
    function printReport(r) {                      // a clean page of its own, then the browser's print window (which can save as PDF)
      const w = window.open('', '_blank');
      if (!w) return;
      w.document.title = r.title;
      const st = w.document.createElement('style');
      st.textContent = 'body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#111}h2{font-size:26px;margin:0 0 6px}h3{font-size:19px;margin:22px 0 6px;border-bottom:1px solid #ccc;padding-bottom:4px}ul{margin:4px 0;padding-inline-start:22px}p{margin:4px 0}';
      w.document.head.append(st);
      w.document.body.append(w.document.importNode(reportHtml(r.text), true));
      w.document.body.dir = 'auto';
      setTimeout(() => w.print(), 300);
    }
    function showReports(d) {
      if (!d) return;
      $('#reportOn').checked = d.on !== false; $('#reportLang').value = d.lang || 'auto'; $('#reportNoAi').hidden = !!d.ai;
      const list = d.list || [];
      $('#noReports').hidden = list.length > 0;
      $('#reports').replaceChildren(...list.map((r) => el('li', {},
        el('span', { class: 'admin-main-cell' }, el('strong', { dir: 'auto' }, r.title || T('اجتماع')),
          el('span', { class: 'muted' }, siteClock.at(r.at).toLocaleString(LANG === 'ar' ? 'ar-MA' : LANG, { dateStyle: 'medium', timeStyle: 'short' }) + ' · ' + Math.max(1, Math.round((r.end - r.at) / 60e3)) + ' min' + (r.ai ? '' : ' · ' + T('النص بلا تقرير')))),
        el('button', { class: 'btn primary', type: 'button', onclick: () => openReport(r) }, T('شوف')),
        el('button', { class: 'btn', type: 'button', onclick: (e) => copyText(r.text, e.currentTarget) }, T('نسخ')),
        el('button', { class: 'btn', type: 'button', onclick: () => printReport(r) }, T('طباعة / PDF')),
        el('button', { class: 'btn danger', type: 'button', onclick: () => { if (confirm(T('نمسحو هاد التقرير؟'))) link.send({ t: 'report', del: r.id }); } }, T('مسح')))));
    }
    link.on('reports', showReports);
    $('#reportOn').onchange = () => link.send({ t: 'report', on: $('#reportOn').checked });
    $('#reportLang').onchange = () => link.send({ t: 'report', lang: $('#reportLang').value });

    window.__cap = { say: (text, src) => { capSrc = src || capSrc; capSay(text); }, send: (src, tx) => link.send({ t: 'cap', src, tx }) };     // for diagnostics

    $('#aiChatChk').onchange = () => link.send({ t: 'aichat', on: $('#aiChatChk').checked });
    link.on('aichat', (d) => { $('#aiChatRow').hidden = !d.ready; $('#aiChatChk').checked = d.on; });

    // ---- the studio is organised in sections, with a menu on the side: home, live, calendar, …
    const TABS = [['home', 'home', 'الرئيسية'], ['live', 'video', 'اللايف'], ['agenda', 'calendar', 'الأجندة'], ['rec', 'record', 'التسجيلات'], ['cap', 'globe', 'الترجمة'],
      ['class', 'users', 'القسم'], ['helpers', 'users', 'المساعدين'], ['gate', 'door', 'قاعة الانتظار'], ['settings', 'gear', 'الإعدادات']];
    const TAB_OF = { homeDash: 'home', roomBar: 'home', invitePanel: 'agenda', recPanel: 'rec', reportPanel: 'rec', capPanel: 'cap', classPanel: 'class', helperPanel: 'helpers', gatePanel: 'gate' };
    const stageBox = document.querySelector('#app > .stage');
    for (const node of stageBox.children) node.dataset.tab = TAB_OF[node.id] || (node.classList.contains('settings') ? 'settings' : 'live');
    if (new URLSearchParams(location.search).get('all')) document.body.classList.add('all-tabs');      // every section at once (for checks)
    function showTab(name) {
      const nav = $('#sideNav'), win = stageBox.querySelector('.player');
      if (name === 'live' && win) win.after(nav); else stageBox.prepend(nav);          // the sections: under the window that shows the host and the guests; at the top elsewhere
      for (const node of stageBox.children) if (node !== nav) node.classList.toggle('tab-off', node.dataset.tab !== name);
      for (const b of $('#sideNav').querySelectorAll('button[data-tab]')) { const on = b.dataset.tab === name; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
      try { sessionStorage.setItem('regam.tab', name); } catch { /* private mode */ }
      stageBox.scrollTop = 0;
    }
    $('#sideNav').replaceChildren(...TABS.map(([id, ic, label]) => el('button', { type: 'button', 'data-tab': id, onclick: () => showTab(id) }, icon(ic), T(label))),
      ...(me.user.role === 'admin' ? [el('a', { href: '/admin', class: 'side-link' }, icon('tools'), T('الإدارة'))] : []));
    showTab((() => { try { return sessionStorage.getItem('regam.tab'); } catch { return null; } })() || 'home');
    // home: the room at a glance and the three things done most often
    $('#dashRoom').textContent = mine.title;
    $('#dashHello').textContent = T('مرحبا {name}', { name: me.user.name });
    $('#dashLink').append($('#roomBar'));
    for (const [id, ic] of [['tileLive', 'video'], ['tileJoin', 'eye'], ['tilePlan', 'calendar']]) $('#' + id).querySelector('span').replaceWith(icon(ic));
    $('#tileLive').onclick = () => showTab('live');
    $('#tileJoin').onclick = () => window.open(viewerUrl, '_blank', 'noopener');
    $('#tilePlan').onclick = () => { showTab('agenda'); $('#schedOpen').click(); };
    $('#dashAgenda').onclick = () => showTab('agenda');
    function showDash() {
      $('#dashNone').hidden = sessions.length > 0;
      $('#dashNext').replaceChildren(...sessions.slice(0, 3).map((x) => {
        const d = siteClock.at(x.at);
        return el('li', {}, el('span', { class: 'sess-day' }, el('span', {}, d.toLocaleDateString(loc(), { weekday: 'short' })), el('b', {}, String(d.getDate())), el('span', {}, d.toLocaleDateString(loc(), { month: 'short' }))),
          el('span', { class: 'sess-main' }, el('strong', {}, x.title || mine.title), el('span', { class: 'sess-hours', dir: 'ltr' }, timeOf(x.at) + (x.end ? ' – ' + timeOf(x.end) : ''))),
          el('span', { class: 'sess-acts' }, el('button', { class: 'btn primary sess-go', type: 'button', onclick: () => startPlanned(x) }, T('ابدا اللايف')),
            el('button', { class: 'btn', type: 'button', onclick: (e) => copyText(inviteFor(x), e.currentTarget) }, T('نسخ الدعوة'))));
      }));
      $('#dashCode').hidden = !roomCode;
      $('#dashCode').textContent = roomCode ? T('كود لايف بلا موعد: {code}', { code: roomCode.slice(0, 3) + ' ' + roomCode.slice(3) }) : '';
    }

    // ---- calendar and invitations: sessions planned ahead, an entry code, and a text to send for each
    let roomCode = '', sessions = [], picked = '';        // picked: the session the invitation is about
    const pad = (n) => String(n).padStart(2, '0');
    const loc = () => (LANG === 'ar' ? 'ar-MA' : LANG);
    const whenOf = (s) => siteClock.at(s.at).toLocaleString(loc(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      + (s.end ? ' – ' + siteClock.at(s.end).toLocaleTimeString(loc(), { hour: '2-digit', minute: '2-digit' }) : '');
    const timeOf = (ms) => siteClock.at(ms).toLocaleTimeString(loc(), { hour: '2-digit', minute: '2-digit' });
    const lasts = (x) => { const m = Math.round((x.end - x.at) / 60000); return m < 60 ? T('{n} دقيقة', { n: m }) : m % 60 ? T('{h} س {n} د', { h: Math.floor(m / 60), n: m % 60 }) : T('{h} س', { h: m / 60 }); };
    function inviteFor(x) {                           // the text to send: for one planned live, or (x null) for an unplanned one
      // A planned live has its own code, and its link always carries it, whether or not the room asks everybody for an entry
      // code: a private live lets in only who comes with that link, so a link without the code opened it to nobody.
      const code = x ? x.code || '' : roomCode;
      return [
        T('دعوة للايف: {room}', { room: mine.title }) + (x && x.title ? ' - ' + x.title : ''),
        x ? T('الوقت: {when}', { when: whenOf(x) }) : '',
        T('الرابط: {url}', { url: viewerUrl + (code ? '?code=' + code : '') }),
        code && roomCode ? T('كود الدخول: {code}', { code: code.slice(0, 3) + ' ' + code.slice(3) }) : '',      // written out only where the room asks for it to be typed
        cfg.access === 'watch' && !(x && x.free) ? T('خاصك تسجل بالإيميل ديالك فالموقع قبل ما تدخل.') : '',
        x ? T('زيدو للأجندة ديالك: {url}', { url: `${location.origin}/api/ics?room=${encodeURIComponent(mine.slug)}&id=${x.id}` }) : '',
      ].filter(Boolean).join('\n');
    }
    async function copyText(text, btn) {
      const was = btn.textContent;
      try { await navigator.clipboard.writeText(text); btn.textContent = T('✓ تنسخات'); status(T('تنسخات الدعوة. لصقها فواتساب ولا فالإيميل.')); }
      catch { btn.textContent = T('ما تنسخاتش'); }
      setTimeout(() => { btn.textContent = was; }, 2000);
    }
    // a planned live is started from its card, at any time (like a planned meeting): its code and link open from that moment
    function startPlanned(x) {
      picked = x.id;
      link.send({ t: 'session', open: x.id });
      showTab('live');
      if (!liveOn && !$('#goBtn').disabled) goLive();
    }
    function showInvite() {
      $('#codeChk').checked = !!roomCode;
      $('#codeShow').hidden = !roomCode; $('#codeHelp').hidden = !roomCode;
      $('#codeShow').textContent = roomCode ? roomCode.slice(0, 3) + ' ' + roomCode.slice(3) : '';
      $('#sessNote').hidden = sessions.length > 0;
      // one card per planned live, soonest first: the day as a calendar leaf, then the hours, the topic, the code
      $('#sessList').replaceChildren(...sessions.map((x) => {
        const d = siteClock.at(x.at);
        return el('li', { class: 'sess-card', title: T('ابدا اللايف'), onclick: (e) => { if (!e.target.closest('button')) startPlanned(x); } },
          el('span', { class: 'sess-day' }, el('span', {}, d.toLocaleDateString(loc(), { weekday: 'short' })), el('b', {}, String(d.getDate())), el('span', {}, d.toLocaleDateString(loc(), { month: 'short' }))),
          el('span', { class: 'sess-main' },
            el('strong', {}, x.title || mine.title),
            el('span', { class: 'sess-hours', dir: 'ltr' }, timeOf(x.at) + (x.end ? ' – ' + timeOf(x.end) : '')), x.end ? el('span', { class: 'muted' }, lasts(x)) : null,
            roomCode ? el('span', { class: 'sess-code', dir: 'ltr' }, '🔑 ' + x.code.slice(0, 3) + ' ' + x.code.slice(3)) : null,
            el('span', { class: x.pub ? 'sess-free' : 'sess-priv' }, T(x.pub ? 'عمومي' : 'خاص')),
            x.free ? el('span', { class: 'sess-free' }, T('مفتوح بلا حساب')) : null),
          el('span', { class: 'sess-acts' },
            el('button', { class: 'btn primary sess-go', type: 'button', onclick: () => startPlanned(x) }, T('ابدا اللايف')),
            el('button', { class: 'btn', type: 'button', onclick: (e) => { picked = x.id; showInvite(); copyText(inviteFor(x), e.currentTarget); } }, T('نسخ الدعوة')),
            el('button', { class: 'btn danger', type: 'button', onclick: () => { if (confirm(T('تحذف هاد اللايف من الأجندة؟'))) link.send({ t: 'session', del: x.id }); } }, T('حذف'))));
      }));
      const s = sessions.find((x) => x.id === picked) || sessions[0] || null;
      $('#inviteText').value = inviteFor(s);
      showDash();
    }
    $('#codeChk').onchange = () => link.send({ t: 'code', on: $('#codeChk').checked });
    // the form, like a meeting planner: topic, day, start time, how long
    const schedDlg = $('#schedDlg');
    $('#schedOpen').onclick = () => {
      const n = siteClock.at(siteClock.now() + 3600e3);
      $('#nextDate').value = `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}`; const t0 = siteClock.at(siteClock.now()); $('#nextDate').min = `${t0.getFullYear()}-${pad(t0.getMonth() + 1)}-${pad(t0.getDate())}`;
      $('#nextTime').value = `${pad(n.getHours())}:00`; $('#nextDur').value = '60'; $('#nextTitle').value = ''; $('#nextFree').checked = false; $('#nextPub').checked = false;
      $('#schedErr').hidden = true;
      schedDlg.showModal();
    };
    $('#schedCancel').onclick = () => schedDlg.close();
    $('#schedForm').onsubmit = (e) => {
      e.preventDefault();
      const at = siteClock.parse($('#nextDate').value, $('#nextTime').value);
      if (!(at > siteClock.now() - 3600e3)) { $('#schedErr').hidden = false; $('#schedErr').textContent = T('الوقت ما مقبولش. اختار وقت جاي.'); return; }
      link.send({ t: 'session', at, end: at + Number($('#nextDur').value) * 60000, title: $('#nextTitle').value, free: $('#nextFree').checked, pub: $('#nextPub').checked });
    };
    $('#inviteCopy').onclick = (e) => copyText(inviteFor(null), e.currentTarget);
    link.on('code', (d) => { roomCode = d.code || ''; showInvite(); })
      .on('sessions', (d) => {
        if (d.err) { $('#schedErr').hidden = false; $('#schedErr').textContent = T('الوقت ما مقبولش. اختار وقت جاي.'); return; }
        if (d.list.length > sessions.length) { picked = d.list.find((x) => !sessions.some((y) => y.id === x.id)).id; if (schedDlg.open) schedDlg.close(); status(T('تزاد اللايف للأجندة.')); }
        sessions = d.list; showInvite();
      });

    // ---- the class: free or paid entry, the students, reminders, attendance sheets
    let payReady = false;
    const dayTime = (ms) => siteClock.at(ms).toLocaleString(LANG === 'ar' ? 'ar-MA' : LANG, { dateStyle: 'medium', timeStyle: 'short' });
    function showClass(c) {
      if (typeof c.payReady === 'boolean') payReady = c.payReady;
      const f = $('#feeForm').elements;
      if (!$('#feeForm').contains(document.activeElement)) {
        f.feeKind.value = c.fee ? 'paid' : 'free';
        if (c.fee) { $('#feeAmount').value = c.fee.amount; $('#feeDays').value = String(c.fee.days); }
      }
      $('#feeNote').textContent = c.err === 'nopay' || !payReady ? T('باش تدير الدرس بالخلاص، خاص الإدارة تركب PayPal أولا.')
        : c.fee ? T(c.fee.days === 1 ? 'الدخول دابا ب {amount} دولار لنهار واحد. الفلوس كتوصل لحساب PayPal ديال الموقع.' : 'الدخول دابا ب {amount} دولار ل 30 يوم. الفلوس كتوصل لحساب PayPal ديال الموقع.', { amount: c.fee.amount }) : T('الدخول دابا مجانا.');
      $('#closedChk').checked = c.closed; $('#remindChk').checked = c.remind;
      $('#studentsTitle').textContent = T('التلاميذ ({n})', { n: c.students.length });
      $('#studentList').replaceChildren(...c.students.map((m) => el('li', {},
        el('span', {}, m.name + ' ', el('span', { class: 'muted', dir: 'ltr' }, m.email), m.paid ? el('span', { class: 'badge on' }, T('خالص حتى ل {day}', { day: siteClock.at(m.paid).toLocaleDateString(LANG === 'ar' ? 'ar-MA' : LANG) })) : null),
        el('button', { class: 'btn danger', type: 'button', onclick: () => link.send({ t: 'student', id: m.id, on: false }) }, T('حيد')))));
      $('#studentNote').textContent = c.err === 'unknown' ? T('ما لقيناش حساب مفعل بهاد الإيميل. خاص هاد الشخص يسجل فالموقع أولا.') : '';
      if (!c.err) $('#studentEmail').value = '';
    }
    $('#feeForm').onsubmit = (e) => {
      e.preventDefault();
      const paid = e.target.elements.feeKind.value === 'paid';
      link.send({ t: 'fee', amount: paid ? Number($('#feeAmount').value) : 0, days: Number($('#feeDays').value) });
      document.activeElement.blur();
    };
    $('#closedChk').onchange = () => link.send({ t: 'closed', on: $('#closedChk').checked });
    $('#remindChk').onchange = () => link.send({ t: 'remind', on: $('#remindChk').checked });
    $('#studentForm').onsubmit = (e) => { e.preventDefault(); link.send({ t: 'student', email: $('#studentEmail').value.trim(), on: true }); };
    mountPeople($('#peopleBtn'), link);
    link.on('class', showClass);
    const mins = (secs) => Math.max(1, Math.round(secs / 60));
    function csvOf(a) {                               // opens in Excel: semicolons, and a mark that says the text is UTF-8
      const q = (v) => '"' + String(v).replace(/"/g, '""') + '"';
      return '\ufeff' + [[T('الاسم'), T('الإيميل'), T('دخل مع'), T('الدقايق')].map(q).join(';'),
        ...a.rows.map((r) => [r.name, r.email, siteClock.at(r.first).toLocaleTimeString(LANG === 'ar' ? 'ar-MA' : LANG, { hour: '2-digit', minute: '2-digit' }), mins(r.secs)].map(q).join(';'))].join('\r\n');
    }
    function showAtt(list) {
      $('#attNote').hidden = list.length > 0;
      $('#attList').replaceChildren(...list.map((a) => el('li', {},
        el('span', {}, el('strong', {}, a.title || mine.title), ' ', el('span', { class: 'muted' }, dayTime(a.at)), ' · ', T('{n} حاضر، القمة {peak}، المعدل {m} دقيقة', { n: a.rows.length, peak: a.peak, m: a.rows.length ? Math.round(a.rows.reduce((x, r) => x + r.secs, 0) / a.rows.length / 60) : 0 })),
        el('button', { class: 'btn', type: 'button', onclick: () => {
          const link2 = el('a', { href: URL.createObjectURL(new Blob([csvOf(a)], { type: 'text/csv;charset=utf-8' })), download: `presence-${siteClock.at(a.at).toISOString().slice(0, 10)}.csv` });
          document.body.append(link2); link2.click(); link2.remove();
        } }, T('حمل اللائحة')))));
    }
    link.on('att', (d) => showAtt(d.list));

    // ---- files the students download from the room
    const filesUrl = (extra = '') => `/api/files?room=${mine.slug}${extra}`;
    function showFiles(list) {
      $('#cfileList').replaceChildren(...list.map((f) => el('li', {},
        el('span', {}, '📄 ' + f.name + ' ', el('span', { class: 'muted', dir: 'ltr' }, f.size >= 1e6 ? (f.size / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(f.size / 1e3)) + ' KB')),
        el('button', { class: 'btn danger', type: 'button', onclick: async () => {
          const r = await fetch(filesUrl('&id=' + f.id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
          if (r.ok) showFiles((await r.json()).files);
        } }, T('حذف')))));
    }
    fetch(filesUrl(), { headers: { Authorization: 'Bearer ' + token } }).then((r) => r.json()).then((d) => showFiles(d.files || [])).catch(() => {});
    $('#cfileIn').onchange = async () => {
      const file = $('#cfileIn').files[0];
      $('#cfileIn').value = '';
      if (!file) return;
      $('#cfileNote').textContent = T('كنرفعو الوثيقة…');
      const r = await fetch(filesUrl('&name=' + encodeURIComponent(file.name)), { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream' }, body: file }).catch(() => null);
      const d = r ? await r.json().catch(() => ({})) : {};
      $('#cfileNote').textContent = r && r.ok ? T('تزادت الوثيقة. التلاميذ كيلقاوها فالقاعة.')
        : T(d.error === 'too large' ? 'هاد الملف كبير بزاف (أكثر من 30 ميغا).' : d.error === 'bad type' ? 'هاد النوع ديال الملفات ما مقبولش.' : d.error === 'too many files' ? 'وصلتي ل 20 ملف. حذف شي واحد أولا.' : 'ما قدرناش نرفعو الوثيقة.');
      if (r && r.ok) showFiles(d.files);
    };

    // ---- questions put to the teacher, apart from the comments
    let qCount = 0;
    function showQuestions(list) {
      if (list.length > qCount) chime();
      qCount = list.length;
      $('#qTitle').textContent = list.length ? T('الأسئلة ({n})', { n: list.length }) : T('الأسئلة');
      $('#qNote').hidden = list.length > 0; $('#qClear').hidden = !list.length;
      $('#qList').replaceChildren(...list.map((q) => el('li', {},
        el('span', { dir: 'auto' }, el('strong', {}, q.name + ': '), q.text),
        el('button', { class: 'btn primary', type: 'button', onclick: () => link.send({ t: 'answered', id: q.id }) }, T('✓ جاوبت')))));
    }
    $('#qClear').onclick = () => link.send({ t: 'answered', all: true });
    link.on('questions', (d) => showQuestions(d.list));

    // ---- a poll, or a quiz when one answer is marked right
    $('#pollIns').replaceChildren(...[0, 1, 2, 3].map((i) => el('span', { class: 'poll-in' },
      el('input', { type: 'radio', name: 'pollRight', value: i, 'aria-label': T('الجواب الصحيح') }),
      el('input', { type: 'text', class: 'poll-text', maxlength: 80, placeholder: T('الاختيار {n}', { n: i + 1 }) }))));
    $('#pollForm').onsubmit = (e) => {
      e.preventDefault();
      const texts = [...document.querySelectorAll('#pollIns .poll-text')].map((x) => x.value.trim());
      const right = document.querySelector('#pollIns input[name=pollRight]:checked');
      const kept = texts.map((t, i) => ({ t, i })).filter((x) => x.t);
      link.send({ t: 'poll', q: $('#pollQIn').value.trim(), opts: kept.map((x) => x.t), correct: right ? kept.findIndex((x) => x.i === Number(right.value)) : -1 });
    };
    $('#pollClose').onclick = () => link.send({ t: 'poll', close: true });
    $('#pollEnd').onclick = () => { link.send({ t: 'poll', end: true }); $('#pollForm').reset(); };
    function showPoll(p) {
      const on = !p.off;
      $('#pollLive').hidden = !on; $('#pollClose').hidden = !on || !p.open; $('#pollEnd').hidden = !on;
      $('#pollState').textContent = p.err ? T('كتب السؤال وجوج اختيارات على الأقل.') : !on ? '' : T(p.open ? 'التصويت خدام: {n} جاوبو.' : 'سالا التصويت: {n} جاوبو. النتيجة باينة للجميع.', { n: p.total });
      if (!on) return;
      const total = Math.max(1, p.total);
      $('#pollLive').replaceChildren(el('strong', { class: 'poll-title' }, p.q), ...p.opts.map((o, i) => {
        const pct = Math.round((p.counts[i] / total) * 100);
        return el('div', { class: 'poll-opt' + (p.correct === i ? ' right' : ''), style: `--pct:${pct}%` }, el('span', { class: 'poll-label' }, (p.correct === i ? '✓ ' : '') + o), el('span', { class: 'poll-pct' }, `${p.counts[i]} · ${pct}%`));
      }));
    }
    link.on('poll', showPoll);

    // ---- assistants: members who help the host run the room
    function showHelpers(list, err) {
      $('#helperList').replaceChildren(...list.map((h) => el('li', {},
        el('span', {}, h.name + ' ', el('span', { class: 'muted', dir: 'ltr' }, h.email)),
        el('button', { class: 'btn danger', type: 'button', onclick: () => link.send({ t: 'helper', id: h.id, on: false }) }, T('حيد')))));
      $('#helperNote').textContent = err ? T('ما لقيناش حساب مفعل بهاد الإيميل. خاص هاد الشخص يسجل فالموقع أولا.') : '';
      if (!err) $('#helperEmail').value = '';
    }
    $('#helperForm').onsubmit = (e) => { e.preventDefault(); link.send({ t: 'helper', email: $('#helperEmail').value.trim(), on: true }); };
    link.on('helpers', (d) => showHelpers(d.list, d.err));

    // ---- requests the host must answer are shown in a bar across the top of the screen, with a chime:
    // people waiting to come in, and people asking to come up on stage
    let doorList = [], handList = [];
    function chime() {
      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)(), o = ac.createOscillator(), g = ac.createGain();
        o.frequency.value = 880; g.gain.setValueAtTime(0.15, ac.currentTime); g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + 0.6);
        o.connect(g).connect(ac.destination); o.start(); o.stop(ac.currentTime + 0.6); o.onended = () => ac.close();
      } catch { /* no sound, the bar is enough */ }
    }
    // somebody came into the room: two soft rising notes, like a meeting app's doorbell
    let lastBell = 0, bells = 0;
    function doorbell() {
      if (Date.now() - lastBell < 2500) return;
      lastBell = Date.now(); bells++;
      try {
        const ac = new (window.AudioContext || window.webkitAudioContext)(), t = ac.currentTime;
        [[659.25, 0], [880, 0.16]].forEach(([f, at]) => {
          const o = ac.createOscillator(), g = ac.createGain();
          o.type = 'sine'; o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, t + at); g.gain.exponentialRampToValueAtTime(0.16, t + at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.55);
          o.connect(g).connect(ac.destination); o.start(t + at); o.stop(t + at + 0.6);
        });
        setTimeout(() => ac.close(), 1200);
      } catch { /* no sound */ }
    }
    try { $('#joinSoundChk').checked = localStorage.getItem('regam.joinSound') !== '0'; } catch {}
    $('#joinSoundChk').onchange = () => { try { localStorage.setItem('regam.joinSound', $('#joinSoundChk').checked ? '1' : '0'); } catch {} if ($('#joinSoundChk').checked) { lastBell = 0; doorbell(); } };
    link.on('joined', (d) => {
      if ($('#joinSoundChk').checked) doorbell();
      if (d.name) status(T('{name} دخل للقاعة.', { name: d.name }));
    });
    function paintBar() {
      const bar = $('#waitBar');
      bar.hidden = doorList.length + handList.length === 0;
      const group = (list, title, yes, no, all) => (list.length ? [el('span', { class: 'wait-group' },
        el('strong', {}, title),
        ...list.slice(0, 4).map((w) => el('span', { class: 'wait-one' }, list.length > 1 ? el('span', {}, w.name) : null,
          el('button', { class: 'btn primary small', type: 'button', onclick: () => yes(w) }, T('قبول')),
          no ? el('button', { class: 'btn small', type: 'button', onclick: () => no(w) }, T('رفض')) : null)),
        all && list.length > 1 ? el('button', { class: 'btn primary small', type: 'button', onclick: all }, T('دخل الجميع')) : null)] : []);
      bar.replaceChildren(
        ...group(doorList, T(doorList.length === 1 ? '{name} كيتسنى يدخل' : '{n} ناس كيتسناو يدخلو', { name: doorList[0] ? doorList[0].name : '', n: doorList.length }),
          (w) => link.send({ t: 'admit', uid: w.uid, ok: true }), (w) => link.send({ t: 'admit', uid: w.uid, ok: false }), () => link.send({ t: 'admit' })),
        ...group(handList, T(handList.length === 1 ? '{name} بغا يطلع للمنصة' : '{n} ناس بغاو يطلعو للمنصة', { name: handList[0] ? handList[0].name : '', n: handList.length }),
          (h) => acceptHand(h), null, null));
    }

    // ---- waiting room: people give their name and wait for the host to let them in
    let waitingN = 0;
    function showWaiting(gate, list) {
      $('#gateChk').checked = gate;
      $('#noWaiting').hidden = !gate || list.length > 0;
      $('#admitAll').hidden = list.length < 2;
      $('#waiting').replaceChildren(...list.map((w) => el('li', {},
        el('span', {}, w.name),
        el('span', { class: 'guest-acts' },
          el('button', { class: 'btn primary', type: 'button', onclick: () => link.send({ t: 'admit', uid: w.uid, ok: true }) }, T('دخلو')),
          el('button', { class: 'btn danger', type: 'button', onclick: () => link.send({ t: 'admit', uid: w.uid, ok: false }) }, T('رفض'))))));
      doorList = list; paintBar();
      if (list.length > waitingN) {
        status(T('{name} كيتسنى فقاعة الانتظار.', { name: list[list.length - 1].name }));
        chime();
      }
      waitingN = list.length;
    }
    $('#gateChk').onchange = () => link.send({ t: 'gate', on: $('#gateChk').checked });
    $('#anyoneChk').onchange = () => link.send({ t: 'anyone', on: $('#anyoneChk').checked });
    $('#admitAll').onclick = () => link.send({ t: 'admit' });

    // ---- the sound people hear while the room is not live
    function showSound(url) {
      $('#soundDel').hidden = !url;
      $('#soundDefault').hidden = !!url;
      $('#soundTry').hidden = !url;
      if (url) $('#soundTry').src = url; else $('#soundTry').removeAttribute('src');
    }
    const roomQ = 'room=' + encodeURIComponent(window.REGAM_ROOM || '');
    fetch('/api/config?' + roomQ).then((r) => r.json()).then((c) => { showSound(c.sound); showPics(c.pics || []); showBgs(c.bgAll || []); }).catch(() => {});
    // ---- the site's own backgrounds: tick the ones this room shows
    const BG_NAME = { reef: 'البحر', aurora: 'الشفق القطبي', sunset: 'غروب الشمس', dunes: 'الكثبان', medina: 'المدينة', mist: 'الجبال', nebula: 'النجوم', zellige: 'الزليج', bokeh: 'أضواء ذهبية' };
    function showBgs(all) {
      $('#bgList').replaceChildren(...all.map((b) => {
        const box = el('input', { type: 'checkbox', 'aria-label': T(BG_NAME[b.name] || b.name) });
        box.checked = b.on;
        box.onchange = () => { b.on = box.checked; link.send({ t: 'bgs', list: all.filter((x) => x.on).map((x) => x.name) }); li.classList.toggle('off', !b.on); };
        const li = el('li', { class: b.on ? '' : 'off' }, el('label', {}, box, el('span', {}, T(BG_NAME[b.name] || b.name))));
        li.style.backgroundImage = `url("${b.url}")`;
        return li;
      }));
    }
    $('#soundDefault').onclick = async () => {
      const r = await fetch('/api/sound?default=1&' + roomQ, { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(() => null);
      if (r && r.ok) { showSound((await r.json()).sound); $('#soundNote').textContent = T('رجعات التلاوة.'); }
    };
    // ---- the pictures people see while the room is not live
    function showPics(list) {
      $('#picList').replaceChildren(...list.map((p) => {
        const li = el('li', {}, el('button', { type: 'button', 'aria-label': T('حذف'), title: T('حذف'), onclick: async () => {
          const r = await fetch(`/api/pics?id=${p.id}&` + roomQ, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } }).catch(() => null);
          if (r && r.ok) showPics((await r.json()).pics);
        } }, '✕'));
        li.style.backgroundImage = `url("${p.url}")`;
        return li;
      }));
    }
    $('#picFile').onchange = async () => {
      const note = $('#picNote');
      let bad = 0, last = null;
      for (const f of [...$('#picFile').files]) {
        note.textContent = T('كنصيفطو الملف…');
        const r = await fetch('/api/pics?' + roomQ, { method: 'POST', headers: { 'Content-Type': f.type, Authorization: 'Bearer ' + token }, body: f }).catch(() => null);
        if (r && r.ok) last = (await r.json()).pics; else bad++;
      }
      if (last) showPics(last);
      note.textContent = T(bad ? 'شي صور ما تسجلوش: خاصها تكون JPG ولا PNG ولا WebP، أقل من 8 ميغا، وحتى ل 12 صورة.' : 'تسجلو الصور. الناس غادي يشوفوهم ملي ما يكونش لايف.');
      $('#picFile').value = '';
    };
    $('#soundFile').onchange = async () => {
      const f = $('#soundFile').files[0];
      if (!f) return;
      const note = $('#soundNote');
      if (f.size > 60 * 1024 * 1024) { note.textContent = T('الملف كبير بزاف. الحد هو 60 ميغا.'); return; }
      note.textContent = T('كنصيفطو الملف…');
      try {
        const type = f.type || (/\.m4a$/i.test(f.name) ? 'audio/mp4' : 'audio/mpeg');
        const r = await fetch('/api/sound?room=' + encodeURIComponent(window.REGAM_ROOM || ''), { method: 'POST', headers: { 'Content-Type': type, Authorization: 'Bearer ' + token }, body: f });
        if (!r.ok) throw new Error(r.status);
        showSound((await r.json()).sound);
        note.textContent = T('تسجل الصوت. الناس غادي يسمعوه ملي ما يكونش لايف.');
      } catch { note.textContent = T('ما قدرناش نسجلو الملف. خاصو يكون MP3 أو M4A.'); }
      $('#soundFile').value = '';
    };
    $('#soundDel').onclick = async () => {
      await fetch('/api/sound?room=' + encodeURIComponent(window.REGAM_ROOM || ''), { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } }).catch(() => {});
      showSound(''); $('#soundNote').textContent = T('تحيد الصوت.');
    };

    function acceptHand(h) {
      if (!liveOn) return status(T('بدا اللايف أولا، عاد قبل الطلبات.'));
      if (guests.length >= maxGuests) return status(T('المنصة عامرة. نزل شي واحد أولا.'));
      link.send({ t: 'stage', uid: h.uid });
    }
    const handSeen = new Set();                     // requests the host has put aside for now
    function showHands(list) {
      $('#noHands').hidden = list.length > 0;
      $('#hands').replaceChildren(...list.map((h) => el('li', {},
        el('span', { class: 'hand-who' + (h.point ? ' is-point' : '') }, avatar(h.name, h.av, 30), h.name, h.point ? el('span', { class: 'badge on' }, '☝️ ' + T('نقطة نظام')) : el('span', { 'aria-hidden': 'true' }, ' ✋')),
        el('button', { class: 'btn primary', type: 'button', onclick: () => acceptHand(h) }, T('قبول')))));
      if (list.length > handList.length) chime();
      handList = list; paintBar();
      // the same requests, on the side of the screen whatever section is open: seen at once, accepted with one click
      for (const uid of handSeen) if (!list.some((h) => h.uid === uid)) handSeen.delete(uid);
      const fresh = list.filter((h) => !handSeen.has(h.uid));
      $('#handPop').hidden = !fresh.length;
      $('#handPop').replaceChildren(...fresh.slice(0, 4).map((h) => el('div', { class: 'hand-card' + (h.point ? ' is-point' : '') },
        avatar(h.name, h.av, 40),
        el('span', { class: 'hand-text' }, el('strong', { dir: 'auto' }, h.name), el('span', {}, h.point ? '☝️ ' + T('نقطة نظام') : '✋ ' + T('بغا يطلع للمنصة'))),
        el('button', { class: 'btn primary', type: 'button', onclick: () => acceptHand(h) }, T('قبول')),
        el('button', { class: 'hand-x', type: 'button', title: T('من بعد'), 'aria-label': T('من بعد'), onclick: () => { handSeen.add(h.uid); showHands(handList); } }, '✕'))),
        fresh.length > 4 ? el('p', { class: 'hand-more' }, '+' + (fresh.length - 4)) : '');
    }

    // ---------------------------------------------------------- settings --
    $('#titleForm').onsubmit = (e) => { e.preventDefault(); link.send({ t: 'title', text: $('#titleInput').value }); };
    $('#pinForm').onsubmit = (e) => { e.preventDefault(); link.send({ t: 'pin', text: $('#pinInput').value }); };
    $('#slowSel').onchange = () => link.send({ t: 'slow', sec: Number($('#slowSel').value) });

    // words not wanted in the comments, and the same live on Facebook / YouTube
    $('#wordsForm').onsubmit = (e) => { e.preventDefault(); link.send({ t: 'words', list: $('#wordsInput').value }); };
    link.on('words', (d) => { $('#wordsInput').value = d.list.join('، '); status(T('تحفظات الكلمات الممنوعة.')); });
    function showRelay(d) {
      $('#relayOn').checked = d.on;
      $('#relayFbState').textContent = d.fb ? T('(محفوظ)') : ''; $('#relayYtState').textContent = d.yt ? T('(محفوظ)') : '';
      const note = d.err ? T('هاد المفتاح ما مقبولش. نسخو كيما هو من فيسبوك ولا يوتيوب.') : d.pending ? T('تحفظ. غادي يخدم من اللايف الجاي.') : '';
      $('#relayNote').hidden = !note; $('#relayNote').textContent = note;
    }
    $('#relayForm').onsubmit = (e) => {
      e.preventDefault();
      const m = { t: 'relay', on: $('#relayOn').checked };
      if ($('#relayFb').value.trim()) m.fb = $('#relayFb').value.trim();
      if ($('#relayYt').value.trim()) m.yt = $('#relayYt').value.trim();
      link.send(m); $('#relayFb').value = ''; $('#relayYt').value = '';
    };
    $('#relayOn').onchange = () => link.send({ t: 'relay', on: $('#relayOn').checked });
    $('#relayClear').onclick = () => link.send({ t: 'relay', fb: '', yt: '', other: '', on: false });
    link.on('limit', (d) => {                    // the plan of this account limits how long one live lasts
      if (d.over) { if (liveOn) stopLive(); alert(T('اللايف وصل للمدة ديال العرض ديالك ({m} دقيقة) وتوقف. تقدر تبدا لايف جديد، ولا تبدل العرض باش يبقى اللايف مفتوح.', { m: d.minutes })); }
      else status(T('باقي {n} دقيقة: العرض ديالك كيعطي {m} دقيقة لكل لايف.', { n: d.left, m: d.minutes }));
    });
    link.on('tz', (d) => { siteClock.tz = d.tz; showInvite(); });
    link.on('relay', (d) => { showRelay(d); if (!d.err) status(T('تحفظ.')); });

    link.on('init', (d) => {
      if (!d.mod) return logout();            // token expired
      siteClock.set(d.now, d.tz);
      if (d.admin && siteClock.wall() !== d.tz) link.send({ t: 'tz', min: siteClock.wall() });      // the administrator's clock is the site's time
      $('#viewers').textContent = d.viewers;
      if (d.uplink) uplink = d.uplink;
      if (d.cls) showClass(d.cls);
      showQuestions(d.questions || []);
      showPoll(d.poll || { off: true });
      if (d.att) showAtt(d.att);
      $('#titleInput').value = d.title || '';
      $('#pinInput').value = d.pinned || '';
      $('#slowSel').value = String(d.slow);
      $('#wordsInput').value = (d.words || []).join('، '); if (d.relay) showRelay(d.relay);
      showReports(d.reports); reportSync(d.reporting);
      maxGuests = d.maxGuests || 12;
      setBadge(d.live); showHands(d.hands || []); showGuests(d.guests);
      showWaiting(!!d.gate, d.waiting || []);
      $('#anyoneChk').checked = !!d.anyone;
      recOn = !!d.rec; showRec();
      $('#aiChatRow').hidden = !(d.aiChat && d.aiChat.ready); $('#aiChatChk').checked = !!(d.aiChat && d.aiChat.on);
      roomCode = d.code || ''; sessions = d.sessions || []; showInvite();
      showHelpers(d.helpers || []);
    })
      .on('anyone', (d) => { $('#anyoneChk').checked = !!d.on; })
      .on('waiting', (d) => showWaiting(d.gate, d.list))
      .on('live', (d) => { setBadge(d.on); if (d.on && d.openingAt) openingNote(); })
      .on('opening', () => openingNote())
      .on('viewers', (d) => { $('#viewers').textContent = d.n; fitBitrate(d.n); })
      .on('hands', (d) => showHands(d.list))
      .on('guests', (d) => showGuests(d.guests))
      .on('err', (d) => {
        if (d.code === 'stagefull') status(T('المنصة عامرة. نزل شي واحد أولا.'));
        if (d.code === 'onstage') status(T('هاد الشخص راه على المنصة.'));
      })
      .on('slow', (d) => { $('#slowSel').value = String(d.sec); });
    // -------------------------------------------------------- recordings --
    const fmtSize = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.max(1, Math.round(n / 1e6)) + ' MB');
    const fmtName = (n) => { const m = n.match(/^(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)/); return m ? `${m[3]}/${m[2]}/${m[1]} · ${m[4]}:${m[5]}` : n; };
    async function loadRecs() {
      let data;
      try {
        const r = await fetch(recUrl(), { headers: { Authorization: 'Bearer ' + token } });
        if (!r.ok) return;
        data = await r.json();
      } catch { return; }
      $('#noRecs').hidden = data.list.length > 0;
      $('#recs').replaceChildren(...data.list.map((f, i) => {
        const busy = data.live && i === 0;            // still being written
        return el('li', {},
          el('span', { dir: 'ltr' }, `${fmtName(f.name)} · ${fmtSize(f.size)}`),
          f.title ? el('span', { class: 'badge on' }, T('منشور للتلاميذ: {title}', { title: f.title })) : null,
          busy ? el('span', { class: 'muted' }, T('كيتسجل دابا…')) : el('span', { class: 'rec-actions' },
            el('button', { class: 'btn', type: 'button', onclick: async () => {
              const title = f.title ? '' : (prompt(T('العنوان اللي غادي يشوفو التلاميذ:'), fmtName(f.name)) || '').trim();
              if (!f.title && !title) return;
              await fetch(recUrl(`&name=${encodeURIComponent(f.name)}`), { method: 'PUT', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
              loadRecs();
            } }, T(f.title ? 'حيدو من عند التلاميذ' : 'نشرو للتلاميذ')),
            el('button', { class: 'btn primary', type: 'button', onclick: async () => {      // the link is asked for at the click: it is good for this file only, for five minutes
              const r = await fetch(recUrl(`&name=${encodeURIComponent(f.name)}&link=1`), { headers: { Authorization: 'Bearer ' + token } });
              if (!r.ok) return loadRecs();
              const a = el('a', { href: (await r.json()).url, download: '' });
              document.body.append(a); a.click(); a.remove();
            } }, T('تحميل')),
            el('button', { class: 'btn', type: 'button', onclick: async () => {
              if (!confirm(T('تحذف هاد التسجيل نهائيا؟'))) return;
              await fetch(recUrl(`&name=${encodeURIComponent(f.name)}`), { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
              loadRecs();
            } }, T('حذف'))));
      }));
    }
    loadRecs();
    link.on('live', () => setTimeout(loadRecs, 3000));

    // ---- recording: only when the host asks for it, and only while live
    let recOn = false, airOn = false;
    function showRec() {
      const b = $('#recBtn');
      b.disabled = !airOn;
      press(b, recOn);
      b.classList.toggle('rec-on', recOn);
      b.textContent = T(recOn ? '⏹ وقف التسجيل' : '⏺ سجل اللايف');
    }
    $('#recBtn').onclick = () => link.send({ t: 'rec', on: !recOn });
    link.on('rec', (d) => {
      const was = recOn; recOn = !!d.on; showRec();
      if (d.err) status(T(d.err === 'offline' ? 'بدا اللايف أولا، عاد سجل.' : 'ما قدرناش نبداو التسجيل. عاود جرب.'));
      else if (recOn !== was) status(T(recOn ? 'التسجيل بدا. غادي تلقاه فالتسجيلات ملي توقفو.' : 'وقف التسجيل. راه فالتسجيلات.'));
      if (was && !recOn && typeof loadRecs === 'function') setTimeout(loadRecs, 1500);
    });
    function setBadge(on) {
      $('#liveBadge').textContent = T(on ? 'مباشر' : 'غير مباشر');
      $('#liveBadge').className = 'badge ' + (on ? 'on' : 'off');
      airOn = on; if (!on) recOn = false;
      $('#anthemBtn').disabled = !on;
      $('#dashState').textContent = T(on ? 'مباشر' : 'غير مباشر'); $('#dashState').className = 'badge ' + (on ? 'on' : 'off');
      showRec();
    }

    addEventListener('pagehide', () => { if (liveOn) stopLive(); });
    addEventListener('beforeunload', (e) => { if (liveOn) e.preventDefault(); });
    window.__studio = { get live() { return liveOn; }, get pc() { return pc; }, mixed, board, stage: onStage, get bells() { return bells; }, vbg, setVbg, get rate() { return rateNow; }, rateFor, mediaWired: () => !!(mediaBus && board.media && wired.has(board.media)) };   // for diagnostics
    camOn();
  }
})();
