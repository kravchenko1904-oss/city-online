'use strict';
/* Хранилище «Новограда»: игроки (деньги, опыт) и участки (владелец, постройка, время сбора дохода).
   С DATABASE_URL — PostgreSQL, без него — память + JSON-файл (для проверки). */
const fs = require('fs');
const path = require('path');
const W = require('../public/world');

const START_MONEY = Number(process.env.START_MONEY || 5000);

function pubPlayer(p) {
  if (!p) return null;
  const xp = Number(p.xp || 0);
  return { id: p.id, name: p.name, money: Number(p.money), xp, level: W.levelFor(xp), color: p.color || '#3b8beb' };
}
function pubPlot(p) {
  return p ? { id: p.id, owner: p.owner || null, ownerName: p.owner_name || '', type: p.type || null, collectedAt: Number(p.collected_at || 0) } : null;
}
/** Сколько накопилось дохода к моменту now. */
function accrued(plot, now = Date.now()) {
  const b = plot && plot.type && W.BUILDINGS[plot.type];
  if (!b || !b.income) return 0;
  const ms = Math.min(W.INCOME_CAP_MS, Math.max(0, now - Number(plot.collectedAt || plot.collected_at || now)));
  return Math.floor(ms / W.INCOME_EVERY_MS) * b.income;
}

const COLORS = ['#e2574c', '#3b8beb', '#9b59d0', '#e69a28', '#2bab7d', '#d64f94', '#4fb3c9'];
function colorFor(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; }

class MemoryStore {
  constructor(file) {
    this.file = file;
    this.persistent = false;
    this.data = { players: {}, plots: {} };
    if (file) { try { this.data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* новый */ } }
  }
  async init() {}
  _save() {
    if (!this.file) return;
    clearTimeout(this._t);
    this._t = setTimeout(() => fs.writeFile(this.file + '.tmp', JSON.stringify(this.data), (e) => { if (!e) fs.rename(this.file + '.tmp', this.file, () => {}); }), 200);
  }
  async ensurePlayer(id, name) {
    let p = this.data.players[id];
    if (!p) { p = this.data.players[id] = { id, name, money: START_MONEY, xp: 0, color: colorFor(id) }; }
    else p.name = name;
    this._save();
    return pubPlayer(p);
  }
  async getPlayer(id) { return pubPlayer(this.data.players[id]); }
  async addMoney(id, delta, xp = 0) {
    const p = this.data.players[id];
    if (!p || p.money + delta < 0) return null;
    p.money += delta; p.xp = (p.xp || 0) + xp;
    this._save();
    return pubPlayer(p);
  }
  async plots() { return Object.values(this.data.plots).map(pubPlot); }
  async buyPlot(id, name, plotId, price) {
    const p = this.data.players[id];
    if (this.data.plots[plotId] && this.data.plots[plotId].owner) return { error: 'Участок уже куплен' };
    if (!p || p.money < price) return { error: 'Не хватает денег' };
    p.money -= price;
    this.data.plots[plotId] = { id: plotId, owner: id, owner_name: name, type: null, collected_at: 0 };
    this._save();
    return { plot: pubPlot(this.data.plots[plotId]), player: pubPlayer(p) };
  }
  async build(id, plotId, type, price, xp, now = Date.now()) {
    const p = this.data.players[id], pl = this.data.plots[plotId];
    if (!pl || pl.owner !== id) return { error: 'Это не твой участок' };
    if (pl.type) return { error: 'Здесь уже построено' };
    if (!p || p.money < price) return { error: 'Не хватает денег' };
    p.money -= price; p.xp = (p.xp || 0) + xp;
    pl.type = type; pl.collected_at = now;
    this._save();
    return { plot: pubPlot(pl), player: pubPlayer(p) };
  }
  async collect(id, plotId, now = Date.now()) {
    const p = this.data.players[id], pl = this.data.plots[plotId];
    if (!pl || pl.owner !== id) return { error: 'Это не твой участок' };
    const got = accrued(pl, now);
    if (!got) return { error: 'Доход ещё не накопился' };
    const b = W.BUILDINGS[pl.type];
    // время сбора двигаем на целое число периодов, чтобы не терять остаток
    const periods = got / b.income;
    pl.collected_at = Math.max(Number(pl.collected_at) + periods * W.INCOME_EVERY_MS, now - W.INCOME_CAP_MS);
    p.money += got;
    this._save();
    return { got, plot: pubPlot(pl), player: pubPlayer(p) };
  }
  async leaderboard(limit = 20) {
    return Object.values(this.data.players).sort((a, b) => b.money - a.money).slice(0, limit).map(pubPlayer);
  }
}

class PgStore {
  constructor(url) {
    const { Pool } = require('pg');
    this.pool = new Pool({ connectionString: url, max: 5, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
    this.persistent = true;
  }
  q(t, p) { return this.pool.query(t, p); }
  async init() {
    await this.q(`CREATE TABLE IF NOT EXISTS city_players (id TEXT PRIMARY KEY, name TEXT NOT NULL, money BIGINT NOT NULL DEFAULT 0,
      xp INT NOT NULL DEFAULT 0, color TEXT NOT NULL DEFAULT '#3b8beb', created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    await this.q(`CREATE TABLE IF NOT EXISTS city_plots (id TEXT PRIMARY KEY, owner TEXT, owner_name TEXT, type TEXT,
      collected_at BIGINT NOT NULL DEFAULT 0)`);
  }
  async _tx(fn) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query(r && r.error ? 'ROLLBACK' : 'COMMIT');
      return r;
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  async ensurePlayer(id, name) {
    const r = await this.q(`INSERT INTO city_players (id, name, money, color) VALUES ($1,$2,$3,$4)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING *`, [id, name, START_MONEY, colorFor(id)]);
    return pubPlayer(r.rows[0]);
  }
  async getPlayer(id) { return pubPlayer((await this.q('SELECT * FROM city_players WHERE id=$1', [id])).rows[0]); }
  async addMoney(id, delta, xp = 0) {
    const r = await this.q('UPDATE city_players SET money = money + $2, xp = xp + $3 WHERE id=$1 AND money + $2 >= 0 RETURNING *', [id, delta, xp]);
    return pubPlayer(r.rows[0]);
  }
  async plots() { return (await this.q('SELECT * FROM city_plots')).rows.map(pubPlot); }
  async buyPlot(id, name, plotId, price) {
    return this._tx(async (c) => {
      const ex = await c.query('SELECT owner FROM city_plots WHERE id=$1 FOR UPDATE', [plotId]);
      if (ex.rows[0] && ex.rows[0].owner) return { error: 'Участок уже куплен' };
      const p = await c.query('UPDATE city_players SET money = money - $2 WHERE id=$1 AND money >= $2 RETURNING *', [id, price]);
      if (!p.rows[0]) return { error: 'Не хватает денег' };
      const pl = await c.query(`INSERT INTO city_plots (id, owner, owner_name) VALUES ($1,$2,$3)
        ON CONFLICT (id) DO UPDATE SET owner=$2, owner_name=$3, type=NULL, collected_at=0 RETURNING *`, [plotId, id, name]);
      return { plot: pubPlot(pl.rows[0]), player: pubPlayer(p.rows[0]) };
    });
  }
  async build(id, plotId, type, price, xp, now = Date.now()) {
    return this._tx(async (c) => {
      const pl = await c.query('SELECT * FROM city_plots WHERE id=$1 FOR UPDATE', [plotId]);
      if (!pl.rows[0] || pl.rows[0].owner !== id) return { error: 'Это не твой участок' };
      if (pl.rows[0].type) return { error: 'Здесь уже построено' };
      const p = await c.query('UPDATE city_players SET money = money - $2, xp = xp + $3 WHERE id=$1 AND money >= $2 RETURNING *', [id, price, xp]);
      if (!p.rows[0]) return { error: 'Не хватает денег' };
      const u = await c.query('UPDATE city_plots SET type=$2, collected_at=$3 WHERE id=$1 RETURNING *', [plotId, type, now]);
      return { plot: pubPlot(u.rows[0]), player: pubPlayer(p.rows[0]) };
    });
  }
  async collect(id, plotId, now = Date.now()) {
    return this._tx(async (c) => {
      const r = await c.query('SELECT * FROM city_plots WHERE id=$1 FOR UPDATE', [plotId]);
      const pl = r.rows[0];
      if (!pl || pl.owner !== id) return { error: 'Это не твой участок' };
      const got = accrued(pl, now);
      if (!got) return { error: 'Доход ещё не накопился' };
      const periods = got / W.BUILDINGS[pl.type].income;
      const next = Math.max(Number(pl.collected_at) + periods * W.INCOME_EVERY_MS, now - W.INCOME_CAP_MS);
      const u = await c.query('UPDATE city_plots SET collected_at=$2 WHERE id=$1 RETURNING *', [plotId, next]);
      const p = await c.query('UPDATE city_players SET money = money + $2 WHERE id=$1 RETURNING *', [id, got]);
      return { got, plot: pubPlot(u.rows[0]), player: pubPlayer(p.rows[0]) };
    });
  }
  async leaderboard(limit = 20) {
    return (await this.q('SELECT * FROM city_players ORDER BY money DESC LIMIT $1', [limit])).rows.map(pubPlayer);
  }
}

function createStore() {
  if (process.env.DATABASE_URL) return new PgStore(process.env.DATABASE_URL);
  const file = process.env.DATA_FILE || (process.env.NODE_ENV === 'test' ? '' : path.join(__dirname, '..', 'data.json'));
  return new MemoryStore(file);
}

module.exports = { createStore, MemoryStore, PgStore, accrued, START_MONEY };
