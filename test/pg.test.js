'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { PgStore, START_MONEY } = require('../server/store');
const URL = process.env.TEST_DATABASE_URL;

test('PostgreSQL: игрок, участок, постройка, сбор', { skip: !URL && 'нет TEST_DATABASE_URL' }, async () => {
  const s = new PgStore(URL);
  await s.init();
  await s.q('DELETE FROM city_plots'); await s.q('DELETE FROM city_players');
  const p = await s.ensurePlayer('x1', 'Ира');
  assert.strictEqual(p.money, START_MONEY);
  const r = await s.buyPlot('x1', 'Ира', '0-0-0', 2000);
  assert.ok(!r.error, JSON.stringify(r));
  assert.ok((await s.buyPlot('x1', 'Ира', '0-0-0', 2000)).error, 'дважды не купить');
  assert.ok((await s.build('x1', '0-0-0', 'shop', 999999, 10)).error, 'нет денег');
  const b = await s.build('x1', '0-0-0', 'house', 1000, 40);
  assert.ok(!b.error, JSON.stringify(b));
  assert.strictEqual((await s.getPlayer('x1')).money, START_MONEY - 3000);
  assert.strictEqual((await s.plots()).length, 1);
  const top = await s.leaderboard(5);
  assert.strictEqual(top[0].id, 'x1');
  await s.pool.end();
});
