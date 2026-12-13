import * as THREE from 'three';
import type {
  CarId,
  CarPhysicsState,
  CarSpec,
  QualityLevel,
  TrackAtmosphere,
} from '../types';
import type { TrackSpline } from '../core/spline';

const MAX_SMOKE_PARTICLES = 760;
const MAX_SPARK_PARTICLES = 240;
const MAX_SKID_QUADS = 1200;

interface QualityBudget {
  smokeMax: number;
  sparkMax: number;
  skidMax: number;
  emitScale: number;
}

const QUALITY_BUDGETS: Record<QualityLevel, QualityBudget> = {
  low: { smokeMax: 240, sparkMax: 85, skidMax: 420, emitScale: 0.56 },
  medium: { smokeMax: 480, sparkMax: 160, skidMax: 800, emitScale: 0.84 },
  high: { smokeMax: MAX_SMOKE_PARTICLES, sparkMax: MAX_SPARK_PARTICLES, skidMax: MAX_SKID_QUADS, emitScale: 1.0 },
};

interface CarSkidTracker {
  hasPrev: boolean;
  prevLX: number;
  prevLY: number;
  prevLZ: number;
  prevRX: number;
  prevRY: number;
  prevRZ: number;
  hasPrevVel: boolean;
  prevVx: number;
  prevVz: number;
  sparkBurstCooldown: number;
  smokeAccum: number;
  dustAccum: number;
  sprayAccum: number;
  scrapeAccum: number;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function createSoftSmokeTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    // Dense multi-lobe volumetric cloud puff (peak center alpha ~0.92, zero hard square edges)
    const lobes = [
      // Subtle lower-cloud self-shadow depth lobes
      { x: 64, y: 74, r: 44, a: 0.56, shade: 230 },
      { x: 46, y: 70, r: 36, a: 0.48, shade: 234 },
      { x: 82, y: 70, r: 36, a: 0.48, shade: 234 },
      // Rich volumetric core
      { x: 64, y: 63, r: 54, a: 0.76, shade: 248 },
      // Bright billowing upper/side cumulus puffs
      { x: 49, y: 54, r: 38, a: 0.54, shade: 255 },
      { x: 79, y: 55, r: 37, a: 0.52, shade: 255 },
      { x: 64, y: 46, r: 35, a: 0.50, shade: 255 },
      { x: 64, y: 62, r: 32, a: 0.52, shade: 255 },
    ];
    for (let i = 0; i < lobes.length; i++) {
      const l = lobes[i];
      const s = l.shade;
      const grad = ctx.createRadialGradient(l.x, l.y, 1, l.x, l.y, l.r);
      grad.addColorStop(0, `rgba(${s},${s},${Math.min(255, s + 2)},${l.a})`);
      grad.addColorStop(0.45, `rgba(${s},${s},${Math.min(255, s + 2)},${l.a * 0.68})`);
      grad.addColorStop(0.78, `rgba(${s},${s},${Math.min(255, s + 2)},${l.a * 0.22})`);
      grad.addColorStop(1, `rgba(${s},${s},${Math.min(255, s + 2)},0)`);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(l.x, l.y, l.r, 0, Math.PI * 2);
      ctx.fill();
    }

    // Soft radial vignette mask guarantees 0 alpha right at texture rim (no quad edge seams)
    ctx.globalCompositeOperation = 'destination-in';
    const mask = ctx.createRadialGradient(64, 64, 18, 64, 64, 62);
    mask.addColorStop(0, 'rgba(255,255,255,1.0)');
    mask.addColorStop(0.72, 'rgba(255,255,255,0.92)');
    mask.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = mask;
    ctx.fillRect(0, 0, size, size);
    ctx.globalCompositeOperation = 'source-over';
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

function createSparkTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, size, size);
    const grad = ctx.createRadialGradient(32, 32, 1, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255,255,245,1.0)');
    grad.addColorStop(0.25, 'rgba(255,215,110,0.92)');
    grad.addColorStop(0.6, 'rgba(255,115,20,0.45)');
    grad.addColorStop(1, 'rgba(255,60,0,0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

const PARTICLE_VERT = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aAlpha;
  attribute float aRot;

  uniform float uHalfViewportH;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vSin;
  varying float vCos;

  void main() {
    vColor = aColor;
    vAlpha = aAlpha;
    vSin = sin(aRot);
    vCos = cos(aRot);

    if (aAlpha <= 0.002 || aSize <= 0.001) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      return;
    }

    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPos;
    float dist = max(1.4, -mvPos.z);
    // Fade smoke particles softly when they pass very close to the chase camera lens
    float nearFade = smoothstep(2.4, 5.6, dist);
    vAlpha = aAlpha * nearFade;
    float projScale = projectionMatrix[1][1] * uHalfViewportH;
    gl_PointSize = clamp((aSize * projScale) / dist, 1.5, 220.0);
  }
`;

const PARTICLE_FRAG = /* glsl */ `
  uniform sampler2D uMap;

  varying vec3 vColor;
  varying float vAlpha;
  varying float vSin;
  varying float vCos;

  void main() {
    vec2 centered = gl_PointCoord - 0.5;
    vec2 rotated = vec2(
      centered.x * vCos - centered.y * vSin,
      centered.x * vSin + centered.y * vCos
    ) + 0.5;
    vec4 tex = texture2D(uMap, rotated);
    float alpha = tex.a * vAlpha;
    if (alpha < 0.008) discard;
    gl_FragColor = vec4(vColor * tex.rgb, alpha);
  }
`;

const SKID_VERT = /* glsl */ `
  attribute float aAlpha;
  attribute float aAcross;
  varying float vAlpha;
  varying float vAcross;
  void main() {
    vAlpha = aAlpha;
    vAcross = aAcross;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKID_FRAG = /* glsl */ `
  uniform vec3 uColor;
  uniform float uMaxOpacity;
  varying float vAlpha;
  varying float vAcross;
  void main() {
    float edge = smoothstep(0.0, 0.16, vAcross) * smoothstep(1.0, 0.84, vAcross);
    float tread = 0.86 + 0.14 * cos(vAcross * 18.84955);
    float alpha = vAlpha * uMaxOpacity * edge * tread;
    if (alpha < 0.008) discard;
    gl_FragColor = vec4(uColor, alpha);
  }
`;

export class EffectsManager {
  private readonly scene: THREE.Scene;
  private readonly atmosphere: TrackAtmosphere;
  private budget: QualityBudget;

  // Color presets parsed once (zero allocations in update loop)
  private readonly dustColor = new THREE.Color();
  private readonly smokeColor = new THREE.Color();
  private readonly sprayColor = new THREE.Color('#c2e2ff');

  // --- Smoke / Dust / Spray Particle Pool ---
  private readonly smokePositions = new Float32Array(MAX_SMOKE_PARTICLES * 3);
  private readonly smokeColors = new Float32Array(MAX_SMOKE_PARTICLES * 3);
  private readonly smokeSizes = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeAlphas = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeRots = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeVx = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeVy = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeVz = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeAge = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeLife = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeStartSize = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeEndSize = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokePeakAlpha = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeRotVel = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeDrag = new Float32Array(MAX_SMOKE_PARTICLES);
  private readonly smokeGravity = new Float32Array(MAX_SMOKE_PARTICLES);
  private smokeCursor = 0;

  private readonly smokeGeo: THREE.BufferGeometry;
  private readonly smokeMat: THREE.ShaderMaterial;
  private readonly smokePoints: THREE.Points;
  private readonly smokeTex: THREE.CanvasTexture;

  // --- Metallic Collision Spark Pool ---
  private readonly sparkPositions = new Float32Array(MAX_SPARK_PARTICLES * 3);
  private readonly sparkColors = new Float32Array(MAX_SPARK_PARTICLES * 3);
  private readonly sparkSizes = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkAlphas = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkRots = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkVx = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkVy = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkVz = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkAge = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkLife = new Float32Array(MAX_SPARK_PARTICLES);
  private readonly sparkFloorY = new Float32Array(MAX_SPARK_PARTICLES);
  private sparkCursor = 0;

  private readonly sparkGeo: THREE.BufferGeometry;
  private readonly sparkMat: THREE.ShaderMaterial;
  private readonly sparkPoints: THREE.Points;
  private readonly sparkTex: THREE.CanvasTexture;

  // --- Dynamic Skidmarks Ring-Buffer ---
  private readonly skidPositions = new Float32Array(MAX_SKID_QUADS * 4 * 3);
  private readonly skidAlphas = new Float32Array(MAX_SKID_QUADS * 4);
  private readonly skidAcross = new Float32Array(MAX_SKID_QUADS * 4);
  private skidCursor = 0;
  private skidDirty = false;

  private readonly skidGeo: THREE.BufferGeometry;
  private readonly skidMat: THREE.ShaderMaterial;
  private readonly skidMesh: THREE.Mesh;

  // Reusable per-car state map (entries created once per car id)
  private readonly trackers = new Map<string, CarSkidTracker>();
  private rngSeed = 1337;

  constructor(scene: THREE.Scene, atmosphere: TrackAtmosphere, quality: QualityLevel) {
    this.scene = scene;
    this.atmosphere = atmosphere;
    this.budget = QUALITY_BUDGETS[quality] ?? QUALITY_BUDGETS.medium;

    this.dustColor.set(atmosphere.offroadDustColor || '#c96a3b');
    // Track-harmonized volumetric tire smoke tint:
    // - Wet Night Port: luminous mist-blue/silver so smoke pops cleanly at night
    // - Alpine Pass Dusk: cool moonlight-silver
    // - Canyon Sunset: warm sunlit ivory-peach
    if (atmosphere.wetness > 0.5) {
      this.smokeColor.set('#cee2f7');
    } else if (atmosphere.offroadDustType === 'gravel') {
      this.smokeColor.set('#dfe7f4');
    } else {
      this.smokeColor.set('#f7ebde');
    }

    // 1. Smoke / Dust / Spray Layer
    this.smokeTex = createSoftSmokeTexture();
    this.smokeGeo = new THREE.BufferGeometry();
    this.smokeGeo.setAttribute('position', new THREE.BufferAttribute(this.smokePositions, 3));
    this.smokeGeo.setAttribute('aColor', new THREE.BufferAttribute(this.smokeColors, 3));
    this.smokeGeo.setAttribute('aSize', new THREE.BufferAttribute(this.smokeSizes, 1));
    this.smokeGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.smokeAlphas, 1));
    this.smokeGeo.setAttribute('aRot', new THREE.BufferAttribute(this.smokeRots, 1));

    this.smokeMat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: this.smokeTex },
        uHalfViewportH: { value: 450 },
      },
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.smokePoints = new THREE.Points(this.smokeGeo, this.smokeMat);
    this.smokePoints.frustumCulled = false;
    this.smokePoints.renderOrder = 6;
    this.scene.add(this.smokePoints);

    // 2. Additive Spark Layer
    this.sparkTex = createSparkTexture();
    this.sparkGeo = new THREE.BufferGeometry();
    this.sparkGeo.setAttribute('position', new THREE.BufferAttribute(this.sparkPositions, 3));
    this.sparkGeo.setAttribute('aColor', new THREE.BufferAttribute(this.sparkColors, 3));
    this.sparkGeo.setAttribute('aSize', new THREE.BufferAttribute(this.sparkSizes, 1));
    this.sparkGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.sparkAlphas, 1));
    this.sparkGeo.setAttribute('aRot', new THREE.BufferAttribute(this.sparkRots, 1));

    this.sparkMat = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: this.sparkTex },
        uHalfViewportH: { value: 450 },
      },
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    this.sparkPoints = new THREE.Points(this.sparkGeo, this.sparkMat);
    this.sparkPoints.frustumCulled = false;
    this.sparkPoints.renderOrder = 8;
    this.scene.add(this.sparkPoints);

    // 3. Skidmark Ring-Buffer Mesh
    const skidIndices = new Uint16Array(MAX_SKID_QUADS * 6);
    for (let q = 0; q < MAX_SKID_QUADS; q++) {
      const v = q * 4;
      const idx = q * 6;
      skidIndices[idx] = v;
      skidIndices[idx + 1] = v + 1;
      skidIndices[idx + 2] = v + 2;
      skidIndices[idx + 3] = v + 1;
      skidIndices[idx + 4] = v + 3;
      skidIndices[idx + 5] = v + 2;
      this.skidAcross[v] = 0;
      this.skidAcross[v + 1] = 1;
      this.skidAcross[v + 2] = 0;
      this.skidAcross[v + 3] = 1;
    }

    this.skidGeo = new THREE.BufferGeometry();
    this.skidGeo.setAttribute('position', new THREE.BufferAttribute(this.skidPositions, 3));
    this.skidGeo.setAttribute('aAlpha', new THREE.BufferAttribute(this.skidAlphas, 1));
    this.skidGeo.setAttribute('aAcross', new THREE.BufferAttribute(this.skidAcross, 1));
    this.skidGeo.setIndex(new THREE.BufferAttribute(skidIndices, 1));

    this.skidMat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(atmosphere.wetness > 0.5 ? '#090b10' : '#0b0c0f') },
        uMaxOpacity: { value: atmosphere.wetness > 0.5 ? 0.58 : 0.86 },
      },
      vertexShader: SKID_VERT,
      fragmentShader: SKID_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
    });

    this.skidMesh = new THREE.Mesh(this.skidGeo, this.skidMat);
    this.skidMesh.frustumCulled = false;
    this.skidMesh.renderOrder = 2;
    this.scene.add(this.skidMesh);
  }

  private rand(): number {
    // Fast deterministic LCG (zero allocations)
    this.rngSeed = (this.rngSeed * 1664525 + 1013904223) >>> 0;
    return this.rngSeed / 4294967296;
  }

  private randRange(min: number, max: number): number {
    return min + (max - min) * this.rand();
  }

  setQuality(quality: QualityLevel): void {
    this.budget = QUALITY_BUDGETS[quality] ?? QUALITY_BUDGETS.medium;
    // Clear particles beyond the new budget ceiling so GPU skips them immediately
    for (let i = this.budget.smokeMax; i < MAX_SMOKE_PARTICLES; i++) {
      this.smokeLife[i] = 0;
      this.smokeAlphas[i] = 0;
      this.smokeSizes[i] = 0;
    }
    for (let i = this.budget.sparkMax; i < MAX_SPARK_PARTICLES; i++) {
      this.sparkLife[i] = 0;
      this.sparkAlphas[i] = 0;
      this.sparkSizes[i] = 0;
    }
    for (let q = this.budget.skidMax; q < MAX_SKID_QUADS; q++) {
      const v = q * 4;
      this.skidAlphas[v] = 0;
      this.skidAlphas[v + 1] = 0;
      this.skidAlphas[v + 2] = 0;
      this.skidAlphas[v + 3] = 0;
    }
    this.skidDirty = true;
  }

  reset(): void {
    this.smokeLife.fill(0);
    this.smokeAge.fill(0);
    this.smokeAlphas.fill(0);
    this.smokeSizes.fill(0);
    this.smokeCursor = 0;

    this.sparkLife.fill(0);
    this.sparkAge.fill(0);
    this.sparkAlphas.fill(0);
    this.sparkSizes.fill(0);
    this.sparkCursor = 0;

    this.skidPositions.fill(0);
    this.skidAlphas.fill(0);
    this.skidCursor = 0;
    this.skidDirty = true;

    this.trackers.forEach((t) => {
      t.hasPrev = false;
      t.hasPrevVel = false;
      t.sparkBurstCooldown = 0;
      t.smokeAccum = 0;
      t.dustAccum = 0;
      t.sprayAccum = 0;
      t.scrapeAccum = 0;
    });

    this.markAttributesDirty();
  }

  private getTracker(carId: string): CarSkidTracker {
    let t = this.trackers.get(carId);
    if (!t) {
      t = {
        hasPrev: false,
        prevLX: 0,
        prevLY: 0,
        prevLZ: 0,
        prevRX: 0,
        prevRY: 0,
        prevRZ: 0,
        hasPrevVel: false,
        prevVx: 0,
        prevVz: 0,
        sparkBurstCooldown: 0,
        smokeAccum: 0,
        dustAccum: 0,
        sprayAccum: 0,
        scrapeAccum: 0,
      };
      this.trackers.set(carId, t);
    }
    return t;
  }

  private spawnSmoke(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    r: number,
    g: number,
    b: number,
    startSize: number,
    endSize: number,
    peakAlpha: number,
    life: number,
    drag: number,
    gravity: number
  ): void {
    const cap = this.budget.smokeMax;
    if (cap <= 0) return;
    const idx = this.smokeCursor % cap;
    this.smokeCursor = (idx + 1) % cap;

    const p3 = idx * 3;
    this.smokePositions[p3] = x;
    this.smokePositions[p3 + 1] = y;
    this.smokePositions[p3 + 2] = z;

    this.smokeColors[p3] = r;
    this.smokeColors[p3 + 1] = g;
    this.smokeColors[p3 + 2] = b;

    this.smokeVx[idx] = vx;
    this.smokeVy[idx] = vy;
    this.smokeVz[idx] = vz;
    this.smokeAge[idx] = 0;
    this.smokeLife[idx] = life;
    this.smokeStartSize[idx] = startSize;
    this.smokeEndSize[idx] = endSize;
    this.smokePeakAlpha[idx] = peakAlpha;
    this.smokeSizes[idx] = startSize;
    this.smokeAlphas[idx] = 0.05;
    this.smokeRots[idx] = this.randRange(0, Math.PI * 2);
    this.smokeRotVel[idx] = this.randRange(-1.4, 1.4);
    this.smokeDrag[idx] = drag;
    this.smokeGravity[idx] = gravity;
  }

  private spawnSpark(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    floorY: number,
    life: number,
    size: number
  ): void {
    const cap = this.budget.sparkMax;
    if (cap <= 0) return;
    const idx = this.sparkCursor % cap;
    this.sparkCursor = (idx + 1) % cap;

    const p3 = idx * 3;
    this.sparkPositions[p3] = x;
    this.sparkPositions[p3 + 1] = y;
    this.sparkPositions[p3 + 2] = z;

    // Hot white-gold starting color (shifts to vibrant orange-amber with age)
    this.sparkColors[p3] = 1.0;
    this.sparkColors[p3 + 1] = 0.96;
    this.sparkColors[p3 + 2] = 0.78;

    this.sparkVx[idx] = vx;
    this.sparkVy[idx] = vy;
    this.sparkVz[idx] = vz;
    this.sparkAge[idx] = 0;
    this.sparkLife[idx] = life;
    this.sparkFloorY[idx] = floorY;
    this.sparkSizes[idx] = size;
    this.sparkAlphas[idx] = 1.0;
    this.sparkRots[idx] = 0;
  }

  private pushSkidQuad(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    nx: number,
    ny: number,
    nz: number,
    halfWidth: number,
    alpha: number
  ): void {
    const cap = this.budget.skidMax;
    if (cap <= 0) return;

    const dx = x1 - x0;
    const dy = y1 - y0;
    const dz = z1 - z0;
    const segLen = Math.hypot(dx, dy, dz);
    if (segLen < 0.16 || segLen > 5.5) return;

    // Side vector perpendicular to segment direction and road normal: dir x normal
    const dirX = dx / segLen;
    const dirY = dy / segLen;
    const dirZ = dz / segLen;
    let sx = dirY * nz - dirZ * ny;
    let sy = dirZ * nx - dirX * nz;
    let sz = dirX * ny - dirY * nx;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    sx = (sx / sLen) * halfWidth;
    sy = (sy / sLen) * halfWidth;
    sz = (sz / sLen) * halfWidth;

    // Slight surface offset along road normal prevents z-fighting on banked corners
    const lift = 0.038;
    const lx = nx * lift;
    const ly = ny * lift;
    const lz = nz * lift;

    const quadIdx = this.skidCursor % cap;
    this.skidCursor = (quadIdx + 1) % cap;

    const vBase = quadIdx * 4;
    const pBase = vBase * 3;

    // v0: start-left
    this.skidPositions[pBase] = x0 - sx + lx;
    this.skidPositions[pBase + 1] = y0 - sy + ly;
    this.skidPositions[pBase + 2] = z0 - sz + lz;
    // v1: start-right
    this.skidPositions[pBase + 3] = x0 + sx + lx;
    this.skidPositions[pBase + 4] = y0 + sy + ly;
    this.skidPositions[pBase + 5] = z0 + sz + lz;
    // v2: end-left
    this.skidPositions[pBase + 6] = x1 - sx + lx;
    this.skidPositions[pBase + 7] = y1 - sy + ly;
    this.skidPositions[pBase + 8] = z1 - sz + lz;
    // v3: end-right
    this.skidPositions[pBase + 9] = x1 + sx + lx;
    this.skidPositions[pBase + 10] = y1 + sy + ly;
    this.skidPositions[pBase + 11] = z1 + sz + lz;

    const a = clamp(alpha, 0.08, 1.0);
    this.skidAlphas[vBase] = a;
    this.skidAlphas[vBase + 1] = a;
    this.skidAlphas[vBase + 2] = a;
    this.skidAlphas[vBase + 3] = a;
    this.skidDirty = true;
  }

  update(
    dt: number,
    cars: CarPhysicsState[],
    specs: Record<CarId, CarSpec>,
    _spline: TrackSpline
  ): void {
    const safeDt = clamp(dt, 0.001, 0.05);

    // Keep perspective pixel scaling crisp across window resizes and DPR
    const halfH =
      typeof window !== 'undefined'
        ? (window.innerHeight || 800) * Math.min(window.devicePixelRatio || 1, 2) * 0.5
        : 450;
    this.smokeMat.uniforms.uHalfViewportH.value = halfH;
    this.sparkMat.uniforms.uHalfViewportH.value = halfH;

    const emitScale = this.budget.emitScale;
    const isWetTrack = this.atmosphere.wetness > 0.5;
    const dustType = this.atmosphere.offroadDustType;

    // --- 1. Emit Particles & Skidmarks per Vehicle ---
    for (let i = 0; i < cars.length; i++) {
      const car = cars[i];
      const spec = specs[car.carId];
      if (!spec) continue;

      const tracker = this.getTracker(car.id);
      const dims = spec.dimensions;

      const fwdX = Math.sin(car.yaw);
      const fwdZ = Math.cos(car.yaw);
      const rightX = -Math.cos(car.yaw);
      const rightZ = Math.sin(car.yaw);
      const nx = car.roadNormalX;
      const ny = Math.max(0.3, car.roadNormalY);
      const nz = car.roadNormalZ;

      const rearZ =
        dims.rearAxleZ < 0 ? dims.rearAxleZ : -Math.abs(dims.rearAxleZ || dims.wheelbase * 0.5);
      const halfTrack = (dims.rearTrack || dims.width * 0.82) * 0.5;

      // Exact rear-left (+X = -right) and rear-right (-X = +right) tire patch positions on road plane
      const rlx = car.x + fwdX * rearZ - rightX * halfTrack;
      const rlz = car.z + fwdZ * rearZ - rightZ * halfTrack;
      const rly = car.y - (nx * (rlx - car.x) + nz * (rlz - car.z)) / ny;

      const rrx = car.x + fwdX * rearZ + rightX * halfTrack;
      const rrz = car.z + fwdZ * rearZ + rightZ * halfTrack;
      const rry = car.y - (nx * (rrx - car.x) + nz * (rrz - car.z)) / ny;

      const speedKmh = car.speedKmh;
      const isBrakeLock = car.brake > 0.65 && car.slipRatio > 0.18 && speedKmh > 34;
      const isHandbrakeSlide = car.handbrake && speedKmh > 25;
      const isDriftSmoke = (car.driftIntensity > 0.12 && speedKmh > 22) || isHandbrakeSlide;
      const isWheelspin =
        car.slipRatio > 0.24 && car.throttle > 0.68 && speedKmh > 5 && speedKmh < 85;
      const onPaved = !car.offRoad;

      // Player emits at full cinematic richness; AI cars emit lighter to preserve pool budget & clarity
      const carWeight = car.isPlayer ? 1.0 : 0.45;
      const slideKickDir = Math.abs(car.lateralSpeed) > 1.2 ? Math.sign(car.lateralSpeed) : 0;

      // A. Thick, Billowing Volumetric Tire Smoke (BOTH Rear Tires!)
      if (onPaved && (isDriftSmoke || isBrakeLock || isWheelspin)) {
        const intensity = clamp(
          Math.max(
            car.driftIntensity,
            isHandbrakeSlide ? 0.68 : 0,
            isBrakeLock ? 0.72 : 0,
            isWheelspin ? 0.60 : 0
          ),
          0.18,
          1.0
        );
        // Pair-rate: each tick spawns thick clouds from BOTH rear-left and rear-right tires
        tracker.smokeAccum += safeDt * (15 + 32 * intensity) * emitScale * carWeight;
        while (tracker.smokeAccum >= 1.0) {
          tracker.smokeAccum -= 1.0;

          const basePeakAlpha = (0.36 + 0.18 * intensity) * (isWetTrack ? 0.82 : 1.0);
          const sizeScale = 0.78 + 0.28 * intensity;
          // Outward tail-curl wake so billowing twin plumes trail dramatically in chase cam
          const curlX = -fwdX * (1.8 + 1.6 * intensity) + rightX * slideKickDir * (1.1 + 1.4 * intensity);
          const curlZ = -fwdZ * (1.8 + 1.6 * intensity) + rightZ * slideKickDir * (1.1 + 1.4 * intensity);

          // Rear-Left tire plume
          const tintL = this.randRange(0.93, 1.04);
          this.spawnSmoke(
            rlx + this.randRange(-0.14, 0.14),
            rly + 0.16,
            rlz + this.randRange(-0.14, 0.14),
            car.vx * 0.20 + curlX + this.randRange(-1.2, 1.2),
            this.randRange(0.65, 1.45) * (0.75 + 0.35 * intensity),
            car.vz * 0.20 + curlZ + this.randRange(-1.2, 1.2),
            this.smokeColor.r * tintL,
            this.smokeColor.g * tintL,
            this.smokeColor.b * tintL,
            this.randRange(0.45, 0.68),
            this.randRange(1.95, 2.85) * sizeScale,
            basePeakAlpha,
            this.randRange(0.72, 1.12),
            2.15,
            -0.42
          );

          // Rear-Right tire plume
          const tintR = this.randRange(0.93, 1.04);
          this.spawnSmoke(
            rrx + this.randRange(-0.14, 0.14),
            rry + 0.16,
            rrz + this.randRange(-0.14, 0.14),
            car.vx * 0.20 + curlX + this.randRange(-1.2, 1.2),
            this.randRange(0.65, 1.45) * (0.75 + 0.35 * intensity),
            car.vz * 0.20 + curlZ + this.randRange(-1.2, 1.2),
            this.smokeColor.r * tintR,
            this.smokeColor.g * tintR,
            this.smokeColor.b * tintR,
            this.randRange(0.45, 0.68),
            this.randRange(1.95, 2.85) * sizeScale,
            basePeakAlpha,
            this.randRange(0.72, 1.12),
            2.15,
            -0.42
          );
        }
      } else {
        tracker.smokeAccum = 0;
      }

      // B. Off-Road Terracotta Dust / Alpine Gravel / Coastal Spray (BOTH Rear Tires!)
      if (car.offRoad && speedKmh > 12) {
        const speedNorm = clamp((speedKmh - 12) / 100, 0.2, 1.0);
        tracker.dustAccum += safeDt * (13 + 26 * speedNorm) * emitScale * carWeight;
        while (tracker.dustAccum >= 1.0) {
          tracker.dustAccum -= 1.0;

          for (let side = 0; side < 2; side++) {
            const wx = side === 0 ? rlx : rrx;
            const wy = (side === 0 ? rly : rry) + 0.18;
            const wz = side === 0 ? rlz : rrz;
            const shade = this.randRange(0.86, 1.14);

            if (dustType === 'gravel') {
              // Alpine Pass grit: vigorous flying stones & dusty shoulder haze
              const isGritChunk = this.rand() < 0.45;
              this.spawnSmoke(
                wx + this.randRange(-0.22, 0.22),
                wy,
                wz + this.randRange(-0.22, 0.22),
                -car.vx * 0.12 - fwdX * 2.2 + this.randRange(-2.6, 2.6),
                this.randRange(isGritChunk ? 1.8 : 0.9, isGritChunk ? 3.8 : 2.1) * speedNorm,
                -car.vz * 0.12 - fwdZ * 2.2 + this.randRange(-2.6, 2.6),
                this.dustColor.r * shade,
                this.dustColor.g * shade,
                this.dustColor.b * shade,
                isGritChunk ? this.randRange(0.30, 0.54) : this.randRange(0.55, 0.85),
                isGritChunk ? this.randRange(1.05, 1.75) : this.randRange(2.1, 3.2),
                (isGritChunk ? 0.62 : 0.50) * speedNorm,
                isGritChunk ? this.randRange(0.45, 0.78) : this.randRange(0.68, 1.08),
                isGritChunk ? 1.5 : 2.1,
                isGritChunk ? 4.4 : 0.6
              );
            } else if (dustType === 'spray') {
              // Wet dock shoulder spray plume
              this.spawnSmoke(
                wx + this.randRange(-0.2, 0.2),
                wy + 0.08,
                wz + this.randRange(-0.2, 0.2),
                car.vx * 0.24 - fwdX * 2.4 + this.randRange(-1.8, 1.8),
                this.randRange(1.3, 2.9) * speedNorm,
                car.vz * 0.24 - fwdZ * 2.4 + this.randRange(-1.8, 1.8),
                this.dustColor.r * shade,
                this.dustColor.g * shade,
                this.dustColor.b * shade,
                this.randRange(0.54, 0.86),
                this.randRange(2.2, 3.4),
                0.48 * speedNorm,
                this.randRange(0.48, 0.82),
                2.4,
                1.2
              );
            } else {
              // Red-rock Canyon terracotta dust clouds: thick, billowing & lingering!
              this.spawnSmoke(
                wx + this.randRange(-0.24, 0.24),
                wy,
                wz + this.randRange(-0.24, 0.24),
                car.vx * 0.16 - fwdX * 1.4 + this.randRange(-1.9, 1.9),
                this.randRange(0.85, 2.05) * speedNorm,
                car.vz * 0.16 - fwdZ * 1.4 + this.randRange(-1.9, 1.9),
                this.dustColor.r * shade,
                this.dustColor.g * shade,
                this.dustColor.b * shade,
                this.randRange(0.68, 1.04),
                this.randRange(2.8, 4.35),
                (0.54 + 0.18 * speedNorm) * speedNorm,
                this.randRange(0.85, 1.38),
                1.85,
                -0.38
              );
            }
          }
        }
      } else {
        tracker.dustAccum = 0;
      }

      // C. Wet Night Port High-Speed Twin Rooster-Tail Water Spray Plumes
      if (isWetTrack && onPaved && (speedKmh > 80 || (car.driftIntensity > 0.14 && speedKmh > 42))) {
        const sprayFactor = clamp((speedKmh - 75) / 145, 0.18, 1.0);
        tracker.sprayAccum +=
          safeDt * (10 + 22 * sprayFactor + 16 * car.driftIntensity) * emitScale * carWeight;
        while (tracker.sprayAccum >= 1.0) {
          tracker.sprayAccum -= 1.0;

          for (let side = 0; side < 2; side++) {
            const wx = side === 0 ? rlx : rrx;
            const wy = (side === 0 ? rly : rry) + 0.22;
            const wz = side === 0 ? rlz : rrz;
            const tint = this.randRange(0.92, 1.06);

            this.spawnSmoke(
              wx + this.randRange(-0.14, 0.14),
              wy,
              wz + this.randRange(-0.14, 0.14),
              car.vx * 0.34 - fwdX * (3.6 + 5.2 * sprayFactor) + this.randRange(-1.1, 1.1),
              this.randRange(1.15, 2.65) * (0.65 + 0.55 * sprayFactor),
              car.vz * 0.34 - fwdZ * (3.6 + 5.2 * sprayFactor) + this.randRange(-1.1, 1.1),
              this.sprayColor.r * tint,
              this.sprayColor.g * tint,
              this.sprayColor.b * tint,
              this.randRange(0.48, 0.78),
              this.randRange(1.95, 3.25),
              clamp(0.30 + 0.26 * sprayFactor + 0.18 * car.driftIntensity, 0.25, 0.68),
              this.randRange(0.38, 0.68),
              2.65,
              1.65
            );
          }
        }
      } else {
        tracker.sprayAccum = 0;
      }

      // D. Collision Burst Sparks & Wall/Car Scrape Sparks
      if (tracker.sparkBurstCooldown > 0) {
        tracker.sparkBurstCooldown = Math.max(0, tracker.sparkBurstCooldown - safeDt);
      }

      // Also catch sudden collision impulses that occurred on an earlier 120Hz substep
      let inferredImpact = car.impactIntensity;
      if (tracker.hasPrevVel && inferredImpact <= 0.15) {
        const dv = Math.hypot(car.vx - tracker.prevVx, car.vz - tracker.prevVz);
        if (dv > 5.8 && (car.scrapeIntensity > 0.1 || Math.abs(car.lateralOffset) > 4.5)) {
          inferredImpact = clamp((dv - 4.5) / 14.0, 0.2, 0.9);
        }
      }
      tracker.hasPrevVel = true;
      tracker.prevVx = car.vx;
      tracker.prevVz = car.vz;

      if (inferredImpact > 0.14 && tracker.sparkBurstCooldown <= 0) {
        tracker.sparkBurstCooldown = 0.065;
        const burstCount = Math.round((12 + 24 * inferredImpact) * emitScale);
        for (let k = 0; k < burstCount; k++) {
          const angle = this.randRange(0, Math.PI * 2);
          const horizSpd = this.randRange(4.0, 13.5) * (0.65 + 0.65 * inferredImpact);
          this.spawnSpark(
            car.impactWorldX + this.randRange(-0.2, 0.2),
            car.impactWorldY + this.randRange(-0.12, 0.2),
            car.impactWorldZ + this.randRange(-0.2, 0.2),
            car.vx * 0.44 + Math.cos(angle) * horizSpd,
            this.randRange(2.6, 7.6),
            car.vz * 0.44 + Math.sin(angle) * horizSpd,
            car.y + 0.04,
            this.randRange(0.28, 0.60),
            this.randRange(0.22, 0.42)
          );
        }
      }

      if (car.scrapeIntensity > 0.16) {
        tracker.scrapeAccum += safeDt * (34 + 62 * car.scrapeIntensity) * emitScale;
        while (tracker.scrapeAccum >= 1.0) {
          tracker.scrapeAccum -= 1.0;
          this.spawnSpark(
            car.impactWorldX + this.randRange(-0.16, 0.16),
            car.impactWorldY + this.randRange(-0.1, 0.16),
            car.impactWorldZ + this.randRange(-0.16, 0.16),
            car.vx * 0.34 + this.randRange(-3.8, 3.8),
            this.randRange(1.8, 5.2),
            car.vz * 0.34 + this.randRange(-3.8, 3.8),
            car.y + 0.04,
            this.randRange(0.22, 0.46),
            this.randRange(0.18, 0.34)
          );
        }
      } else {
        tracker.scrapeAccum = 0;
      }

      // E. Bold Twin Rear-Tire Rubber Skidmark Ribbons (~0.34m per tire!)
      const shouldLaySkid =
        onPaved &&
        speedKmh > 18 &&
        (car.driftIntensity > 0.14 ||
          isBrakeLock ||
          (car.handbrake && speedKmh > 22) ||
          isWheelspin);

      if (shouldLaySkid) {
        if (tracker.hasPrev) {
          const distL = Math.hypot(rlx - tracker.prevLX, rlz - tracker.prevLZ);
          const distR = Math.hypot(rrx - tracker.prevRX, rrz - tracker.prevRZ);
          // Smooth dense quad spacing (0.26m) keeps sweeping drift arcs crisp and unbroken
          if (distL >= 0.26 || distR >= 0.26) {
            const skidAlpha = clamp(
              Math.max(
                car.driftIntensity * 1.12 + 0.20,
                isBrakeLock ? 0.94 : 0,
                car.handbrake ? 0.92 : 0,
                isWheelspin ? 0.68 : 0
              ),
              0.32,
              1.0
            );
            const halfTireW = Math.max(0.165, (dims.wheelWidth || 0.28) * 0.62);
            this.pushSkidQuad(
              tracker.prevLX,
              tracker.prevLY,
              tracker.prevLZ,
              rlx,
              rly,
              rlz,
              nx,
              ny,
              nz,
              halfTireW,
              skidAlpha
            );
            this.pushSkidQuad(
              tracker.prevRX,
              tracker.prevRY,
              tracker.prevRZ,
              rrx,
              rry,
              rrz,
              nx,
              ny,
              nz,
              halfTireW,
              skidAlpha
            );
            tracker.prevLX = rlx;
            tracker.prevLY = rly;
            tracker.prevLZ = rlz;
            tracker.prevRX = rrx;
            tracker.prevRY = rry;
            tracker.prevRZ = rrz;
          }
        } else {
          tracker.hasPrev = true;
          tracker.prevLX = rlx;
          tracker.prevLY = rly;
          tracker.prevLZ = rlz;
          tracker.prevRX = rrx;
          tracker.prevRY = rry;
          tracker.prevRZ = rrz;
        }
      } else {
        tracker.hasPrev = false;
      }
    }

    // --- 2. Integrate Active Smoke / Dust / Spray Pool ---
    const smokeMax = this.budget.smokeMax;
    for (let i = 0; i < smokeMax; i++) {
      const life = this.smokeLife[i];
      if (life <= 0) continue;

      const age = this.smokeAge[i] + safeDt;
      if (age >= life) {
        this.smokeLife[i] = 0;
        this.smokeAlphas[i] = 0;
        this.smokeSizes[i] = 0;
        continue;
      }
      this.smokeAge[i] = age;
      const t = age / life;

      const damping = Math.exp(-this.smokeDrag[i] * safeDt);
      this.smokeVx[i] *= damping;
      this.smokeVz[i] *= damping;
      this.smokeVy[i] = this.smokeVy[i] * damping - this.smokeGravity[i] * safeDt;

      const p3 = i * 3;
      this.smokePositions[p3] += this.smokeVx[i] * safeDt;
      this.smokePositions[p3 + 1] += this.smokeVy[i] * safeDt;
      this.smokePositions[p3 + 2] += this.smokeVz[i] * safeDt;

      // Full-bodied billowing expansion & thick-core fade envelope
      const growT = 1 - (1 - t) * (1 - t);
      this.smokeSizes[i] =
        this.smokeStartSize[i] + (this.smokeEndSize[i] - this.smokeStartSize[i]) * growT;
      const fadeIn = t < 0.09 ? t / 0.09 : 1.0;
      const holdFade = t < 0.35 ? 1.0 : 1.0 - (t - 0.35) / 0.65;
      const fadeOut = holdFade * Math.sqrt(Math.max(0, holdFade));
      this.smokeAlphas[i] = this.smokePeakAlpha[i] * fadeIn * fadeOut;
      this.smokeRots[i] += this.smokeRotVel[i] * safeDt;
    }

    // --- 3. Integrate Active Collision Spark Pool ---
    const sparkMax = this.budget.sparkMax;
    for (let i = 0; i < sparkMax; i++) {
      const life = this.sparkLife[i];
      if (life <= 0) continue;

      const age = this.sparkAge[i] + safeDt;
      if (age >= life) {
        this.sparkLife[i] = 0;
        this.sparkAlphas[i] = 0;
        this.sparkSizes[i] = 0;
        continue;
      }
      this.sparkAge[i] = age;
      const t = age / life;

      // Gravity + subtle air drag + crisp road bounce
      const drag = Math.exp(-1.5 * safeDt);
      this.sparkVx[i] *= drag;
      this.sparkVz[i] *= drag;
      this.sparkVy[i] -= 17.5 * safeDt;

      const p3 = i * 3;
      this.sparkPositions[p3] += this.sparkVx[i] * safeDt;
      let nyPos = this.sparkPositions[p3 + 1] + this.sparkVy[i] * safeDt;
      const floorY = this.sparkFloorY[i];
      if (nyPos < floorY) {
        nyPos = floorY;
        this.sparkVy[i] = Math.abs(this.sparkVy[i]) * 0.42;
        this.sparkVx[i] *= 0.8;
        this.sparkVz[i] *= 0.8;
      }
      this.sparkPositions[p3 + 1] = nyPos;
      this.sparkPositions[p3 + 2] += this.sparkVz[i] * safeDt;

      // Cool down from hot yellow-white to glowing amber-orange
      this.sparkColors[p3] = 1.0;
      this.sparkColors[p3 + 1] = 0.92 - t * 0.56;
      this.sparkColors[p3 + 2] = Math.max(0.05, 0.65 - t * 0.62);
      this.sparkAlphas[i] = 1.0 - t * t;
    }

    this.markAttributesDirty();
  }

  private markAttributesDirty(): void {
    (this.smokeGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.smokeGeo.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.smokeGeo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.smokeGeo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
    (this.smokeGeo.attributes.aRot as THREE.BufferAttribute).needsUpdate = true;

    (this.sparkGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeo.attributes.aColor as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
    (this.sparkGeo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;

    if (this.skidDirty) {
      (this.skidGeo.attributes.position as THREE.BufferAttribute).needsUpdate = true;
      (this.skidGeo.attributes.aAlpha as THREE.BufferAttribute).needsUpdate = true;
      this.skidDirty = false;
    }
  }

  dispose(): void {
    this.scene.remove(this.smokePoints);
    this.scene.remove(this.sparkPoints);
    this.scene.remove(this.skidMesh);

    this.smokeGeo.dispose();
    this.smokeMat.dispose();
    this.smokeTex.dispose();

    this.sparkGeo.dispose();
    this.sparkMat.dispose();
    this.sparkTex.dispose();

    this.skidGeo.dispose();
    this.skidMat.dispose();
    this.trackers.clear();
  }
}
