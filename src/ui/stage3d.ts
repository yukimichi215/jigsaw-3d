import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { BuildResult, Doc, PieceModel } from '../core/types.ts';
import { h } from './dom.ts';

type Any = any; // eslint-disable-line

interface Item { mesh: Any; model: PieceModel; from: number[]; to: number[]; lift: number }

export class Stage3D {
  readonly el: HTMLElement;
  private renderer: Any = null;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(32, 1, 1, 5000);
  private controls: Any;
  private items: Item[] = [];
  private tray: Any = null;
  private bed = new THREE.Group();
  private sun = new THREE.DirectionalLight(0xffffff, 2.3);
  private result: BuildResult | null = null;
  private plates: { plate: number; dx: number; dy: number }[] | null = null;
  private bedSize: [number, number] = [220, 220];
  private spread = 0;
  private mode: 'puzzle' | 'plates' = 'puzzle';
  private lifted = -1;
  private hot = new Set<number>();
  private raf = 0;
  private animStart = 0;
  private framed = '';
  private failed = false;
  private msg = h('p', { class: 'empty3d' }, '立体を作っています');
  visible = false;

  constructor() {
    const slider = h('input', { type: 'range', min: 0, max: 100, value: 0, 'aria-label': 'ピースをばらす' });
    slider.addEventListener('input', () => { this.spread = +slider.value / 100; this.place(false); });
    this.el = h('div', { class: 'stage3d' }, this.msg, h('label', { class: 'spread' }, h('span', {}, 'ばらす'), slider));
    new ResizeObserver(() => this.resize()).observe(this.el);
  }

  private init(): boolean {
    if (this.renderer) return true;
    try {
      this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      this.failed = true;
      this.msg.textContent = 'このブラウザーでは立体を表示できません。平面の表示と保存はそのまま使えます。';
      this.msg.hidden = false;
      return false;
    }
    const r = this.renderer;
    r.setPixelRatio(Math.min(devicePixelRatio, 2));
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.domElement.setAttribute('aria-label', '立体の表示。ドラッグで回転、ホイールで拡大');
    this.el.prepend(r.domElement);
    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, r.domElement);
    this.controls.maxPolarAngle = Math.PI * 0.95;
    this.controls.zoomToCursor = true;
    this.controls.addEventListener('change', () => this.draw());
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x9fb0aa, 1.7), this.sun, this.sun.target, this.bed);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    this.sun.shadow.normalBias = 0.12;
    let down = [0, 0];
    r.domElement.addEventListener('pointerdown', (e: PointerEvent) => { down = [e.clientX, e.clientY]; });
    r.domElement.addEventListener('pointerup', (e: PointerEvent) => {
      if (Math.hypot(e.clientX - down[0], e.clientY - down[1]) < 5) this.pick(e);
    });
    this.resize();
    return true;
  }

  private resize() {
    const w = this.el.clientWidth, ht = this.el.clientHeight;
    if (!w || !ht || !this.renderer) return;
    this.renderer.setSize(w, ht);
    this.camera.aspect = w / ht;
    this.camera.updateProjectionMatrix();
    this.frame(true);
    this.draw();
  }

  draw() {
    if (this.raf || !this.renderer || !this.visible) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.tick(); });
  }

  private tick() {
    const t = this.animStart ? Math.min(1, (performance.now() - this.animStart) / 420) : 1;
    const k = 1 - (1 - t) ** 3;
    for (const i of this.items) i.mesh.position.set(...i.from.map((v, q) => v + (i.to[q] - v) * k));
    this.renderer.render(this.scene, this.camera);
    if (t < 1) this.draw(); else this.animStart = 0;
  }

  show(r: BuildResult, doc: Doc) {
    if (!this.init()) return;
    this.msg.hidden = true;
    this.result = r;
    this.lifted = -1;
    this.hot.clear();
    this.plates = null;
    for (const i of this.items) { this.scene.remove(i.mesh); i.mesh.geometry.dispose(); }
    if (this.tray) { this.scene.remove(this.tray); this.tray.geometry.dispose(); this.tray = null; }
    this.items = r.pieces.map((m) => {
      const mesh = this.mesh(m);
      return { mesh, model: m, from: [0, 0, 0], to: [0, 0, 0], lift: 0 };
    });
    if (r.tray) this.tray = this.mesh(r.tray);
    this.bedSize = [doc.settings.bedW, doc.settings.bedD];
    this.paint(doc);
    this.place(false);
    this.frame();
    this.draw();
  }

  private mesh(m: PieceModel) {
    const n = m.parts.reduce((q, p) => q + p.pos.length, 0), pos = new Float32Array(n);
    let o = 0;
    for (const p of m.parts) { pos.set(p.pos, o); o += p.pos.length; }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n), 3));
    g.computeVertexNormals();
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0 }));
    mesh.castShadow = mesh.receiveShadow = true;
    this.scene.add(mesh);
    return mesh;
  }

  /** 別の絵を開いたとき、前の立体を片付ける */
  clear() {
    for (const i of this.items) { this.scene.remove(i.mesh); i.mesh.geometry.dispose(); }
    if (this.tray) { this.scene.remove(this.tray); this.tray.geometry.dispose(); }
    for (const c of [...this.bed.children]) { this.bed.remove(c); c.geometry.dispose(); }
    this.items = [];
    this.tray = this.result = null;
    this.framed = '';
    if (!this.renderer) return;
    this.msg.hidden = false;
    this.draw();
  }

  /** 色だけの変更は、形を作り直さずに塗り替える */
  paint(doc: Doc) {
    if (!this.result) return;
    const col = new Map<number, Any>([[-1, new THREE.Color(doc.settings.baseHex)], ...doc.colors.map((c) => [c.id, new THREE.Color(c.hex)] as [number, Any])]);
    const run = (mesh: Any, m: PieceModel) => {
      const a = mesh.geometry.attributes.color;
      let o = 0;
      for (const p of m.parts) {
        const c = col.get(p.color) ?? col.get(-1);
        for (let i = 0; i < p.pos.length; i += 3) { a.array[o++] = c.r; a.array[o++] = c.g; a.array[o++] = c.b; }
      }
      a.needsUpdate = true;
    };
    for (const i of this.items) run(i.mesh, i.model);
    if (this.tray) run(this.tray, this.result.tray!);
    this.draw();
  }

  /** 計算し直しているあいだ、表示中の立体が古いことを示す */
  set stale(on: boolean) { this.el.classList.toggle('stale', on && !!this.result); }

  /** 立体がまだないときに出す文 */
  set note(t: string) { if (!this.failed) this.msg.textContent = t; }

  setBed(w: number, d: number) { this.bedSize = [w, d]; }

  setMode(mode: 'puzzle' | 'plates', plates: { plate: number; dx: number; dy: number }[] | null) {
    const same = this.mode === mode && (mode === 'puzzle' || (this.plates && plates && this.plates === plates));
    this.mode = mode;
    this.plates = plates;
    this.el.classList.toggle('plates', mode === 'plates');
    if (same) return;
    this.lifted = -1;
    this.place(true);
    this.frame();
  }

  markPieces(list: number[]) {
    this.hot = new Set(list);
    for (const [i, it] of this.items.entries()) {
      it.mesh.material.emissive.set(this.hot.has(i) ? 0xd6006f : 0x000000);
      it.mesh.material.emissiveIntensity = 0.75;
    }
    this.place(true);
  }

  private place(animate: boolean) {
    const r = this.result;
    if (!r) return;
    const cx = r.width / 2, cy = r.height / 2;
    this.items.forEach((it, i) => {
      it.from = [it.mesh.position.x, it.mesh.position.y, it.mesh.position.z];
      const up = i === this.lifted || this.hot.has(i) ? 12 : 0;
      const p = this.mode === 'plates' ? this.plates?.[i] : null;
      if (p) it.to = [p.dx + p.plate * (this.bedSize[0] + 30), p.dy, up];
      else {
        const base = r.tray && this.spread < 0.01 ? 1.6 : 0;
        it.to = [(it.model.cx - cx) * this.spread * 0.9, (it.model.cy - cy) * this.spread * 0.9, base + up];
      }
      if (!animate) it.from = it.to;
    });
    if (this.tray) this.tray.visible = this.mode === 'puzzle' && this.spread < 0.01;
    this.animStart = animate && !matchMedia('(prefers-reduced-motion: reduce)').matches ? performance.now() : 0;
    if (!this.animStart) for (const it of this.items) it.from = it.to;
    this.drawBed();
    this.draw();
  }

  private drawBed() {
    for (const c of [...this.bed.children]) { this.bed.remove(c); c.geometry.dispose(); }
    const r = this.result!;
    const add = (x: number, y: number, w: number, d: number, color: number, z: number) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshStandardMaterial({ color, roughness: 0.95 }));
      m.position.set(x + w / 2, y + d / 2, z);
      m.receiveShadow = true;
      this.bed.add(m);
    };
    if (this.mode === 'plates' && this.plates) {
      const n = Math.max(0, ...this.plates.map((p) => p.plate)) + 1, [w, d] = this.bedSize;
      for (let i = 0; i < n; i++) {
        add(i * (w + 30), 0, w, d, 0x39444a, -0.05);
        const pts: number[] = [];
        for (let x = 0; x <= w + 0.01; x += 20) pts.push(x, 0, 0, x, d, 0);
        for (let y = 0; y <= d + 0.01; y += 20) pts.push(0, y, 0, w, y, 0);
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
        const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x59686f }));
        l.position.set(i * (w + 30), 0, 0);
        this.bed.add(l);
      }
    } else {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(r.width * 6, r.height * 6), new THREE.ShadowMaterial({ opacity: 0.22 }));
      m.position.set(r.width / 2, r.height / 2, -0.05);
      m.receiveShadow = true;
      this.bed.add(m);
    }
  }

  private frame(force = false) {
    const r = this.result;
    if (!r || !this.controls) return;
    const n = this.plates && this.mode === 'plates' ? Math.max(0, ...this.plates.map((p) => p.plate)) + 1 : 0;
    const w = n ? n * (this.bedSize[0] + 30) - 30 : r.width + 10, d = n ? this.bedSize[1] : r.height + 10;
    const key = `${n},${w.toFixed(0)},${d.toFixed(0)}`;
    if (key === this.framed && !force) return;
    this.framed = key;
    const cx = n ? w / 2 : r.width / 2, cy = n ? d / 2 : r.height / 2;
    const half = Math.tan((this.camera.fov * Math.PI) / 360);
    const dist = Math.max((w / 2) / (half * this.camera.aspect), (d / 2) / half) * 1.12 + d * 0.25;
    this.controls.target.set(cx, cy, 0);
    this.camera.position.set(cx, cy - dist * 0.6, dist * 0.82);
    this.camera.near = dist / 50;
    this.camera.far = dist * 20;
    this.camera.updateProjectionMatrix();
    const R = Math.hypot(w, d) * 0.62;
    this.sun.position.set(cx - R * 0.9, cy + R * 0.5, R * 1.5);
    this.sun.target.position.set(cx, cy, 0);
    Object.assign(this.sun.shadow.camera, { left: -R, right: R, top: R, bottom: -R, near: 1, far: R * 5 });
    this.sun.shadow.camera.updateProjectionMatrix();
    this.controls.update();
  }

  private pick(e: PointerEvent) {
    const r = this.renderer.domElement.getBoundingClientRect();
    const ray = new THREE.Raycaster();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), this.camera);
    const hit = ray.intersectObjects(this.items.map((i) => i.mesh))[0];
    const i = hit ? this.items.findIndex((q) => q.mesh === hit.object) : -1;
    this.lifted = i === this.lifted ? -1 : i;
    if (this.hot.size) this.markPieces([]); else this.place(true);
  }
}
