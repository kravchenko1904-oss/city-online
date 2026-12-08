'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const W = require('../public/world');
const { MemoryStore, accrued, START_MONEY } = require('../server/store');
const { CityServer } = require('../server/game');

test('карта: спавн, машины и точки доставки не в стенах', () => {
  const all = {}; for (const p of W.plots) all[p.id] = 'office'; // худший случай — всё застроено
  const solids = W.solids(all);
  assert.ok(!W.blocked(W.SPAWN.x, W.SPAWN.y, 12, solids), 'спавн свободен');
  assert.ok(!W.blocked(W.DEPOT_POINT.x, W.DEPOT_POINT.y, 12, solids), 'склад свободен');
  for (const c of W.carSpawns) assert.ok(!W.blocked(c.x, c.y, 17, solids), `машина ${c.x},${c.y}`);
  for (const d of W.deliveryPoints()) assert.ok(!W.blocked(d.x, d.y, 12, solids), `доставка ${d.id}`);
  assert.ok(W.plots.length > 100);
  for (const p of W.plots) assert.ok(p.price >= 1500 && p.price <= 4500);
  assert.ok(W.plots.some((p) => p.price <= START_MONEY), 'первый участок по карману');
});

test('доход копится по 5 минут и упирается в потолок', () => {
  const now = 1e12;
  assert.strictEqual(accrued({ type: 'shop', collectedAt: now - 4 * 60e3 }, now), 0);
  assert.strictEqual(accrued({ type: 'shop', collectedAt: now - 11 * 60e3 }, now), 2 * W.BUILDINGS.shop.income);
  assert.strictEqual(accrued({ type: 'shop', collectedAt: now - 99 * 3600e3 }, now), 144 * W.BUILDINGS.shop.income);
  assert.strictEqual(accrued({ type: 'house', collectedAt: 0 }, now), 0);
});

async function setup() {
  const store = new MemoryStore('');
  const srv = new CityServer(store);
  clearInterval(srv.timer); clearInterval(srv.sweeper);
  await srv.init();
  const inbox = { a: [], b: [] };
  await srv.connect({ id: 'a', name: 'Аня' }, (m) => inbox.a.push(m));
  await srv.connect({ id: 'b', name: 'Боря' }, (m) => inbox.b.push(m));
  const last = (who, t) => [...inbox[who]].reverse().find((m) => m.t === t);
  return { store, srv, inbox, last };
}

test('вход: привет, видим друг друга', async () => {
  const { inbox } = await setup();
  const hello = inbox.b.find((m) => m.t === 'hello');
  assert.strictEqual(hello.me.money, START_MONEY);
  assert.deepStrictEqual(hello.players.map((p) => p.id).sort(), ['a', 'b']);
  assert.ok(inbox.a.some((m) => m.t === 'join' && m.p.id === 'b'));
});

test('телепорт не проходит — сервер возвращает на место', async () => {
  const { srv, last } = await setup();
  const c = srv.online.get('a');
  const x0 = c.x;
  await srv.handle('a', { t: 'pos', x: x0 + 1000, y: c.y, a: 0 });
  assert.strictEqual(c.x, x0);
  assert.ok(last('a', 'fix'));
});

test('участок: купить рядом, построить, собрать доход; чужой не купить', async () => {
  const { srv, store, last } = await setup();
  const pl = W.plots.filter((p) => p.price <= START_MONEY)[0];
  const c = srv.online.get('a');
  await srv.handle('a', { t: 'buy', plot: pl.id });
  assert.match(last('a', 'error').msg, /ближе|Подойди/i);
  c.x = pl.x + pl.w / 2; c.y = pl.y + pl.h / 2;
  await srv.handle('a', { t: 'buy', plot: pl.id });
  assert.strictEqual(srv.plots.get(pl.id).owner, 'a');
  assert.strictEqual((await store.getPlayer('a')).money, START_MONEY - pl.price);
  const b = srv.online.get('b'); b.x = c.x; b.y = c.y;
  await srv.handle('b', { t: 'buy', plot: pl.id });
  assert.ok(last('b', 'error'));
  // денег на магазин нет
  await srv.handle('a', { t: 'build', plot: pl.id, type: 'shop' });
  assert.ok(srv.plots.get(pl.id).type === null);
  await store.addMoney('a', 10000, 0);
  await srv.handle('a', { t: 'build', plot: pl.id, type: 'shop' });
  assert.strictEqual(srv.plots.get(pl.id).type, 'shop');
  // проматываем время
  const before = (await store.getPlayer('a')).money;
  store.data.plots[pl.id].collected_at -= 16 * 60e3;
  srv.plots.set(pl.id, Object.assign(srv.plots.get(pl.id), { collectedAt: store.data.plots[pl.id].collected_at }));
  await srv.handle('a', { t: 'collect', plot: pl.id });
  assert.strictEqual(last('a', 'paid').got, 3 * W.BUILDINGS.shop.income);
  assert.strictEqual((await store.getPlayer('a')).money, before + 3 * W.BUILDINGS.shop.income);
  await srv.handle('b', { t: 'collect', plot: pl.id });
  assert.ok(last('b', 'error'));
});

test('курьер: заказ на складе, доставка на месте', async () => {
  const { srv, store, last } = await setup();
  const c = srv.online.get('a');
  await srv.handle('a', { t: 'job' });
  assert.ok(last('a', 'error'));
  c.x = W.DEPOT_POINT.x; c.y = W.DEPOT_POINT.y;
  await srv.handle('a', { t: 'job' });
  const job = last('a', 'job').job;
  assert.ok(job && job.pay > 0);
  await srv.handle('a', { t: 'deliver' });
  assert.ok(srv.online.get('a').job, 'не на месте — заказ остаётся');
  c.x = job.x; c.y = job.y; c.job.at -= 10000;
  await srv.handle('a', { t: 'deliver' });
  assert.strictEqual(last('a', 'paid').got, job.pay);
  assert.strictEqual((await store.getPlayer('a')).money, START_MONEY + job.pay);
});

test('машина: сесть рядом, второй не сядет, выйти', async () => {
  const { srv, last } = await setup();
  const k = srv.cars[0];
  const a = srv.online.get('a'), b = srv.online.get('b');
  a.x = k.x + 30; a.y = k.y; b.x = k.x - 30; b.y = k.y;
  await srv.handle('a', { t: 'enter', car: 0 });
  assert.strictEqual(a.car, 0);
  await srv.handle('b', { t: 'enter', car: 0 });
  assert.strictEqual(b.car, null);
  await srv.handle('a', { t: 'exit' });
  assert.strictEqual(a.car, null);
  assert.strictEqual(last('a', 'car').car, null);
});

test('чат: обрезает и не даёт спамить; после выхода место запоминается', async () => {
  const { srv, inbox } = await setup();
  await srv.handle('a', { t: 'chat', text: 'привет'.repeat(40) });
  await srv.handle('a', { t: 'chat', text: 'ещё' });
  const msgs = inbox.b.filter((m) => m.t === 'chat');
  assert.strictEqual(msgs.length, 1);
  assert.ok(msgs[0].text.length <= 80);
  const a = srv.online.get('a'); a.x = 500; a.y = 600;
  const send = [...a.conns][0];
  srv.disconnect('a', send);
  assert.ok(inbox.b.some((m) => m.t === 'leave' && m.id === 'a'));
  const box = [];
  await srv.connect({ id: 'a', name: 'Аня' }, (m) => box.push(m));
  assert.strictEqual(box[0].you.x, 500);
});
