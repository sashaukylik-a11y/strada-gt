import * as THREE from 'three';
import type { CarSpec, QualityLevel, CarRig } from '../types';
import { buildCarRig } from './carBuilder';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function createDarkSlateFloorTexture(): {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
} {
  const size = 512;
  const colorCanvas = document.createElement('canvas');
  colorCanvas.width = size;
  colorCanvas.height = size;
  const cctx = colorCanvas.getContext('2d');

  const roughCanvas = document.createElement('canvas');
  roughCanvas.width = size;
  roughCanvas.height = size;
  const rctx = roughCanvas.getContext('2d');

  if (cctx && rctx) {
    // Rich honed dark architectural slate base
    cctx.fillStyle = '#141821';
    cctx.fillRect(0, 0, size, size);

    // Low-roughness satin sheen with subtle honed mineral variation
    rctx.fillStyle = '#4e4e4e';
    rctx.fillRect(0, 0, size, size);

    let seed = 4219;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    for (let i = 0; i < 460; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const r = 12 + rand() * 44;
      const bright = rand() > 0.5;
      cctx.fillStyle = bright
        ? `rgba(42, 50, 66, ${0.03 + rand() * 0.045})`
        : `rgba(7, 9, 13, ${0.045 + rand() * 0.05})`;
      cctx.beginPath();
      cctx.arc(x, y, r, 0, Math.PI * 2);
      cctx.fill();

      const rv = Math.floor(56 + rand() * 58);
      rctx.fillStyle = `rgba(${rv}, ${rv}, ${rv}, 0.14)`;
      rctx.beginPath();
      rctx.arc(x, y, r * 1.12, 0, Math.PI * 2);
      rctx.fill();
    }

    // Crisp dark architectural floor slab joint grid
    cctx.strokeStyle = 'rgba(6, 8, 12, 0.65)';
    cctx.lineWidth = 2;
    rctx.strokeStyle = 'rgba(215, 215, 215, 0.7)';
    rctx.lineWidth = 2;
    const step = size / 4;
    for (let p = 0; p <= size; p += step) {
      cctx.beginPath();
      cctx.moveTo(p, 0);
      cctx.lineTo(p, size);
      cctx.stroke();
      cctx.beginPath();
      cctx.moveTo(0, p);
      cctx.lineTo(size, p);
      cctx.stroke();

      rctx.beginPath();
      rctx.moveTo(p, 0);
      rctx.lineTo(p, size);
      rctx.stroke();
      rctx.beginPath();
      rctx.moveTo(0, p);
      rctx.lineTo(size, p);
      rctx.stroke();
    }
  }

  const map = new THREE.CanvasTexture(colorCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(9, 9);
  map.colorSpace = THREE.SRGBColorSpace;

  const roughnessMap = new THREE.CanvasTexture(roughCanvas);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.repeat.set(9, 9);

  return { map, roughnessMap };
}

function createTurntableDeckTexture(): THREE.CanvasTexture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = size * 0.5;
    const cy = size * 0.5;
    const grad = ctx.createRadialGradient(cx, cy, 16, cx, cy, size * 0.5);
    grad.addColorStop(0.0, '#222835');
    grad.addColorStop(0.68, '#171c26');
    grad.addColorStop(0.93, '#12161e');
    grad.addColorStop(1.0, '#323c4e');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Precision radial brushed concentric sheen rings
    for (let r = 20; r < size * 0.485; r += 5) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      const isMajor = r % 45 === 0;
      ctx.strokeStyle = isMajor
        ? 'rgba(195, 214, 244, 0.13)'
        : 'rgba(255, 255, 255, 0.028)';
      ctx.lineWidth = isMajor ? 1.5 : 1;
      ctx.stroke();
    }

    // Precision motorsport compass degree ticks around outer bezel
    ctx.strokeStyle = 'rgba(210, 226, 252, 0.18)';
    ctx.lineWidth = 1.5;
    for (let i = 0; i < 72; i++) {
      const a = (i / 72) * Math.PI * 2;
      const major = i % 6 === 0;
      const r0 = major ? size * 0.432 : size * 0.456;
      const r1 = size * 0.474;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      ctx.stroke();
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createAmbientFloorShadowTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const cx = size * 0.5;
    const cy = size * 0.5;
    const grad = ctx.createRadialGradient(cx, cy, size * 0.1, cx, cy, size * 0.5);
    grad.addColorStop(0.0, 'rgba(0, 0, 0, 0.55)');
    grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.30)');
    grad.addColorStop(0.84, 'rgba(0, 0, 0, 0.08)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }
  return new THREE.CanvasTexture(canvas);
}

/**
 * Builds a high-contrast HDR automotive photography studio PMREM environment:
 * razor-crisp bright overhead softbox ribbons & angled flank reflection strips
 * against a deep obsidian studio vault so curved clearcoat paint gleams dramatically!
 */
function buildStudioEnvironment(renderer: THREE.WebGLRenderer): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color('#070a10');

  const tempGeos: THREE.BufferGeometry[] = [];
  const tempMats: THREE.Material[] = [];

  const addPanel = (
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    pos: [number, number, number],
    rot: [number, number, number]
  ) => {
    const geo = new THREE.PlaneGeometry(w, h);
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color().setRGB(r, g, b),
      side: THREE.DoubleSide,
    });
    tempGeos.push(geo);
    tempMats.push(mat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(pos[0], pos[1], pos[2]);
    mesh.rotation.set(rot[0], rot[1], rot[2]);
    envScene.add(mesh);
  };

  // Deep dark studio vault enclosure for high-contrast metallic reflections
  const roomGeo = new THREE.BoxGeometry(26, 13, 26);
  const roomMat = new THREE.MeshBasicMaterial({
    color: '#0c1019',
    side: THREE.BackSide,
  });
  tempGeos.push(roomGeo);
  tempMats.push(roomMat);
  envScene.add(new THREE.Mesh(roomGeo, roomMat));

  // Primary overhead longitudinal studio softbox ribbons (sculpts gleaming roof, hood & deck highlights!)
  addPanel(1.35, 13.5, 4.8, 5.0, 5.4, [0, 5.5, 0], [Math.PI * 0.5, 0, 0]);
  addPanel(0.95, 12.5, 3.8, 4.0, 4.4, [-3.3, 4.9, 0], [Math.PI * 0.5, 0.34, 0]);
  addPanel(0.95, 12.5, 3.8, 4.0, 4.4, [3.3, 4.9, 0], [Math.PI * 0.5, -0.34, 0]);

  // Crisp upper flank softbox ribbons aimed at ~32° elevation so curved shoulders & rear haunches POP!
  addPanel(10.5, 1.35, 3.6, 3.45, 3.25, [7.6, 2.7, 2.2], [0.22, -Math.PI * 0.56, 0]);
  addPanel(10.5, 1.25, 1.7, 2.35, 3.45, [-7.8, 2.6, 1.4], [0.22, Math.PI * 0.52, 0]);

  // Sharp low-horizon studio light slits tracing the sculpted door intake coves & lower fenders
  addPanel(11.0, 0.52, 2.4, 2.6, 3.0, [8.4, 0.85, 0], [0, -Math.PI * 0.5, 0]);
  addPanel(11.0, 0.52, 1.5, 2.0, 2.9, [-8.4, 0.85, 0], [0, Math.PI * 0.5, 0]);

  // Dramatic front & rear rim softbox bands (illuminates nose splitter & rear diffuser/haunches!)
  addPanel(11.5, 1.2, 3.2, 3.3, 3.6, [0, 2.3, 9.2], [0.18, Math.PI, 0]);
  addPanel(11.5, 1.25, 3.0, 3.3, 3.9, [0, 2.0, -9.2], [-0.18, 0, 0]);

  // Subtle dark-slate floor bounce so lower carbon aero & concave alloys stay legible
  addPanel(16.0, 16.0, 0.24, 0.28, 0.38, [0, -2.6, 0], [-Math.PI * 0.5, 0, 0]);

  const rt = pmrem.fromScene(envScene, 0.028);

  for (const g of tempGeos) g.dispose();
  for (const m of tempMats) m.dispose();
  pmrem.dispose();

  return rt;
}

export class GarageScene {
  readonly scene: THREE.Scene;
  readonly camera: THREE.PerspectiveCamera;

  private readonly geometries: THREE.BufferGeometry[] = [];
  private readonly materials: THREE.Material[] = [];
  private readonly textures: THREE.Texture[] = [];
  private readonly envRT: THREE.WebGLRenderTarget;

  private readonly turntableGroup: THREE.Group;
  private readonly carHolder: THREE.Group;
  private readonly contactShadowMesh: THREE.Mesh;
  private readonly ringAccentMat: THREE.MeshStandardMaterial;
  private readonly ringHaloMat: THREE.MeshBasicMaterial;
  private readonly columnAccentMat: THREE.MeshStandardMaterial;

  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;
  private readonly underGlowLight: THREE.PointLight;

  private activeRig: CarRig | null = null;
  private activeSpec: CarSpec | null = null;
  private quality: QualityLevel = 'high';

  // Smooth orbit & showroom animation state
  private azimuth = 0.66;
  private targetAzimuth = 0.66;
  private elevation = 0.21;
  private targetElevation = 0.21;
  private distance = 5.55;
  private targetDistance = 5.55;
  private lookY = 0.51;
  private targetLookY = 0.51;
  private aspect = 16 / 9;

  private turntableAngle = 0;
  private idleResumeTimer = 0;
  private entryTransition = 1;
  private elapsedTime = 0;

  private readonly currentAccentColor = new THREE.Color('#3b8ef3');
  private readonly targetAccentColor = new THREE.Color('#3b8ef3');

  constructor(renderer: THREE.WebGLRenderer) {
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#080b12');
    this.scene.fog = new THREE.FogExp2('#080b12', 0.032);

    this.camera = new THREE.PerspectiveCamera(40, this.aspect, 0.1, 80);

    // High-contrast studio PMREM reflections
    this.envRT = buildStudioEnvironment(renderer);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 1.28;

    // --- 1. SLEEK DARK-SLATE SHOWROOM FLOOR WITH SUBTLE REFLECTION SHEEN ---
    const { map: floorMap, roughnessMap: floorRoughMap } = createDarkSlateFloorTexture();
    this.textures.push(floorMap, floorRoughMap);

    const floorGeo = this.trackGeo(new THREE.CircleGeometry(30, 64));
    floorGeo.rotateX(-Math.PI * 0.5);
    const floorMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#bcc6d8',
        map: floorMap,
        roughnessMap: floorRoughMap,
        roughness: 0.34,
        metalness: 0.22,
        envMapIntensity: 1.05,
      })
    );
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.position.y = -0.075;
    floorMesh.receiveShadow = true;
    this.scene.add(floorMesh);

    // --- 2. ILLUMINATED CIRCULAR TURNTABLE WITH CLEAN RIM GLOW ---
    this.turntableGroup = new THREE.Group();
    this.scene.add(this.turntableGroup);

    const deckTex = createTurntableDeckTexture();
    this.textures.push(deckTex);

    // Main turntable disc (top face flush at y = 0.0 so tires rest firmly at y = 0)
    const deckGeo = this.trackGeo(new THREE.CylinderGeometry(3.12, 3.26, 0.075, 72));
    const deckMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#d4ddeb',
        map: deckTex,
        roughness: 0.28,
        metalness: 0.36,
        envMapIntensity: 1.12,
      })
    );
    const deckMesh = new THREE.Mesh(deckGeo, deckMat);
    deckMesh.position.y = -0.0375;
    deckMesh.receiveShadow = true;
    this.turntableGroup.add(deckMesh);

    // Brushed machined aluminum chamfer bezel ring
    const trimRingGeo = this.trackGeo(new THREE.TorusGeometry(3.13, 0.017, 12, 80));
    trimRingGeo.rotateX(Math.PI * 0.5);
    const trimRingMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#a8b6cc',
        metalness: 0.92,
        roughness: 0.18,
      })
    );
    const trimRingMesh = new THREE.Mesh(trimRingGeo, trimRingMat);
    trimRingMesh.position.y = -0.004;
    this.turntableGroup.add(trimRingMesh);

    // Clean illuminated LED accent rim nested under the chamfered plinth edge
    const accentRingGeo = this.trackGeo(new THREE.TorusGeometry(3.24, 0.018, 12, 80));
    accentRingGeo.rotateX(Math.PI * 0.5);
    this.ringAccentMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        emissive: this.currentAccentColor,
        emissiveIntensity: 2.6,
        roughness: 0.18,
      })
    );
    const accentRingMesh = new THREE.Mesh(accentRingGeo, this.ringAccentMat);
    accentRingMesh.position.y = -0.062;
    this.scene.add(accentRingMesh);

    // Soft additive floor glow halo radiating cleanly outward around the turntable rim
    const haloRingGeo = this.trackGeo(new THREE.RingGeometry(3.22, 3.68, 72));
    haloRingGeo.rotateX(-Math.PI * 0.5);
    this.ringHaloMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: this.currentAccentColor,
        transparent: true,
        opacity: 0.16,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      })
    );
    const haloRingMesh = new THREE.Mesh(haloRingGeo, this.ringHaloMat);
    haloRingMesh.position.y = -0.071;
    this.scene.add(haloRingMesh);

    // Broad soft ambient studio grounding disc complementing rig.root's tight ground AO quad at y=0.018
    const shadowTex = createAmbientFloorShadowTexture();
    this.textures.push(shadowTex);
    const contactGeo = this.trackGeo(new THREE.PlaneGeometry(1, 1));
    contactGeo.rotateX(-Math.PI * 0.5);
    const contactMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        opacity: 0.52,
        depthWrite: false,
      })
    );
    this.contactShadowMesh = new THREE.Mesh(contactGeo, contactMat);
    this.contactShadowMesh.position.y = 0.003;
    this.turntableGroup.add(this.contactShadowMesh);

    // Car mount holder inside rotating turntable
    this.carHolder = new THREE.Group();
    this.turntableGroup.add(this.carHolder);

    // --- 3. ARCHITECTURAL STUDIO LIGHTING RIBS & SUSPENDED SOFTBOX GANTRY ---
    const wallGeo = this.trackGeo(
      new THREE.CylinderGeometry(13.8, 13.8, 7.8, 48, 1, true)
    );
    const wallMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#0e121b',
        roughness: 0.78,
        metalness: 0.18,
        side: THREE.BackSide,
      })
    );
    const wallMesh = new THREE.Mesh(wallGeo, wallMat);
    wallMesh.position.y = 3.8;
    this.scene.add(wallMesh);

    // Fluted architectural wall pilasters & slim vertical light ribs
    const ribGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 7.4, 0.36));
    const ribMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#171d2b',
        roughness: 0.48,
        metalness: 0.45,
      })
    );
    this.columnAccentMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#e6f0ff',
        emissive: '#a6caff',
        emissiveIntensity: 1.65,
        roughness: 0.2,
      })
    );
    const lightStripGeo = this.trackGeo(new THREE.BoxGeometry(0.04, 5.2, 0.04));

    const ribCount = 24;
    for (let i = 0; i < ribCount; i++) {
      const angle = (i / ribCount) * Math.PI * 2;
      const rx = Math.sin(angle) * 13.4;
      const rz = Math.cos(angle) * 13.4;
      const rib = new THREE.Mesh(ribGeo, ribMat);
      rib.position.set(rx, 3.6, rz);
      rib.lookAt(0, 3.6, 0);
      this.scene.add(rib);

      // Rhythmic architectural studio vertical light ribs
      if (i % 3 === 1) {
        const strip = new THREE.Mesh(lightStripGeo, this.columnAccentMat);
        strip.position.set(Math.sin(angle) * 13.16, 2.55, Math.cos(angle) * 13.16);
        strip.lookAt(0, 2.55, 0);
        this.scene.add(strip);
      }
    }

    // Subtle glowing architectural perimeter cove ring near base of studio wall
    const coveGeo = this.trackGeo(new THREE.TorusGeometry(13.25, 0.022, 8, 72));
    coveGeo.rotateX(Math.PI * 0.5);
    const coveMesh = new THREE.Mesh(coveGeo, this.columnAccentMat);
    coveMesh.position.y = 0.04;
    this.scene.add(coveMesh);

    // Suspended overhead motorsport studio softbox light panels
    const frameMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#12161f',
        roughness: 0.45,
        metalness: 0.7,
      })
    );
    const softboxMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#ffffff',
        emissive: '#f5f9ff',
        emissiveIntensity: 3.1,
        roughness: 0.12,
      })
    );
    const barFrameGeo = this.trackGeo(new THREE.BoxGeometry(0.48, 0.08, 6.8));
    const barDiffuserGeo = this.trackGeo(new THREE.PlaneGeometry(0.40, 6.5));
    barDiffuserGeo.rotateX(Math.PI * 0.5);

    for (const ox of [-1.95, 0, 1.95]) {
      const frame = new THREE.Mesh(barFrameGeo, frameMat);
      frame.position.set(ox, 4.4, 0);
      this.scene.add(frame);

      const diffuser = new THREE.Mesh(barDiffuserGeo, softboxMat);
      diffuser.position.set(ox, 4.355, 0);
      this.scene.add(diffuser);
    }

    const crossGeo = this.trackGeo(new THREE.BoxGeometry(4.6, 0.07, 0.09));
    for (const oz of [-2.55, 2.55]) {
      const cross = new THREE.Mesh(crossGeo, frameMat);
      cross.position.set(0, 4.46, oz);
      this.scene.add(cross);
    }

    // --- 4. CRISP 3-POINT + RIM AUTOMOTIVE SHOWROOM LIGHTING ---
    const hemi = new THREE.HemisphereLight('#d6e6ff', '#141925', 0.46);
    this.scene.add(hemi);

    this.keyLight = new THREE.DirectionalLight('#fff6ec', 2.75);
    this.keyLight.position.set(5.8, 7.9, 5.4);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(1024, 1024);
    this.keyLight.shadow.camera.near = 1.5;
    this.keyLight.shadow.camera.far = 22;
    this.keyLight.shadow.camera.left = -4.2;
    this.keyLight.shadow.camera.right = 4.2;
    this.keyLight.shadow.camera.top = 4.2;
    this.keyLight.shadow.camera.bottom = -4.2;
    this.keyLight.shadow.bias = -0.0004;
    this.keyLight.shadow.normalBias = 0.044;
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight('#7db2ff', 1.05);
    this.fillLight.position.set(-6.8, 4.1, 2.4);
    this.scene.add(this.fillLight);

    this.rimLight = new THREE.DirectionalLight('#e2eeff', 2.1);
    this.rimLight.position.set(-4.0, 3.6, -6.5);
    this.scene.add(this.rimLight);

    this.underGlowLight = new THREE.PointLight('#3b8ef3', 1.8, 6.2, 2.0);
    this.underGlowLight.position.set(0, 0.36, 0);
    this.underGlowLight.visible = false;
    this.scene.add(this.underGlowLight);

    this.updateCameraTransform();
  }

  private trackGeo<T extends THREE.BufferGeometry>(geo: T): T {
    this.geometries.push(geo);
    return geo;
  }

  private trackMat<T extends THREE.Material>(mat: T): T {
    this.materials.push(mat);
    return mat;
  }

  private computeFramingForSpec(spec: CarSpec): void {
    const { length, width, height } = spec.dimensions;
    const boundingRadius = Math.hypot(length * 0.5, width * 0.48, height * 0.46);
    // Widen distance smoothly on narrow/portrait viewports so nose & tail never clip
    const aspectBoost =
      this.aspect < 1.25 ? clamp(1.25 / Math.max(0.55, this.aspect), 1, 1.95) : 1;
    this.targetDistance = boundingRadius * 2.22 * aspectBoost;
    this.targetLookY = height * 0.42;
  }

  setCar(spec: CarSpec): void {
    if (this.activeSpec && this.activeSpec.id === spec.id && this.activeRig) {
      return;
    }

    if (this.activeRig) {
      this.carHolder.remove(this.activeRig.root);
      this.activeRig.dispose();
      this.activeRig = null;
    }

    this.activeSpec = spec;
    const enableShadows = this.quality !== 'low';
    const rig = buildCarRig(spec, {
      enableHeadlightSpotlights: false,
      castShadow: enableShadows,
    });

    // Showroom hero presentation: glowing DRLs, warm floor pools & alive tail signature glow!
    rig.setBrakeIntensity(0.28);
    this.applyShowroomLightingToRig(rig);

    // Slight stylish front wheel turn toward camera (+0.15 rad = sporty hero stance!)
    rig.wheels.fl.rotation.y = 0.15;
    rig.wheels.fr.rotation.y = 0.15;

    this.activeRig = rig;
    this.carHolder.add(rig.root);

    // Broad subtle ambient floor halo scaled softly beyond the car's footprint
    this.contactShadowMesh.scale.set(
      spec.dimensions.width * 1.48,
      spec.dimensions.length * 1.24,
      1
    );

    // Shift turntable perimeter LED ring subtly toward the selected car's paint signature
    const carTint = new THREE.Color(spec.primaryColor);
    const blended = new THREE.Color('#c2dcff').lerp(carTint, 0.76);
    this.targetAccentColor.copy(blended);

    this.entryTransition = 0;
    this.computeFramingForSpec(spec);
  }

  resize(width: number, height: number): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    this.aspect = safeW / safeH;
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();

    if (this.activeSpec) {
      this.computeFramingForSpec(this.activeSpec);
    }
    this.updateCameraTransform();
  }

  onPointerDrag(deltaX: number, deltaY: number): void {
    this.targetAzimuth -= deltaX * 0.0075;
    this.targetElevation = clamp(this.targetElevation + deltaY * 0.0055, 0.1, 0.78);
    this.idleResumeTimer = 2.6;
  }

  setQuality(quality: QualityLevel): void {
    if (this.quality === quality) return;
    this.quality = quality;

    const shadowsOn = quality !== 'low';
    this.keyLight.castShadow = shadowsOn;
    const mapRes = quality === 'high' ? 1024 : 512;
    if (shadowsOn && this.keyLight.shadow.mapSize.x !== mapRes) {
      this.keyLight.shadow.mapSize.set(mapRes, mapRes);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
    }

    this.underGlowLight.visible = false;

    if (this.activeRig) {
      const beams = new Set<THREE.Object3D>(this.activeRig.headlightBeams);
      this.activeRig.root.traverse((obj) => {
        if (obj instanceof THREE.Mesh && !beams.has(obj) && !obj.userData.noShadowCast) {
          obj.castShadow = shadowsOn;
        }
      });
      this.applyShowroomLightingToRig(this.activeRig);
    }
  }

  private applyShowroomLightingToRig(rig: CarRig): void {
    const spotScale =
      this.quality === 'high' ? 0.16 : this.quality === 'medium' ? 0.1 : 0.0;
    rig.setHeadlightsEnabled(true, spotScale);
    // Keep clean studio showroom air (disable outdoor volumetric cones while keeping bright lenses & pools)
    for (const beam of rig.headlightBeams) {
      beam.visible = false;
    }
  }

  update(dt: number): void {
    const safeDt = clamp(dt, 0, 0.05);
    this.elapsedTime += safeDt;

    if (this.idleResumeTimer > 0) {
      this.idleResumeTimer = Math.max(0, this.idleResumeTimer - safeDt);
    } else {
      this.turntableAngle += safeDt * 0.17;
    }

    if (this.entryTransition < 1) {
      this.entryTransition = Math.min(1, this.entryTransition + safeDt * 3.4);
      const ease = 1 - Math.pow(1 - this.entryTransition, 3);
      this.carHolder.position.y = (1 - ease) * 0.055;
      this.carHolder.rotation.y = (1 - ease) * -0.18;
    } else {
      this.carHolder.position.y = 0;
      this.carHolder.rotation.y = 0;
    }

    this.turntableGroup.rotation.y = this.turntableAngle;

    const damp = 1 - Math.exp(-safeDt * 7.5);
    this.azimuth += (this.targetAzimuth - this.azimuth) * damp;
    this.elevation += (this.targetElevation - this.elevation) * damp;
    this.distance += (this.targetDistance - this.distance) * damp;
    this.lookY += (this.targetLookY - this.lookY) * damp;

    const colorDamp = 1 - Math.exp(-safeDt * 5.0);
    this.currentAccentColor.lerp(this.targetAccentColor, colorDamp);
    this.ringAccentMat.emissive.copy(this.currentAccentColor);
    this.ringAccentMat.emissiveIntensity =
      2.4 + Math.sin(this.elapsedTime * 1.65) * 0.25;
    this.ringHaloMat.color.copy(this.currentAccentColor);
    this.ringHaloMat.opacity = 0.14 + Math.sin(this.elapsedTime * 1.65) * 0.03;
    this.underGlowLight.color.copy(this.currentAccentColor);

    this.updateCameraTransform();
  }

  private updateCameraTransform(): void {
    const cosEl = Math.cos(this.elevation);
    const sinEl = Math.sin(this.elevation);
    const camX = Math.sin(this.azimuth) * cosEl * this.distance;
    const camY = this.lookY + sinEl * this.distance;
    const camZ = Math.cos(this.azimuth) * cosEl * this.distance;

    // On desktop viewports (aspect > 1.25), shift camera & lookAt smoothly camera-left so the 3D car
    // sits centered in the open viewport to the right of the left telemetry card (zero panel overlap!)
    const wideBlend = this.aspect > 1.25 ? clamp((this.aspect - 1.25) / 0.45, 0.35, 1) : 0;
    const screenShift = wideBlend * this.distance * 0.168;
    const rightX = Math.cos(this.azimuth);
    const rightZ = -Math.sin(this.azimuth);

    this.camera.position.set(
      camX - rightX * screenShift,
      Math.max(0.28, camY),
      camZ - rightZ * screenShift
    );
    this.camera.lookAt(-rightX * screenShift, this.lookY - 0.08, -rightZ * screenShift);
  }

  dispose(): void {
    if (this.activeRig) {
      this.carHolder.remove(this.activeRig.root);
      this.activeRig.dispose();
      this.activeRig = null;
    }
    this.activeSpec = null;

    this.scene.environment = null;
    this.envRT.dispose();

    for (const geo of this.geometries) {
      geo.dispose();
    }
    for (const mat of this.materials) {
      mat.dispose();
    }
    for (const tex of this.textures) {
      tex.dispose();
    }
    this.geometries.length = 0;
    this.materials.length = 0;
    this.textures.length = 0;
  }
}
