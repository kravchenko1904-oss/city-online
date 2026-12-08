'use strict';
/* Игровой сервер «Новограда»: кто где стоит, машины, работа курьера, участки, чат.
   Движение считает клиент, сервер проверяет скорость и рассылает всем снимок мира 10 раз в секунду. */
const W = require('../public/world');
const { accrued } = require('./store');

const TICK_MS = 100;
const NEAR = 90; // насколько близко надо подойти, чтобы что-то сделать
const CAR_RESET_MS = 5 * 60 * 1000;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

class CityServer {
  constructor(store) {
    this.store = store;
    this.online = new Map();
    this.lastSeen = new Map(); // id -> {x,y,a,job,at} — где игрок был, когда вышел
    this.cars = W.carSpawns.map((c, i) => ({ id: i, x: c.x, y: c.y, a: c.a, color: c.color, driver: null, home: c, usedAt: 0 }));
    this.plots = new Map(); // id -> plot
    this.chat = [];
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.();
    this.sweeper = setInterval(() => this.resetCars(), 60000);
    this.sweeper.unref?.();
  }

  async init() {
    for (const p of await this.store.plots()) this.plots.set(p.id, p);
  }

  built() { const b = {}; for (const p of this.plots.values()) if (p.type) b[p.id] = p.type; return b; }

  publicPlayer(c) { return { id: c.id, name: c.name, color: c.color, level: c.level }; }

  async connect(user, send) {
    const prof = await this.store.ensurePlayer(user.id, user.name);
    let c = this.online.get(user.id);
    if (!c) {
      const was = this.lastSeen.get(user.id);
      const keep = was && Date.now() - was.at < 30 * 60e3;
      c = { id: user.id, name: prof.name, color: prof.color, level: prof.level, x: keep ? was.x : W.SPAWN.x + (Math.random() - 0.5) * 80, y: keep ? was.y : W.SPAWN.y,
        a: keep ? was.a : -Math.PI / 2, car: null, conns: new Set(), job: keep ? was.job : null, lastPos: Date.now(), lastChat: 0 };
      this.online.set(user.id, c);
      this.broadcast({ t: 'join', p: this.publicPlayer(c) }, user.id);
    }
    c.conns.add(send);
    send({
      t: 'hello', me: prof, you: { x: c.x, y: c.y, a: c.a, car: c.car }, job: c.job,
      players: [...this.online.values()].map((p) => this.publicPlayer(p)),
      cars: this.cars.map((k) => ({ id: k.id, color: k.color })),
      plots: [...this.plots.values()], chat: this.chat.slice(-20), now: Date.now(),
    });
    return () => this.disconnect(user.id, send);
  }

  disconnect(id, send) {
    const c = this.online.get(id);
    if (!c) return;
    c.conns.delete(send);
    if (c.conns.size) return;
    if (c.car !== null) { const car = this.cars[c.car]; if (car) { car.driver = null; car.usedAt = Date.now(); } }
    this.online.delete(id);
    this.lastSeen.set(id, { x: c.x, y: c.y, a: c.a, job: c.job, at: Date.now() });
    if (this.lastSeen.size > 5000) this.lastSeen.delete(this.lastSeen.keys().next().value);
    this.broadcast({ t: 'leave', id });
  }

  sendTo(id, msg) { const c = this.online.get(id); if (c) for (const s of c.conns) s(msg); }
  broadcast(msg, except) { for (const c of this.online.values()) if (c.id !== except) for (const s of c.conns) s(msg); }

  tick() {
    if (!this.online.size) return;
    const players = [], cars = [];
    for (const c of this.online.values()) players.push([c.id, Math.round(c.x), Math.round(c.y), Math.round(c.a * 100) / 100, c.car === null ? -1 : c.car]);
    for (const k of this.cars) cars.push([Math.round(k.x), Math.round(k.y), Math.round(k.a * 100) / 100]);
    this.broadcast({ t: 's', p: players, c: cars });
  }

  resetCars() {
    const now = Date.now();
    for (const k of this.cars) {
      if (k.driver || !k.usedAt || now - k.usedAt < CAR_RESET_MS) continue;
      const nearby = [...this.online.values()].some((c) => dist(c, k) < 400);
      if (nearby) continue;
      k.x = k.home.x; k.y = k.home.y; k.a = k.home.a; k.usedAt = 0;
    }
  }

  async handle(id, m) {
    const c = this.online.get(id);
    if (!c || !m || typeof m.t !== 'string') return;
    try {
      switch (m.t) {
        case 'pos': return this.onPos(c, m);
        case 'enter': return this.onEnter(c, m);
        case 'exit': return this.onExit(c);
        case 'job': return this.onJob(c);
        case 'deliver': return this.onDeliver(c);
        case 'cancelJob': c.job = null; return this.sendTo(id, { t: 'job', job: null });
        case 'buy': return await this.onBuy(c, m);
        case 'build': return await this.onBuild(c, m);
        case 'collect': return await this.onCollect(c, m);
        case 'chat': return this.onChat(c, m);
        case 'top': return this.sendTo(id, { t: 'top', list: await this.store.leaderboard(20) });
        default: return undefined;
      }
    } catch (e) {
      console.error('city', e);
      this.sendTo(id, { t: 'error', msg: 'Ошибка сервера, попробуй ещё раз' });
    }
  }

  err(c, msg) { this.sendTo(c.id, { t: 'error', msg }); }

  onPos(c, m) {
    const x = num(m.x), y = num(m.y), a = num(m.a);
    if (x === null || y === null || a === null) return;
    const now = Date.now();
    const dt = Math.min(1, (now - c.lastPos) / 1000);
    c.lastPos = now;
    const max = (c.car !== null ? W.CAR : W.WALK) * (dt + 0.25) * 1.4;
    if (x < 0 || y < 0 || x > W.SIZE || y > W.SIZE || Math.hypot(x - c.x, y - c.y) > max) {
      this.sendTo(c.id, { t: 'fix', x: c.x, y: c.y });
      return;
    }
    c.x = x; c.y = y; c.a = a;
    if (c.car !== null) { const k = this.cars[c.car]; k.x = x; k.y = y; k.a = a; k.usedAt = now; }
  }

  onEnter(c, m) {
    if (c.car !== null) return;
    const k = this.cars[Number(m.car)];
    if (!k) return;
    if (k.driver) return this.err(c, 'В машине уже кто-то есть');
    if (dist(c, k) > NEAR) return this.err(c, 'Подойди ближе к машине');
    k.driver = c.id; c.car = k.id; c.x = k.x; c.y = k.y; c.a = k.a;
    this.sendTo(c.id, { t: 'car', car: k.id, x: k.x, y: k.y, a: k.a });
  }

  onExit(c) {
    if (c.car === null) return;
    const k = this.cars[c.car];
    k.driver = null; k.usedAt = Date.now();
    c.car = null;
    // выходим слева от машины, если там свободно
    const solids = W.solids(this.built());
    const side = [k.a - Math.PI / 2, k.a + Math.PI / 2, k.a + Math.PI, k.a];
    for (const ang of side) {
      const x = k.x + Math.cos(ang) * 34, y = k.y + Math.sin(ang) * 34;
      if (!W.blocked(x, y, 12, solids)) { c.x = x; c.y = y; break; }
    }
    this.sendTo(c.id, { t: 'car', car: null, x: c.x, y: c.y, a: c.a });
  }

  onJob(c) {
    if (c.job) return this.err(c, 'Сначала доставь текущий заказ');
    if (dist(c, W.DEPOT_POINT) > NEAR * 1.3) return this.err(c, 'Заказы выдают на складе доставки');
    const pts = W.deliveryPoints().filter((p) => dist(p, W.DEPOT_POINT) > 700);
    const p = pts[Math.floor(Math.random() * pts.length)];
    const pay = Math.round((60 + dist(p, W.DEPOT_POINT) / 12) / 10) * 10;
    c.job = { x: p.x, y: p.y, pay, at: Date.now() };
    this.sendTo(c.id, { t: 'job', job: c.job });
  }

  async onDeliver(c) {
    if (!c.job) return;
    if (dist(c, c.job) > NEAR) return this.err(c, 'Ещё не на месте — следуй за стрелкой');
    if (Date.now() - c.job.at < 4000) return this.err(c, 'Слишком быстро');
    const { pay } = c.job;
    c.job = null;
    const p = await this.store.addMoney(c.id, pay, 15);
    this.afterProfile(c, p);
    this.sendTo(c.id, { t: 'job', job: null });
    this.sendTo(c.id, { t: 'paid', got: pay, why: 'Заказ доставлен' });
  }

  afterProfile(c, p) {
    if (!p) return;
    const up = p.level > c.level;
    c.level = p.level;
    this.sendTo(c.id, { t: 'me', me: p });
    if (up) { this.sendTo(c.id, { t: 'levelup', level: p.level }); this.broadcast({ t: 'join', p: this.publicPlayer(c) }, c.id); }
  }

  nearPlot(c, plotId) {
    const pl = W.plotById[plotId];
    if (!pl) return null;
    const cx = Math.max(pl.x, Math.min(c.x, pl.x + pl.w)), cy = Math.max(pl.y, Math.min(c.y, pl.y + pl.h));
    return Math.hypot(c.x - cx, c.y - cy) <= 40 ? pl : null;
  }

  async onBuy(c, m) {
    const pl = this.nearPlot(c, String(m.plot));
    if (!pl) return this.err(c, 'Подойди к участку');
    const cur = this.plots.get(pl.id);
    if (cur && cur.owner) return this.err(c, 'Участок уже куплен');
    const r = await this.store.buyPlot(c.id, c.name, pl.id, pl.price);
    if (r.error) return this.err(c, r.error);
    this.plots.set(pl.id, r.plot);
    this.afterProfile(c, r.player);
    this.broadcast({ t: 'plot', plot: r.plot });
    this.sendTo(c.id, { t: 'ok', msg: 'Участок твой! Теперь построй что-нибудь' });
  }

  async onBuild(c, m) {
    const b = W.BUILDINGS[m.type];
    if (!b) return;
    const pl = this.nearPlot(c, String(m.plot));
    if (!pl) return this.err(c, 'Подойди к участку');
    // нельзя строить, если на участке стоит игрок или машина — их зажмёт в стенах
    const r = await this.store.build(c.id, pl.id, m.type, b.price, b.xp);
    if (r.error) return this.err(c, r.error);
    this.plots.set(pl.id, r.plot);
    this.afterProfile(c, r.player);
    this.broadcast({ t: 'plot', plot: r.plot });
    this.sendTo(c.id, { t: 'ok', msg: `${b.name} построен!` + (b.income ? ` Доход: ${b.income} каждые 5 минут` : '') });
  }

  async onCollect(c, m) {
    const pl = this.plots.get(String(m.plot));
    if (!pl || pl.owner !== c.id) return this.err(c, 'Это не твой участок');
    if (!accrued(pl)) return this.err(c, 'Доход ещё не накопился');
    const r = await this.store.collect(c.id, pl.id);
    if (r.error) return this.err(c, r.error);
    this.plots.set(pl.id, r.plot);
    this.afterProfile(c, r.player);
    this.sendTo(c.id, { t: 'plot', plot: r.plot });
    this.sendTo(c.id, { t: 'paid', got: r.got, why: 'Доход собран' });
  }

  onChat(c, m) {
    const text = String(m.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
    if (!text) return;
    const now = Date.now();
    if (now - c.lastChat < 1500) return;
    c.lastChat = now;
    const msg = { t: 'chat', id: c.id, name: c.name, text, at: now };
    this.chat.push(msg); if (this.chat.length > 50) this.chat.shift();
    this.broadcast(msg);
  }
}

module.exports = { CityServer, TICK_MS };
