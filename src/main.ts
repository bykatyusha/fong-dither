import {
  BACKGROUNDS,
  CELL,
  DEFAULTS,
  FONG_TONES,
  buildElements,
  buildGrid,
  drawElements,
  toSVG,
  type DitherParams,
  type Element,
  type Grid,
  type RenderStyle,
} from './dither';
import { ImageSource, ModelSource, type ImageOpts, type ModelOpts } from './sources';
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import '@fontsource-variable/inter'; // Inter — свободный шрифт (SIL OFL)

// ---------------------------------------------------------------- состояние

// Пресеты формата; размер в пикселях макета (клетка 10 px). «Свой» — ширина и высота вручную.
const FORMATS = [
  { id: 'free', name: 'По исходнику' },
  { id: 'square', name: 'Квадрат', w: 1080, h: 1080 },
  { id: 'portrait', name: 'Вертикальный', w: 1080, h: 1350 },
  { id: 'landscape', name: 'Горизонтальный', w: 1920, h: 1080 },
  { id: 'custom', name: 'Свой размер' },
] as const;
const SIZE_MIN = 100;
const SIZE_MAX = 3000;

type AnimKind = 'wave' | 'glint' | 'shimmer' | 'breathe';
interface Anim {
  on: boolean;
  kind: AnimKind;
  amount: number; // 0…1
  cycles: number; // сколько циклов за длительность ролика — так видео зацикливается без шва
}

interface State {
  p: DitherParams;
  format: string;
  freeCols: number;
  w: number; // ширина формата, px
  anim: Anim;
  videoSec: string;
  h: number; // высота формата, px
  mode: 'canvas' | 'contour';
  contourWidth: number;
  contourSmooth: number;
  contourSense: number;
  contourColor: 'layers' | 'luminance';
  showPhoto: boolean;
  bg: string;
  offDots: boolean;
  offSize: number;
  tones: string[];
  img: ImageOpts;
  model: ModelOpts;
  breathe: boolean;
  autoSpin: number;
}

const INITIAL: State = {
  p: { ...DEFAULTS, hidden: [...DEFAULTS.hidden] },
  format: 'free',
  freeCols: 72,
  w: 1080,
  anim: { on: false, kind: 'wave', amount: 0.5, cycles: 1 },
  videoSec: '6',
  h: 1080,
  mode: 'canvas',
  contourWidth: 3,
  contourSmooth: 1,
  contourSense: 0,
  contourColor: 'layers',
  showPhoto: true,
  bg: 'navy',
  offDots: false,
  offSize: 4,
  tones: [...FONG_TONES],
  img: { fit: 'cover', zoom: 1, panX: 0, panY: 0, key: 'none', keyLevel: 0.12, keySoft: 0.08 },
  model: { fill: 0.76, lightX: -0.75, lightY: 1, lightPower: 2.6, ambient: 0.45, keepMaterials: false },
  breathe: true,
  autoSpin: 0,
};

const STORE = 'fong-dither-state-v3';
const S: State = loadState();

function loadState(): State {
  try {
    const raw = localStorage.getItem(STORE);
    if (raw) {
      const s = JSON.parse(raw);
      return {
        ...INITIAL,
        ...s,
        p: { ...INITIAL.p, ...s.p },
        img: { ...INITIAL.img, ...s.img },
        model: { ...INITIAL.model, ...s.model },
        anim: { ...INITIAL.anim, ...s.anim },
      };
    }
  } catch {}
  return structuredClone(INITIAL);
}
let saveT = 0;
function save() {
  clearTimeout(saveT);
  saveT = window.setTimeout(() => localStorage.setItem(STORE, JSON.stringify(S)), 300);
}

// ---------------------------------------------------------------- источники

type Source = ImageSource | ModelSource;
let source: Source | null = null;
let modelSrc: ModelSource | null = null;
const getModelSrc = () => (modelSrc ??= new ModelSource());

interface Item {
  id: string;
  label: string;
  thumb?: string;
  load: () => Promise<Source>;
}

const items: Item[] = [];
let current = '';

function imageItem(id: string, label: string, make: () => Promise<CanvasImageSource & { width: number; height: number }>, thumb?: string): Item {
  let cached: ImageSource | null = null;
  return { id, label, thumb, load: async () => (cached ??= new ImageSource(await make())) };
}
function modelItem(id: string, label: string, url: string, revoke = false): Item {
  return {
    id,
    label,
    load: async () => {
      const m = getModelSrc();
      await m.load(url);
      if (revoke) URL.revokeObjectURL(url);
      return m;
    },
  };
}

for (const [id, label] of [
  ['database', 'База данных'],
  ['gear', 'Шестерёнка'],
  ['person', 'Человек'],
] as const)
  items.push(modelItem(id, label, `${import.meta.env.BASE_URL}models/${id}.glb`));
async function loadImage(url: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}
// фото-образцы стоят первыми
for (const n of [1, 2, 3]) {
  const url = `${import.meta.env.BASE_URL}samples/photo-${n}.webp`;
  items.splice(n - 1, 0, imageItem(`photo-${n}`, `Фото ${n}`, () => loadImage(url), url));
}

async function select(id: string) {
  const it = items.find((i) => i.id === id);
  if (!it) return;
  current = id;
  renderThumbs();
  info.textContent = 'загрузка…';
  try {
    source = await it.load();
  } catch (e) {
    console.error(e);
    info.textContent = 'не удалось открыть файл';
    return;
  }
  updateVisibility();
  layout();
  dirty = true;
}

async function addFile(file: File) {
  const name = file.name.replace(/\.[^.]+$/, '');
  const id = `file-${Date.now()}`;
  if (/\.(glb|gltf)$/i.test(file.name)) {
    items.push(modelItem(id, name, URL.createObjectURL(file)));
  } else if (file.type.startsWith('image/')) {
    const bmp = await createImageBitmap(file);
    const th = document.createElement('canvas');
    th.width = 160;
    th.height = Math.round((160 * bmp.height) / bmp.width);
    th.getContext('2d')!.drawImage(bmp, 0, 0, th.width, th.height);
    items.push(imageItem(id, name, async () => bmp, th.toDataURL('image/jpeg', 0.7)));
  } else return;
  await select(id);
}

// ---------------------------------------------------------------- сетка и отрисовка

const view = document.getElementById('view') as HTMLCanvasElement;
const vctx = view.getContext('2d')!;
const wrap = document.getElementById('wrap')!;
const info = document.createElement('span'); // статус больше не показываем

function gridSize(): { cols: number; rows: number } {
  if (S.format !== 'free') return { cols: Math.round(S.w / CELL), rows: Math.round(S.h / CELL) };
  const a = source?.kind === 'image' ? source.aspect : 36 / 34;
  const cols = S.freeCols;
  return { cols, rows: Math.max(4, Math.round(cols / a)) };
}

let scale = 1;
let dirty = true;
let grid: Grid | null = null;
let els: Element[] = [];

function layout() {
  const { cols, rows } = gridSize();
  const W = cols * CELL;
  const H = rows * CELL;
  const r = wrap.getBoundingClientRect();
  const fit = Math.min((r.width - 48) / W, (r.height - 80) / H);
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cssW = Math.floor(W * fit);
  const cssH = Math.floor(H * fit);
  view.style.width = `${cssW}px`;
  view.style.height = `${cssH}px`;
  view.width = Math.round(cssW * dpr);
  view.height = Math.round(cssH * dpr);
  scale = view.width / W;
  dirty = true;
}

function style(): RenderStyle {
  const bg = BACKGROUNDS.find((b) => b.id === S.bg) ?? BACKGROUNDS[0];
  const contourPhoto = S.mode === 'contour' && S.showPhoto && source?.kind === 'image';
  return {
    tones: S.tones,
    bg: contourPhoto ? 'transparent' : bg.color,
    off: S.offDots && !contourPhoto ? bg.off : null,
    offSize: S.offSize,
    roundness: S.p.roundness,
  };
}

// --- анимация фото: сдвиг яркости по клеткам и «дыхание» кадра; время зациклено на длительность ролика
const frac = (x: number) => x - Math.floor(x);
const hash = (c: number, r: number) => frac(Math.sin(c * 127.1 + r * 311.7) * 43758.5453);
const TAU = Math.PI * 2;

function animState(t: number, cols: number, rows: number) {
  const a = S.anim;
  const phase = (a.cycles * t) / Number(S.videoSec);
  let lumOffset: ((c: number, r: number) => number) | null = null;
  let zoom = 1;
  const amt = a.amount;
  if (a.kind === 'wave') {
    // мягкая волна света идёт из левого верхнего угла (свет Fong — сверху слева)
    lumOffset = (c, r) => amt * 0.35 * Math.sin(TAU * (phase - (c / cols) * 0.7 - (r / rows) * 0.5));
  } else if (a.kind === 'glint') {
    // узкий блик проходит по диагонали
    lumOffset = (c, r) => {
      const x = (c / cols + r / rows) / 2;
      const pos = frac(phase) * 1.6 - 0.3;
      return amt * 0.7 * Math.exp(-((x - pos) ** 2) / 0.006);
    };
  } else if (a.kind === 'shimmer') {
    lumOffset = (c, r) => amt * 0.28 * Math.sin(TAU * (phase + hash(c, r)));
  } else {
    zoom = 1 + amt * 0.1 * (0.5 - 0.5 * Math.cos(TAU * phase));
  }
  return { lumOffset, zoom };
}

let animClock = 0; // секунды, для живого просмотра
let imgOpts: ImageOpts = S.img;

/** Пересчитать сетку. t — время анимации (секунды) или null для статики. */
function compute(t: number | null = null) {
  if (!source) return;
  const { cols, rows } = gridSize();
  const p: DitherParams = {
    ...S.p,
    cols,
    rows,
    contour: S.mode === 'contour' ? S.contourWidth : 0,
    contourSmooth: S.contourSmooth,
    contourSense: S.contourSense,
    contourColor: S.contourColor,
  };
  imgOpts = S.img;
  if (source.kind === 'image' && t != null) {
    const an = animState(t, cols, rows);
    p.lumOffset = an.lumOffset;
    imgOpts = { ...S.img, zoom: S.img.zoom * an.zoom };
  }
  const px = source.kind === 'image' ? source.sample(cols, rows, imgOpts) : source.sample(cols, rows, S.model);
  grid = buildGrid(px.data, p, px.flipY);
  els = buildElements(grid, p);
}

function draw() {
  if (!grid) return;
  const st = style();
  const contourPhoto = S.mode === 'contour' && S.showPhoto && source?.kind === 'image';
  vctx.setTransform(1, 0, 0, 1, 0, 0);
  vctx.clearRect(0, 0, view.width, view.height);
  if (contourPhoto) (source as ImageSource).drawPhoto(vctx, grid.cols, grid.rows, imgOpts, scale);
  drawElements(vctx, grid, els, st, scale, !contourPhoto);
  const counts = [0, 0, 0, 0, 0, 0];
  for (const e of els) counts[e.tone - 1]++;
  info.textContent = `${grid.cols * CELL}×${grid.rows * CELL} · ${grid.cols}×${grid.rows} клеток · ${els.length} элементов`;
}

let exporting = false;
let lastNow = performance.now();
const animOn = () => source?.kind === 'image' && S.anim.on;

function frame(now: number) {
  requestAnimationFrame(frame);
  const dt = Math.min(0.1, (now - lastNow) / 1000);
  lastNow = now;
  if (exporting) return;
  if (animOn()) {
    animClock = (animClock + dt) % Number(S.videoSec);
    dirty = true;
  }
  if (source?.kind === 'model') {
    source.breathe = S.breathe;
    source.autoSpin = S.autoSpin;
    if (source.tick() || dragging) dirty = true;
  }
  if (!dirty || document.hidden) return;
  dirty = false;
  compute(animOn() ? animClock : null);
  draw();
}

// ---------------------------------------------------------------- указатель: наклон, перетаскивание, колесо

let dragging = false;
let lx = 0;
let ly = 0;
window.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - lx;
  const dy = e.clientY - ly;
  lx = e.clientX;
  ly = e.clientY;
  if (source?.kind === 'model') {
    source.userY += dx * 0.01;
    source.userX += dy * 0.01;
  } else if (source?.kind === 'image' && imageMovable()) {
    const r = view.getBoundingClientRect();
    S.img.panX += dx / r.width;
    S.img.panY += dy / r.height;
    save();
  }
  dirty = true;
});
/** Фото двигается и масштабируется только внутри выбранного формата. */
const imageMovable = () => S.format !== 'free';
view.addEventListener('pointerdown', (e) => {
  if (source?.kind !== 'model' && !imageMovable()) return; // в формате «По исходнику» фото не двигается
  dragging = true;
  lx = e.clientX;
  ly = e.clientY;
  view.setPointerCapture(e.pointerId);
});
window.addEventListener('pointerup', () => (dragging = false));
view.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    const k = Math.exp(-e.deltaY * 0.0015);
    if (source?.kind === 'model') S.model.fill = clamp(S.model.fill * k, 0.2, 1.6);
    else if (source?.kind === 'image' && imageMovable()) zoomImage(S.img.zoom * k);
    else return;
    refresh();
    save();
    dirty = true;
  },
  { passive: false },
);
function zoomImage(z: number) {
  S.img.zoom = clamp(z, 0.3, 6);
  zoomVal.textContent = `${Math.round(S.img.zoom * 100)}%`;
  save();
  dirty = true;
}

// --- формат и масштаб прямо на холсте
const formatSel = document.getElementById('format') as HTMLSelectElement;
const zoomBox = document.getElementById('zoom')!;
const zoomVal = document.getElementById('zoom-val')!;
for (const f of FORMATS) formatSel.append(new Option(f.name, f.id));
const wIn = document.getElementById('fmt-w') as HTMLInputElement;
const hIn = document.getElementById('fmt-h') as HTMLInputElement;
const sizeBox = document.getElementById('fmt-size')!;
const snap = (v: number) => Math.max(SIZE_MIN, Math.min(SIZE_MAX, Math.round(v / CELL) * CELL));
formatSel.addEventListener('change', () => {
  S.format = formatSel.value;
  const f = FORMATS.find((x) => x.id === S.format);
  if (f && 'w' in f) {
    S.w = f.w;
    S.h = f.h;
  }
  if (S.format === 'free') Object.assign(S.img, { zoom: 1, panX: 0, panY: 0 });
  updateVisibility();
  layout();
  save();
});
// ввод своей ширины и высоты: значения кратны клетке 10 px
for (const [input, key] of [[wIn, 'w'], [hIn, 'h']] as const) {
  input.min = String(SIZE_MIN);
  input.max = String(SIZE_MAX);
  input.step = String(CELL);
  input.addEventListener('change', () => {
    const v = Number(input.value);
    if (!Number.isFinite(v) || v <= 0) return updateStageBar();
    S[key] = snap(v);
    // если размер совпал с пресетом — показываем пресет, иначе «Свой размер»
    const hit = FORMATS.find((f) => 'w' in f && f.w === S.w && f.h === S.h);
    S.format = hit ? hit.id : 'custom';
    updateVisibility();
    layout();
    save();
  });
}
document.getElementById('zoom-out')!.addEventListener('click', () => zoomImage(S.img.zoom / 1.15));
document.getElementById('zoom-in')!.addEventListener('click', () => zoomImage(S.img.zoom * 1.15));
zoomVal.addEventListener('click', () => {
  Object.assign(S.img, { zoom: 1, panX: 0, panY: 0 });
  zoomImage(1);
});
const animBtn = document.getElementById('anim-btn')!;
animBtn.addEventListener('click', () => {
  S.anim.on = !S.anim.on;
  refresh();
  updateStageBar();
  save();
  dirty = true;
});
function updateStageBar() {
  animBtn.hidden = source?.kind !== 'image';
  animBtn.setAttribute('aria-pressed', String(S.anim.on));
  animBtn.textContent = S.anim.on ? '❚❚ Анимация' : '▶ Анимация';
  formatSel.value = S.format;
  sizeBox.hidden = S.format === 'free';
  wIn.value = String(S.w);
  hIn.value = String(S.h);
  zoomBox.hidden = !(source?.kind === 'image' && imageMovable());
  zoomVal.textContent = `${Math.round(S.img.zoom * 100)}%`;
  view.classList.toggle('is-locked', source?.kind === 'image' && !imageMovable());
}

view.addEventListener('dblclick', () => {
  if (source?.kind === 'image' && imageMovable()) {
    Object.assign(S.img, { zoom: 1, panX: 0, panY: 0 });
    zoomImage(1);
  }
  if (source?.kind === 'model') {
    source.userX = source.symmetric ? 0.3 : 0;
    source.userY = 0;
    S.model.fill = 0.76;
  }
  refresh();
  dirty = true;
});

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

// ---------------------------------------------------------------- перетаскивание файлов

const drop = document.getElementById('drop')!;
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  drop.classList.add('is-on');
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) drop.classList.remove('is-on');
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  drop.classList.remove('is-on');
  const f = e.dataTransfer?.files?.[0];
  if (f) addFile(f);
});
window.addEventListener('paste', (e) => {
  const f = [...(e.clipboardData?.files ?? [])][0];
  if (f) addFile(f);
});

// ---------------------------------------------------------------- панель (компактная, в духе lil-gui)

const controls = document.getElementById('controls')!;
const refreshers: (() => void)[] = [];
const refresh = () => refreshers.forEach((f) => f());
const changed = () => {
  dirty = true;
  save();
};

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text != null) el.textContent = text;
  return el;
}

function folder(title: string, closed = false): { sec: HTMLElement; body: HTMLElement } {
  const sec = h('section', 'f' + (closed ? ' is-closed' : ''));
  const t = h('div', 'f__head', title);
  t.addEventListener('click', () => sec.classList.toggle('is-closed'));
  const body = h('div', 'f__body');
  sec.append(t, body);
  controls.append(sec);
  return { sec, body };
}

function row(parent: HTMLElement, label: string, ...ctrl: HTMLElement[]) {
  const r = h('div', 'r');
  const c = h('div', 'r__c');
  c.append(...ctrl);
  r.append(h('span', 'r__l', label), c);
  parent.append(r);
  return r;
}

function slider(parent: HTMLElement, label: string, get: () => number, set: (v: number) => void, min: number, max: number, step: number, after?: () => void) {
  const range = Object.assign(h('input'), { type: 'range', min: String(min), max: String(max), step: String(step) });
  const num = Object.assign(h('input', 'num'), { type: 'number', min: String(min), max: String(max), step: String(step) });
  const dec = (String(step).split('.')[1] ?? '').length;
  const apply = (v: number) => {
    if (!Number.isFinite(v)) return;
    set(Math.max(min, Math.min(max, v)));
    r();
    after?.();
    changed();
  };
  range.addEventListener('input', () => apply(Number(range.value)));
  num.addEventListener('change', () => apply(Number(num.value)));
  const r = () => {
    range.value = String(get());
    num.value = get().toFixed(dec);
  };
  refreshers.push(r);
  r();
  return row(parent, label, range, num);
}

function choice<T extends string>(parent: HTMLElement, label: string, opts: [T, string][], get: () => T, set: (v: T) => void, after?: () => void) {
  const sel = h('select');
  for (const [v, t] of opts) sel.append(Object.assign(h('option'), { value: v, textContent: t }));
  sel.addEventListener('change', () => {
    set(sel.value as T);
    after?.();
    changed();
  });
  const r = () => (sel.value = get());
  refreshers.push(r);
  r();
  return row(parent, label, sel);
}

function check(parent: HTMLElement, label: string, get: () => boolean, set: (v: boolean) => void, after?: () => void) {
  const box = Object.assign(h('input'), { type: 'checkbox' });
  box.addEventListener('change', () => {
    set(box.checked);
    after?.();
    changed();
  });
  const r = () => (box.checked = get());
  refreshers.push(r);
  r();
  return row(parent, label, box);
}

function button(parent: HTMLElement, label: string, fn: () => void) {
  const b = h('button', 'b', label);
  b.addEventListener('click', fn);
  parent.append(b);
  return b;
}

// --- Источник
const srcSec = folder('Источник');
const thumbs = h('div', 'thumbs');
srcSec.body.append(thumbs);
const fileInput = Object.assign(h('input'), { type: 'file', accept: 'image/*,.glb,.gltf', hidden: true });
fileInput.addEventListener('change', () => {
  if (fileInput.files?.[0]) addFile(fileInput.files[0]);
  fileInput.value = '';
});
srcSec.body.append(fileInput);
srcSec.body.append(h('div', 'hint', '3D — только GLB или GLTF (один файл, текстуры внутри). Фото — любой растровый формат: JPG, PNG, WebP, AVIF, GIF, BMP.'));

function renderThumbs() {
  thumbs.innerHTML = '';
  for (const it of items) {
    const b = h('button', 'thumb' + (it.id === current ? ' is-on' : ''));
    b.title = it.label;
    if (it.thumb) b.style.backgroundImage = `url(${it.thumb})`;
    else {
      b.classList.add('thumb--3d');
      b.append(h('span', '', it.label));
    }
    b.addEventListener('click', () => select(it.id));
    thumbs.append(b);
  }
  const add = h('button', 'thumb thumb--add', '+');
  add.title = 'Загрузить фото или 3D';
  add.addEventListener('click', () => fileInput.click());
  thumbs.append(add);
}

// --- Обработка
const modeSec = folder('Обработка');
choice(modeSec.body, 'Режим', [['canvas', 'Весь холст'], ['contour', 'Контур']], () => S.mode, (v) => (S.mode = v), updateVisibility);
const contourRows: HTMLElement[] = [
  slider(modeSec.body, 'Толщина', () => S.contourWidth, (v) => (S.contourWidth = v), 1, 10, 1),
  slider(modeSec.body, 'Сглаживание', () => S.contourSmooth, (v) => (S.contourSmooth = v), 0, 4, 1),
  slider(modeSec.body, 'Порог фона', () => S.contourSense, (v) => (S.contourSense = v), 0, 0.6, 0.01),
  choice(modeSec.body, 'Цвет', [['layers', 'Слоями'], ['luminance', 'По яркости фото']], () => S.contourColor, (v) => (S.contourColor = v)),
  check(modeSec.body, 'Фото под низом', () => S.showPhoto, (v) => (S.showPhoto = v)),
];
const colsRow = slider(modeSec.body, 'Клеток в ширину', () => S.freeCols, (v) => (S.freeCols = v), 16, 240, 1, layout);

// --- Тон
const toneSec = folder('Тон');
slider(toneSec.body, 'Гамма', () => S.p.gamma, (v) => (S.p.gamma = v), 0.5, 3, 0.05);
slider(toneSec.body, 'Экспозиция', () => S.p.exposure, (v) => (S.p.exposure = v), -0.6, 0.6, 0.01);
slider(toneSec.body, 'Контраст', () => S.p.contrast, (v) => (S.p.contrast = v), 0.3, 2.5, 0.01);
slider(toneSec.body, 'Мин. тон', () => S.p.minTone, (v) => (S.p.minTone = Math.min(v, S.p.maxTone)), 1, 6, 1, refresh);
slider(toneSec.body, 'Макс. тон', () => S.p.maxTone, (v) => (S.p.maxTone = Math.max(v, S.p.minTone)), 1, 6, 1, refresh);
slider(toneSec.body, 'Bayer', () => S.p.bayer, (v) => (S.p.bayer = v), 0, 1, 0.05);
check(toneSec.body, 'Инверсия', () => S.p.invert, (v) => (S.p.invert = v));

// --- Размер и полоски
const sizeSec = folder('Элементы');
choice(sizeSec.body, 'Размер от', [['coverage', 'Заполненности'], ['mix', 'Смеси'], ['luminance', 'Яркости']], () => S.p.sizeMode, (v) => (S.p.sizeMode = v));
slider(sizeSec.body, 'Сдвиг размера', () => S.p.sizeBias, (v) => (S.p.sizeBias = v), -4, 4, 1);
slider(sizeSec.body, 'Мин. размер', () => S.p.minSize, (v) => (S.p.minSize = v), 1, 8, 1);
slider(sizeSec.body, 'Порог', () => S.p.threshold, (v) => (S.p.threshold = v), 0.5, 12, 0.5);
slider(sizeSec.body, 'Затухание', () => S.p.fade, (v) => (S.p.fade = v), 0, 1, 0.05);
slider(sizeSec.body, 'Скругление', () => S.p.roundness, (v) => (S.p.roundness = v), 0, 1, 0.05);
check(sizeSec.body, 'Полоски', () => S.p.stripes, (v) => (S.p.stripes = v));
slider(sizeSec.body, 'Макс. полоска', () => S.p.maxStripe, (v) => (S.p.maxStripe = v), 0, 40, 1);

// --- Фото
const imgSec = folder('Фото');
choice(imgSec.body, 'Вписать', [['cover', 'Заполнить'], ['contain', 'Целиком']], () => S.img.fit, (v) => (S.img.fit = v));
choice(imgSec.body, 'Ключ фона', [['none', 'Нет'], ['dark', 'Тёмный'], ['light', 'Светлый']], () => S.img.key, (v) => (S.img.key = v));
slider(imgSec.body, 'Порог ключа', () => S.img.keyLevel, (v) => (S.img.keyLevel = v), 0, 1, 0.01);
slider(imgSec.body, 'Мягкость', () => S.img.keySoft, (v) => (S.img.keySoft = v), 0, 0.5, 0.01);

// --- Анимация (для фото)
const animSec = folder('Анимация');
check(animSec.body, 'Включить', () => S.anim.on, (v) => (S.anim.on = v), updateStageBar);
choice(animSec.body, 'Тип', [['wave', 'Волна света'], ['glint', 'Блик'], ['shimmer', 'Мерцание'], ['breathe', 'Дыхание']], () => S.anim.kind, (v) => (S.anim.kind = v));
slider(animSec.body, 'Сила', () => S.anim.amount, (v) => (S.anim.amount = v), 0, 1, 0.05);
slider(animSec.body, 'Циклов за ролик', () => S.anim.cycles, (v) => (S.anim.cycles = v), 1, 6, 1);

// --- 3D
const modelSec = folder('3D');
check(modelSec.body, 'Дыхание', () => S.breathe, (v) => (S.breathe = v));
slider(modelSec.body, 'Автоповорот', () => S.autoSpin, (v) => (S.autoSpin = v), -1.5, 1.5, 0.05);
slider(modelSec.body, 'Размер', () => S.model.fill, (v) => (S.model.fill = v), 0.2, 1.6, 0.01);
slider(modelSec.body, 'Свет X', () => S.model.lightX, (v) => (S.model.lightX = v), -1.5, 1.5, 0.05);
slider(modelSec.body, 'Свет Y', () => S.model.lightY, (v) => (S.model.lightY = v), -1.5, 1.5, 0.05);
slider(modelSec.body, 'Сила света', () => S.model.lightPower, (v) => (S.model.lightPower = v), 0, 6, 0.1);
slider(modelSec.body, 'Рассеянный', () => S.model.ambient, (v) => (S.model.ambient = v), 0, 2, 0.05);
check(modelSec.body, 'Материалы', () => S.model.keepMaterials, (v) => (S.model.keepMaterials = v));

// --- Палитра
const palSec = folder('Палитра');
choice(palSec.body, 'Фон', BACKGROUNDS.map((b) => [b.id, b.name] as [string, string]), () => S.bg, (v) => {
  S.bg = v;
  S.p.minTone = BACKGROUNDS.find((b) => b.id === v)?.minTone ?? 1;
}, refresh);
check(palSec.body, 'Выкл. точки', () => S.offDots, (v) => (S.offDots = v));
slider(palSec.body, 'Размер выкл.', () => S.offSize, (v) => (S.offSize = v), 1, 8, 1);
S.tones.forEach((_, i) => {
  const col = Object.assign(h('input', 'sw'), { type: 'color' });
  const hex = h('span', 'hex');
  const vis = Object.assign(h('input'), { type: 'checkbox', title: 'Показывать тон' });
  col.addEventListener('input', () => {
    S.tones[i] = col.value.toUpperCase();
    hex.textContent = S.tones[i];
    changed();
  });
  vis.addEventListener('change', () => {
    S.p.hidden[i] = !vis.checked;
    r();
    changed();
  });
  const rw = row(palSec.body, `d${i + 1}`, col, hex, vis);
  const r = () => {
    col.value = S.tones[i].toLowerCase();
    hex.textContent = S.tones[i];
    vis.checked = !S.p.hidden[i];
    rw.classList.toggle('is-off', S.p.hidden[i]);
  };
  refreshers.push(r);
  r();
});
button(palSec.body, 'Палитра Fong', () => {
  S.tones = [...FONG_TONES];
  S.p.hidden = [false, false, false, false, false, false];
  refresh();
  changed();
});

/** Сброс всех настроек к исходным: параметры, палитра, формат, масштаб фото, поворот модели. */
function resetAll() {
  Object.assign(S, structuredClone(INITIAL));
  if (source?.kind === 'model') {
    source.userX = source.symmetric ? 0.3 : 0;
    source.userY = 0;
  }
  refresh();
  updateVisibility();
  layout();
  changed();
}
document.getElementById('reset')!.addEventListener('click', resetAll);

// --- Экспорт
const expSec = folder('Экспорт');
let pngScale = '2';
choice(expSec.body, 'Масштаб PNG', [['1', '1×'], ['2', '2×'], ['3', '3×'], ['4', '4×']], () => pngScale, (v) => (pngScale = v));
button(expSec.body, 'Скачать PNG', () => exportPNG());
button(expSec.body, 'Скачать SVG', exportSVG);
const bCopy = button(expSec.body, 'Копировать SVG', async () => {
  if (!grid) return;
  await navigator.clipboard.writeText(toSVG(grid, els, style()));
  bCopy.textContent = 'Скопировано';
  setTimeout(() => (bCopy.textContent = 'Копировать SVG'), 1200);
});
choice(expSec.body, 'Длительность', [['3', '3 с'], ['6', '6 с'], ['10', '10 с'], ['15', '15 с']], () => S.videoSec, (v) => (S.videoSec = v));
const bRec = button(expSec.body, 'Скачать видео MP4', exportMP4);

function updateVisibility() {
  const isModel = source?.kind === 'model';
  imgSec.sec.hidden = isModel;
  animSec.sec.hidden = isModel;
  modelSec.sec.hidden = !isModel;
  colsRow.hidden = S.format !== 'free';
  updateStageBar();
  for (const r of contourRows) r.hidden = S.mode !== 'contour';
  dirty = true;
}

// ---------------------------------------------------------------- экспорт

function fileName(ext: string) {
  const it = items.find((i) => i.id === current);
  const base = (it?.label ?? 'fong').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-');
  return `fong-dither-${base}.${ext}`;
}

function download(blob: Blob, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportSVG() {
  if (!grid) return;
  download(new Blob([toSVG(grid, els, style())], { type: 'image/svg+xml' }), fileName('svg'));
}

function exportPNG() {
  if (!grid) return;
  const cv = document.createElement('canvas');
  const k = Number(pngScale);
  cv.width = grid.cols * CELL * k;
  cv.height = grid.rows * CELL * k;
  const ctx = cv.getContext('2d')!;
  const contourPhoto = S.mode === 'contour' && S.showPhoto && source?.kind === 'image';
  if (contourPhoto) (source as ImageSource).drawPhoto(ctx, grid.cols, grid.rows, S.img, k);
  drawElements(ctx, grid, els, style(), k, !contourPhoto);
  cv.toBlob((b) => b && download(b, fileName('png')), 'image/png');
}

/**
 * Экспорт MP4 (H.264): кадры считаются заново по времени, а не записываются с экрана,
 * поэтому видео ровное, 30 к/с и зациклено без шва. Фото — текущая анимация, 3D — один оборот.
 */
async function exportMP4() {
  if (!source || exporting) return;
  if (!('VideoEncoder' in window)) {
    alert('Этот браузер не умеет кодировать видео. Откройте генератор в свежем Chrome, Edge или Safari.');
    return;
  }
  if (source.kind === 'image' && !S.anim.on) {
    S.anim.on = true; // у статичного фото видео без движения не имеет смысла
    refresh();
    updateStageBar();
  }
  const fps = 30;
  const secs = Number(S.videoSec);
  const total = secs * fps;
  const { cols, rows } = gridSize();
  const W = cols * CELL;
  const H = rows * CELL;
  const k = Math.min(3, 2160 / Math.max(W, H)); // длинная сторона до 2160 px
  const w = Math.round((W * k) / 2) * 2;
  const h = Math.round((H * k) / 2) * 2;

  let codec = '';
  for (const c of ['avc1.640034', 'avc1.4d0034', 'avc1.640028', 'avc1.42003e']) {
    const ok = await VideoEncoder.isConfigSupported({ codec: c, width: w, height: h, bitrate: 16e6, framerate: fps });
    if (ok.supported) {
      codec = c;
      break;
    }
  }
  if (!codec) {
    alert('Браузер не поддерживает H.264 такого размера. Уменьшите формат и попробуйте ещё раз.');
    return;
  }

  exporting = true;
  const label = bRec.textContent;
  const muxer = new Muxer({ target: new ArrayBufferTarget(), video: { codec: 'avc', width: w, height: h, frameRate: fps }, fastStart: 'in-memory' });
  let failed: unknown = null;
  const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (failed = e) });
  enc.configure({ codec, width: w, height: h, bitrate: 16e6, framerate: fps });
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d')!;
  const model = source.kind === 'model' ? source : null;
  const spinRate = TAU / secs; // 3D: ровно один оборот за ролик
  const startSpin = model ? model.spin : 0;
  try {
    for (let i = 0; i < total && !failed; i++) {
      const t = i / fps;
      if (model) {
        model.pose(t, startSpin + spinRate * t);
        compute(null);
      } else compute(t);
      const st = style();
      const contourPhoto = S.mode === 'contour' && S.showPhoto && source.kind === 'image';
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = st.bg === 'transparent' ? '#000' : st.bg;
      ctx.fillRect(0, 0, w, h); // в MP4 нет прозрачности
      if (contourPhoto) (source as ImageSource).drawPhoto(ctx, grid!.cols, grid!.rows, imgOpts, w / W);
      drawElements(ctx, grid!, els, { ...st, bg: 'transparent' }, w / W, false);
      const frame = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
      enc.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      if (enc.encodeQueueSize > 8 || i % 10 === 0) {
        bRec.textContent = `Видео… ${Math.round((i / total) * 100)}%`;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    await enc.flush();
    if (failed) throw failed;
    muxer.finalize();
    download(new Blob([muxer.target.buffer], { type: 'video/mp4' }), fileName('mp4'));
  } catch (e) {
    console.error(e);
    alert('Не удалось собрать видео. Попробуйте меньший формат или другой браузер.');
  } finally {
    enc.close();
    exporting = false;
    bRec.textContent = label;
    dirty = true;
  }
}

// ---------------------------------------------------------------- старт

new ResizeObserver(layout).observe(wrap);
renderThumbs();
updateVisibility();
select('photo-1');
requestAnimationFrame(frame);
