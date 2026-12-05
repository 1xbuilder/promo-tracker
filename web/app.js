'use strict';
/* Промо-трекер: маршруты промоутеров поверх Яндекс Карт.
   Координаты везде [долгота, широта] (API грузится с coordorder=longlat, как в GeoJSON). */

const CFG = window.APP_CONFIG || {};
const LS_KEY = 'promo-tracker-v1';

const STATUS = {
  free:     { t: 'Свободна',     c: null },
  assigned: { t: 'Назначена',    c: '#ff9800' },
  progress: { t: 'В работе',     c: '#fdd835' },
  partial:  { t: 'Не доделана',  c: '#e53935' },
  done:     { t: 'Сделана',      c: '#43a047' },
};

const DEF_SETTINGS = {
  norm: { leaflets: 2000, cards: 100, posters: 50 },
  rates: { leaflet: 0.3, card: 1, poster: 1.5 }, // ₽, ставки заказчика 05.12.2026
  tolerance: 10,          // % отклонения от нормы, который считаем «в норме»
  visitRadius: 35,        // м: дом засчитывается, если трек прошёл ближе
  defaultLevels: 5,
  minLevels: 2,           // дома ниже не берём
  includePrivate: false,  // частный сектор не берём
  m2PerFlat: 70,          // площадь пятна × этажи / m2PerFlat = квартиры (калибровка по 5-й Кордной, Омск)
  flatsPerFloorEntrance: 3.5,
  cardsPerEntrance: 4,    // визиток на подъезд не больше (2 у домофона + 2 на видном месте)
  labels: true,
  normPrivate: 200,       // частный сектор: домов (= листовок) на маршрут, без расклейки и визиток
  center: [73.37, 54.98], zoom: 12,   // Омск
};

/* ---------- состояние ---------- */
let S = loadState();
function loadState() {
  try {
    const s = JSON.parse(localStorage.getItem(LS_KEY));
    if (s) {
      s.settings = deepMerge(structuredClone(DEF_SETTINGS), s.settings || {});
      s.zones ||= []; s.shifts ||= []; s.active ||= null;
      if ((s.ver || 1) < 3) {   // 05.12: город — Омск, готовые зоны
        if ((s.ver || 1) < 2) Object.assign(s.settings, { rates: { ...DEF_SETTINGS.rates }, m2PerFlat: 70, flatsPerFloorEntrance: 3.5 });
        s.settings.center = DEF_SETTINGS.center; s.settings.zoom = DEF_SETTINGS.zoom;
        s.ver = 3;
      }
      return s;
    }
  } catch (e) { console.warn(e); }
  return { ver: 3, settings: structuredClone(DEF_SETTINGS), zones: [], shifts: [], active: null };
}
function deepMerge(a, b) {
  for (const k in b) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') deepMerge(a[k], b[k]);
    else a[k] = b[k];
  }
  return a;
}
let saveT;
function save() {
  clearTimeout(saveT);
  saveT = setTimeout(() => {
    // дома готовых зон не храним (иначе >4 МБ, у Safari лимит 5 МБ) — они берутся из data/*.json
    try { localStorage.setItem(LS_KEY, JSON.stringify(S, function (k, v) { return k === 'buildings' && this.source === 'preset' ? undefined : v; })); }
    catch (e) { toast('Не удалось сохранить: ' + e.message); }
  }, 200);
}

/* ---------- утилиты ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => 'z' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const fmt = n => Math.round(n).toLocaleString('ru-RU');
const money = n => (Math.round(n * 100) / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 }) + ' ₽';
const zoneById = id => S.zones.find(z => z.id === id);
const round6 = c => [+c[0].toFixed(6), +c[1].toFixed(6)];
function fmtDur(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((v, i) => i ? String(v).padStart(2, '0') : v).join(':');
}
let toastT;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 3500);
}
function download(name, text, type = 'application/json') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------- геометрия ---------- */
const ER = 6371000, RAD = Math.PI / 180;
function distM(a, b) {
  const x = (b[0] - a[0]) * RAD * Math.cos((a[1] + b[1]) / 2 * RAD), y = (b[1] - a[1]) * RAD;
  return Math.hypot(x, y) * ER;
}
function projector(lat0) {
  const kx = RAD * ER * Math.cos(lat0 * RAD), ky = RAD * ER;
  return { f: p => [p[0] * kx, p[1] * ky], inv: q => [q[0] / kx, q[1] / ky] };
}
function ringAreaM2(ring) {
  const P = projector(ring[0][1]).f; let s = 0;
  for (let i = 0, n = ring.length; i < n; i++) { const a = P(ring[i]), b = P(ring[(i + 1) % n]); s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s) / 2;
}
function centroid(ring) {
  let n = ring.length;
  if (n > 1 && ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1]) n--;
  let x = 0, y = 0; for (let i = 0; i < n; i++) { x += ring[i][0]; y += ring[i][1]; }
  return [x / n, y / n];
}
function inRing(p, ring) {
  let ins = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function bboxOf(pts) {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of pts) { if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y; }
  return { w, s, e, n };
}
function hull(pts) {
  pts = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo = [], up = [];
  for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  for (let i = pts.length - 1; i >= 0; i--) { const p = pts[i]; while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  up.pop(); lo.pop(); return lo.concat(up);
}
// расширить выпуклый контур наружу на m метров (по направлению от центра)
function expandRing(ring, m) {
  const c0 = centroid(ring), P = projector(c0[1]), c = P.f(c0);
  if (ring.length < 3) { // точка/отрезок → квадрат
    const d = m + 15; return [[-d, -d], [d, -d], [d, d], [-d, d]].map(o => round6(P.inv([c[0] + o[0], c[1] + o[1]])));
  }
  return ring.map(p => {
    const q = P.f(p), dx = q[0] - c[0], dy = q[1] - c[1], L = Math.hypot(dx, dy) || 1;
    return round6(P.inv([q[0] + dx / L * m, q[1] + dy / L * m]));
  });
}
function trackKm(track) { let s = 0; for (let i = 1; i < track.length; i++) s += distM(track[i - 1], track[i]); return s / 1000; }

/* ---------- дома из OpenStreetMap ---------- */
const SKIP = new Set(('garage garages shed industrial warehouse commercial retail office school kindergarten hospital church cathedral chapel ' +
  'mosque temple synagogue university college public civic government service transformer_tower hut roof construction greenhouse barn ' +
  'farm_auxiliary sports_centre sports_hall stadium parking kiosk supermarket hotel train_station transportation toilets carport bunker ruins ' +
  'boathouse cowshed stable storage_tank water_tower fire_station bridge tank silo container hangar manufacture pavilion gatehouse ' +
  'guardhouse allotment_house static_caravan bathhouse sauna').split(' '));
const HOUSE = new Set(['house', 'detached', 'semidetached_house', 'bungalow', 'terrace', 'cabin', 'farm']);
const APT = new Set(['apartments', 'residential', 'dormitory']);

// Берём только многоквартирные дома от minLevels этажей. Частный сектор — только если включён в настройках.
// building=yes (неизвестно что) засчитываем, если указаны квартиры, или дом в жилой застройке (landuse=residential),
// от minLevels этажей, без магазина/кафе/офиса и не крошечный.
function classify(tags, area, inRes) {
  const st = S.settings, b = tags.building;
  if (SKIP.has(b) || tags['disused:building'] || tags['abandoned']) return null;
  const lv = parseFloat(tags['building:levels']) || 0;
  const fl = parseInt(tags['building:flats']) || 0;
  // ошибки разметки OSM: целый квартал/участок помечен как один дом (в Омске были «дома» на 644 000 кв.)
  if (fl > 1500 || (!fl && area > 15000)) return null;
  const biz = tags.shop || tags.amenity || tags.office || tags.craft || tags.tourism || tags.leisure;
  let t;
  if (APT.has(b)) {
    if (lv && lv < st.minLevels) return null;
    if (!fl && area < 120) return null;
    t = 'a';
  } else if (HOUSE.has(b)) {
    if (!st.includePrivate) return null;
    t = 'h';
  } else if (b === 'yes') {
    if (fl > 1 && (!lv || lv >= st.minLevels)) t = 'a';
    // этажность часто не указана (5-я Кордная 59, 61) — тогда берём по умолчанию, но только крупное здание в жилой застройке
    else if (!biz && inRes && area >= 300 && area <= 6000 && (!lv || lv >= Math.max(2, st.minLevels))) t = 'a';
    else if (st.includePrivate && !biz && inRes && lv <= 2 && area >= 40 && area <= 250) t = 'h';
    else return null;
  } else return null;
  if (t === 'h') {
    let f = fl || (b === 'semidetached_house' ? 2 : b === 'terrace' ? Math.max(2, Math.round(area / 80)) : 1);
    return { t, f, e: 0 };
  }
  const L = lv || st.defaultLevels;
  const f = fl || Math.max(1, Math.round(area * L / st.m2PerFlat));
  const e = parseInt(tags['building:entrances']) || Math.max(1, Math.round(f / (L * st.flatsPerFloorEntrance)));
  return { t, f, e };
}

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
async function fetchBuildings(rings) {
  const bb = bboxOf(rings.flat());
  const b = `(${bb.s - 0.003},${bb.w - 0.005},${bb.n + 0.003},${bb.e + 0.005})`;
  const q = `[out:json][timeout:120];(way["building"]${b};` +
    `way["highway"~"^(motorway|trunk|primary|secondary|tertiary)(_link)?$"]${b};` +
    `way["railway"="rail"]${b};way["waterway"~"^(river|canal)$"]${b};way["landuse"="residential"]${b};);out tags geom;`;
  let lastErr;
  for (const url of OVERPASS) {
    try {
      const r = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      return parseBuildings(j.elements || [], rings);
    } catch (e) { lastErr = e; console.warn(url, e); }
  }
  throw lastErr || new Error('Overpass недоступен');
}
function parseBuildings(elements, rings) {
  const blds = [], fps = new Map(), roads = [], res = []; let skipped = 0;
  for (const el of elements) {
    if (el.type !== 'way' || !el.geometry || el.tags?.building || el.tags?.landuse !== 'residential') continue;
    const r = el.geometry.map(g => [g.lon, g.lat]); res.push({ r, bb: bboxOf(r) });
  }
  const inRes = c => res.some(x => c[0] >= x.bb.w && c[0] <= x.bb.e && c[1] >= x.bb.s && c[1] <= x.bb.n && inRing(c, x.r));
  for (const el of elements) {
    if (el.type !== 'way' || !el.geometry) continue;
    const tg = el.tags || {};
    if (!tg.building && tg.landuse) continue;
    if (!tg.building) {
      // барьеры: крупные улицы (уровень 2 — не переходить), третьестепенные (уровень 1), ж/д и реки (2)
      const lvl = tg.highway ? (/^tertiary/.test(tg.highway) ? 1 : 2) : 2;
      roads.push({ lvl, pts: el.geometry.map(g => [g.lon, g.lat]), name: tg.name || '' });
      continue;
    }
    if (el.geometry.length < 3) continue;
    const ring = el.geometry.map(g => [g.lon, g.lat]);
    const c = centroid(ring);
    if (!rings.some(r => inRing(c, r))) continue;
    const k = classify(tg, ringAreaM2(ring), tg.building === 'yes' && inRes(c));
    if (!k) { skipped++; continue; }
    blds.push({ i: el.id, c: round6(c), f: k.f, e: k.e, t: k.t });
    fps.set(el.id, ring);
  }
  return { blds, fps, roads, skipped };
}
// Листовки = квартиры. Расклейка — по норме (1 на подъезд, не больше числа подъездов).
// Визитки — по норме, но не больше cardsPerEntrance на подъезд.
function planFromBuildings(blds) {
  const n = S.settings.norm;
  const l = blds.reduce((s, b) => s + b.f, 0), e = blds.reduce((s, b) => s + b.e, 0);
  return {
    leaflets: l, entrances: e,
    posters: Math.min(e, Math.round(l * n.posters / n.leaflets)),
    cards: Math.min(e * S.settings.cardsPerEntrance, Math.round(l * n.cards / n.leaflets)),
  };
}

/* ---------- нарезка на маршруты ~N листовок по кварталам ----------
   1. Граф соседства домов (до 8 ближайших в радиусе 220 м). Ребро, пересекающее крупную улицу/ж/д/реку,
      стоит очень дорого, третьестепенную улицу — дорого. Так маршрут сначала забирает свой квартал.
   2. Маршрут «растёт» от самого крайнего свободного дома к ближайшим по графу, пока не наберёт ~норму.
   3. Обрывки меньше 60% нормы приклеиваются к соседнему маршруту.
   4. Контур зоны: каждая клетка 12 м отдаётся маршруту ближайшего дома → границы проходят по серединам улиц,
      зоны не перекрываются. */
const BARRIER_COST = { 1: 700, 2: 5000 };

class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(k, v) {
    const a = this.a; a.push([k, v]); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}
function segCross(a, b, c, d) {
  const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0));
}
function gridIndex(cell) {
  const m = new Map(), key = (x, y) => x * 100003 + y;
  return {
    add(x0, y0, x1, y1, v) {
      for (let x = Math.floor(Math.min(x0, x1) / cell); x <= Math.floor(Math.max(x0, x1) / cell); x++)
        for (let y = Math.floor(Math.min(y0, y1) / cell); y <= Math.floor(Math.max(y0, y1) / cell); y++) {
          const k = key(x, y); let l = m.get(k); if (!l) m.set(k, l = []); l.push(v);
        }
    },
    query(x0, y0, x1, y1) {
      const out = new Set();
      for (let x = Math.floor(Math.min(x0, x1) / cell); x <= Math.floor(Math.max(x0, x1) / cell); x++)
        for (let y = Math.floor(Math.min(y0, y1) / cell); y <= Math.floor(Math.max(y0, y1) / cell); y++) {
          const l = m.get(key(x, y)); if (l) for (const v of l) out.add(v);
        }
      return out;
    },
    each(x0, y0, x1, y1, fn) {   // без дедупликации — для поиска ближайшего
      for (let x = Math.floor(x0 / cell); x <= Math.floor(x1 / cell); x++)
        for (let y = Math.floor(y0 / cell); y <= Math.floor(y1 / cell); y++) {
          const l = m.get(key(x, y)); if (l) for (const v of l) fn(v);
        }
    },
  };
}

function cutRoutes(blds, fps, roads, target) {
  const n = blds.length;
  const P = projector(blds[0].c[1]);
  const pt = blds.map(b => P.f(b.c));
  // дорожные отрезки
  const segs = [], segIdx = gridIndex(100);
  for (const r of roads) {
    const q = r.pts.map(P.f);
    for (let i = 1; i < q.length; i++) { segs.push({ a: q[i - 1], b: q[i], lvl: r.lvl }); const s = segs.at(-1); segIdx.add(s.a[0], s.a[1], s.b[0], s.b[1], segs.length - 1); }
  }
  const crossCost = (a, b) => {
    let worst = 0;
    for (const si of segIdx.query(a[0], a[1], b[0], b[1])) {
      const s = segs[si]; if (s.lvl > worst && segCross(a, b, s.a, s.b)) worst = s.lvl;
      if (worst === 2) break;
    }
    return worst ? BARRIER_COST[worst] : 0;
  };
  // граф соседей
  const R = 220, bIdx = gridIndex(R);
  pt.forEach((p, i) => bIdx.add(p[0], p[1], p[0], p[1], i));
  const nb = Array.from({ length: n }, () => new Map());
  for (let i = 0; i < n; i++) {
    const p = pt[i];
    const cand = [...bIdx.query(p[0] - R, p[1] - R, p[0] + R, p[1] + R)]
      .filter(j => j !== i).map(j => [Math.hypot(pt[j][0] - p[0], pt[j][1] - p[1]), j])
      .filter(x => x[0] <= R).sort((a, b) => a[0] - b[0]).slice(0, 8);
    for (const [d, j] of cand) {
      if (nb[i].has(j)) continue;
      const w = d + crossCost(p, pt[j]);
      nb[i].set(j, w); nb[j].set(i, w);
    }
  }
  // рост маршрутов
  const asg = new Int32Array(n).fill(-1), sums = [];
  let left = n;
  while (left > 0) {
    // самый дальний от центра свободных домов — снимаем «с краю внутрь»
    let cx = 0, cy = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (asg[i] < 0) { cx += pt[i][0]; cy += pt[i][1]; cnt++; }
    cx /= cnt; cy /= cnt;
    let seed = -1, far = -1;
    for (let i = 0; i < n; i++) if (asg[i] < 0) { const d = Math.hypot(pt[i][0] - cx, pt[i][1] - cy); if (d > far) { far = d; seed = i; } }
    const r = sums.length; let sum = 0;
    const best = new Map([[seed, 0]]), h = new Heap(); h.push(0, seed);
    while (h.size) {
      const [c, i] = h.pop();
      if (asg[i] >= 0 || best.get(i) < c) continue;
      const f = blds[i].f;
      if (sum > 0 && sum + f > target && sum + f - target > target - sum) continue;   // перебор — пропускаем дом
      asg[i] = r; sum += f; left--;
      if (sum >= target * 0.97) break;
      for (const [j, w] of nb[i]) {
        if (asg[j] >= 0) continue;
        const nc = c + w;
        if (!best.has(j) || nc < best.get(j)) { best.set(j, nc); h.push(nc, j); }
      }
    }
    sums.push(sum);
  }
  // обрывки приклеить к соседу с наименьшей суммой (по самому «дешёвому» ребру)
  let merged = true;
  while (merged) {
    merged = false;
    for (let r = 0; r < sums.length; r++) {
      if (sums[r] === 0 || sums[r] >= target * 0.6) continue;
      const cost = new Map();
      for (let i = 0; i < n; i++) if (asg[i] === r) for (const [j, w] of nb[i]) {
        const q = asg[j]; if (q !== r && sums[q] > 0) cost.set(q, Math.min(cost.get(q) ?? Infinity, w));
      }
      let to = -1, bc = Infinity;
      for (const [q, w] of cost) { const sc = w + sums[q] * 0.05; if (sc < bc) { bc = sc; to = q; } }
      if (to < 0) {   // нет рёбер — к ближайшему по расстоянию
        let bd = Infinity;
        for (let i = 0; i < n; i++) if (asg[i] === r) for (let j = 0; j < n; j++) if (asg[j] !== r && sums[asg[j]] > 0) {
          const d = Math.hypot(pt[i][0] - pt[j][0], pt[i][1] - pt[j][1]); if (d < bd) { bd = d; to = asg[j]; }
        }
      }
      if (to < 0) continue;
      for (let i = 0; i < n; i++) if (asg[i] === r) asg[i] = to;
      sums[to] += sums[r]; sums[r] = 0; merged = true;
    }
  }
  // переросшие маршруты (обрывки, склеенные через улицу) — режем пополам по весу вдоль длинной стороны
  const bisect = (idx, k, out) => {
    if (k <= 1 || idx.length <= 1) { out.push(idx); return; }
    const bb = bboxOf(idx.map(i => pt[i])), ax = (bb.e - bb.w) >= (bb.n - bb.s) ? 0 : 1;
    idx.sort((a, b) => pt[a][ax] - pt[b][ax]);
    const kL = k >> 1, tot = idx.reduce((s, i) => s + blds[i].f, 0), tgt = tot * kL / k;
    let acc = 0, j = 0;
    for (; j < idx.length; j++) { const nx = acc + blds[idx[j]].f; if (nx > tgt) { if (nx - tgt < tgt - acc) j++; break; } acc = nx; }
    j = Math.min(Math.max(j, 1), idx.length - 1);
    bisect(idx.slice(0, j), kL, out); bisect(idx.slice(j), k - kL, out);
  };
  for (let r = 0, R0 = sums.length; r < R0; r++) {
    if (sums[r] < target * 1.5) continue;
    const parts = [];
    bisect([...Array(n).keys()].filter(i => asg[i] === r), Math.round(sums[r] / target), parts);
    for (const part of parts.slice(1)) {
      const nr = sums.length; sums.push(0);
      for (const i of part) { asg[i] = nr; sums[nr] += blds[i].f; sums[r] -= blds[i].f; }
    }
  }
  const ids = [...new Set(asg)];
  let rings;
  // круги: выровнять → построить контуры → дом-островок внутри чужого контура отдать той зоне, где он стоит
  for (let round = 0; round < 6; round++) {
    balanceRoutes(asg, sums, nb, blds, target);
    rings = zoneOutlines(blds, fps, [...asg].map(r => ids.indexOf(r)), ids.length, P);
    let moved = 0;
    blds.forEach((b, i) => {
      const own = ids.indexOf(asg[i]);
      if (inRing(b.c, rings[own])) return;
      const k = rings.findIndex(r => inRing(b.c, r));
      if (k >= 0 && k !== own) { sums[asg[i]] -= b.f; asg[i] = ids[k]; sums[ids[k]] += b.f; moved++; b._lock = round; }
    });
    if (!moved) break;
    rings = zoneOutlines(blds, fps, [...asg].map(r => ids.indexOf(r)), ids.length, P);
  }
  blds.forEach(b => delete b._lock);
  return rings.map((coords, k) => ({ buildings: blds.filter((_, i) => asg[i] === ids[k]), coords }));
}

// Выравнивание: граничный дом переходит к соседнему маршруту (ребро без крупной улицы),
// если от этого оба становятся ближе к норме и маршрут-донор не распадается на куски.
function balanceRoutes(asg, sums, nb, blds, target) {
  const n = blds.length, FREE = BARRIER_COST[2], NEAR = 1e9;
  const stillConnected = (i, A) => {
    const ns = [...nb[i]].filter(([j, w]) => asg[j] === A && w < FREE).map(([j]) => j);
    if (ns.length <= 1) return true;
    const need = new Set(ns.slice(1)), seen = new Set([ns[0], i]), q = [ns[0]];
    while (q.length && need.size && seen.size < 400) {
      const v = q.shift();
      for (const [u, w] of nb[v]) if (w < FREE && asg[u] === A && !seen.has(u)) { seen.add(u); need.delete(u); q.push(u); }
    }
    return need.size === 0;
  };
  for (let it = 0; it < 200; it++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const A = asg[i], f = blds[i].f;
      if (sums[A] - f <= 0 || blds[i]._lock !== undefined) continue;
      let bestB = -1, bestGain = 0;
      for (const [j, w] of nb[i]) {
        const B = asg[j]; if (B === A || w >= FREE || (w % BARRIER_COST[1]) > NEAR) continue;
        const before = (sums[A] - target) ** 2 + (sums[B] - target) ** 2;
        const after = (sums[A] - f - target) ** 2 + (sums[B] + f - target) ** 2;
        // переход через третьестепенную улицу — только при заметной пользе
        const gain = before - after - (w >= BARRIER_COST[1] ? (target * 0.03) ** 2 : 0);
        if (gain > bestGain) { bestGain = gain; bestB = B; }
      }
      if (bestB >= 0 && stillConnected(i, A)) { asg[i] = bestB; sums[A] -= f; sums[bestB] += f; moved++; }
    }
    if (!moved) break;
  }
}

// Контуры зон по растру: клетка → маршрут ближайшего дома (не дальше 60 м).
function zoneOutlines(blds, fps, lab, K, P) {
  const CS = 12, RMAX = 70;
  const pts = [];
  blds.forEach((b, i) => { for (const v of (fps.get(b.i) || [b.c])) pts.push([...P.f(v), lab[i]]); });
  const bb = bboxOf(pts);
  const x0 = bb.w - RMAX, y0 = bb.s - RMAX;
  const W = Math.ceil((bb.e - bb.w + 2 * RMAX) / CS), H = Math.ceil((bb.n - bb.s + 2 * RMAX) / CS);
  const idx = gridIndex(RMAX); pts.forEach((p, k) => idx.add(p[0], p[1], p[0], p[1], k));
  const L = new Int32Array(W * H).fill(-1);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const cx = x0 + (x + 0.5) * CS, cy = y0 + (y + 0.5) * CS;
    let bd = RMAX * RMAX, bl = -1;
    idx.each(cx - RMAX, cy - RMAX, cx + RMAX, cy + RMAX, k => {
      const p = pts[k], dx = p[0] - cx, dy = p[1] - cy, d = dx * dx + dy * dy; if (d < bd) { bd = d; bl = p[2]; }
    });
    L[y * W + x] = bl;
  }
  const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? -1 : L[y * W + x];
  // направленные рёбра границы (зона слева), затем сшиваем в контуры
  const edges = Array.from({ length: K }, () => new Map());
  const addE = (r, ax, ay, bx, by) => { const k = ax + ',' + ay; let l = edges[r].get(k); if (!l) edges[r].set(k, l = []); l.push([bx, by]); };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = L[y * W + x]; if (r < 0) continue;
    if (at(x, y - 1) !== r) addE(r, x, y, x + 1, y);
    if (at(x + 1, y) !== r) addE(r, x + 1, y, x + 1, y + 1);
    if (at(x, y + 1) !== r) addE(r, x + 1, y + 1, x, y + 1);
    if (at(x - 1, y) !== r) addE(r, x, y + 1, x, y);
  }
  const out = [];
  for (let r = 0; r < K; r++) {
    let bestRing = null, bestA = 0;
    const E = edges[r];
    for (const [startK] of E) {
      while (E.get(startK)?.length) {
        const ring = []; let k = startK;
        for (let guard = 0; guard < 1e6; guard++) {
          const l = E.get(k); if (!l || !l.length) break;
          const [bx, by] = l.pop(); const [ax, ay] = k.split(',').map(Number);
          ring.push([ax, ay]); k = bx + ',' + by;
          if (k === startK) break;
        }
        let a = 0; for (let i = 0; i < ring.length; i++) { const p = ring[i], q = ring[(i + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; }
        if (a > bestA) { bestA = a; bestRing = ring; }
      }
    }
    if (!bestRing) { out.push(expandRing(hull(blds.filter((_, i) => lab[i] === r).map(b => b.c)), 15)); continue; }
    const simp = simplify(bestRing, 0.8);
    out.push(simp.map(([gx, gy]) => round6(P.inv([x0 + gx * CS, y0 + gy * CS]))));
  }
  return out;
}
function simplify(ring, tol) {   // Дуглас—Пекер для замкнутого контура
  if (ring.length < 8) return ring;
  const dp = (pts) => {
    if (pts.length < 3) return pts;
    const [a, b] = [pts[0], pts.at(-1)], L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let md = 0, mi = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs((b[0] - a[0]) * (a[1] - pts[i][1]) - (a[0] - pts[i][0]) * (b[1] - a[1])) / L;
      if (d > md) { md = d; mi = i; }
    }
    return md <= tol ? [a, b] : dp(pts.slice(0, mi + 1)).slice(0, -1).concat(dp(pts.slice(mi)));
  };
  const h = ring.length >> 1;
  return dp(ring.slice(0, h + 1)).slice(0, -1).concat(dp(ring.slice(h).concat([ring[0]])).slice(0, -1));
}

/* ---------- импорт / экспорт (Конструктор Яндекс Карт) ---------- */
function parsePlan(text) {
  const t = String(text || '').toLowerCase();
  const g = re => { const m = t.match(re); return m ? parseInt(m[1].replace(/\s/g, '')) : 0; };
  const num = '(\\d{1,3}(?:[ \\u00a0]\\d{3})|\\d+)';
  let l = g(new RegExp('листов\\D{0,15}?' + num)), c = g(new RegExp('визит\\D{0,15}?' + num)), p = g(new RegExp('раскле\\D{0,15}?' + num));
  if (!l && !c && !p) { const m = t.match(/\d{2,5}/); if (m) l = +m[0]; }
  return { leaflets: l, cards: c, posters: p };
}
function importGeo(json) {
  const feats = json.type === 'FeatureCollection' ? json.features : json.type === 'Feature' ? [json] : [];
  let n = 0;
  for (const f of feats) {
    const g = f.geometry; if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    const pr = f.properties || {};
    const desc = String(pr.description || '');
    for (const poly of polys) {
      const ring = poly[0].map(round6);
      if (ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1]) ring.pop();
      const first = desc.split('\n')[0].trim();
      S.zones.push({
        id: uid(),
        name: pr.name || pr.iconCaption || (first && !/^\d+$/.test(first) && first.length < 40 ? first : `Зона ${S.zones.length + 1}`),
        coords: ring,
        style: { fill: pr.fill, fillOpacity: pr['fill-opacity'], stroke: pr.stroke, strokeWidth: pr['stroke-width'] },
        plan: parsePlan(desc + ' ' + (pr.name || '')),
        desc, status: 'free', promoter: '', buildings: null, source: 'import',
      });
      n++;
    }
  }
  return n;
}
function exportGeo() {
  const fc = {
    type: 'FeatureCollection',
    features: S.zones.map((z, i) => {
      const col = zoneColor(z), ring = z.coords.concat([z.coords[0]]);
      return {
        type: 'Feature', id: i,
        geometry: { type: 'Polygon', coordinates: [ring] },
        properties: {
          description: `${z.name}\nЛистовки: ${z.plan.leaflets}\nВизитки: ${z.plan.cards}\nРасклейка: ${z.plan.posters}` +
            (z.promoter ? `\nПромоутер: ${z.promoter}` : '') + `\nСтатус: ${STATUS[z.status].t}`,
          fill: col.fill, 'fill-opacity': col.fo, stroke: col.stroke, 'stroke-width': '3', 'stroke-opacity': 0.9,
        },
      };
    }),
  };
  download(`zones_${new Date().toISOString().slice(0, 10)}.geojson`, JSON.stringify(fc));
}

/* ---------- готовые зоны города (нарезаны заранее по OSM, по ~2000 листовок) ---------- */
// многоэтажки (М-…) и частный сектор (Ч-…: 1 дом = 1 листовка, без расклейки и визиток)
const PRESET_VER = 3;   // поднять, когда меняются файлы data/ — у всех подтянутся новые зоны
const PRESET_URLS = ['data/omsk.json', 'data/omsk_private.json'];
function fetchPresets() {
  return Promise.all(PRESET_URLS.map(async u => {
    const r = await fetch(u, { cache: 'no-cache' });
    if (!r.ok) throw new Error(u + ': HTTP ' + r.status);
    const d = await r.json(); d.zones.forEach(z => z.kind = d.kind === 'private' ? 'private' : 'apt'); return d;
  }));
}
async function attachPresetBuildings() {
  const need = S.zones.filter(z => z.source === 'preset' && !z.buildings);
  if (!need.length) return;
  try {
    const byName = new Map((await fetchPresets()).flatMap(d => d.zones).map(z => [z.name, z.buildings]));
    need.forEach(z => { z.buildings = byName.get(z.name) || null; });
    showBuildings();
  } catch (e) { console.warn('дома готовых зон', e); }
}
async function loadPreset(manual) {
  try {
    const parts = await fetchPresets();
    const d = { city: parts[0].city, zones: parts.flatMap(x => x.zones) };
    // готовые зоны заменяем, свои (нарисованные/импортированные) и уже взятые в работу — оставляем
    const keep = S.zones.filter(z => z.source !== 'preset' || z.status !== 'free' || z.promoter);
    const names = new Set(keep.map(z => z.name));
    S.zones = keep.concat(d.zones.filter(z => !names.has(z.name)).map(z => ({
      id: uid(), name: z.name, coords: z.coords, style: {}, plan: z.plan, status: 'free', promoter: '',
      buildings: z.buildings, source: 'preset', kind: z.kind,
    })));
    S.presetLoaded = parts[0].made; S.presetVer = PRESET_VER;
    save(); renderZones(); renderSide();
    if (manual && zoneCol?.getLength()) map.setBounds(zoneCol.getBounds(), { checkZoomRange: true, zoomMargin: 30 });
    const np = d.zones.filter(z => z.kind === 'private').length;
    toast(`Готовые зоны: ${d.city} — многоэтажки ${d.zones.length - np}, частный сектор ${np}`);
  } catch (e) { toast('Не удалось загрузить готовые зоны: ' + e.message); }
}

/* ---------- карта ---------- */
let map, zoneCol, labelCol, previewCol, bm, trackLine, meMark, drawPoly = null;
const zonePolys = new Map(), zoneLabels = new Map();
let sel = null, tab = 'zones', cut = null, geoId = null, demoT = null, editingId = null;
const checked = new Set();

function loadYmaps() {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://api-maps.yandex.ru/2.1/?lang=ru_RU&coordorder=longlat' + (CFG.yandexApiKey ? '&apikey=' + encodeURIComponent(CFG.yandexApiKey) : '');
    s.onload = () => window.ymaps ? ymaps.ready(res) : rej(new Error('ymaps не определён'));
    s.onerror = () => rej(new Error('не загрузился API Яндекс Карт'));
    document.head.appendChild(s);
  });
}

function initMap() {
  $('#map').innerHTML = '';
  map = new ymaps.Map('map', {
    center: S.settings.center, zoom: S.settings.zoom,
    controls: ['zoomControl', 'geolocationControl', 'trafficControl', 'typeSelector', 'rulerControl', 'searchControl'],
  }, { suppressMapOpenBlock: true });
  zoneCol = new ymaps.GeoObjectCollection();
  labelCol = new ymaps.GeoObjectCollection();
  previewCol = new ymaps.GeoObjectCollection();
  bm = new ymaps.ObjectManager({ clusterize: false });
  trackLine = new ymaps.Polyline([], {}, { strokeColor: '#d81b60', strokeWidth: 5, strokeOpacity: 0.85 });
  map.geoObjects.add(zoneCol).add(previewCol).add(bm).add(trackLine).add(labelCol);
  bm.objects.events.add('click', e => fixBuilding(e.get('objectId')));
  map.events.add('boundschange', e => {
    S.settings.center = e.get('newCenter'); S.settings.zoom = e.get('newZoom'); save();
    labelCol.options.set('visible', e.get('newZoom') >= 13);   // на весь город цифры сливаются — прячем
  });
  labelCol.options.set('visible', map.getZoom() >= 13);
  renderZones();
  if (S.active) {
    trackLine.geometry.setCoordinates(S.active.track.map(p => [p[0], p[1]]));
    showBuildings();
    startWatch();
  }
}

function zoneColor(z) {
  const st = STATUS[z.status] || STATUS.free;
  if (st.c) return { fill: st.c, fo: 0.55, stroke: '#1b3a5c' };
  const s = z.style || {};
  if (z.kind === 'private' && !s.fill) return { fill: '#ffcc80', fo: 0.35, stroke: '#8d5a2b' };
  return { fill: s.fill || '#ffffff', fo: s.fill ? (s.fillOpacity ?? 0.6) : 0.35, stroke: s.stroke || '#1b4f8a' };
}
const zNorm = z => z?.kind === 'private' ? S.settings.normPrivate : S.settings.norm.leaflets;
function devClass(v, norm) {
  if (!v) return 'none';
  const d = Math.abs(v - norm) / norm * 100, tol = S.settings.tolerance;
  return d <= tol ? 'ok' : d <= tol * 2 ? 'warn' : 'bad';
}
const PRESET = { ok: 'green', warn: 'orange', bad: 'red', none: 'gray' };
function devText(v, norm) {
  if (!v) return '—';
  const d = Math.round((v - norm) / norm * 100);
  return (d > 0 ? '+' : '') + d + '%';
}

function balloonHtml(z) {
  const n = S.settings.norm, p = z.plan;
  const row = (t, v, nv) => `<tr><td>${t}</td><td class="n">${fmt(v)}</td><td class="hint">из ${fmt(nv)}</td><td><span class="num ${devClass(v, nv)}">${devText(v, nv)}</span></td></tr>`;
  if (z.kind === 'private') {
    let h = `<div class="bl"><b>${esc(z.name)}</b> · частный сектор<table>${row('Листовки', p.leaflets, zNorm(z))}</table>`;
    h += `<div class="hint">Только листовки по ящикам: 1 дом = 1 листовка. Расклейки и визиток нет.</div>`;
    h += `<div>Статус: <b>${STATUS[z.status].t}</b>${z.promoter ? ' · ' + esc(z.promoter) : ''}</div>`;
    if (z.done) h += `<div>Сделано: ${fmt(z.done.leaflets)} лист.</div>`;
    if (z.buildings) h += `<div class="hint">Домов: ${z.buildings.length}</div>`;
    return h + '</div>';
  }
  let h = `<div class="bl"><b>${esc(z.name)}</b><table>${row('Листовки', p.leaflets, n.leaflets)}${row('Визитки', p.cards, n.cards)}${row('Расклейка', p.posters, n.posters)}</table>`;
  if (p.entrances) h += `<div class="hint">Подъездов ≈ ${p.entrances}: расклейка 1 на подъезд, визиток до ${S.settings.cardsPerEntrance} на подъезд</div>`;
  h += `<div>Статус: <b>${STATUS[z.status].t}</b>${z.promoter ? ' · ' + esc(z.promoter) : ''}</div>`;
  if (z.done) h += `<div>Сделано: ${fmt(z.done.leaflets)} / ${fmt(z.done.cards)} / ${fmt(z.done.posters)}</div>`;
  if (z.buildings) {
    const a = z.buildings.filter(b => b.t === 'a').length;
    const r = z.buildings.filter(b => b.src === 'r').length;
    h += `<div class="hint">Домов: ${a}${r ? `, из них ${r} — точное число квартир по «Реформе ЖКХ», остальные — оценка по площади и этажности` : ''}</div>`;
  }
  return h + '</div>';
}

function renderZones() {
  if (!map) return;
  zoneCol.removeAll(); labelCol.removeAll(); zonePolys.clear(); zoneLabels.clear();
  for (const z of S.zones) {
    const p = new ymaps.Polygon([z.coords], {}, {});
    p.events.add('click', () => selectZone(z.id, false));
    zoneCol.add(p); zonePolys.set(z.id, p);
    const pm = new ymaps.Placemark(centroid(z.coords), {}, {});
    pm.events.add('click', () => selectZone(z.id, false));
    zoneLabels.set(z.id, pm);
    refreshZone(z);
  }
  renderSum();
}
function refreshZone(z) {
  const p = zonePolys.get(z.id); if (!p) return;
  const col = zoneColor(z), isSel = z.id === sel;
  p.options.set({
    fillColor: col.fill, fillOpacity: col.fo,
    strokeColor: isSel ? '#d81b60' : col.stroke, strokeWidth: isSel ? 5 : (+z.style?.strokeWidth || 3), strokeOpacity: 0.9,
  });
  p.properties.set({ hintContent: `${z.name}: ${fmt(z.plan.leaflets)} лист.`, balloonContentBody: balloonHtml(z) });
  const pm = zoneLabels.get(z.id);
  pm.properties.set({ iconContent: z.plan.leaflets ? fmt(z.plan.leaflets) : '?', hintContent: z.name, balloonContentBody: balloonHtml(z) });
  pm.options.set({ preset: `islands#${PRESET[devClass(z.plan.leaflets, zNorm(z))]}StretchyIcon` });
  const onMap = labelCol.indexOf(pm) >= 0;
  if (S.settings.labels && !onMap) labelCol.add(pm);
  if (!S.settings.labels && onMap) labelCol.remove(pm);
}
function renderSum() {
  const L = S.zones.reduce((s, z) => s + (z.plan.leaflets || 0), 0);
  $('#sum').textContent = `${S.zones.length} зон · ${fmt(L)} листовок`;
}

function selectZone(id, fly = true) {
  const prev = sel; sel = id;
  [prev, id].forEach(x => { const z = zoneById(x); if (z) refreshZone(z); });
  showBuildings();
  if (fly && id) flyTo(zoneById(id));
  if (tab !== 'shift' && tab !== 'cut') tab = 'zones';
  renderSide();
}
function flyTo(z) {
  const p = z && zonePolys.get(z.id);
  if (p) map.setBounds(p.geometry.getBounds(), { checkZoomRange: true, zoomMargin: 40 });
}

function showBuildings() {
  if (!bm) return;
  bm.removeAll();
  const zid = S.active ? S.active.zoneId : sel, z = zoneById(zid);
  if (!z || !z.buildings) return;
  const vis = new Set(S.active && S.active.zoneId === zid ? S.active.visited : []);
  bm.add({
    type: 'FeatureCollection',
    features: z.buildings.map(b => ({
      type: 'Feature', id: b.i, geometry: { type: 'Point', coordinates: b.c },
      properties: { hintContent: (b.t === 'a' ? `${b.f} кв. · ${b.e} подъезд.` : 'частный дом') + (b.fix ? ' (исправлено)' : '') + ' — нажми, чтобы исправить' },
      options: { preset: vis.has(b.i) ? 'islands#greenCircleDotIcon' : b.t === 'a' ? 'islands#blueCircleDotIcon' : 'islands#grayCircleDotIcon' },
    })),
  });
}

// Ручная правка дома: OSM иногда врёт с этажностью (5-я Кордная 63: в OSM 5 эт., реально 30 кв.)
function fixBuilding(id) {
  const z = zoneById(S.active ? S.active.zoneId : sel), b = z?.buildings?.find(x => x.i === id);
  if (!b) return;
  const v = prompt('Сколько в доме квартир и подъездов? Формат: квартиры/подъезды, например 70/4. Пустое — убрать дом из зоны.', `${b.f}/${b.e}`);
  if (v === null) return;
  if (!v.trim()) z.buildings = z.buildings.filter(x => x !== b);
  else {
    const m = v.match(/(\d+)\s*[\/ ,]?\s*(\d+)?/); if (!m) { toast('Не понял, пример: 70/4'); return; }
    b.f = +m[1]; if (m[2]) b.e = +m[2]; b.fix = 1;
  }
  z.plan = { ...planFromBuildings(z.buildings) };
  if (z.source === 'preset') z.source = 'edited';   // правленые дома храним у себя
  save(); refreshZone(z); renderSum(); showBuildings(); renderSide();
  toast(`${z.name}: теперь ${fmt(z.plan.leaflets)} листовок`);
}

function startEditShape(z) {
  const p = zonePolys.get(z.id); if (!p) return;
  if (editingId === z.id) {
    p.editor.stopEditing();
    z.coords = p.geometry.getCoordinates()[0].map(round6);
    if (z.coords.length > 1 && z.coords[0][0] === z.coords.at(-1)[0] && z.coords[0][1] === z.coords.at(-1)[1]) z.coords.pop();
    editingId = null; save(); renderZones(); toast('Границы сохранены');
  } else {
    if (editingId) { const q = zonePolys.get(editingId); q && q.editor.stopEditing(); }
    editingId = z.id; p.editor.startEditing(); toast('Тяни вершины, потом «Сохранить границы»');
  }
  renderSide();
}

/* ---------- нарезка ---------- */
function clearDraw() { if (drawPoly) { drawPoly.editor.stopEditing(); map.geoObjects.remove(drawPoly); drawPoly = null; } }
function startDraw() {
  clearDraw(); previewCol.removeAll();
  drawPoly = new ymaps.Polygon([], {}, { editorDrawingCursor: 'crosshair', fillColor: '#1e88e5', fillOpacity: 0.12, strokeColor: '#1e88e5', strokeWidth: 3 });
  map.geoObjects.add(drawPoly);
  drawPoly.editor.startDrawing();
  cut = { rings: null, srcIds: [], preview: null, drawing: true, info: 'Кликай по карте вершины области, затем «Готово».' };
  renderSide();
}
function endDraw() {
  if (!drawPoly) return;
  drawPoly.editor.stopEditing();
  const r = (drawPoly.geometry.getCoordinates()[0] || []).map(round6);
  if (r.length < 4) { toast('Нужно минимум 3 точки'); return; }
  cut = { rings: [r], srcIds: [], preview: null, drawing: false, info: 'Область нарисована.' };
  renderSide();
}
function cutFromZones(ids) {
  const zs = ids.map(zoneById).filter(Boolean);
  if (!zs.length) { toast('Нет выбранных зон'); return false; }
  clearDraw(); previewCol.removeAll();
  cut = { rings: zs.map(z => z.coords), srcIds: zs.map(z => z.id), preview: null, info: `Взято зон: ${zs.length}.` };
  return true;
}
async function runCut() {
  if (!cut?.rings?.length) { toast('Сначала выбери область'); return; }
  const tgt = +($('#tgt')?.value) || S.settings.norm.leaflets;
  cut.info = 'Загружаю дома из OpenStreetMap… (до минуты)'; cut.busy = true; renderSide();
  let res;
  try { res = await fetchBuildings(cut.rings); }
  catch (e) { cut.busy = false; cut.info = 'Ошибка загрузки домов: ' + e.message; renderSide(); return; }
  cut.busy = false;
  const { blds, fps, roads, skipped } = res;
  if (!blds.length) { cut.info = 'Жилых домов в области не найдено.'; renderSide(); return; }
  cut.info = `Домов: ${blds.length}. Режу по кварталам…`; cut.busy = true; renderSide();
  await new Promise(r => setTimeout(r, 50));
  const groups = cutRoutes(blds, fps, roads, tgt);
  cut.busy = false;
  cut.preview = groups.map(g => ({ coords: g.coords, buildings: g.buildings, plan: planFromBuildings(g.buildings) }));
  const tot = planFromBuildings(blds), apt = blds.filter(b => b.t === 'a').length;
  cut.info = `Домов: ${blds.length} (многокв. ${apt}, частных ${blds.length - apt}), пропущено нежилых ${skipped}. ` +
    `Квартир ≈ ${fmt(tot.leaflets)}, подъездов ≈ ${fmt(tot.posters)} → ${groups.length} маршрут(ов).`;
  drawPreview(); renderSide();
}
function drawPreview() {
  previewCol.removeAll();
  if (!cut?.preview) return;
  const n = S.settings.norm.leaflets;
  cut.preview.forEach((p, i) => {
    previewCol.add(new ymaps.Polygon([p.coords], { hintContent: `№${i + 1}: ${p.plan.leaflets}` },
      { fillColor: '#7e57c2', fillOpacity: 0.25, strokeColor: '#4527a0', strokeWidth: 3, strokeStyle: 'dash' }));
    previewCol.add(new ymaps.Placemark(centroid(p.coords), { iconContent: `№${i + 1}: ${fmt(p.plan.leaflets)}` },
      { preset: `islands#${PRESET[devClass(p.plan.leaflets, n)]}StretchyIcon` }));
  });
  map.setBounds(previewCol.getBounds(), { checkZoomRange: true, zoomMargin: 30 });
}
function applyCut() {
  if (!cut?.preview) return;
  const replace = $('#repl')?.checked, prefix = ($('#pfx')?.value || 'М').trim();
  if (replace && cut.srcIds.length) S.zones = S.zones.filter(z => !cut.srcIds.includes(z.id));
  const used = new Set(S.zones.map(z => z.name));
  let k = 1;
  for (const p of cut.preview) {
    let name; do { name = `${prefix}-${String(k++).padStart(2, '0')}`; } while (used.has(name));
    used.add(name);
    S.zones.push({ id: uid(), name, coords: p.coords, style: {}, plan: p.plan, status: 'free', promoter: '', buildings: p.buildings, source: 'auto' });
  }
  toast(`Сохранено маршрутов: ${cut.preview.length}`);
  cut = null; previewCol.removeAll(); clearDraw(); checked.clear();
  save(); renderZones(); tab = 'zones'; renderSide();
}
async function countZone(z) {
  toast('Считаю дома в зоне…');
  try {
    const { blds } = await fetchBuildings([z.coords]);
    const old = z.plan.leaflets;
    z.buildings = blds; z.planOld = z.plan; if (z.source === 'preset') z.source = 'edited'; z.plan = planFromBuildings(blds);
    save(); refreshZone(z); renderSum(); showBuildings(); renderSide();
    toast(`${z.name}: было ${fmt(old)} → по домам ${fmt(z.plan.leaflets)} листовок`);
  } catch (e) { toast('Ошибка: ' + e.message); }
}

/* ---------- смена промоутера ---------- */
function shiftTotals(sh) {
  const z = zoneById(sh.zoneId), bmap = new Map((z?.buildings || []).map(b => [b.i, b]));
  let al = 0, ae = 0;
  for (const id of sh.visited) { const b = bmap.get(id); if (b) { al += b.f; ae += b.e; } }
  const t = { leaflets: Math.max(0, al + sh.manual.leaflets), cards: Math.max(0, sh.manual.cards), posters: Math.max(0, sh.manual.posters), autoL: al, entr: ae };
  t.pay = calcPay(t, S.settings.rates);
  return t;
}
const calcPay = (t, r) => t.leaflets * r.leaflet + t.cards * r.card + t.posters * r.poster;

function startShift(zid, name) {
  const z = zoneById(zid);
  if (!z) return toast('Выбери зону');
  if (!name) return toast('Укажи промоутера');
  S.active = { id: uid(), zoneId: zid, promoter: name, start: Date.now(), track: [], visited: [], manual: { leaflets: 0, cards: 0, posters: 0 } };
  z.status = 'progress'; z.promoter = name;
  save(); refreshZone(z);
  const prev = sel; sel = zid; const pz = zoneById(prev); if (pz) refreshZone(pz);
  trackLine.geometry.setCoordinates([]);
  showBuildings(); flyTo(z); startWatch(); renderSide();
  if (!z.buildings) toast('В зоне не посчитаны дома — авто-засчёт не работает, считай кнопками');
}
function startWatch() {
  stopWatch();
  if (!navigator.geolocation) { toast('Геолокация недоступна'); return; }
  geoId = navigator.geolocation.watchPosition(
    p => onPos([p.coords.longitude, p.coords.latitude], p.coords.accuracy),
    e => toast('GPS: ' + e.message),
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
}
function stopWatch() { if (geoId != null) navigator.geolocation.clearWatch(geoId); geoId = null; }
function onPos(c, acc) {
  const sh = S.active; if (!sh) return;
  if (acc && acc > 80) return;   // слишком неточная точка
  const last = sh.track.at(-1);
  if (!last || distM(last, c) >= 5) sh.track.push([+c[0].toFixed(6), +c[1].toFixed(6), Date.now()]);
  trackLine.geometry.setCoordinates(sh.track.map(p => [p[0], p[1]]));
  if (!meMark) { meMark = new ymaps.Placemark(c, { hintContent: 'Промоутер' }, { preset: 'islands#redPersonIcon' }); map.geoObjects.add(meMark); }
  else meMark.geometry.setCoordinates(c);
  const z = zoneById(sh.zoneId);
  if (z?.buildings) {
    const vis = new Set(sh.visited), r = S.settings.visitRadius;
    for (const b of z.buildings) {
      if (!vis.has(b.i) && distM(b.c, c) <= r) {
        sh.visited.push(b.i); vis.add(b.i);
        bm.objects.setObjectOptions(b.i, { preset: 'islands#greenCircleDotIcon' });
      }
    }
  }
  save();
  if (tab === 'shift') renderSide();
}
function finishShift() {
  const sh = S.active; if (!sh) return;
  stopWatch(); stopDemo();
  const t = shiftTotals(sh), z = zoneById(sh.zoneId);
  const rec = {
    ...sh, end: Date.now(), zoneName: z?.name || '?',
    totals: { leaflets: t.leaflets, cards: t.cards, posters: t.posters }, pay: t.pay, km: trackKm(sh.track),
    rates: { ...S.settings.rates }, houses: sh.visited.length, housesTotal: z?.buildings?.length || 0,
  };
  S.shifts.push(rec);
  if (z) {
    z.done = { ...rec.totals };
    z.status = z.plan.leaflets && rec.totals.leaflets < z.plan.leaflets * 0.9 ? 'partial' : 'done';
    refreshZone(z);
  }
  S.active = null;
  if (meMark) { map.geoObjects.remove(meMark); meMark = null; }
  trackLine.geometry.setCoordinates([]);
  save(); showBuildings(); renderSide();
  toast(`Смена закрыта: ${money(rec.pay)}`);
}
function abortShift() {
  if (!S.active || !confirm('Отменить смену без сохранения?')) return;
  stopWatch(); stopDemo();
  const z = zoneById(S.active.zoneId); if (z) { z.status = 'free'; refreshZone(z); }
  S.active = null;
  if (meMark) { map.geoObjects.remove(meMark); meMark = null; }
  trackLine.geometry.setCoordinates([]);
  save(); showBuildings(); renderSide();
}
// Демо: «проходим» по домам зоны (ближайший сосед), чтобы показать заказчику без телефона.
function startDemo() {
  const sh = S.active, z = sh && zoneById(sh.zoneId); if (!z) return;
  stopWatch(); stopDemo();
  let pts = [];
  if (z.buildings?.length) {
    const rest = z.buildings.map(b => b.c);
    let cur = rest.splice(0, 1)[0]; pts.push(cur);
    while (rest.length) {
      let bi = 0, bd = Infinity;
      rest.forEach((p, i) => { const d = distM(cur, p); if (d < bd) { bd = d; bi = i; } });
      cur = rest.splice(bi, 1)[0]; pts.push(cur);
    }
  } else pts = z.coords.concat([z.coords[0]]);
  const path = [];   // точки каждые ~12 м
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], n = Math.max(1, Math.ceil(distM(a, b) / 12));
    for (let k = 0; k < n; k++) path.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  path.push(pts.at(-1));
  let i = 0;
  demoT = setInterval(() => { if (i >= path.length) { stopDemo(); toast('Демо-проход закончен'); return; } onPos(path[i++], 5); }, 60);
  toast('Демо-проход запущен');
}
function stopDemo() { if (demoT) clearInterval(demoT); demoT = null; }

/* ---------- боковая панель ---------- */
function renderSide() {
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  const P = $('#panel');
  const st = P.scrollTop;
  P.innerHTML = ({ zones: tabZones, cut: tabCut, shift: tabShift, pay: tabPay, set: tabSet })[tab]();
  P.scrollTop = st;
  $('#promoters').innerHTML = [...new Set([...S.zones.map(z => z.promoter), ...S.shifts.map(s => s.promoter)].filter(Boolean))]
    .map(n => `<option value="${esc(n)}">`).join('');
}
let zq = '', zf = '';
function tabZones() {
  const n = S.settings.norm;
  const list = S.zones.filter(z => (!zf || z.status === zf) && (!zq || z.name.toLowerCase().includes(zq.toLowerCase()) || (z.promoter || '').toLowerCase().includes(zq.toLowerCase())));
  const withPlan = S.zones.filter(z => z.plan.leaflets);
  const inNorm = withPlan.filter(z => devClass(z.plan.leaflets, zNorm(z)) === 'ok').length;
    let h = `<div class="row"><input id="zq" placeholder="Поиск: зона или промоутер" value="${esc(zq)}">
    <select id="zf" style="width:130px"><option value="">Все</option>${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${zf === k ? 'selected' : ''}>${v.t}</option>`).join('')}</select></div>`;
  h += `<div class="stats">Зон: <b>${S.zones.length}</b> · в норме ±${S.settings.tolerance}% (многоэтажки ${fmt(n.leaflets)}, частный сектор ${fmt(S.settings.normPrivate)}): <b>${inNorm}</b> из ${withPlan.length}</div>`;
  if (!S.zones.length) {
    h += `<p class="hint">Зон пока нет. Варианты:<br>1) «Настройки» → «Импорт GeoJSON» — выгрузка из Конструктора Яндекс Карт;<br>2) «Нарезка» → нарисовать район → нарезать маршруты по ${fmt(n.leaflets)} листовок.</p>`;
    return h;
  }
  h += `<div class="list">` + list.map(z => {
    const col = zoneColor(z);
    return `<div class="zi ${z.id === sel ? 'sel' : ''}" data-act="sel" data-id="${z.id}">
      <input type="checkbox" data-act="chk" data-id="${z.id}" ${checked.has(z.id) ? 'checked' : ''} title="Отметить для перенарезки">
      <span class="dot" style="background:${col.fill}"></span>
      <span class="nm">${esc(z.name)}<br><small>${STATUS[z.status].t}${z.promoter ? ' · ' + esc(z.promoter) : ''} · ${z.kind === 'private' ? 'частный сектор' : `виз ${z.plan.cards} · раскл ${z.plan.posters}`}</small></span>
      <span class="num ${devClass(z.plan.leaflets, zNorm(z))}">${z.plan.leaflets ? fmt(z.plan.leaflets) : '?'}</span></div>`;
  }).join('') + `</div>`;
  if (checked.size) h += `<div class="btns"><button class="b primary" data-act="recutChecked">Перенарезать отмеченные (${checked.size}) по ${fmt(n.leaflets)}</button><button class="b" data-act="unchk">Снять отметки</button></div>`;
  const z = zoneById(sel);
  if (!z) return h + `<p class="hint">Нажми на зону на карте или в списке. Галочками отметь соседние зоны, чтобы перенарезать их ровно по ${fmt(n.leaflets)} листовок.</p>`;
  const a = z.buildings ? z.buildings.filter(b => b.t === 'a').length : 0;
  h += `<div class="card"><h3>${esc(z.name)}</h3>
    <label>Название<input data-f="name" value="${esc(z.name)}"></label>
    <div class="grid3">
      <label>Листовки<input type="number" data-f="plan.leaflets" value="${z.plan.leaflets}"></label>
      <label>Визитки<input type="number" data-f="plan.cards" value="${z.plan.cards}"></label>
      <label>Расклейка<input type="number" data-f="plan.posters" value="${z.plan.posters}"></label>
    </div>
    <div class="grid2">
      <label>Статус<select data-f="status">${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${z.status === k ? 'selected' : ''}>${v.t}</option>`).join('')}</select></label>
      <label>Промоутер<input data-f="promoter" list="promoters" value="${esc(z.promoter)}"></label>
    </div>
    <p class="hint">${z.buildings ? `Домов: ${z.buildings.length} (многокв. ${a}, частных ${z.buildings.length - a}).` : 'Дома не посчитаны.'}
    ${z.planOld ? ` Было в карте: ${fmt(z.planOld.leaflets)}.` : ''}${z.desc ? `<br>Описание из Конструктора: ${esc(z.desc).slice(0, 200)}` : ''}</p>
    <div class="btns">
      <button class="b" data-act="count">Посчитать дома (OSM)</button>
      <button class="b" data-act="recut">Перенарезать по ${fmt(n.leaflets)}</button>
      <button class="b" data-act="shape">${editingId === z.id ? 'Сохранить границы' : 'Править границы'}</button>
      <button class="b primary" data-act="toShift">Начать смену</button>
      <button class="b danger" data-act="del">Удалить</button>
    </div></div>`;
  return h;
}
function tabCut() {
  const n = S.settings.norm;
  let h = `<h3>Нарезка маршрутов</h3>
    <p class="hint">Берём жилые дома из OpenStreetMap, считаем квартиры (= листовки в ящики) и подъезды (= расклейка),
    и делим область на компактные маршруты примерно по ${fmt(n.leaflets)} листовок.</p>
    <div class="grid2"><label>Листовок на маршрут<input type="number" id="tgt" value="${n.leaflets}"></label>
    <label>Префикс названий<input id="pfx" value="М"></label></div>
    <div class="btns">
      ${cut?.drawing ? `<button class="b primary" data-act="endDraw">Готово</button>` : `<button class="b" data-act="draw">Нарисовать область</button>`}
      <button class="b" data-act="cutChecked" ${checked.size ? '' : 'disabled'}>Отмеченные зоны (${checked.size})</button>
      <button class="b" data-act="cutSel" ${sel ? '' : 'disabled'}>Выбранная зона</button>
    </div>`;
  if (cut?.info) h += `<div class="stats">${esc(cut.info)}</div>`;
  if (cut?.rings && !cut.drawing) h += `<div class="btns"><button class="b primary" data-act="runCut" ${cut.busy ? 'disabled' : ''}>${cut.busy ? 'Считаю…' : 'Посчитать дома и нарезать'}</button><button class="b" data-act="cancelCut">Сбросить</button></div>`;
  if (cut?.preview) {
    h += `<table class="t"><tr><th>№</th><th>Листовки</th><th>Визитки</th><th>Расклейка</th><th>Домов</th></tr>` +
      cut.preview.map((p, i) => `<tr><td>${i + 1}</td><td><span class="num ${devClass(p.plan.leaflets, n.leaflets)}">${fmt(p.plan.leaflets)}</span></td><td>${p.plan.cards}</td><td><span class="num ${devClass(p.plan.posters, n.posters)}">${p.plan.posters}</span></td><td>${p.buildings.length}</td></tr>`).join('') + `</table>`;
    if (cut.srcIds.length) h += `<label><input type="checkbox" id="repl" checked> Заменить исходные зоны (${cut.srcIds.length})</label>`;
    h += `<div class="btns"><button class="b primary" data-act="applyCut">Сохранить маршруты</button></div>`;
  }
  h += `<details><summary>Как считается</summary>
    <p>Берём только многоквартирные дома от ${S.settings.minLevels} этажей${S.settings.includePrivate ? ' и частный сектор' : ', частный сектор не берём'}. Магазины, киоски, кафе, офисы, школы, гаражи — нет.</p>
    <p>Листовки = квартиры: из тега building:flats, иначе площадь дома × этажность / ${S.settings.m2PerFlat} м².</p>
    <p>Подъезды ≈ квартиры / (этажи × ${S.settings.flatsPerFloorEntrance}). Расклейка — ${n.posters} на ${fmt(n.leaflets)} листовок, 1 на подъезд.
    Визитки — ${n.cards} на ${fmt(n.leaflets)} листовок, не больше ${S.settings.cardsPerEntrance} на подъезд (2 у домофона, 2 на видном месте, в лифт, на стенд).</p>
    <p>Нежилое (гаражи, магазины, школы, сараи) не считается. Данные OSM неполные — если знаешь точно, нажми на точку дома и впиши «квартиры/подъезды».</p>
    <p>Деление по кварталам: крупные улицы, ж/д и реки — границы, которые маршрут не переходит; третьестепенные улицы — только если иначе не набрать норму.
    Маршрут набирается от края области по ближайшим домам, потом соседние маршруты обмениваются домами на границе, чтобы у всех было ≈ норма.
    Граница зоны проходит посередине улицы между домами, зоны не перекрываются.</p></details>`;
  return h;
}
function tabShift() {
  const sh = S.active;
  if (!sh) {
    const opts = S.zones.slice().sort((a, b) => a.name.localeCompare(b.name, 'ru'))
      .map(z => `<option value="${z.id}" ${z.id === sel ? 'selected' : ''}>${esc(z.name)} — ${fmt(z.plan.leaflets)} лист. (${STATUS[z.status].t})</option>`).join('');
    return `<h3>Новая смена</h3>
      <label>Маршрут<select id="shz">${opts || '<option value="">— нет зон —</option>'}</select></label>
      <label>Промоутер<input id="shp" list="promoters" value="${esc(zoneById(sel)?.promoter || '')}"></label>
      <div class="btns"><button class="b primary" data-act="start">Начать смену</button></div>
      <p class="hint">На телефоне разреши геолокацию. Дом засчитывается сам, когда трек прошёл ближе ${S.settings.visitRadius} м
      (листовки = его квартиры, расклейка = подъезды). Кнопками ± можно поправить.</p>`;
  }
  const z = zoneById(sh.zoneId), t = shiftTotals(sh), n = z?.plan || S.settings.norm, r = S.settings.rates;
  const pct = n.leaflets ? Math.min(100, t.leaflets / n.leaflets * 100) : 0;
  const ctr = (k, title, v, auto, rate) => `<div class="counter"><div>${title}<div class="v">${fmt(v)}</div>
    <small class="hint">${auto != null ? `авто ${fmt(auto)} · ` : ''}план ${fmt(n[k])} · ${rate} ₽/шт</small></div>
    <div class="pm"><button data-act="m" data-k="${k}" data-d="-10">−10</button><button data-act="m" data-k="${k}" data-d="-1">−1</button><button data-act="m" data-k="${k}" data-d="1">+1</button><button data-act="m" data-k="${k}" data-d="10">+10</button></div></div>`;
  return `<h3>${esc(z?.name || '?')} · ${esc(sh.promoter)}</h3>
    <div class="stats">Время <b id="shtime">${fmtDur(Date.now() - sh.start)}</b> · пройдено <b>${trackKm(sh.track).toFixed(2)} км</b>
    · домов ${sh.visited.length}${z?.buildings ? ' из ' + z.buildings.length : ''} · подъездов пройдено ${t.entr}${demoT ? ' · демо' : geoId != null ? ' · GPS вкл' : ''}</div>
    <div class="card">
      ${ctr('leaflets', 'Листовки', t.leaflets, t.autoL, r.leaflet)}
      ${ctr('cards', 'Визитки', t.cards, null, r.card)}
      ${ctr('posters', 'Расклейка', t.posters, null, r.poster)}
    </div>
    <div>Маршрут выполнен на ${Math.round(pct)}%<div class="bar"><i style="width:${pct}%"></i></div></div>
    <p>Заработано за смену:<br><span class="pay">${money(t.pay)}</span></p>
    <div class="btns">
      <button class="b primary" data-act="finish">Завершить смену</button>
      ${demoT ? `<button class="b" data-act="stopDemo">Стоп демо</button>` : `<button class="b" data-act="demo">Демо-проход</button>`}
      ${geoId == null && !demoT ? `<button class="b" data-act="gps">Включить GPS</button>` : ''}
      <button class="b danger" data-act="abort">Отменить</button>
    </div>`;
}
function tabPay() {
  if (!S.shifts.length) return `<h3>Зарплата</h3><p class="hint">Закрытых смен пока нет.</p>`;
  const by = {};
  for (const s of S.shifts) {
    const o = by[s.promoter] ||= { n: 0, l: 0, c: 0, p: 0, pay: 0 };
    o.n++; o.l += s.totals.leaflets; o.c += s.totals.cards; o.p += s.totals.posters; o.pay += s.pay;
  }
  const d = ts => new Date(ts).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return `<h3>По промоутерам</h3><table class="t"><tr><th>Промоутер</th><th>Смен</th><th>Лист.</th><th>Виз.</th><th>Раскл.</th><th>₽</th></tr>` +
    Object.entries(by).map(([k, o]) => `<tr><td>${esc(k)}</td><td>${o.n}</td><td>${fmt(o.l)}</td><td>${fmt(o.c)}</td><td>${fmt(o.p)}</td><td><b>${money(o.pay)}</b></td></tr>`).join('') + `</table>
    <h3>Смены</h3><table class="t"><tr><th>Дата</th><th class="l">Кто / зона</th><th>Лист.</th><th>Дома</th><th>км</th><th>₽</th><th></th></tr>` +
    S.shifts.slice().reverse().map(s => `<tr><td>${d(s.start)}</td><td class="l">${esc(s.promoter)}<br><small class="hint">${esc(s.zoneName)} · ${fmtDur(s.end - s.start)}</small></td>
      <td>${fmt(s.totals.leaflets)}</td><td>${s.houses}/${s.housesTotal || '—'}</td><td>${s.km.toFixed(1)}</td><td><b>${money(s.pay)}</b></td>
      <td><button class="b" data-act="showTrack" data-id="${s.id}" title="Показать трек">⌖</button> <button class="b danger" data-act="delShift" data-id="${s.id}" title="Удалить">×</button></td></tr>`).join('') +
    `</table><div class="btns"><button class="b" data-act="csv">Скачать CSV (Excel)</button></div>`;
}
function tabSet() {
  const s = S.settings;
  const inp = (path, val, step = 1) => `<input type="number" step="${step}" data-s="${path}" value="${val}">`;
  return `<h3>Норма маршрута</h3>
    <div class="grid3"><label>Листовки${inp('norm.leaflets', s.norm.leaflets)}</label><label>Визитки${inp('norm.cards', s.norm.cards)}</label><label>Расклейка${inp('norm.posters', s.norm.posters)}</label></div>
    <label>Частный сектор: домов (листовок) на маршрут${inp('normPrivate', s.normPrivate)}</label>
    <label>Допуск «в норме», %${inp('tolerance', s.tolerance)}</label>
    <h3>Ставки, ₽ за штуку</h3>
    <div class="grid3"><label>Листовка${inp('rates.leaflet', s.rates.leaflet, 0.01)}</label><label>Визитка${inp('rates.card', s.rates.card, 0.01)}</label><label>Расклейка${inp('rates.poster', s.rates.poster, 0.01)}</label></div>
    <p class="hint">Маршрут по норме = ${money(calcPay({ leaflets: s.norm.leaflets, cards: s.norm.cards, posters: s.norm.posters }, s.rates))}</p>
    <h3>GPS и оценка домов</h3>
    <div class="grid2"><label>Радиус засчёта дома, м${inp('visitRadius', s.visitRadius)}</label><label>Этажей по умолчанию${inp('defaultLevels', s.defaultLevels)}</label>
    <label>м² на квартиру${inp('m2PerFlat', s.m2PerFlat)}</label><label>Квартир на этаже в подъезде${inp('flatsPerFloorEntrance', s.flatsPerFloorEntrance, 0.1)}</label>
    <label>Визиток на подъезд, макс.${inp('cardsPerEntrance', s.cardsPerEntrance)}</label></div>
    <label>Брать дома от этажей${inp('minLevels', s.minLevels)}</label>
    <label><input type="checkbox" data-s="includePrivate" ${s.includePrivate ? 'checked' : ''}> Брать частный сектор (1 листовка на дом)</label>
    <label><input type="checkbox" data-s="labels" ${s.labels ? 'checked' : ''}> Цифры листовок на карте</label>
    <h3>Данные</h3>
    <div class="btns">
      <button class="b" data-act="preset">Загрузить готовые зоны Омска (многоэтажки + частный сектор)</button>
      <button class="b" data-act="impGeo">Импорт GeoJSON (из Конструктора)</button>
      <button class="b" data-act="expGeo" ${S.zones.length ? '' : 'disabled'}>Экспорт GeoJSON (в Конструктор)</button>
      <button class="b" data-act="backup">Резервная копия</button>
      <button class="b" data-act="restore">Восстановить</button>
      <button class="b danger" data-act="wipe">Очистить всё</button>
    </div>
    <p class="hint">Конструктор Яндекс Карт → карта → «Экспорт» → GeoJSON. Числа из описания зон («Листовки: 1700…» или просто «1700») подхватываются.
    Все данные хранятся в этом браузере.</p>
    <p class="hint">Ключ Яндекс Карт: ${CFG.yandexApiKey ? 'задан' : 'не задан (впиши в web/config.js)'}.</p>`;
}

/* ---------- действия ---------- */
const ACT = {
  sel: el => selectZone(el.dataset.id),
  chk: el => { el.checked ? checked.add(el.dataset.id) : checked.delete(el.dataset.id); renderSide(); },
  unchk: () => { checked.clear(); renderSide(); },
  recutChecked: () => { if (cutFromZones([...checked])) { tab = 'cut'; runCut(); } },
  count: () => countZone(zoneById(sel)),
  recut: () => { if (cutFromZones([sel])) { tab = 'cut'; runCut(); } },
  shape: () => startEditShape(zoneById(sel)),
  toShift: () => { tab = 'shift'; renderSide(); },
  del: () => {
    const z = zoneById(sel); if (!z || !confirm(`Удалить зону «${z.name}»?`)) return;
    S.zones = S.zones.filter(x => x.id !== z.id); checked.delete(z.id); sel = null;
    save(); renderZones(); showBuildings(); renderSide();
  },
  draw: () => startDraw(),
  endDraw: () => endDraw(),
  cutChecked: () => { cutFromZones([...checked]); renderSide(); },
  cutSel: () => { cutFromZones([sel]); renderSide(); },
  runCut: () => runCut(),
  cancelCut: () => { cut = null; previewCol.removeAll(); clearDraw(); renderSide(); },
  applyCut: () => applyCut(),
  start: () => startShift($('#shz').value, $('#shp').value.trim()),
  m: el => { S.active.manual[el.dataset.k] += +el.dataset.d; save(); renderSide(); },
  finish: () => finishShift(),
  abort: () => abortShift(),
  demo: () => { startDemo(); renderSide(); },
  stopDemo: () => { stopDemo(); renderSide(); },
  gps: () => { startWatch(); renderSide(); },
  showTrack: el => {
    const s = S.shifts.find(x => x.id === el.dataset.id); if (!s || S.active) return;
    trackLine.geometry.setCoordinates(s.track.map(p => [p[0], p[1]]));
    if (s.track.length > 1) map.setBounds(trackLine.geometry.getBounds(), { zoomMargin: 40 });
  },
  delShift: el => { if (!confirm('Удалить смену?')) return; S.shifts = S.shifts.filter(x => x.id !== el.dataset.id); save(); renderSide(); },
  csv: () => {
    const rows = [['Начало', 'Конец', 'Промоутер', 'Зона', 'Листовки', 'Визитки', 'Расклейка', 'Домов', 'км', 'Сумма ₽']]
      .concat(S.shifts.map(s => [new Date(s.start).toLocaleString('ru-RU'), new Date(s.end).toLocaleString('ru-RU'), s.promoter, s.zoneName,
        s.totals.leaflets, s.totals.cards, s.totals.posters, s.houses, s.km.toFixed(2).replace('.', ','), String(s.pay).replace('.', ',')]));
    download('smeny.csv', '﻿' + rows.map(r => r.map(v => `"${String(v).replace(/"/g, '""')}"`).join(';')).join('\r\n'), 'text/csv');
  },
  preset: () => loadPreset(true),
  impGeo: () => $('#fileGeo').click(),
  expGeo: () => exportGeo(),
  backup: () => download(`promo-tracker_${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(S)),
  restore: () => $('#fileBackup').click(),
  wipe: () => {
    if (!confirm('Удалить все зоны и смены из этого браузера?')) return;
    stopWatch(); stopDemo();
    S = { settings: S.settings, zones: [], shifts: [], active: null }; sel = null; checked.clear();
    save(); renderZones(); showBuildings(); renderSide();
  },
};

function setPath(obj, path, val) {
  const ks = path.split('.'); let o = obj;
  for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]];
  o[ks.at(-1)] = val;
}

function bindUI() {
  $('#tabs').addEventListener('click', e => {
    const b = e.target.closest('button[data-tab]'); if (!b) return;
    tab = b.dataset.tab; renderSide();
  });
  const P = $('#panel');
  P.addEventListener('click', e => {
    const el = e.target.closest('[data-act]'); if (!el) return;
    const f = ACT[el.dataset.act]; if (f) f(el, e);
  });
  P.addEventListener('input', e => {
    if (e.target.id === 'zq') { zq = e.target.value; const pos = e.target.selectionStart; renderSide(); const q = $('#zq'); q.focus(); q.setSelectionRange(pos, pos); }
  });
  P.addEventListener('change', e => {
    const el = e.target;
    if (el.id === 'zf') { zf = el.value; renderSide(); return; }
    if (el.dataset.f) {
      const z = zoneById(sel); if (!z) return;
      const v = el.type === 'number' ? (+el.value || 0) : el.value;
      setPath(z, el.dataset.f, v);
      save(); refreshZone(z); renderSum(); renderSide();
    }
    if (el.dataset.s) {
      setPath(S.settings, el.dataset.s, el.type === 'checkbox' ? el.checked : (+el.value || 0));
      save(); S.zones.forEach(refreshZone); renderSide();
    }
  });
  $('#fileGeo').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const n = importGeo(JSON.parse(await f.text()));
      save(); renderZones(); toast(`Импортировано зон: ${n}`);
      if (n && zoneCol.getLength()) map.setBounds(zoneCol.getBounds(), { checkZoomRange: true, zoomMargin: 30 });
      tab = 'zones'; renderSide();
    } catch (err) { toast('Не удалось прочитать файл: ' + err.message); }
  });
  $('#fileBackup').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try {
      const s = JSON.parse(await f.text());
      if (!Array.isArray(s.zones)) throw new Error('не похоже на копию промо-трекера');
      stopWatch(); stopDemo();
      s.settings = deepMerge(structuredClone(DEF_SETTINGS), s.settings || {}); s.shifts ||= []; s.active = null;
      S = s; sel = null; save(); renderZones(); showBuildings(); renderSide(); toast('Восстановлено');
    } catch (err) { toast('Ошибка: ' + err.message); }
  });
  setInterval(() => { const el = $('#shtime'); if (el && S.active) el.textContent = fmtDur(Date.now() - S.active.start); }, 1000);
}

bindUI();
renderSide();
renderSum();
loadYmaps().then(() => { initMap(); if ((S.presetVer || 0) < PRESET_VER && (!S.zones.length || S.presetLoaded)) loadPreset(false); else attachPresetBuildings(); }).catch(e => {
  $('#map').innerHTML = `<div class="maploading">Карта не загрузилась: ${esc(e.message)}.<br>Проверь интернет и ключ в web/config.js</div>`;
});
