/**
 * Ядро Fong Dither — строго по «fong-dither-guide.md».
 *
 * Клетка 10 × 10, элемент по центру клетки, 8 размеров (b × 1,125), скругление 0,4 × высоты,
 * тон из яркости (lum^γ), размер из заполненности, полоски — только по горизонтали,
 * только одного тона и только при b ≥ 5.
 */

export const CELL = 10;
export const SUB = 4; // подвыборка 4 × 4 пикселя на клетку
export const STEP = 1.125; // шаг размера
// Скругление — доля от максимального (половина высоты): 1 = капсула, 0,6 = 60 % (по умолчанию).
// Канон гайда 0,4 × высоты соответствует 0,8 на этой шкале.
export const ROUNDNESS = 0.6;

export const FONG_TONES = ['#0E2A5C', '#163E85', '#1849A3', '#3B8CFF', '#9CC4FF', '#E2EEFF']; // d1…d6

export interface Background {
  id: string;
  name: string;
  color: string;
  off: string; // «выключенные» точки
  minTone: number; // на синей плашке d1 сливается с фоном
}

export const BACKGROUNDS: Background[] = [
  { id: 'navy', name: 'Синяя плашка', color: '#0E2A5C', off: '#143370', minTone: 2 },
  { id: 'page', name: 'Тёмная страница', color: '#141414', off: '#0E1016', minTone: 1 },
  { id: 'none', name: 'Прозрачный', color: 'transparent', off: '#143370', minTone: 1 },
];

export interface DitherParams {
  cols: number;
  rows: number;
  gamma: number; // степень для яркости, по гайду 1,6
  minTone: number; // 1…6
  maxTone: number; // 1…6
  exposure: number; // −1…1, сдвиг яркости до квантования
  contrast: number; // 0…2
  invert: boolean;
  sizeMode: 'coverage' | 'luminance' | 'mix';
  sizeBias: number; // −3…3 — сдвиг уровня b
  minSize: number; // 1…8: мельче не рисуем
  threshold: number; // порог пустой клетки по заполненности (гайд: 0,5 пикселя из 16)
  stripes: boolean;
  roundness: number; // 0…1, доля от h/2
  maxStripe: number; // 0 = без ограничения
  fade: number; // 0…1: затухание к краям холста (мельчание + потемнение)
  bayer: number; // 0…1: упорядоченный дизер между тонами
  hidden: boolean[]; // скрытые тоны (6 шт.)
  contour: number; // 0 = весь холст; N = обводка силуэта шириной N клеток
  contourSmooth: number; // 0…4: сглаживание силуэта, клеток
  contourSense: number; // 0 = авто (Оцу), иначе порог отличия от фона 0…1
  contourColor: 'layers' | 'luminance'; // тон по слоям обводки или по яркости фото
  lumOffset?: ((c: number, r: number) => number) | null; // анимация: сдвиг яркости по клетке
}

export const DEFAULTS: DitherParams = {
  cols: 72,
  rows: 48,
  gamma: 1.6,
  minTone: 2,
  maxTone: 6,
  exposure: 0,
  contrast: 1,
  invert: false,
  sizeMode: 'coverage',
  sizeBias: 0,
  minSize: 1,
  threshold: 0.5,
  stripes: true,
  roundness: ROUNDNESS,
  maxStripe: 0,
  fade: 0,
  bayer: 0,
  hidden: [false, false, false, false, false, false],
  contour: 0,
  contourSmooth: 1,
  contourSense: 0,
  contourColor: 'layers',
};

export interface Grid {
  cols: number;
  rows: number;
  tone: Uint8Array; // 0 = пусто, 1…6
  size: Uint8Array; // 0 или 1…8
}

export interface Element {
  x: number;
  y: number;
  w: number;
  h: number;
  r: number;
  tone: number; // 1…6
}

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16 - 0.5);

/**
 * Пиксели RGBA размером cols*SUB × rows*SUB → сетка тонов и размеров.
 * flipY — для буфера WebGL, он перевёрнут по вертикали.
 */
export function buildGrid(px: Uint8Array | Uint8ClampedArray, p: DitherParams, flipY = false): Grid {
  if (p.contour > 0) return buildContourGrid(px, p, flipY);
  const { cols, rows } = p;
  const W = cols * SUB;
  const H = rows * SUB;
  const n = SUB * SUB;
  const tone = new Uint8Array(cols * rows);
  const size = new Uint8Array(cols * rows);
  const covA = new Float32Array(cols * rows);
  const lumA = new Float32Array(cols * rows);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let cov = 0;
      let lum = 0;
      for (let y = 0; y < SUB; y++) {
        const row = flipY ? H - 1 - (r * SUB + y) : r * SUB + y;
        for (let x = 0; x < SUB; x++) {
          const i = (row * W + c * SUB + x) * 4;
          const a = px[i + 3] / 255;
          if (a < 0.05) continue;
          cov += a;
          lum += ((0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]) / 255) * a;
        }
      }
      const k = r * cols + c;
      covA[k] = cov;
      lumA[k] = cov > 0 ? lum / cov : 0;
    }
  }


  const lo = Math.max(1, Math.min(p.minTone, p.maxTone));
  const hi = Math.max(lo, p.maxTone);
  const span = hi - lo; // сколько ступеней над минимальным тоном (гайд: 6 − 2 + 1 → ×5 с min)

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      const cov = covA[k];
      if (cov < p.threshold) continue;

      // затухание к краям холста: 0 в центре → 1 у края
      let edge = 0;
      if (p.fade > 0) {
        const dx = Math.min(c + 0.5, cols - c - 0.5) / (cols / 2);
        const dy = Math.min(r + 0.5, rows - r - 0.5) / (rows / 2);
        const d = Math.min(dx, dy); // 0 у края, 1 в центре
        edge = Math.max(0, 1 - d / (p.fade * 0.9 + 0.0001));
        edge = edge * edge;
      }

      let l = lumA[k];
      if (p.invert) l = 1 - l;
      l = (l - 0.5) * p.contrast + 0.5 + p.exposure;
      if (p.lumOffset) l += p.lumOffset(c, r);
      l = Math.max(0, Math.min(1, l));
      l *= 1 - edge * 0.85;

      // Тон: tone = min + floor(lum^γ × 5), как в гайде (при узком диапазоне — × число ступеней)
      let tv = Math.pow(l, p.gamma) * Math.min(5, span + 1);
      if (p.bayer > 0) tv += BAYER4[(r % 4) * 4 + (c % 4)] * p.bayer;
      let t = lo + Math.floor(Math.max(0, tv));
      t = Math.min(hi, t);

      // Размер: из заполненности, яркости или смеси
      const covN = cov / n;
      let s: number;
      if (p.sizeMode === 'coverage') s = covN;
      else if (p.sizeMode === 'luminance') s = Math.min(covN, 0.15 + 0.85 * Math.pow(l, 0.8));
      else s = covN * (0.35 + 0.65 * Math.pow(l, 0.7));
      s *= 1 - edge;
      let b = Math.round(s * 8) + p.sizeBias;
      if (b < 1 && s > 0.02 && edge < 1) b = 1;
      b = Math.max(0, Math.min(8, b));
      if (b < p.minSize) continue;
      if (p.hidden[t - 1]) continue;

      tone[k] = t;
      size[k] = b;
    }
  }
  return { cols, rows, tone, size };
}

/**
 * Режим «Контур»: находит силуэт главного объекта и обводит его полосой клеток.
 *  1. По каждой клетке — средний цвет и непрозрачность.
 *  2. Силуэт: если у картинки есть прозрачность (3D, PNG без фона) — по альфе;
 *     иначе фон = медианный цвет по краю кадра, объект = всё, что заметно отличается от фона
 *     (порог по методу Оцу или вручную).
 *  3. Чистка: сглаживание, удаление мелких пятен, заливка дыр.
 *  4. Обводка по центру границы силуэта: половина снаружи, половина внутри.
 *     Тон — по слоям (снаружи светлее, внутрь темнее) или по яркости фото.
 */
export function buildContourGrid(px: Uint8Array | Uint8ClampedArray, p: DitherParams, flipY = false): Grid {
  const { cols, rows } = p;
  const N = cols * rows;
  const W = cols * SUB;
  const H = rows * SUB;
  const R = new Float32Array(N);
  const G = new Float32Array(N);
  const B = new Float32Array(N);
  const A = new Float32Array(N);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      for (let y = 0; y < SUB; y++) {
        const row = flipY ? H - 1 - (r * SUB + y) : r * SUB + y;
        for (let x = 0; x < SUB; x++) {
          const i = (row * W + c * SUB + x) * 4;
          const a = px[i + 3] / 255;
          sr += px[i] * a; sg += px[i + 1] * a; sb += px[i + 2] * a; sa += a;
        }
      }
      const k = r * cols + c;
      A[k] = sa / (SUB * SUB);
      if (sa > 0) { R[k] = sr / sa / 255; G[k] = sg / sa / 255; B[k] = sb / sa / 255; }
    }

  // --- силуэт
  let mask: Float32Array = new Float32Array(N);
  let transparent = 0;
  for (let k = 0; k < N; k++) if (A[k] < 0.5) transparent++;
  if (transparent > N * 0.02) {
    for (let k = 0; k < N; k++) mask[k] = A[k];
  } else {
    // фон — медиана цвета по краю кадра
    const br: number[] = [], bg: number[] = [], bb: number[] = [];
    for (let k = 0; k < N; k++) {
      const r = (k / cols) | 0, c = k % cols;
      if (r === 0 || c === 0 || r === rows - 1 || c === cols - 1) { br.push(R[k]); bg.push(G[k]); bb.push(B[k]); }
    }
    const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1];
    const r0 = med(br), g0 = med(bg), b0 = med(bb);
    const d = new Float32Array(N);
    for (let k = 0; k < N; k++) d[k] = Math.hypot(R[k] - r0, G[k] - g0, B[k] - b0) / Math.sqrt(3);
    const t = p.contourSense > 0 ? p.contourSense : otsu(d);
    for (let k = 0; k < N; k++) mask[k] = d[k] > t ? 1 : 0;
  }
  if (p.contourSmooth > 0) mask = boxBlur(mask, cols, rows, Math.round(p.contourSmooth));
  const inside = new Uint8Array(N);
  for (let k = 0; k < N; k++) inside[k] = mask[k] >= 0.5 ? 1 : 0;
  cleanMask(inside, cols, rows, Math.max(4, (N * 0.002) | 0));

  // --- обводка
  const fin = new Float32Array(N);
  const fout = new Float32Array(N);
  for (let k = 0; k < N; k++) { fin[k] = inside[k]; fout[k] = 1 - inside[k]; }
  const dIn = edgeDistance(fin, cols, rows, 0.5); // внутри: 1 у самой границы
  const dOut = edgeDistance(fout, cols, rows, 0.5); // снаружи: 1 у самой границы
  const w = p.contour;
  const wOut = Math.floor(w / 2);
  const wIn = w - wOut;
  const lo = Math.max(1, Math.min(p.minTone, p.maxTone));
  const hi = Math.max(lo, p.maxTone);
  const tone = new Uint8Array(N);
  const size = new Uint8Array(N);
  for (let k = 0; k < N; k++) {
    let layer = -1;
    if (inside[k] && dIn[k] <= wIn) layer = wOut + dIn[k] - 1;
    else if (!inside[k] && dOut[k] <= wOut) layer = wOut - dOut[k];
    if (layer < 0) continue;
    let t: number;
    const off = p.lumOffset ? p.lumOffset(k % cols, (k / cols) | 0) : 0;
    if (p.contourColor === 'layers') {
      t = w > 1 ? Math.round(hi - (layer / (w - 1)) * (hi - lo) + off * (hi - lo + 1)) : hi;
      t = Math.max(lo, Math.min(hi, t));
    } else {
      let l = 0.2126 * R[k] + 0.7152 * G[k] + 0.0722 * B[k];
      if (p.invert) l = 1 - l;
      l = Math.max(0, Math.min(1, (l - 0.5) * p.contrast + 0.5 + p.exposure + off));
      t = Math.min(hi, lo + Math.floor(Math.pow(l, p.gamma) * Math.min(5, hi - lo + 1)));
    }
    if (p.hidden[t - 1]) continue;
    tone[k] = t;
    size[k] = Math.max(1, Math.min(8, 8 + p.sizeBias));
  }
  return { cols, rows, tone, size };
}

function otsu(v: Float32Array): number {
  const bins = 64;
  const hist = new Float64Array(bins);
  for (const x of v) hist[Math.min(bins - 1, (x * bins) | 0)]++;
  const total = v.length;
  let sum = 0;
  for (let i = 0; i < bins; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, th = 0;
  for (let i = 0; i < bins; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; th = i; }
  }
  return Math.max(0.04, (th + 0.5) / bins);
}

function boxBlur(m: Float32Array, cols: number, rows: number, rad: number): Float32Array<ArrayBuffer> {
  const tmp = new Float32Array(m.length);
  const out = new Float32Array(m.length);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let s = 0, n = 0;
      for (let x = Math.max(0, c - rad); x <= Math.min(cols - 1, c + rad); x++) { s += m[r * cols + x]; n++; }
      tmp[r * cols + c] = s / n;
    }
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let s = 0, n = 0;
      for (let y = Math.max(0, r - rad); y <= Math.min(rows - 1, r + rad); y++) { s += tmp[y * cols + c]; n++; }
      out[r * cols + c] = s / n;
    }
  return out;
}

/** Убирает мелкие пятна силуэта и заливает мелкие дыры внутри. */
function cleanMask(m: Uint8Array, cols: number, rows: number, minArea: number) {
  for (const val of [1, 0]) {
    const seen = new Uint8Array(m.length);
    const stack: number[] = [];
    for (let s = 0; s < m.length; s++) {
      if (seen[s] || m[s] !== val) continue;
      const comp: number[] = [];
      let touchesEdge = false;
      stack.push(s);
      seen[s] = 1;
      while (stack.length) {
        const k = stack.pop()!;
        comp.push(k);
        const r = (k / cols) | 0, c = k % cols;
        if (r === 0 || c === 0 || r === rows - 1 || c === cols - 1) touchesEdge = true;
        for (const n of [c > 0 ? k - 1 : -1, c < cols - 1 ? k + 1 : -1, r > 0 ? k - cols : -1, r < rows - 1 ? k + cols : -1])
          if (n >= 0 && !seen[n] && m[n] === val) { seen[n] = 1; stack.push(n); }
      }
      // пятна объекта — убираем мелкие; дыры фона — заливаем мелкие, не касающиеся края
      if (comp.length < minArea && (val === 1 || !touchesEdge)) for (const k of comp) m[k] = 1 - val;
    }
  }
}

/** Расстояние по Чебышёву до ближайшей пустой клетки (или края холста не считается). */
function edgeDistance(cov: Float32Array, cols: number, rows: number, th: number): Uint16Array {
  const INF = 65000;
  const d = new Uint16Array(cols * rows);
  for (let i = 0; i < d.length; i++) d[i] = cov[i] < th ? 0 : INF;
  // два прохода (chamfer, 8 соседей, все шаги = 1)
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const k = r * cols + c;
      if (!d[k]) continue;
      let m = d[k];
      if (c > 0) m = Math.min(m, d[k - 1] + 1);
      if (r > 0) {
        m = Math.min(m, d[k - cols] + 1);
        if (c > 0) m = Math.min(m, d[k - cols - 1] + 1);
        if (c < cols - 1) m = Math.min(m, d[k - cols + 1] + 1);
      }
      d[k] = m;
    }
  for (let r = rows - 1; r >= 0; r--)
    for (let c = cols - 1; c >= 0; c--) {
      const k = r * cols + c;
      if (!d[k]) continue;
      let m = d[k];
      if (c < cols - 1) m = Math.min(m, d[k + 1] + 1);
      if (r < rows - 1) {
        m = Math.min(m, d[k + cols] + 1);
        if (c < cols - 1) m = Math.min(m, d[k + cols + 1] + 1);
        if (c > 0) m = Math.min(m, d[k + cols - 1] + 1);
      }
      d[k] = m;
    }
  return d;
}

/** Сетка → элементы (точки и полоски) в координатах макета (клетка 10 px). */
export function buildElements(g: Grid, p: Pick<DitherParams, 'stripes' | 'maxStripe' | 'roundness'>): Element[] {
  const out: Element[] = [];
  for (let r = 0; r < g.rows; r++) {
    let c = 0;
    while (c < g.cols) {
      const k = r * g.cols + c;
      const t = g.tone[k];
      const b = g.size[k];
      if (!t) {
        c++;
        continue;
      }
      let end = c;
      if (p.stripes && b >= 5) {
        while (
          end + 1 < g.cols &&
          g.tone[k + end + 1 - c] === t &&
          g.size[k + end + 1 - c] >= 5 &&
          (!p.maxStripe || end - c + 1 < p.maxStripe)
        )
          end++;
      }
      const h = b * STEP;
      const inset = (CELL - h) / 2;
      out.push({ x: c * CELL + inset, y: r * CELL + inset, w: (end - c + 1) * CELL - inset * 2, h, r: (h / 2) * p.roundness, tone: t });
      c = end + 1;
    }
  }
  return out;
}

/** «Выключенные» точки во всех пустых клетках. */
export function offElements(g: Grid, b: number, roundness = ROUNDNESS): Element[] {
  const out: Element[] = [];
  const h = b * STEP;
  const inset = (CELL - h) / 2;
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.cols; c++)
      if (!g.tone[r * g.cols + c]) out.push({ x: c * CELL + inset, y: r * CELL + inset, w: h, h, r: (h / 2) * roundness, tone: 0 });
  return out;
}

export interface RenderStyle {
  tones: string[];
  bg: string; // 'transparent' или цвет
  off: string | null; // цвет выключенных точек или null
  offSize: number;
  roundness: number;
}

export function drawElements(ctx: CanvasRenderingContext2D, g: Grid, els: Element[], st: RenderStyle, scale: number, clear = true) {
  const W = g.cols * CELL;
  const H = g.rows * CELL;
  ctx.save();
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  if (clear) ctx.clearRect(0, 0, W, H);
  if (st.bg !== 'transparent') {
    ctx.fillStyle = st.bg;
    ctx.fillRect(0, 0, W, H);
  }
  if (st.off) {
    ctx.fillStyle = st.off;
    ctx.beginPath();
    for (const e of offElements(g, st.offSize, st.roundness)) ctx.roundRect(e.x, e.y, e.w, e.h, e.r);
    ctx.fill();
  }
  // один путь на тон — быстрее, чем по фигуре
  for (let t = 1; t <= 6; t++) {
    ctx.fillStyle = st.tones[t - 1];
    ctx.beginPath();
    let any = false;
    for (const e of els) {
      if (e.tone !== t) continue;
      ctx.roundRect(e.x, e.y, e.w, e.h, e.r);
      any = true;
    }
    if (any) ctx.fill();
  }
  ctx.restore();
}

const f = (v: number) => {
  const s = (Math.round(v * 1000) / 1000).toString();
  return s.startsWith('0.') ? s.slice(1) : s.startsWith('-0.') ? '-' + s.slice(2) : s;
};

/** Скруглённый прямоугольник относительными командами: M x y h a v a h a v a z */
function rectPath(e: Element): string {
  const r = Math.min(e.r, e.w / 2, e.h / 2);
  const hw = e.w - 2 * r;
  const vh = e.h - 2 * r;
  const R = f(r);
  return (
    `M${f(e.x + r)} ${f(e.y)}h${f(hw)}a${R} ${R} 0 0 1 ${R} ${R}v${f(vh)}a${R} ${R} 0 0 1-${R} ${R}` +
    `h${f(-hw)}a${R} ${R} 0 0 1-${R}-${R}v${f(-vh)}a${R} ${R} 0 0 1 ${R}-${R}z`
  );
}

/** Экспорт SVG: один path на тон (как sunset-*.svg на сайте). */
export function toSVG(g: Grid, els: Element[], st: RenderStyle): string {
  const W = g.cols * CELL;
  const H = g.rows * CELL;
  const parts: string[] = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`];
  if (st.bg !== 'transparent') parts.push(`<rect width="${W}" height="${H}" fill="${st.bg}"/>`);
  if (st.off) {
    const d = offElements(g, st.offSize, st.roundness).map(rectPath).join('');
    if (d) parts.push(`<path fill="${st.off}" d="${d}"/>`);
  }
  for (let t = 1; t <= 6; t++) {
    const d = els.filter((e) => e.tone === t).map(rectPath).join('');
    if (d) parts.push(`<path fill="${st.tones[t - 1]}" d="${d}"/>`);
  }
  parts.push('</svg>');
  return parts.join('');
}
