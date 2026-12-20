/**
 * Источники для дизера. Каждый отдаёт пиксели RGBA размером cols*SUB × rows*SUB.
 *  - ImageSource: фото / картинка, вписывание cover/contain, масштаб, сдвиг, ключ фона.
 *  - ModelSource: 3D-модель .glb/.gltf, свет как на сайте, поворот мышью, наклон за курсором, «дыхание».
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { SUB } from './dither';

export interface Pixels {
  data: Uint8Array | Uint8ClampedArray;
  flipY: boolean;
}

export interface ImageOpts {
  fit: 'cover' | 'contain';
  zoom: number; // 0.5…3
  panX: number; // в долях холста
  panY: number;
  key: 'none' | 'dark' | 'light';
  keyLevel: number; // 0…1
  keySoft: number; // 0…0,5
}

export class ImageSource {
  readonly kind = 'image';
  img: CanvasImageSource & { width: number; height: number };
  private cv = document.createElement('canvas');
  private ctx = this.cv.getContext('2d', { willReadFrequently: true })!;

  constructor(img: CanvasImageSource & { width: number; height: number }) {
    this.img = img;
  }

  get aspect() {
    return this.img.width / this.img.height;
  }

  /** Исходное фото под дизером (режим «Контур»), в координатах макета. */
  drawPhoto(ctx: CanvasRenderingContext2D, cols: number, rows: number, o: ImageOpts, scale: number) {
    const W = cols * 10;
    const H = rows * 10;
    const iw = this.img.width;
    const ih = this.img.height;
    const s = (o.fit === 'cover' ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih)) * o.zoom;
    const dw = iw * s;
    const dh = ih * s;
    ctx.save();
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.beginPath();
    ctx.rect(0, 0, W, H);
    ctx.clip();
    ctx.drawImage(this.img, (W - dw) / 2 + o.panX * W, (H - dh) / 2 + o.panY * H, dw, dh);
    ctx.restore();
  }

  sample(cols: number, rows: number, o: ImageOpts): Pixels {
    const W = cols * SUB;
    const H = rows * SUB;
    if (this.cv.width !== W || this.cv.height !== H) {
      this.cv.width = W;
      this.cv.height = H;
    }
    const ctx = this.ctx;
    ctx.clearRect(0, 0, W, H);
    const iw = this.img.width;
    const ih = this.img.height;
    const s = (o.fit === 'cover' ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih)) * o.zoom;
    const dw = iw * s;
    const dh = ih * s;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.img, (W - dw) / 2 + o.panX * W, (H - dh) / 2 + o.panY * H, dw, dh);
    const d = ctx.getImageData(0, 0, W, H).data;
    if (o.key !== 'none') {
      // ключ фона: тёмный или светлый фон уходит в прозрачность с мягким краем
      const lo = o.keyLevel - o.keySoft;
      const hi = o.keyLevel + o.keySoft + 1e-4;
      for (let i = 0; i < d.length; i += 4) {
        let l = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        if (o.key === 'light') l = 1 - l;
        const m = Math.max(0, Math.min(1, (l - lo) / (hi - lo)));
        d[i + 3] = d[i + 3] * m;
      }
    }
    return { data: d, flipY: false };
  }
}

export interface ModelOpts {
  fill: number; // доля высоты кадра, гайд: 0,76
  lightX: number; // направление ключевого света
  lightY: number;
  lightPower: number;
  ambient: number;
  keepMaterials: boolean;
}

const BREATH = 0.12;

export class ModelSource {
  readonly kind = 'model';
  private renderer: THREE.WebGLRenderer;
  private target: THREE.WebGLRenderTarget | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(28, 1, 0.01, 1000);
  private key = new THREE.DirectionalLight(0xffffff, 2.6);
  private hemi = new THREE.HemisphereLight(0xffffff, 0x0e2a5c, 0.45);
  private pivot = new THREE.Group();
  private model: THREE.Object3D | null = null;
  private originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private white = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.55, metalness: 0 });
  private size = new THREE.Vector3();
  private buf: Uint8Array = new Uint8Array(0);
  private keepMat = false;
  symmetric = false;

  // поворот: пользовательский (перетаскивание) + наклон за курсором + «дыхание»
  userX = 0;
  userY = 0;
  rx = 0;
  ry = 0;
  autoSpin = 0; // рад/с
  breathe = true;
  spin = 0;
  private t0 = performance.now();

  constructor() {
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, preserveDrawingBuffer: false });
    this.renderer.setPixelRatio(1);
    this.key.position.set(-3, 4, 2.5);
    this.scene.add(this.hemi, this.key, this.pivot);
  }

  get aspect() {
    return 1;
  }

  async load(url: string) {
    const gltf = await new GLTFLoader().loadAsync(url);
    if (this.model) this.pivot.remove(this.model);
    this.originals.clear();
    const model = gltf.scene;
    model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh) this.originals.set(m, m.material);
    });
    const box = new THREE.Box3().setFromObject(model);
    box.getSize(this.size);
    const center = box.getCenter(new THREE.Vector3());
    model.position.sub(center);
    this.symmetric = Math.abs(this.size.x - this.size.z) / Math.max(this.size.x, this.size.z) < 0.02;
    this.pivot.add(model);
    this.model = model;
    this.keepMat = !this.keepMat; // принудительно применить материалы
    this.applyMaterials(!this.keepMat);
    this.userX = this.symmetric ? 0.3 : 0;
    this.userY = 0;
  }

  private applyMaterials(keep: boolean) {
    if (keep === this.keepMat) return;
    this.keepMat = keep;
    for (const [m, orig] of this.originals) m.material = keep ? orig : this.white;
  }

  /** Поза на момент t (для экспорта видео): без сглаживания, вращение — spin рад. */
  pose(t: number, spin: number) {
    this.spin = spin;
    this.ry = this.breathe ? Math.sin(t * 0.6) * BREATH : 0;
    this.rx = this.breathe ? Math.sin(t * 0.45 + 1) * BREATH * 0.4 : 0;
  }

  /** Плавное движение; возвращает true, если поворот заметно изменился. */
  tick(): boolean {
    const t = (performance.now() - this.t0) / 1000;
    const dt = 1 / 60;
    this.spin += this.autoSpin * dt;
    const by = this.breathe ? Math.sin(t * 0.6) * BREATH : 0;
    const bx = this.breathe ? Math.sin(t * 0.45 + 1) * BREATH * 0.4 : 0;
    // наклона за курсором нет: модель вращается только мышью (перетаскиванием)
    const tx = 0;
    const ty = 0;
    const pry = this.ry;
    const prx = this.rx;
    this.ry += (tx + by - this.ry) * 0.07;
    this.rx += (ty + bx - this.rx) * 0.07;
    return Math.abs(pry - this.ry) > 1e-4 || Math.abs(prx - this.rx) > 1e-4 || this.autoSpin !== 0;
  }

  sample(cols: number, rows: number, o: ModelOpts): Pixels {
    const W = cols * SUB;
    const H = rows * SUB;
    if (!this.target || this.target.width !== W || this.target.height !== H) {
      this.target?.dispose();
      this.target = new THREE.WebGLRenderTarget(W, H);
      this.renderer.setSize(W, H, false);
      this.buf = new Uint8Array(W * H * 4);
    }
    this.applyMaterials(o.keepMaterials);
    this.key.intensity = o.lightPower;
    this.key.position.set(o.lightX * 4, o.lightY * 4, 2.5);
    this.hemi.intensity = o.ambient;

    // вписываем как постер: до fill высоты и до 62 % ширины… с учётом формы кадра
    const cam = this.camera;
    cam.aspect = W / H;
    const tanH = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    const span = Math.max(this.size.x, this.size.z);
    const wFill = Math.min(0.92, o.fill * 0.82);
    const dist = Math.max(this.size.y / o.fill / 2 / tanH, span / wFill / 2 / (tanH * cam.aspect));
    cam.near = dist / 100;
    cam.far = dist * 10;
    cam.position.set(0, 0, dist + this.size.z / 2);
    cam.lookAt(0, 0, 0);
    cam.updateProjectionMatrix();

    const rx = this.userX + this.rx;
    const ry = this.userY + this.ry + this.spin;
    if (this.symmetric && this.autoSpin === 0) this.pivot.rotation.set(rx, this.userY, -this.ry * 0.5);
    else this.pivot.rotation.set(rx, ry, 0, 'YXZ');

    this.renderer.setRenderTarget(this.target);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear();
    this.renderer.render(this.scene, cam);
    this.renderer.readRenderTargetPixels(this.target, 0, 0, W, H, this.buf);
    this.renderer.setRenderTarget(null);
    return { data: this.buf, flipY: true };
  }
}
