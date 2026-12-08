/* Карта города — общий код для сервера и браузера.
   Город — сетка кварталов: дороги шириной 2 клетки через каждые 8 клеток, между ними кварталы 6×6.
   Квартал делится на 4 участка 3×3, которые игроки покупают и застраивают. */
(function (root) {
  'use strict';
  const T = 48;            // размер клетки в единицах мира
  const CELL = 8;          // шаг сетки дорог (2 дороги + 6 квартал)
  const BLOCKS = 7;        // кварталов по каждой стороне
  const N = CELL * BLOCKS + 2; // клеток по стороне (последняя дорога по краю)
  const SIZE = N * T;

  // Особые кварталы
  const SPECIAL = {
    '3,3': { kind: 'hall', name: 'Мэрия' },
    '1,1': { kind: 'depot', name: 'Склад доставки' },
    '5,1': { kind: 'park', name: 'Парк' },
    '1,5': { kind: 'park', name: 'Сквер' },
    '5,5': { kind: 'garage', name: 'Автостоянка' },
  };

  const BUILDINGS = {
    house: { name: 'Дом', price: 2500, income: 0, xp: 40, color: '#d9825b', roof: '#a8553a', h: 1 },
    shop: { name: 'Магазин', price: 7000, income: 60, xp: 60, color: '#5aa0d9', roof: '#3a6ea8', h: 1 },
    cafe: { name: 'Кафе', price: 12000, income: 110, xp: 90, color: '#e0b84a', roof: '#b38a1f', h: 1 },
    office: { name: 'Офис', price: 25000, income: 250, xp: 160, color: '#8f9bb0', roof: '#5d6880', h: 2 },
  };
  const INCOME_EVERY_MS = 5 * 60 * 1000; // доход начисляется за каждые 5 минут
  const INCOME_CAP_MS = 12 * 3600 * 1000; // копится не больше 12 часов

  const isRoad = (i) => (i % CELL) < 2;
  function blockOf(tx, ty) {
    if (isRoad(tx) || isRoad(ty)) return null;
    const bx = Math.floor(tx / CELL), by = Math.floor(ty / CELL);
    if (bx >= BLOCKS || by >= BLOCKS) return null;
    return { bx, by };
  }
  /** Прямоугольник квартала в единицах мира (без дорог). */
  function blockRect(bx, by) { return { x: (bx * CELL + 2) * T, y: (by * CELL + 2) * T, w: 6 * T, h: 6 * T }; }

  // Участки
  const plots = [];
  for (let by = 0; by < BLOCKS; by++) {
    for (let bx = 0; bx < BLOCKS; bx++) {
      if (SPECIAL[bx + ',' + by]) continue;
      const r = blockRect(bx, by);
      for (let k = 0; k < 4; k++) {
        const px = r.x + (k % 2) * 3 * T, py = r.y + Math.floor(k / 2) * 3 * T;
        const cx = px + 1.5 * T, cy = py + 1.5 * T;
        const d = Math.hypot(cx - SIZE / 2, cy - SIZE / 2) / (SIZE / 2); // 0 в центре, ~1.4 в углу
        const price = Math.round((4500 - d * 3000) / 100) * 100;
        plots.push({ id: `${bx}-${by}-${k}`, x: px, y: py, w: 3 * T, h: 3 * T, price: Math.max(1500, price) });
      }
    }
  }
  const plotById = Object.fromEntries(plots.map((p) => [p.id, p]));
  function plotAt(x, y) {
    for (const p of plots) if (x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h) return p;
    return null;
  }

  // Детерминированный генератор, чтобы деревья и машины совпадали у всех
  function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

  // Препятствия особых кварталов и деревья
  const statics = []; // {x,y,w,h,kind}
  const trees = [];   // {x,y,r}
  const R = rng(42);
  for (const key of Object.keys(SPECIAL)) {
    const [bx, by] = key.split(',').map(Number);
    const r = blockRect(bx, by), s = SPECIAL[key];
    if (s.kind === 'hall') statics.push({ x: r.x + 1.5 * T, y: r.y + 0.8 * T, w: 3 * T, h: 2.2 * T, kind: 'hall', name: s.name });
    if (s.kind === 'depot') statics.push({ x: r.x + 0.6 * T, y: r.y + 0.6 * T, w: 4.8 * T, h: 2.4 * T, kind: 'depot', name: s.name });
    if (s.kind === 'park') {
      for (let i = 0; i < 14; i++) {
        const tx = r.x + 0.6 * T + R() * 4.8 * T, ty = r.y + 0.6 * T + R() * 4.8 * T;
        if (Math.abs(tx - (r.x + 3 * T)) < 0.7 * T || Math.abs(ty - (r.y + 3 * T)) < 0.7 * T) continue; // дорожки
        trees.push({ x: tx, y: ty, r: 16 + R() * 10 });
      }
    }
  }
  // Точки: появление, склад (выдача заказов)
  const hall = blockRect(3, 3), depot = blockRect(1, 1);
  const SPAWN = { x: hall.x + 3 * T, y: hall.y + 4.6 * T };
  const DEPOT_POINT = { x: depot.x + 3 * T, y: depot.y + 3.8 * T };

  // Машины на парковках и вдоль дорог
  const CAR_COLORS = ['#e2574c', '#3b8beb', '#f2c14e', '#2bab7d', '#ececec', '#333944', '#9b59d0', '#ff8a3d'];
  const carSpawns = [];
  const garage = blockRect(5, 5);
  for (let i = 0; i < 6; i++) carSpawns.push({ x: garage.x + (0.9 + (i % 3) * 2.1) * T, y: garage.y + (1.4 + Math.floor(i / 3) * 3.2) * T, a: Math.PI / 2, color: CAR_COLORS[i % CAR_COLORS.length] });
  const R2 = rng(7);
  for (let i = 0; i < 18; i++) {
    const vertical = R2() < 0.5;
    const line = Math.floor(R2() * BLOCKS) * CELL; // номер дороги
    const along = (2 + Math.floor(R2() * (N - 4))) * T + T / 2;
    const side = R2() < 0.5 ? 0.45 : 1.55;
    carSpawns.push(vertical
      ? { x: (line + side) * T, y: along, a: R2() < 0.5 ? Math.PI / 2 : -Math.PI / 2, color: CAR_COLORS[i % CAR_COLORS.length] }
      : { x: along, y: (line + side) * T, a: R2() < 0.5 ? 0 : Math.PI, color: CAR_COLORS[(i + 3) % CAR_COLORS.length] });
  }

  /** Точки доставки — у края каждого участка со стороны дороги. */
  function deliveryPoints() {
    return plots.map((p) => ({ x: p.x + p.w / 2, y: p.y + p.h - 6, id: p.id }));
  }

  /** Сплошные прямоугольники: особые здания + застроенные участки (по словарю построек). */
  function solids(built) {
    const out = statics.slice();
    for (const p of plots) if (built && built[p.id]) out.push({ x: p.x + 14, y: p.y + 14, w: p.w - 28, h: p.h - 34 });
    return out;
  }

  function hitsRects(x, y, rad, rects) {
    for (const r of rects) {
      const cx = Math.max(r.x, Math.min(x, r.x + r.w)), cy = Math.max(r.y, Math.min(y, r.y + r.h));
      if ((x - cx) ** 2 + (y - cy) ** 2 < rad * rad) return true;
    }
    return false;
  }
  function blocked(x, y, rad, rects) {
    if (x < rad || y < rad || x > SIZE - rad || y > SIZE - rad) return true;
    if (hitsRects(x, y, rad, rects)) return true;
    for (const t of trees) if ((x - t.x) ** 2 + (y - t.y) ** 2 < (rad + t.r * 0.45) ** 2) return true;
    return false;
  }

  function levelFor(xp) { return Math.floor(Math.sqrt(Math.max(0, xp) / 50)) + 1; }

  const API = {
    T, CELL, BLOCKS, N, SIZE, SPECIAL, BUILDINGS, INCOME_EVERY_MS, INCOME_CAP_MS,
    isRoad, blockOf, blockRect, plots, plotById, plotAt, statics, trees, SPAWN, DEPOT_POINT, carSpawns,
    deliveryPoints, solids, blocked, levelFor,
    WALK: 150, CAR: 430,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = API; else root.CityWorld = API;
})(typeof self !== 'undefined' ? self : this);
