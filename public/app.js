'use strict';
(function () {
  const W = window.CityWorld;
  const T = W.T;
  const tg = window.Telegram && window.Telegram.WebApp;
  const inTelegram = !!(tg && tg.initData);
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => Math.round(n || 0).toLocaleString('ru-RU');
  const ls = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* */ } } };

  if (tg) {
    tg.ready(); tg.expand();
    try { tg.setHeaderColor('#141f2c'); tg.setBackgroundColor('#1b2a22'); } catch { /* */ }
    try { tg.disableVerticalSwipes && tg.disableVerticalSwipes(); } catch { /* */ }
  }
  const haptic = (t) => { try { if (!tg || !tg.HapticFeedback) return; if (t === 'ok') tg.HapticFeedback.notificationOccurred('success'); else if (t === 'err') tg.HapticFeedback.notificationOccurred('error'); else tg.HapticFeedback.impactOccurred(t || 'light'); } catch { /* */ } };

  /* ---------------- Состояние ---------------- */
  let ws = null, me = null, myId = '', retry = 0;
  const you = { x: W.SPAWN.x, y: W.SPAWN.y, a: -Math.PI / 2, car: null, speed: 0, ready: false };
  const players = new Map(); // id -> {id,name,color,level, x,y,a,car, tx,ty,ta}
  const cars = W.carSpawns.map((c, i) => ({ id: i, x: c.x, y: c.y, a: c.a, color: c.color, tx: c.x, ty: c.y, ta: c.a, driver: null }));
  const plots = new Map();
  const bubbles = new Map(); // id -> {text, until}
  let job = null, built = {}, solids = W.solids({});

  function rebuildSolids() { built = {}; for (const p of plots.values()) if (p.type) built[p.id] = p.type; solids = W.solids(built); drawMiniBase(); }

  /* ---------------- Сеть ---------------- */
  function guestId() {
    let id = ls.get('ng-guest');
    if (!id) { id = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => b.toString(16).padStart(2, '0')).join(''); ls.set('ng-guest', id); }
    return id;
  }
  function connect() {
    ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
    ws.onopen = () => {
      retry = 0;
      const a = { t: 'auth', initData: inTelegram ? tg.initData : '' };
      if (!inTelegram) { a.guestId = guestId(); a.name = ls.get('ng-name') || 'Гость'; }
      ws.send(JSON.stringify(a));
    };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } onMsg(m); };
    ws.onclose = (e) => {
      if (e.code === 4003) { $('load-msg').textContent = 'Открой игру через Telegram-бота'; $('loading').hidden = false; return; }
      toast('Связь пропала, переподключаюсь…');
      setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
    };
  }
  const send = (o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

  function onMsg(m) {
    switch (m.t) {
      case 'hello': {
        me = m.me; myId = me.id;
        you.x = m.you.x; you.y = m.you.y; you.a = m.you.a; you.car = m.you.car; you.ready = true;
        players.clear();
        for (const p of m.players) if (p.id !== myId) players.set(p.id, Object.assign({ x: 0, y: 0, a: 0, car: -1, tx: 0, ty: 0, ta: 0, fresh: true }, p));
        plots.clear(); for (const p of m.plots) plots.set(p.id, p);
        job = m.job; clockSkew = Date.now() - m.now;
        rebuildSolids(); setMe(me); renderJob();
        for (const c of m.chat || []) addChatLine(c);
        $('loading').hidden = true; $('hud').hidden = false;
        if (!ls.get('ng-help')) { ls.set('ng-help', '1'); setTimeout(openHelp, 500); }
        break;
      }
      case 's': onSnap(m); break;
      case 'join': if (m.p.id !== myId) { const old = players.get(m.p.id); players.set(m.p.id, Object.assign(old || { x: 0, y: 0, a: 0, car: -1, tx: 0, ty: 0, ta: 0, fresh: true }, m.p)); } break;
      case 'leave': players.delete(m.id); break;
      case 'me': setMe(m.me); break;
      case 'fix': you.x = m.x; you.y = m.y; you.speed = 0; break;
      case 'car':
        you.car = m.car; you.x = m.x; you.y = m.y; you.a = m.a; you.speed = 0;
        haptic('medium'); sound(m.car === null ? 'door' : 'engine'); updateActs(true);
        break;
      case 'job': job = m.job; renderJob(); if (job) { toast('Заказ принят! Следуй за жёлтой стрелкой'); haptic('ok'); } updateActs(true); break;
      case 'paid': flyMoney(m.got); toast(m.why || 'Деньги получены'); haptic('ok'); sound('cash'); if (!$('sheet').hidden && sheetKind === 'mine') openMine(); break;
      case 'plot': plots.set(m.plot.id, m.plot); rebuildSolids(); if (!$('sheet').hidden && sheetKind === 'plot' && sheetPlot === m.plot.id) openPlot(m.plot.id); updateActs(true); break;
      case 'chat': addChatLine(m); bubbles.set(m.id, { text: m.text, until: Date.now() + 5000 }); break;
      case 'levelup': toast(`⭐ Новый уровень: ${m.level}!`); haptic('ok'); sound('cash'); break;
      case 'top': renderTop(m.list || []); break;
      case 'ok': toast(m.msg); haptic('ok'); break;
      case 'error': toast(m.msg); haptic('err'); break;
      default: break;
    }
  }
  let clockSkew = 0;

  function onSnap(m) {
    const seen = new Set();
    for (const c of cars) c.driver = null;
    for (const [id, x, y, a, car] of m.p) {
      if (car >= 0 && cars[car]) cars[car].driver = id;
      if (id === myId) continue;
      seen.add(id);
      let p = players.get(id);
      if (!p) { p = { id, name: '…', color: '#888', level: 1, x, y, a, car, fresh: false }; players.set(id, p); }
      if (p.fresh || Math.hypot(p.x - x, p.y - y) > 600) { p.x = x; p.y = y; p.a = a; p.fresh = false; }
      p.tx = x; p.ty = y; p.ta = a; p.car = car;
    }
    m.c.forEach(([x, y, a], i) => {
      const c = cars[i]; if (!c) return;
      if (i === you.car) return; // свою машину двигаем сами
      if (Math.hypot(c.x - x, c.y - y) > 600) { c.x = x; c.y = y; c.a = a; }
      c.tx = x; c.ty = y; c.ta = a;
    });
  }

  /* ---------------- Профиль, работа ---------------- */
  function setMe(p) {
    const before = me ? me.money : null;
    me = p;
    $('money').textContent = fmt(p.money);
    $('lvl').textContent = String(p.level);
    const from = 50 * (p.level - 1) ** 2, to = 50 * p.level ** 2;
    $('xpbar').style.width = Math.min(100, (p.xp - from) / (to - from) * 100) + '%';
    void before;
  }
  function renderJob() {
    $('job-bar').hidden = !job;
    if (job) $('job-pay').textContent = fmt(job.pay) + ' ₽';
  }
  $('b-cancel').onclick = () => send({ t: 'cancelJob' });

  /* ---------------- Звук ---------------- */
  let actx = null;
  function sound(kind) {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const t = actx.currentTime;
      const tone = (f, d, at = 0, v = 0.08, type = 'sine') => { const o = actx.createOscillator(), g = actx.createGain(); o.type = type; o.frequency.value = f; g.gain.setValueAtTime(v, t + at); g.gain.exponentialRampToValueAtTime(0.0001, t + at + d); o.connect(g).connect(actx.destination); o.start(t + at); o.stop(t + at + d); };
      if (kind === 'cash') { tone(1318, 0.08, 0, 0.07, 'square'); tone(1760, 0.2, 0.07, 0.06, 'square'); }
      else if (kind === 'engine') { tone(70, 0.4, 0, 0.12, 'sawtooth'); tone(110, 0.3, 0.1, 0.08, 'sawtooth'); }
      else if (kind === 'door') tone(220, 0.08, 0, 0.1, 'triangle');
    } catch { /* */ }
  }

  /* ---------------- Управление ---------------- */
  const input = { x: 0, y: 0 };
  const keys = new Set();
  addEventListener('keydown', (e) => { if (document.activeElement === $('chat-in')) return; keys.add(e.key.toLowerCase()); if (e.key === 'e' || e.key === 'Enter') { const b = $('acts').querySelector('.act'); if (b) b.click(); } });
  addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
  const stick = $('stick'), knob = $('knob');
  let stickId = null, sc = { x: 0, y: 0 }, touchIn = { x: 0, y: 0 };
  const R_STICK = 54;
  stick.addEventListener('pointerdown', (e) => {
    stickId = e.pointerId; stick.setPointerCapture(e.pointerId);
    const r = stick.getBoundingClientRect(); sc = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    moveStick(e);
  });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === stickId) moveStick(e); });
  const endStick = (e) => { if (e.pointerId !== stickId) return; stickId = null; touchIn = { x: 0, y: 0 }; knob.style.transform = ''; };
  stick.addEventListener('pointerup', endStick); stick.addEventListener('pointercancel', endStick);
  function moveStick(e) {
    let dx = e.clientX - sc.x, dy = e.clientY - sc.y;
    const d = Math.hypot(dx, dy);
    if (d > R_STICK) { dx *= R_STICK / d; dy *= R_STICK / d; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    const m = Math.min(1, d / R_STICK);
    touchIn = m < 0.15 ? { x: 0, y: 0 } : { x: dx / R_STICK, y: dy / R_STICK };
  }
  function readInput() {
    let x = touchIn.x, y = touchIn.y;
    if (keys.has('w') || keys.has('arrowup') || keys.has('ц')) y -= 1;
    if (keys.has('s') || keys.has('arrowdown') || keys.has('ы')) y += 1;
    if (keys.has('a') || keys.has('arrowleft') || keys.has('ф')) x -= 1;
    if (keys.has('d') || keys.has('arrowright') || keys.has('в')) x += 1;
    const m = Math.hypot(x, y);
    if (m > 1) { x /= m; y /= m; }
    input.x = x; input.y = y;
  }

  const angDiff = (a, b) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d; };
  function tryMove(nx, ny, rad) {
    const stuck = W.blocked(you.x, you.y, rad, solids);
    if (stuck || !W.blocked(nx, ny, rad, solids)) { you.x = nx; you.y = ny; return true; }
    if (!W.blocked(nx, you.y, rad, solids)) { you.x = nx; return false; }
    if (!W.blocked(you.x, ny, rad, solids)) { you.y = ny; return false; }
    return false;
  }
  function step(dt) {
    readInput();
    const m = Math.hypot(input.x, input.y);
    if (you.car === null) {
      if (m > 0) {
        you.a = Math.atan2(input.y, input.x);
        tryMove(you.x + input.x * W.WALK * dt, you.y + input.y * W.WALK * dt, 12);
        walkPhase += dt * 10;
      }
    } else {
      // Аркадная машина: руль поворачивает к направлению джойстика, газ — сила наклона.
      const target = Math.atan2(input.y, input.x);
      const diff = m > 0 ? angDiff(you.a, target) : 0;
      // Задний ход — только если упёрся (иначе разворот, как ждёт игрок с джойстика)
      const reverse = m > 0 && Math.abs(diff) > 2.3 && (performance.now() - lastHit < 900 || you.speed < -5);
      const want = m === 0 ? 0 : reverse ? -0.35 * W.CAR * m : W.CAR * m * (1 - Math.min(0.6, Math.abs(diff) / 3));
      const acc = (Math.sign(want - you.speed) === Math.sign(you.speed) || you.speed === 0) ? 520 : 1100;
      you.speed += Math.max(-acc * dt, Math.min(acc * dt, want - you.speed));
      if (m > 0 && Math.abs(you.speed) > 15) {
        const turn = Math.min(Math.abs(reverse ? angDiff(you.a, target + Math.PI) : diff), 3.4 * dt) * Math.sign(reverse ? angDiff(you.a, target + Math.PI) : diff);
        you.a += turn;
      }
      const nx = you.x + Math.cos(you.a) * you.speed * dt, ny = you.y + Math.sin(you.a) * you.speed * dt;
      if (!tryMove(nx, ny, 17)) { if (Math.abs(you.speed) > 200) haptic('medium'); you.speed *= -0.25; lastHit = performance.now(); }
      const c = cars[you.car]; if (c) { c.x = you.x; c.y = you.y; c.a = you.a; c.tx = you.x; c.ty = you.y; c.ta = you.a; }
    }
    // Чужие — плавно к последней позиции
    const k = Math.min(1, dt * 12);
    for (const p of players.values()) { p.x += (p.tx - p.x) * k; p.y += (p.ty - p.y) * k; p.a += angDiff(p.a, p.ta) * k; }
    for (const c of cars) { if (c.id === you.car) continue; c.x += (c.tx - c.x) * k; c.y += (c.ty - c.y) * k; c.a += angDiff(c.a, c.ta) * k; }
  }
  let lastHit = 0, walkPhase = 0, lastSent = 0, sentKey = '';
  function sendPos(now) {
    if (now - lastSent < 100) return;
    const key = Math.round(you.x) + ':' + Math.round(you.y) + ':' + you.a.toFixed(2);
    if (key === sentKey && now - lastSent < 1000) return;
    sentKey = key; lastSent = now;
    send({ t: 'pos', x: Math.round(you.x * 10) / 10, y: Math.round(you.y * 10) / 10, a: Math.round(you.a * 100) / 100 });
  }

  /* ---------------- Действия рядом ---------------- */
  let actsKey = '';
  function nearestCar() {
    let best = null, bd = 80;
    for (const c of cars) { if (c.driver && c.driver !== myId) continue; const d = Math.hypot(c.x - you.x, c.y - you.y); if (d < bd) { bd = d; best = c; } }
    return best;
  }
  function updateActs(force) {
    if (!you.ready) return;
    const list = [];
    const plot = you.car === null ? W.plotAt(you.x, you.y) : null;
    if (job && Math.hypot(job.x - you.x, job.y - you.y) < 90) list.push(['deliver', '✅ Доставить', 'gold']);
    if (you.car !== null) list.push(['exit', '🚪 Выйти', 'red']);
    else {
      const c = nearestCar(); if (c) list.push(['enter:' + c.id, '🚗 Сесть', 'blue']);
      if (!job && Math.hypot(W.DEPOT_POINT.x - you.x, W.DEPOT_POINT.y - you.y) < 110) list.push(['job', '📦 Взять заказ', 'gold']);
      if (plot) list.push(['plot:' + plot.id, plotLabel(plot), '']);
    }
    const key = list.map((x) => x[0] + x[1]).join('|');
    if (key === actsKey && !force) return;
    actsKey = key;
    const box = $('acts'); box.replaceChildren();
    for (const [act, label, cls] of list) {
      const b = document.createElement('button');
      b.className = 'act ' + cls; b.textContent = label;
      b.onclick = () => doAct(act);
      box.append(b);
    }
  }
  function plotLabel(pl) {
    const s = plots.get(pl.id);
    if (!s || !s.owner) return `🏷 Участок · ${fmt(pl.price)} ₽`;
    if (s.owner === myId) return s.type ? `🏠 ${W.BUILDINGS[s.type].name}` : '🔨 Построить';
    return `👤 ${s.ownerName}`;
  }
  function doAct(act) {
    haptic('light');
    if (act === 'exit') send({ t: 'exit' });
    else if (act.startsWith('enter:')) send({ t: 'enter', car: Number(act.slice(6)) });
    else if (act === 'job') send({ t: 'job' });
    else if (act === 'deliver') send({ t: 'deliver' });
    else if (act.startsWith('plot:')) openPlot(act.slice(5));
  }

  /* ---------------- Листы ---------------- */
  let sheetKind = '', sheetPlot = '';
  function openSheet(kind, build) { sheetKind = kind; const b = $('sheet-body'); b.replaceChildren(); build(b); $('sheet').hidden = false; }
  $('sheet-x').onclick = () => { $('sheet').hidden = true; };
  $('sheet').onclick = (e) => { if (e.target === $('sheet')) $('sheet').hidden = true; };
  function h(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  const ICON = { house: '🏡', shop: '🏪', cafe: '☕', office: '🏢' };

  function openPlot(id) {
    sheetPlot = id;
    const pl = W.plotById[id], s = plots.get(id);
    openSheet('plot', (b) => {
      if (!s || !s.owner) {
        b.append(h('h2', '', 'Участок продаётся'), h('p', 'sub', 'Купи участок и построй на нём дом или бизнес. Бизнес приносит доход каждые 5 минут.'), h('div', 'price', fmt(pl.price) + ' ₽'));
        const btn = h('button', 'btn big', 'Купить участок'); btn.disabled = me.money < pl.price;
        if (btn.disabled) btn.textContent = `Не хватает ${fmt(pl.price - me.money)} ₽`;
        btn.onclick = () => { send({ t: 'buy', plot: id }); btn.disabled = true; };
        b.append(btn);
      } else if (s.owner !== myId) {
        b.append(h('h2', '', s.type ? W.BUILDINGS[s.type].name : 'Пустой участок'), h('p', 'sub', `Владелец: ${s.ownerName}`));
      } else if (!s.type) {
        b.append(h('h2', '', 'Твой участок'), h('p', 'sub', 'Выбери, что построить. Постройку увидят все жители города.'));
        for (const [type, bd] of Object.entries(W.BUILDINGS)) {
          const r = h('div', 'row');
          const ic = h('div', 'ic', ICON[type]); ic.style.background = bd.color;
          const t = h('div', 'txt'); t.append(h('b', '', bd.name), h('small', '', bd.income ? `Доход ${bd.income} ₽ / 5 мин · +${bd.xp} опыта` : `Своё жильё · +${bd.xp} опыта`));
          const btn = h('button', 'btn', fmt(bd.price) + ' ₽'); btn.disabled = me.money < bd.price;
          btn.onclick = () => { send({ t: 'build', plot: id, type }); $('sheet').hidden = true; };
          r.append(ic, t, btn); b.append(r);
        }
      } else {
        const bd = W.BUILDINGS[s.type];
        b.append(h('h2', '', `${ICON[s.type]} ${bd.name}`), h('p', 'sub', bd.income ? `Приносит ${bd.income} ₽ каждые 5 минут (копится до 12 часов)` : 'Твой дом в Новограде'));
        if (bd.income) {
          const got = accrued(s);
          b.append(h('div', 'price', `Накопилось: ${fmt(got)} ₽`));
          const btn = h('button', 'btn big gold', 'Собрать доход'); btn.disabled = !got;
          btn.onclick = () => { send({ t: 'collect', plot: id }); btn.disabled = true; };
          b.append(btn);
        }
      }
    });
  }
  function accrued(s) {
    const bd = s && s.type && W.BUILDINGS[s.type];
    if (!bd || !bd.income) return 0;
    const ms = Math.min(W.INCOME_CAP_MS, Math.max(0, Date.now() - clockSkew - s.collectedAt));
    return Math.floor(ms / W.INCOME_EVERY_MS) * bd.income;
  }
  function openMine() {
    openSheet('mine', (b) => {
      b.append(h('h2', '', 'Мои участки'));
      const mine = [...plots.values()].filter((p) => p.owner === myId);
      if (!mine.length) { b.append(h('p', 'empty', 'У тебя пока нет участков. Найди табличку «Продаётся» на карте и подойди к ней.')); return; }
      let total = 0;
      for (const s of mine) {
        const bd = s.type && W.BUILDINGS[s.type];
        const got = accrued(s); total += got;
        const r = h('div', 'row');
        const ic = h('div', 'ic', s.type ? ICON[s.type] : '🔨'); ic.style.background = bd ? bd.color : '#7a6a4f';
        const t = h('div', 'txt'); t.append(h('b', '', bd ? bd.name : 'Пустой участок'), h('small', '', bd ? (bd.income ? `${bd.income} ₽ / 5 мин` : 'Жильё') : 'Подойди и построй что-нибудь'));
        r.append(ic, t);
        if (bd && bd.income) {
          const btn = h('button', 'btn gold', got ? '+' + fmt(got) : 'копится'); btn.disabled = !got;
          btn.onclick = () => { send({ t: 'collect', plot: s.id }); btn.disabled = true; };
          r.append(btn);
        } else {
          const btn = h('button', 'btn', 'Показать'); btn.onclick = () => { $('sheet').hidden = true; pingAt = { x: W.plotById[s.id].x + 72, y: W.plotById[s.id].y + 72, until: Date.now() + 6000 }; };
          r.append(btn);
        }
        b.append(r);
      }
      if (total) b.prepend(h('p', 'sub', `Всего накопилось: ${fmt(total)} ₽`));
    });
  }
  function openHelp() {
    openSheet('help', (b) => {
      b.append(h('h2', '', 'Добро пожаловать в Новоград!'));
      const ul = h('ul', 'help');
      for (const t of [
        '🕹 Двигайся джойстиком слева (на компьютере — WASD).',
        '🚗 Подойди к машине и нажми «Сесть», чтобы кататься.',
        '📦 Работа: на складе доставки (левый верхний квартал на карте) бери заказы и вози посылки — за это платят.',
        '🏷 Найди табличку «Продаётся», купи участок и построй дом, магазин, кафе или офис.',
        '💰 Бизнесы приносят доход каждые 5 минут — собирай его через 🏠.',
        '💬 Общайся с другими жителями в чате.',
      ]) ul.append(h('li', '', t));
      const btn = h('button', 'btn big', 'Поехали!'); btn.onclick = () => { $('sheet').hidden = true; };
      b.append(ul, btn);
    });
  }
  function renderTop(list) {
    openSheet('top', (b) => {
      b.append(h('h2', '', 'Богачи Новограда'));
      const ol = h('ol', 'top-l');
      list.forEach((p, i) => { const li = h('li'); li.append(h('span', 'n', ['🥇', '🥈', '🥉'][i] || String(i + 1)), h('span', 'nm', p.name + (p.id === myId ? ' (ты)' : '')), h('span', 'm', fmt(p.money) + ' ₽')); ol.append(li); });
      b.append(ol);
    });
  }
  $('b-mine').onclick = () => { haptic('light'); openMine(); };
  $('b-top').onclick = () => { haptic('light'); send({ t: 'top' }); };
  $('b-help').onclick = () => { haptic('light'); openHelp(); };
  $('b-chat').onclick = () => { haptic('light'); $('chatbar').hidden = false; $('chat-in').focus(); };
  $('chatbar').onsubmit = (e) => { e.preventDefault(); const v = $('chat-in').value.trim(); if (v) send({ t: 'chat', text: v }); $('chat-in').value = ''; $('chatbar').hidden = true; $('chat-in').blur(); };
  $('chat-in').onblur = () => setTimeout(() => { $('chatbar').hidden = true; }, 150);
  function addChatLine(m) {
    const d = h('div'); d.append(h('b', '', m.name + ': '), document.createTextNode(m.text));
    const log = $('chatlog'); log.append(d); while (log.children.length > 4) log.firstChild.remove();
  }
  function toast(t) { const el = $('toast'); el.hidden = true; void el.offsetWidth; el.textContent = t; el.hidden = false; clearTimeout(toast.tm); toast.tm = setTimeout(() => { el.hidden = true; }, 2400); }
  function flyMoney(n) { const el = $('money-fly'); el.hidden = true; void el.offsetWidth; el.textContent = '+' + fmt(n) + ' ₽'; el.hidden = false; clearTimeout(flyMoney.tm); flyMoney.tm = setTimeout(() => { el.hidden = true; }, 1700); }
  let pingAt = null;

  /* ---------------- Рисование ---------------- */
  const cv = $('cv'), ctx = cv.getContext('2d');
  let vw = 0, vh = 0, dpr = 1, scale = 1;
  function resize() {
    dpr = Math.min(2, window.devicePixelRatio || 1);
    vw = cv.clientWidth; vh = cv.clientHeight;
    cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
    scale = Math.max(0.55, Math.min(1.3, Math.min(vw, vh) / (8.2 * T)));
  }
  addEventListener('resize', resize); resize();

  const COL = { grass: '#5f9e4f', grass2: '#56924a', road: '#3d4148', side: '#bdb6a8', line: '#f1d36b', white: '#e9e9e9', dirt: '#9c8058' };
  function rr(x, y, w, hh, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + hh, r); ctx.arcTo(x + w, y + hh, x, y + hh, r); ctx.arcTo(x, y + hh, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }

  function drawGround(x0, y0, x1, y1) {
    ctx.fillStyle = COL.road; ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    // разметка
    ctx.strokeStyle = COL.line; ctx.lineWidth = 3; ctx.setLineDash([22, 22]);
    for (let i = 0; i <= W.BLOCKS; i++) {
      const c = (i * W.CELL + 1) * T;
      if (c >= x0 - T && c <= x1 + T) { ctx.beginPath(); ctx.moveTo(c, Math.max(0, y0)); ctx.lineTo(c, Math.min(W.SIZE, y1)); ctx.stroke(); }
      if (c >= y0 - T && c <= y1 + T) { ctx.beginPath(); ctx.moveTo(Math.max(0, x0), c); ctx.lineTo(Math.min(W.SIZE, x1), c); ctx.stroke(); }
    }
    ctx.setLineDash([]);
    for (let by = 0; by < W.BLOCKS; by++) for (let bx = 0; bx < W.BLOCKS; bx++) {
      const r = W.blockRect(bx, by);
      if (r.x > x1 || r.y > y1 || r.x + r.w < x0 || r.y + r.h < y0) continue;
      // зебры у перекрёстков
      ctx.fillStyle = '#ffffffcc';
      for (let k = 0; k < 5; k++) { ctx.fillRect(r.x + 10 + k * 14, r.y - 2 * T + 6, 8, 2 * T - 12); }
      // тротуар
      ctx.fillStyle = COL.side; rr(r.x - 6, r.y - 6, r.w + 12, r.h + 12, 14); ctx.fill();
      ctx.fillStyle = '#a69f91'; ctx.fillRect(r.x - 6, r.y + r.h + 2, r.w + 12, 4);
      const sp = W.SPECIAL[bx + ',' + by];
      if (!sp) { drawPlots(bx, by); continue; }
      if (sp.kind === 'park') {
        ctx.fillStyle = COL.grass; rr(r.x + 4, r.y + 4, r.w - 8, r.h - 8, 10); ctx.fill();
        ctx.fillStyle = '#d8cfb5'; ctx.fillRect(r.x + 4, r.y + r.h / 2 - 14, r.w - 8, 28); ctx.fillRect(r.x + r.w / 2 - 14, r.y + 4, 28, r.h - 8);
        ctx.fillStyle = '#4aa3d8'; ctx.beginPath(); ctx.arc(r.x + r.w / 2, r.y + r.h / 2, 30, 0, 7); ctx.fill();
        ctx.fillStyle = '#9fdcff'; ctx.beginPath(); ctx.arc(r.x + r.w / 2 - 6, r.y + r.h / 2 - 6, 10, 0, 7); ctx.fill();
      } else if (sp.kind === 'hall') {
        ctx.fillStyle = '#d9d2c3'; rr(r.x + 4, r.y + 4, r.w - 8, r.h - 8, 10); ctx.fill();
        ctx.strokeStyle = '#c6bdab'; ctx.lineWidth = 2;
        for (let k = 1; k < 6; k++) { ctx.beginPath(); ctx.moveTo(r.x + k * T, r.y + 4); ctx.lineTo(r.x + k * T, r.y + r.h - 4); ctx.stroke(); ctx.beginPath(); ctx.moveTo(r.x + 4, r.y + k * T); ctx.lineTo(r.x + r.w - 4, r.y + k * T); ctx.stroke(); }
        for (const [fx, fy] of [[0.9, 4.2], [5.1, 4.2], [0.9, 5.3], [5.1, 5.3]]) { ctx.fillStyle = '#6d8f4a'; rr(r.x + fx * T - 22, r.y + fy * T - 14, 44, 28, 8); ctx.fill(); ctx.fillStyle = '#ff7aa8'; for (let k = 0; k < 5; k++) { ctx.beginPath(); ctx.arc(r.x + fx * T - 14 + k * 7, r.y + fy * T + (k % 2 ? 4 : -4), 3.5, 0, 7); ctx.fill(); } }
      } else if (sp.kind === 'depot') {
        ctx.fillStyle = '#a7a9ad'; rr(r.x + 4, r.y + 4, r.w - 8, r.h - 8, 10); ctx.fill();
        ctx.fillStyle = '#f2c14e'; for (let k = 0; k < 8; k++) ctx.fillRect(r.x + 20 + k * 34, r.y + 3.4 * T, 18, 6);
      } else if (sp.kind === 'garage') {
        ctx.fillStyle = '#4a4f57'; rr(r.x + 4, r.y + 4, r.w - 8, r.h - 8, 10); ctx.fill();
        ctx.strokeStyle = '#ffffffaa'; ctx.lineWidth = 3;
        for (let k = 0; k < 4; k++) { const x = r.x + (k * 2.1 - 0.15) * T; ctx.beginPath(); ctx.moveTo(x, r.y + 0.4 * T); ctx.lineTo(x, r.y + 2.4 * T); ctx.moveTo(x, r.y + 3.6 * T); ctx.lineTo(x, r.y + 5.6 * T); ctx.stroke(); }
      }
    }
  }
  function drawPlots(bx, by) {
    for (let k = 0; k < 4; k++) {
      const pl = W.plotById[`${bx}-${by}-${k}`]; if (!pl) continue;
      const s = plots.get(pl.id);
      ctx.fillStyle = (k + bx + by) % 2 ? COL.grass : COL.grass2;
      ctx.fillRect(pl.x + 3, pl.y + 3, pl.w - 6, pl.h - 6);
      if (s && s.owner && !s.type) {
        ctx.fillStyle = COL.dirt; rr(pl.x + 10, pl.y + 10, pl.w - 20, pl.h - 20, 8); ctx.fill();
        ctx.strokeStyle = '#7a6040'; ctx.lineWidth = 2; ctx.setLineDash([6, 6]); ctx.strokeRect(pl.x + 14, pl.y + 14, pl.w - 28, pl.h - 28); ctx.setLineDash([]);
      }
      if (!s || !s.owner) {
        // табличка «продаётся»
        const sx = pl.x + pl.w / 2, sy = pl.y + pl.h - 30;
        ctx.fillStyle = '#6b4a2a'; ctx.fillRect(sx - 2, sy, 4, 16);
        ctx.fillStyle = '#fff'; rr(sx - 34, sy - 22, 68, 26, 5); ctx.fill();
        ctx.strokeStyle = '#e0453b'; ctx.lineWidth = 2; rr(sx - 34, sy - 22, 68, 26, 5); ctx.stroke();
        ctx.fillStyle = '#e0453b'; ctx.font = '800 9px Manrope, sans-serif'; ctx.textAlign = 'center'; ctx.fillText('ПРОДАЁТСЯ', sx, sy - 12);
        ctx.fillStyle = '#1b1b1b'; ctx.font = '800 9px Manrope, sans-serif'; ctx.fillText(fmt(pl.price) + ' ₽', sx, sy - 2);
      }
      if (myId && s && s.owner === myId) { ctx.strokeStyle = '#f6cf62'; ctx.lineWidth = 3; ctx.setLineDash([10, 6]); ctx.strokeRect(pl.x + 4, pl.y + 4, pl.w - 8, pl.h - 8); ctx.setLineDash([]); }
    }
  }
  // здания — отдельным слоем, чтобы перекрывать людей и машины «сверху»
  function drawBuilding(x, y, w, hh, color, roof, label, tall, kind) {
    const d = tall ? 26 : 16; // «высота» для объёма
    ctx.fillStyle = '#00000040'; rr(x + 10, y + 12, w, hh, 6); ctx.fill();
    ctx.fillStyle = shade(color, -0.25); rr(x, y + d, w, hh - d + 6, 6); ctx.fill(); // фасад
    // окна на фасаде
    ctx.fillStyle = '#ffe9a0cc';
    for (let wx = x + 10; wx < x + w - 14; wx += 20) ctx.fillRect(wx, y + hh - 6, 10, 8);
    ctx.fillStyle = roof; rr(x, y, w, hh - 6, 6); ctx.fill(); // крыша
    ctx.fillStyle = shade(roof, 0.12); rr(x + 6, y + 6, w - 12, hh - 18, 4); ctx.fill();
    if (kind === 'house') { // двускатная крыша с коньком и трубой
      ctx.fillStyle = shade(roof, -0.12); ctx.beginPath(); ctx.moveTo(x, y + hh - 6); ctx.lineTo(x + w / 2, y + (hh - 6) / 2); ctx.lineTo(x + w, y + hh - 6); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = shade(roof, -0.3); ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(x + 8, y + (hh - 6) / 2); ctx.lineTo(x + w - 8, y + (hh - 6) / 2); ctx.stroke();
      ctx.fillStyle = '#6b4a3a'; ctx.fillRect(x + w * 0.72, y + 12, 14, 18);
    } else if (kind === 'shop' || kind === 'cafe') { // полосатый навес над входом
      const ax = x + 10, aw = w - 20, ay = y + hh - 18;
      for (let i = 0; i < 8; i++) { ctx.fillStyle = i % 2 ? '#ffffff' : (kind === 'shop' ? '#e2574c' : '#2bab7d'); ctx.fillRect(ax + i * aw / 8, ay, aw / 8 + 0.5, 14); }
      if (kind === 'cafe') for (const ux of [x + w + 6]) { ctx.fillStyle = '#e2574c'; ctx.beginPath(); ctx.arc(ux, y + hh + 6, 13, 0, 7); ctx.fill(); ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(ux, y + hh + 6, 4, 0, 7); ctx.fill(); }
      ctx.fillStyle = shade(roof, -0.2); ctx.fillRect(x + 18, y + 16, 22, 16); ctx.fillRect(x + w - 44, y + 16, 22, 16); // кондиционеры
    }
    if (tall) { ctx.fillStyle = shade(roof, -0.15); for (let gx = x + 14; gx < x + w - 14; gx += 22) for (let gy = y + 14; gy < y + hh - 24; gy += 22) ctx.fillRect(gx, gy, 12, 12); }
    if (label) {
      ctx.font = '800 12px Manrope, sans-serif'; ctx.textAlign = 'center';
      const tw = ctx.measureText(label).width + 14;
      ctx.fillStyle = '#000000b0'; rr(x + w / 2 - tw / 2, y + hh / 2 - 18, tw, 20, 6); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.fillText(label, x + w / 2, y + hh / 2 - 4);
    }
  }
  function shade(hex, k) {
    const n = parseInt(hex.slice(1), 16);
    let r = n >> 16, g = (n >> 8) & 255, b = n & 255;
    const f = (c) => Math.max(0, Math.min(255, Math.round(k < 0 ? c * (1 + k) : c + (255 - c) * k)));
    return `rgb(${f(r)},${f(g)},${f(b)})`;
  }
  function drawBuildings(x0, y0, x1, y1) {
    for (const s of W.statics) {
      if (s.x > x1 || s.y > y1 || s.x + s.w < x0 || s.y + s.h < y0) continue;
      if (s.kind === 'hall') drawBuilding(s.x, s.y, s.w, s.h, '#e8e2d4', '#b9b0a0', '🏛 Мэрия', true);
      else drawBuilding(s.x, s.y, s.w, s.h, '#c9a46a', '#8a6a3a', '📦 Склад доставки', false);
    }
    for (const id in built) {
      const pl = W.plotById[id], bd = W.BUILDINGS[built[id]];
      if (pl.x > x1 || pl.y > y1 || pl.x + pl.w < x0 || pl.y + pl.h < y0) continue;
      const s = plots.get(id);
      drawBuilding(pl.x + 14, pl.y + 14, pl.w - 28, pl.h - 34, bd.color, bd.roof, `${ICON[built[id]]} ${s && s.ownerName ? s.ownerName : bd.name}`, bd.h > 1, built[id]);
    }
  }
  function drawTree(t) {
    ctx.fillStyle = '#00000038'; ctx.beginPath(); ctx.ellipse(t.x + 6, t.y + 8, t.r, t.r * 0.8, 0, 0, 7); ctx.fill();
    ctx.fillStyle = '#2f6b33'; ctx.beginPath(); ctx.arc(t.x, t.y, t.r, 0, 7); ctx.fill();
    ctx.fillStyle = '#3f8a3f'; ctx.beginPath(); ctx.arc(t.x - t.r * 0.25, t.y - t.r * 0.25, t.r * 0.65, 0, 7); ctx.fill();
    ctx.fillStyle = '#5fae55'; ctx.beginPath(); ctx.arc(t.x - t.r * 0.4, t.y - t.r * 0.4, t.r * 0.28, 0, 7); ctx.fill();
  }
  function drawCar(c) {
    ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(c.a);
    ctx.fillStyle = '#00000045'; rr(-22 + 5, -12 + 6, 46, 26, 8); ctx.fill();
    ctx.fillStyle = c.color; rr(-23, -12, 46, 24, 7); ctx.fill();
    ctx.fillStyle = shade(c.color, -0.2); rr(-23, 6, 46, 6, 3); ctx.fill();
    ctx.fillStyle = '#1d2733'; rr(2, -9, 11, 18, 3); ctx.fill(); // лобовое
    ctx.fillStyle = '#26323f'; rr(-16, -9, 8, 18, 3); ctx.fill(); // заднее
    ctx.fillStyle = shade(c.color, 0.15); rr(-8, -9, 10, 18, 2); ctx.fill(); // крыша
    ctx.fillStyle = '#fff6c0'; ctx.fillRect(20, -10, 3, 5); ctx.fillRect(20, 5, 3, 5);
    ctx.fillStyle = '#e0453b'; ctx.fillRect(-23, -10, 2, 5); ctx.fillRect(-23, 5, 2, 5);
    ctx.restore();
  }
  function drawPerson(x, y, a, color, phase, moving) {
    ctx.fillStyle = '#00000040'; ctx.beginPath(); ctx.ellipse(x + 3, y + 5, 12, 9, 0, 0, 7); ctx.fill();
    ctx.save(); ctx.translate(x, y); ctx.rotate(a);
    const sw = moving ? Math.sin(phase) * 5 : 0;
    ctx.fillStyle = '#2b2f36'; ctx.beginPath(); ctx.ellipse(sw, -6, 5, 3.5, 0, 0, 7); ctx.fill(); ctx.beginPath(); ctx.ellipse(-sw, 6, 5, 3.5, 0, 0, 7); ctx.fill();
    ctx.fillStyle = color; rr(-7, -11, 14, 22, 7); ctx.fill();
    ctx.fillStyle = '#f2c9a0'; ctx.beginPath(); ctx.arc(1, 0, 6.5, 0, 7); ctx.fill();
    ctx.fillStyle = '#4a3226'; ctx.beginPath(); ctx.arc(-1, 0, 6.5, Math.PI * 0.55, Math.PI * 1.45); ctx.fill();
    ctx.restore();
  }
  function label(x, y, text, lv, mine) {
    ctx.font = '800 11px Manrope, sans-serif'; ctx.textAlign = 'center';
    const t = (lv ? lv + ' · ' : '') + text;
    const w = ctx.measureText(t).width + 12;
    ctx.fillStyle = mine ? '#f6cf62e0' : '#000000a0'; rr(x - w / 2, y - 34, w, 17, 6); ctx.fill();
    ctx.fillStyle = mine ? '#3a2600' : '#fff'; ctx.fillText(t, x, y - 22);
  }
  function bubble(x, y, text) {
    ctx.font = '700 12px Manrope, sans-serif'; ctx.textAlign = 'center';
    const w = Math.min(200, ctx.measureText(text).width + 16);
    ctx.fillStyle = '#fff'; rr(x - w / 2, y - 64, w, 24, 10); ctx.fill();
    ctx.beginPath(); ctx.moveTo(x - 6, y - 41); ctx.lineTo(x, y - 34); ctx.lineTo(x + 6, y - 41); ctx.fill();
    ctx.fillStyle = '#1b1b1b'; ctx.fillText(text.length > 30 ? text.slice(0, 29) + '…' : text, x, y - 48);
  }
  function marker(x, y, t, color, icon) {
    const p = (Math.sin(t / 250) + 1) / 2;
    ctx.strokeStyle = color; ctx.lineWidth = 4; ctx.globalAlpha = 0.9 - p * 0.6;
    ctx.beginPath(); ctx.arc(x, y, 26 + p * 18, 0, 7); ctx.stroke(); ctx.globalAlpha = 1;
    ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, 18, 0, 7); ctx.fill();
    ctx.font = '18px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(icon, x, y + 1); ctx.textBaseline = 'alphabetic';
  }
  function arrowTo(tx, ty, color) {
    const a = Math.atan2(ty - you.y, tx - you.x), d = Math.hypot(tx - you.x, ty - you.y);
    if (d < 120) return;
    ctx.save(); ctx.translate(you.x + Math.cos(a) * 62, you.y + Math.sin(a) * 62); ctx.rotate(a);
    ctx.fillStyle = color; ctx.strokeStyle = '#3a2600'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(16, 0); ctx.lineTo(-8, -12); ctx.lineTo(-3, 0); ctx.lineTo(-8, 12); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.restore();
  }

  function render(t) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#1b2a22'; ctx.fillRect(0, 0, vw, vh);
    const camX = Math.max(vw / 2 / scale, Math.min(W.SIZE - vw / 2 / scale, you.x));
    const camY = Math.max(vh / 2 / scale, Math.min(W.SIZE - vh / 2 / scale, you.y));
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * (vw / 2 - camX * scale), dpr * (vh / 2 - camY * scale));
    const x0 = camX - vw / 2 / scale - 60, y0 = camY - vh / 2 / scale - 60, x1 = camX + vw / 2 / scale + 60, y1 = camY + vh / 2 / scale + 60;
    drawGround(x0, y0, x1, y1);
    // маркеры
    if (!job) marker(W.DEPOT_POINT.x, W.DEPOT_POINT.y, t, '#f6b93b', '📦');
    if (job) marker(job.x, job.y, t, '#f6cf62', '🎯');
    if (pingAt && pingAt.until > Date.now()) marker(pingAt.x, pingAt.y, t, '#6ff0ad', '🏠');
    // машины
    for (const c of cars) if (c.x > x0 && c.x < x1 && c.y > y0 && c.y < y1) drawCar(c);
    // люди
    for (const p of players.values()) {
      if (p.car >= 0 || p.x < x0 || p.x > x1 || p.y < y0 || p.y > y1) continue;
      const moving = Math.hypot(p.tx - p.x, p.ty - p.y) > 1;
      drawPerson(p.x, p.y, p.a, p.color, t / 90, moving);
    }
    if (you.car === null) drawPerson(you.x, you.y, you.a, me ? me.color : '#3b8beb', walkPhase, Math.hypot(input.x, input.y) > 0);
    drawBuildings(x0, y0, x1, y1);
    for (const tr of W.trees) if (tr.x > x0 && tr.x < x1 && tr.y > y0 && tr.y < y1) drawTree(tr);
    // подписи и облачка — поверх всего
    const now = Date.now();
    for (const p of players.values()) {
      const pos = p.car >= 0 && cars[p.car] ? cars[p.car] : p;
      if (pos.x < x0 || pos.x > x1 || pos.y < y0 || pos.y > y1) continue;
      label(pos.x, pos.y, p.name, p.level);
      const b = bubbles.get(p.id); if (b && b.until > now) bubble(pos.x, pos.y, b.text);
    }
    if (me) {
      label(you.x, you.y, me.name, me.level, true);
      const b = bubbles.get(myId); if (b && b.until > now) bubble(you.x, you.y, b.text);
    }
    if (job) arrowTo(job.x, job.y, '#f6cf62');
    drawMini();
  }

  /* ---------------- Миникарта ---------------- */
  const mini = $('mini'), mctx = mini.getContext('2d');
  const miniBase = document.createElement('canvas'); miniBase.width = 220; miniBase.height = 220;
  function drawMiniBase() {
    const c = miniBase.getContext('2d'), k = 220 / W.SIZE;
    c.fillStyle = '#3d4148'; c.fillRect(0, 0, 220, 220);
    for (let by = 0; by < W.BLOCKS; by++) for (let bx = 0; bx < W.BLOCKS; bx++) {
      const r = W.blockRect(bx, by), sp = W.SPECIAL[bx + ',' + by];
      c.fillStyle = !sp ? '#5f9e4f' : sp.kind === 'park' ? '#3f8a3f' : sp.kind === 'hall' ? '#e8e2d4' : sp.kind === 'depot' ? '#f6b93b' : '#6a7078';
      c.fillRect(r.x * k, r.y * k, r.w * k, r.h * k);
    }
    for (const id in built) { const pl = W.plotById[id], s = plots.get(id); c.fillStyle = s && s.owner === myId ? '#f6cf62' : W.BUILDINGS[built[id]].roof; c.fillRect((pl.x + 14) * k, (pl.y + 14) * k, (pl.w - 28) * k, (pl.h - 28) * k); }
    for (const s of plots.values()) if (s.owner === myId && !s.type) { const pl = W.plotById[s.id]; c.strokeStyle = '#f6cf62'; c.lineWidth = 2; c.strokeRect(pl.x * k + 2, pl.y * k + 2, pl.w * k - 4, pl.h * k - 4); }
  }
  function drawMini() {
    const k = 220 / W.SIZE;
    mctx.drawImage(miniBase, 0, 0);
    for (const p of players.values()) { const pos = p.car >= 0 && cars[p.car] ? cars[p.car] : p; mctx.fillStyle = '#fff'; mctx.beginPath(); mctx.arc(pos.x * k, pos.y * k, 3.5, 0, 7); mctx.fill(); }
    if (job) { mctx.fillStyle = '#ff4d4d'; mctx.beginPath(); mctx.arc(job.x * k, job.y * k, 6, 0, 7); mctx.fill(); }
    mctx.save(); mctx.translate(you.x * k, you.y * k); mctx.rotate(you.a);
    mctx.fillStyle = '#4fc3ff'; mctx.strokeStyle = '#fff'; mctx.lineWidth = 2;
    mctx.beginPath(); mctx.moveTo(9, 0); mctx.lineTo(-6, -6); mctx.lineTo(-3, 0); mctx.lineTo(-6, 6); mctx.closePath(); mctx.fill(); mctx.stroke();
    mctx.restore();
  }

  /* ---------------- Цикл ---------------- */
  let last = performance.now(), actsT = 0;
  function frame(t) {
    const dt = Math.min(0.05, (t - last) / 1000); last = t;
    if (you.ready) {
      step(dt); sendPos(t);
      if (t - actsT > 200) { actsT = t; updateActs(false); if (job) $('job-dist').textContent = Math.round(Math.hypot(job.x - you.x, job.y - you.y) / T * 4) + ' м'; }
    }
    render(t);
    requestAnimationFrame(frame);
  }
  drawMiniBase();
  requestAnimationFrame(frame);
  if (/[?&]debug/.test(location.search)) window.__ng = { you, cars, plots, W, send: (o) => send(o) };

  fetch('config.json').then((r) => r.json()).catch(() => ({})).then((c) => {
    if (!inTelegram && !(c && c.guests)) { $('load-msg').textContent = 'Открой игру через Telegram-бота'; return; }
    connect();
  });
})();
