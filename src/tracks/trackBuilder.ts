import * as THREE from 'three';
import type { TrackSpline, TrackFrame } from '../core/spline';
import { getEnvironmentTextures, type EnvironmentTextureMaps } from './proceduralTextures';
import type {
  QualityLevel,
  StartLightPod,
  TrackBuildResult,
  TrackDefinition,
  TrackTextureSet,
} from '../types';

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const LAMP_SPACING_M = 42.0;

function nextFrameYield(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 0);
    }
  });
}

/** Deterministic PRNG (Mulberry32) so every track layout is reproducible. */
function createRng(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function qualityScale(quality: QualityLevel): number {
  return quality === 'high' ? 1.0 : quality === 'medium' ? 0.72 : 0.45;
}

/**
 * Strictly verifies that a world XZ placement is outside the drivable road corridor + barrier
 * across ALL spline samples (`> barrierLimit + propRadius + 4.0m`) so zero props ever touch the road.
 */
function isClearOfTrack(
  x: number,
  z: number,
  propRadius: number,
  spline: TrackSpline,
  extraClearance = 4.5
): boolean {
  const samples = spline.samples;
  const def = spline.definition;
  const safeExtra = Math.max(4.2, extraClearance);
  const sideExtra = def.curbWidth + def.shoulderWidth + propRadius + safeExtra;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const minDist = s.width * 0.5 + sideExtra;
    const dx = x - s.position.x;
    const dz = z - s.position.z;
    if (dx * dx + dz * dz < minDist * minDist) {
      return false;
    }
  }
  return true;
}

/**
 * Finds nearest spline sample height, horizontal distance, and lateral direction to road centerline.
 */
function nearestTrackDistanceAndHeight(
  x: number,
  z: number,
  spline: TrackSpline
): { dist: number; y: number; barrierLimit: number } {
  const samples = spline.samples;
  const def = spline.definition;
  let bestDistSq = Infinity;
  let bestY = 0;
  let bestLimit = def.barrierOffset;
  for (let i = 0; i < samples.length; i += 2) {
    const s = samples[i];
    const dx = x - s.position.x;
    const dz = z - s.position.z;
    const dSq = dx * dx + dz * dz;
    if (dSq < bestDistSq) {
      bestDistSq = dSq;
      bestY = s.position.y;
      bestLimit = s.width * 0.5 + def.curbWidth + def.shoulderWidth;
    }
  }
  return { dist: Math.sqrt(bestDistSq), y: bestY, barrierLimit: bestLimit };
}

interface RibbonProfilePoint {
  getLat: (frame: TrackFrame, def: TrackDefinition) => number;
  getHeight: (frame: TrackFrame, def: TrackDefinition) => number;
  u: number;
  worldY?: number;
}

/**
 * Builds a continuous closed ribbon BufferGeometry along `spline.samples`.
 * Profile points MUST be ordered in increasing lateral offset (+frame.right)
 * for upward-facing strips so front faces have outward/upward normals.
 */
function buildClosedRibbonGeometry(
  spline: TrackSpline,
  profile: RibbonProfilePoint[],
  vRepeatLengthMeters: number
): THREE.BufferGeometry {
  const samples = spline.samples;
  const def = spline.definition;
  const ringCount = samples.length + 1;
  const cols = profile.length;

  const totalV = Math.max(1, Math.round(spline.totalLength / vRepeatLengthMeters));
  const positions = new Float32Array(ringCount * cols * 3);
  const uvs = new Float32Array(ringCount * cols * 2);
  const indices: number[] = [];

  const tmpPos = new THREE.Vector3();

  for (let r = 0; r < ringCount; r++) {
    const frame = samples[r % samples.length];
    const vCoord = (r / samples.length) * totalV;

    for (let c = 0; c < cols; c++) {
      const pt = profile[c];
      const lat = pt.getLat(frame, def);
      const h = pt.getHeight(frame, def);

      tmpPos
        .copy(frame.position)
        .addScaledVector(frame.right, lat)
        .addScaledVector(frame.up, h);

      if (pt.worldY !== undefined) {
        tmpPos.y = pt.worldY;
      }

      const vIdx = r * cols + c;
      positions[vIdx * 3] = tmpPos.x;
      positions[vIdx * 3 + 1] = tmpPos.y;
      positions[vIdx * 3 + 2] = tmpPos.z;

      uvs[vIdx * 2] = pt.u;
      uvs[vIdx * 2 + 1] = vCoord;
    }
  }

  for (let r = 0; r < samples.length; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = r * cols + c + 1;
      const cIdx = (r + 1) * cols + c;
      const d = (r + 1) * cols + c + 1;
      indices.push(a, b, cIdx);
      indices.push(b, d, cIdx);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Merges multiple indexed/non-indexed BufferGeometries (position + normal + uv) into a single
 * InstancedMesh-ready BufferGeometry for minimal draw calls.
 */
function mergeSimpleGeometries(geometries: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let totalVerts = 0;
  let totalIndices = 0;
  const normalized: THREE.BufferGeometry[] = [];

  for (const raw of geometries) {
    const g = raw.index ? raw : raw.clone();
    if (!g.attributes.normal) g.computeVertexNormals();
    const pos = g.attributes.position as THREE.BufferAttribute;
    totalVerts += pos.count;
    totalIndices += g.index ? g.index.count : pos.count;
    normalized.push(g);
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const uvs = new Float32Array(totalVerts * 2);
  const indices = new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;

  for (const g of normalized) {
    const pos = g.attributes.position as THREE.BufferAttribute;
    const norm = g.attributes.normal as THREE.BufferAttribute;
    const uv = g.attributes.uv as THREE.BufferAttribute | undefined;

    for (let i = 0; i < pos.count; i++) {
      const dst3 = (vOffset + i) * 3;
      const dst2 = (vOffset + i) * 2;
      positions[dst3] = pos.getX(i);
      positions[dst3 + 1] = pos.getY(i);
      positions[dst3 + 2] = pos.getZ(i);
      normals[dst3] = norm.getX(i);
      normals[dst3 + 1] = norm.getY(i);
      normals[dst3 + 2] = norm.getZ(i);
      if (uv) {
        uvs[dst2] = uv.getX(i);
        uvs[dst2 + 1] = uv.getY(i);
      }
    }

    if (g.index) {
      for (let i = 0; i < g.index.count; i++) {
        indices[iOffset + i] = g.index.getX(i) + vOffset;
      }
      iOffset += g.index.count;
    } else {
      for (let i = 0; i < pos.count; i++) {
        indices[iOffset + i] = i + vOffset;
      }
      iOffset += pos.count;
    }

    vOffset += pos.count;
    if (g !== geometries[normalized.indexOf(g)]) {
      g.dispose();
    }
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  return merged;
}

/**
 * Helper: builds an InstancedMesh from a list of transforms and optional per-instance colors.
 */
function buildInstanced(
  geometry: THREE.BufferGeometry,
  material: THREE.Material,
  matrices: THREE.Matrix4[],
  colors?: THREE.Color[],
  castShadow = false,
  receiveShadow = false
): THREE.InstancedMesh | null {
  if (matrices.length === 0) return null;
  const inst = new THREE.InstancedMesh(geometry, material, matrices.length);
  inst.castShadow = castShadow;
  inst.receiveShadow = receiveShadow;
  for (let i = 0; i < matrices.length; i++) {
    inst.setMatrixAt(i, matrices[i]);
    if (colors && colors[i]) {
      inst.setColorAt(i, colors[i]);
    }
  }
  inst.instanceMatrix.needsUpdate = true;
  if (inst.instanceColor) {
    inst.instanceColor.needsUpdate = true;
  }
  inst.computeBoundingSphere();
  return inst;
}

/**
 * Creates a crisp procedural canvas texture for gantry signage, route plates, or braking boards.
 */
function createTextBoardTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d')!;
  draw(ctx, width, height);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Crossed two-plane feathered volumetric mist geometry (zero hard cone/triangle edges!).
 */
function createFeatheredLightBeamGeometry(width: number, height: number): THREE.BufferGeometry {
  const p1 = new THREE.PlaneGeometry(width, height);
  const p2 = new THREE.PlaneGeometry(width, height);
  p2.rotateY(Math.PI * 0.5);
  const merged = mergeSimpleGeometries([p1, p2]);
  p1.dispose();
  p2.dispose();
  return merged;
}

/**
 * Crossed two-plane radial glow halo geometry for overhead lamps & floodlights.
 */
function createCrossedHaloGeometry(size: number): THREE.BufferGeometry {
  const p1 = new THREE.PlaneGeometry(size, size);
  const p2 = new THREE.PlaneGeometry(size, size);
  p2.rotateY(Math.PI * 0.5);
  const merged = mergeSimpleGeometries([p1, p2]);
  p1.dispose();
  p2.dispose();
  return merged;
}

// ============================================================================
// SLEEK MOTORSPORT ASPHALT SHADER & EPIC SKY DOME SHADER
// ============================================================================

/**
 * Enhances the asphalt MeshStandardMaterial with sleek normal scale (0.20..0.26),
 * distance-aware macro variation, and realistic dark wet puddle specular lamp reflections on Port.
 */
function createAsphaltMaterial(
  definition: TrackDefinition,
  textures: TrackTextureSet
): {
  material: THREE.MeshStandardMaterial;
  uniforms: {
    uTime: { value: number };
    uCameraPos: { value: THREE.Vector3 };
    uWetness: { value: number };
    uLampSpacing: { value: number };
  };
} {
  const isPort = definition.id === 'port';
  const isPass = definition.id === 'pass';
  const nScale = isPort ? 0.20 : isPass ? 0.24 : 0.26;

  const material = new THREE.MeshStandardMaterial({
    map: textures.asphaltMap,
    normalMap: textures.asphaltNormalMap,
    normalScale: new THREE.Vector2(nScale, nScale),
    roughnessMap: textures.asphaltRoughnessMap,
    roughness: 1.0,
    metalness: isPort ? 0.14 : isPass ? 0.05 : 0.02,
    envMapIntensity: isPort ? 1.12 : isPass ? 1.02 : 0.86,
  });

  const uniforms = {
    uTime: { value: 0 },
    uCameraPos: { value: new THREE.Vector3() },
    uWetness: { value: definition.atmosphere.wetness },
    uLampSpacing: { value: LAMP_SPACING_M },
  };

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uCameraPos = uniforms.uCameraPos;
    shader.uniforms.uWetness = uniforms.uWetness;
    shader.uniforms.uLampSpacing = uniforms.uLampSpacing;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        varying vec3 vTrackWorldPos;
        varying vec2 vTrackUv;
        `
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        vTrackUv = uv;
        vTrackWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        `
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        uniform float uTime;
        uniform vec3 uCameraPos;
        uniform float uWetness;
        uniform float uLampSpacing;
        varying vec3 vTrackWorldPos;
        varying vec2 vTrackUv;
        `
      )
      .replace(
        '#include <opaque_fragment>',
        /* glsl */ `
        // Subtle macro world-space asphalt variation
        float macroWave = sin(vTrackWorldPos.x * 0.043 + vTrackWorldPos.z * 0.031)
                        * cos(vTrackWorldPos.x * 0.019 - vTrackWorldPos.z * 0.052);
        outgoingLight *= (0.95 + 0.06 * macroWave);

        // Realistic sleek dark wet asphalt streetlamp reflections on Port (NO chalky bright cyan blobs!)
        if (uWetness > 0.45) {
          vec3 toCam = uCameraPos - vTrackWorldPos;
          float camDist = length(toCam);
          vec3 viewDirW = toCam / max(camDist, 0.001);

          // Grazing Fresnel boost makes distant mirror puddles gleam realistically
          float ndotv = clamp(viewDirW.y, 0.0, 1.0);
          float fresnel = pow(1.0 - ndotv, 3.2);

          // Mirror puddle mask driven directly by calibrated roughnessMap
          float puddleMask = smoothstep(0.28, 0.075, roughnessFactor);

          // Align elongated specular light streaks with 42m alternating sodium-amber & maritime-blue dock lamps
          float sMeters = vTrackUv.y * 18.0;
          float lampPhase = sMeters / uLampSpacing;
          float lampCell = fract(lampPhase);
          float lampDist = abs(lampCell - 0.5) * 2.0;

          float streakTightness = 3.2 - 1.75 * fresnel;
          float longitudinalStreak = exp(-pow(lampDist * streakTightness, 2.0));

          // Lateral reflection ribbon aligned beneath overhead cantilever arms (offset toward left/right lanes)
          float lampIdx = floor(lampPhase);
          float altLamp = step(0.5, fract(lampIdx * 0.5));
          float targetU = mix(0.26, 0.74, altLamp);
          float lateralRibbon = exp(-pow((vTrackUv.x - targetU) * 4.4, 2.0)) * 0.82
                              + exp(-pow((vTrackUv.x - 0.5) * 3.0, 2.0)) * 0.25;

          // Subtle rain puddle micro-shimmer
          float ripple = 0.90 + 0.10 * sin(vTrackWorldPos.x * 3.1 + vTrackWorldPos.z * 2.5 + uTime * 2.2);

          vec3 sodiumAmber = vec3(1.0, 0.50, 0.11);
          vec3 harborCyan = vec3(0.09, 0.44, 0.88);
          vec3 lampCol = mix(sodiumAmber, harborCyan, altLamp);

          float distFade = 1.0 - smoothstep(130.0, 420.0, camDist);
          // Crisp mirror streak inside puddles + subtle satin sheen on damp tarmac
          float specStreak = longitudinalStreak * lateralRibbon * (0.12 + 1.45 * puddleMask)
                           * (0.18 + 1.15 * fresnel) * ripple * distFade * uWetness;

          // Soft pools of light directly beneath fixtures
          float underLampPool = exp(-pow(lampDist * 2.4, 2.0)) * (0.45 + 0.55 * lateralRibbon) * 0.055 * distFade;
          outgoingLight += lampCol * (specStreak * 0.62 + underLampPool);
        }
        #include <opaque_fragment>
        `
      );
  };
  material.customProgramCacheKey = () => `strada-asphalt-v2-${definition.id}`;

  return { material, uniforms };
}

/**
 * Custom ShaderMaterial Sky Dome tailored to Canyon golden-crimson sunset clouds,
 * Pass cobalt-violet alpine twilight + rose-gold alpenglow + pinpoint stars,
 * or Port midnight harbor sky with moon, clouds, pinpoint stars & distant port glow.
 *
 * CRITICAL: Radius = 1280 (< camera.far = 1600) with depthWrite: false & renderOrder: -100
 * so it NEVER clips against the camera far plane and paints cleanly behind all geometry!
 */
function createSkyDome(definition: TrackDefinition): {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  material: THREE.ShaderMaterial;
} {
  const atmo = definition.atmosphere;
  const sunDir = new THREE.Vector3(...atmo.sunDirection).normalize();
  const mode = definition.id === 'canyon' ? 0.0 : definition.id === 'pass' ? 1.0 : 2.0;

  const geometry = new THREE.SphereGeometry(1280, 48, 32);
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTopColor: { value: new THREE.Color(atmo.skyTopColor) },
      uHorizonColor: { value: new THREE.Color(atmo.skyHorizonColor) },
      uBottomColor: { value: new THREE.Color(atmo.skyBottomColor) },
      uSunColor: { value: new THREE.Color(atmo.sunColor) },
      uSunDir: { value: sunDir },
      uMode: { value: mode },
      uTime: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uTopColor;
      uniform vec3 uHorizonColor;
      uniform vec3 uBottomColor;
      uniform vec3 uSunColor;
      uniform vec3 uSunDir;
      uniform float uMode;
      uniform float uTime;
      varying vec3 vWorldDir;

      float hash21(vec2 p) {
        p = fract(p * vec2(127.1, 311.7));
        p += dot(p, p + 34.53);
        return fract(p.x * p.y);
      }

      float noise2D(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash21(i);
        float b = hash21(i + vec2(1.0, 0.0));
        float c = hash21(i + vec2(0.0, 1.0));
        float d = hash21(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }

      float fbmClouds(vec2 p) {
        float val = 0.0;
        float amp = 0.5;
        mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
        for (int i = 0; i < 4; i++) {
          val += amp * noise2D(p);
          p = rot * p * 2.04 + vec2(1.7, 9.2);
          amp *= 0.5;
        }
        return val;
      }

      // Razor-sharp pinpoint star layer using sub-cell radial distance (NEVER square blocks!)
      vec3 starLayer(vec2 uv, float densityThreshold, float timeSec, float phaseSeed) {
        vec2 cell = floor(uv);
        vec2 local = fract(uv) - 0.5;
        float rnd = hash21(cell + phaseSeed);
        if (rnd < densityThreshold) return vec3(0.0);

        vec2 jitter = vec2(
          hash21(cell * 1.37 + phaseSeed + 13.7),
          hash21(cell * 2.13 + phaseSeed + 41.3)
        ) - 0.5;
        float dist = length(local - jitter * 0.62);
        // Tight radial pinpoint smoothstep -> tiny crisp glowing stars
        float core = smoothstep(0.085, 0.014, dist);
        float halo = exp(-dist * 18.0) * 0.28;
        float twinkle = 0.72 + 0.28 * sin(timeSec * (1.8 + rnd * 2.5) + rnd * 140.0);
        // Natural star temperature variation (cool blue-white to pale gold)
        vec3 starHue = mix(vec3(0.76, 0.86, 1.0), vec3(1.0, 0.93, 0.82), fract(rnd * 37.0));
        float brightness = smoothstep(densityThreshold, 1.0, rnd);
        return starHue * (core + halo) * twinkle * (0.45 + 0.85 * brightness);
      }

      void main() {
        vec3 d = normalize(vWorldDir);
        float y = d.y;
        float upT = clamp(y, 0.0, 1.0);
        float downT = clamp(-y, 0.0, 1.0);

        vec3 col = y >= 0.0
          ? mix(uHorizonColor, uTopColor, pow(upT, 0.50))
          : mix(uHorizonColor * 0.66, uBottomColor, pow(downT, 0.45));

        vec3 sDir = normalize(uSunDir);
        float sunCos = max(dot(d, sDir), 0.0);

        if (uMode < 0.5) {
          // CANYON: Dramatic golden-crimson sunset with warm-vs-cool contrast & volumetric sunset clouds
          float midViolet = exp(-pow((y - 0.34) / 0.26, 2.0));
          col = mix(col, vec3(0.24, 0.21, 0.46), midViolet * 0.32 * (1.0 - sunCos * 0.6));

          // Golden-amber atmospheric horizon glow & blazing sun bloom
          float horizonBand = exp(-pow((y - 0.02) / 0.14, 2.0));
          col += vec3(0.52, 0.22, 0.06) * horizonBand * (0.45 + 0.75 * pow(sunCos, 1.5));
          float halo = pow(sunCos, 6.0) * 0.48 + pow(sunCos, 32.0) * 0.72 + pow(sunCos, 180.0) * 1.15;
          float disc = smoothstep(0.9984, 0.9994, sunCos);
          col += uSunColor * halo;
          col += vec3(1.0, 0.96, 0.84) * disc * 3.2;

          // Layered FBM sunset cloud banks with violet-plum tops & golden-rim undersides
          if (y > 0.015) {
            vec2 cloudUv = d.xz / (y + 0.19) * 0.58;
            vec2 drift = vec2(uTime * 0.0045, uTime * 0.0022);
            float cMain = fbmClouds(cloudUv + drift);
            float cOffset = fbmClouds(cloudUv + drift + sDir.xz * 0.16);
            float cloudMask = smoothstep(0.42, 0.76, cMain)
                            * smoothstep(0.015, 0.15, y)
                            * (1.0 - smoothstep(0.55, 0.92, y));

            // Self-shadowing & golden rim-lit underside facing sun
            float rimLight = clamp((cMain - cOffset) * 2.4 + 0.45, 0.0, 1.0);
            vec3 cloudDark = vec3(0.26, 0.16, 0.34);
            vec3 cloudWarm = vec3(0.95, 0.48, 0.26);
            vec3 cloudGold = vec3(1.0, 0.84, 0.48);
            vec3 cloudCol = mix(cloudDark, cloudWarm, 0.35 + 0.65 * pow(sunCos, 1.4));
            cloudCol = mix(cloudCol, cloudGold, rimLight * (0.35 + 0.65 * pow(sunCos, 3.0)));
            col = mix(col, cloudCol, cloudMask * 0.78);
          }
        } else if (uMode < 1.5) {
          // PASS: Rich Cobalt-Violet Alpine Twilight + Rose-Gold Alpenglow + Crisp Pinpoint Stars
          float alpenBand = exp(-pow((y - 0.025) / 0.14, 2.0));
          float alpenAz = 0.32 + 0.68 * pow(sunCos, 1.8);
          col += vec3(0.92, 0.42, 0.34) * alpenBand * alpenAz * 0.82;
          col += vec3(1.0, 0.68, 0.42) * pow(sunCos, 10.0) * exp(-pow(y / 0.22, 2.0)) * 0.62;
          col += vec3(1.0, 0.88, 0.74) * smoothstep(0.9985, 0.9995, sunCos) * 1.4;

          // Subtle rose-lit twilight alpine cirrus streaks
          if (y > 0.02) {
            vec2 cUv = d.xz / (y + 0.24) * 0.62 + vec2(uTime * 0.003, 0.0);
            float c = fbmClouds(cUv * vec2(1.4, 0.85));
            float cMask = smoothstep(0.54, 0.82, c)
                        * smoothstep(0.02, 0.14, y)
                        * (1.0 - smoothstep(0.42, 0.78, y));
            vec3 cCol = mix(vec3(0.22, 0.24, 0.46), vec3(0.96, 0.56, 0.46), pow(sunCos, 1.6));
            col = mix(col, cCol, cMask * 0.48);
          }

          // Multi-layer crisp pinpoint twinkling stars in upper cobalt dome
          if (y > 0.10) {
            float starFade = smoothstep(0.10, 0.38, y);
            vec2 sUv1 = (d.xz / (y + 0.48)) * 54.0;
            vec2 sUv2 = (d.xz / (y + 0.52)) * 92.0;
            vec3 stars = starLayer(sUv1, 0.955, uTime, 1.0) * 1.05
                       + starLayer(sUv2, 0.962, uTime, 19.4) * 0.68;
            col += stars * starFade;
          }
        } else {
          // PORT: Deep Midnight Industrial Sky + Pale Silver Moon + Nocturnal Clouds + Crisp Stars + Harbor Glow
          float moonHalo = pow(sunCos, 14.0) * 0.26 + pow(sunCos, 96.0) * 0.52;
          float moonDisc = smoothstep(0.9991, 0.9996, sunCos);
          col += vec3(0.54, 0.74, 1.0) * moonHalo;
          col += vec3(0.92, 0.97, 1.0) * moonDisc * 2.2;

          // Industrial port city & maritime sodium/blue horizon glow
          float portHaze = exp(-pow((y - 0.015) / 0.13, 2.0));
          float az = atan(d.z, d.x);
          vec3 harborGlow = mix(
            vec3(0.07, 0.19, 0.32),
            vec3(0.28, 0.16, 0.07),
            0.5 + 0.5 * sin(az * 2.0 + 0.5)
          );
          col += harborGlow * portHaze * 1.05;

          // Subtle moonlit nocturnal marine cloud bank
          if (y > 0.03) {
            vec2 cUv = d.xz / (y + 0.26) * 0.55 + vec2(uTime * 0.0035, -uTime * 0.0018);
            float c = fbmClouds(cUv);
            float cMask = smoothstep(0.50, 0.80, c)
                        * smoothstep(0.03, 0.18, y)
                        * (1.0 - smoothstep(0.52, 0.88, y));
            vec3 cCol = mix(vec3(0.07, 0.13, 0.23), vec3(0.32, 0.44, 0.64), pow(sunCos, 3.0));
            col = mix(col, cCol, cMask * 0.45);
          }

          // Crisp pinpoint stars
          if (y > 0.08) {
            float starFade = smoothstep(0.08, 0.34, y);
            vec2 sUv1 = (d.xz / (y + 0.46)) * 58.0;
            vec2 sUv2 = (d.xz / (y + 0.50)) * 96.0;
            vec3 stars = starLayer(sUv1, 0.952, uTime, 7.3) * 1.0
                       + starLayer(sUv2, 0.960, uTime, 31.1) * 0.62;
            col += stars * starFade;
          }
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -100;
  return { mesh, geometry, material };
}

// ============================================================================
// SCULPTED PROCEDURAL 3D GEOMETRIES (NO PLAIN CONES OR UNTUXTURED PRIMITIVES!)
// ============================================================================

/**
 * CANYON: Sculpted stratified Utah sandstone mesa/cliff massif with craggy horizontal ledges,
 * fluted vertical erosion ribs, flat mesa plateau, and horizontal sedimentary UV mapping!
 */
function createCanyonMesaGeometry(seed = 17, isSpire = false): THREE.BufferGeometry {
  const radSegs = isSpire ? 14 : 18;
  const heightSegs = 10;
  const geo = new THREE.CylinderGeometry(
    isSpire ? 0.34 : 0.68,
    1.0,
    1.0,
    radSegs,
    heightSegs,
    false
  );
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    const rawY = pos.getY(i); // -0.5..+0.5
    let z = pos.getZ(i);
    const h01 = rawY + 0.5; // 0..1
    const angle = Math.atan2(z, x);
    const rad = Math.hypot(x, z);

    if (rad > 0.005) {
      // Stepped Utah canyon cliff terrace ledges (distinctive steep drops & talus skirt!)
      let profile: number;
      if (isSpire) {
        profile =
          h01 < 0.22
            ? THREE.MathUtils.lerp(1.18, 0.72, h01 / 0.22)
            : h01 < 0.56
            ? THREE.MathUtils.lerp(0.72, 0.48, (h01 - 0.22) / 0.34)
            : h01 < 0.84
            ? THREE.MathUtils.lerp(0.48, 0.36, (h01 - 0.56) / 0.28)
            : THREE.MathUtils.lerp(0.36, 0.24, (h01 - 0.84) / 0.16);
      } else {
        profile =
          h01 < 0.24
            ? THREE.MathUtils.lerp(1.14, 0.86, h01 / 0.24)
            : h01 < 0.52
            ? 0.84 - Math.sin(((h01 - 0.24) / 0.28) * Math.PI) * 0.04
            : h01 < 0.78
            ? 0.74 - Math.sin(((h01 - 0.52) / 0.26) * Math.PI) * 0.05
            : 0.66;
      }

      // Craggy vertical fluted ribs & canyon erosion gullies
      const flutes =
        1.0 +
        0.16 * Math.sin(angle * 3.0 + seed * 1.1 + h01 * 1.4) +
        0.11 * Math.cos(angle * 5.0 - seed * 0.7 - h01 * 2.1) +
        0.07 * Math.sin(angle * 8.0 + seed * 2.3 + h01 * 4.5) +
        0.04 * Math.cos(h01 * Math.PI * 10.0 + angle * 2.0);

      const finalR = profile * flutes;
      x = (x / rad) * finalR;
      z = (z / rad) * finalR;
    }

    // Slight uneven plateau top surface (never a razor-flat disc)
    let y = h01;
    if (h01 > 0.98) {
      y = 1.0 + 0.03 * Math.sin(x * 4.2 + seed) * Math.cos(z * 4.2 - seed);
    }

    pos.setXYZ(i, x, y, z);
    // Crisp horizontal sedimentary UV alignment (u wraps around perimeter 2x, v aligns strictly with height!)
    const uWrap = (angle / (Math.PI * 2) + 0.5) * (isSpire ? 1.5 : 2.5);
    uv.setXY(i, uWrap, h01 * (isSpire ? 1.8 : 1.4));
  }

  geo.computeVertexNormals();
  return geo;
}

/**
 * CANYON: Sculpted continuous Natural Sandstone Rock Arch mesh spanning over the back straight.
 * Extruded along a catenary/parabolic arch with flared fluted sandstone abutments and horizontal strata UVs!
 */
function createNaturalRockArchGeometry(
  halfSpan: number,
  crownHeight: number,
  seed = 31
): THREE.BufferGeometry {
  const archSteps = 28;
  const ringSegs = 14;
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const pt = new THREE.Vector3();
  const nextPt = new THREE.Vector3();
  const prevPt = new THREE.Vector3();
  const tangent = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const binormal = new THREE.Vector3(0, 0, 1);

  const sampleArchCenter = (u: number, out: THREE.Vector3) => {
    const s = (u - 0.5) * 2.0; // -1..+1
    const x = s * halfSpan;
    // Steep canyon legs curving gracefully into an overhanging high sandstone bridge
    const y = -6.0 + (crownHeight + 6.0) * Math.pow(Math.max(0, 1.0 - s * s), 0.58);
    const z = Math.sin(u * Math.PI * 2.0) * 1.4;
    out.set(x, y, z);
  };

  for (let i = 0; i <= archSteps; i++) {
    const u = i / archSteps;
    sampleArchCenter(u, pt);
    sampleArchCenter(Math.max(0, u - 0.015), prevPt);
    sampleArchCenter(Math.min(1, u + 0.015), nextPt);
    tangent.subVectors(nextPt, prevPt).normalize();
    normal.crossVectors(binormal, tangent).normalize();

    // Thick flared buttress piers near ground, sculpted narrower sandstone span across crown
    const edgeFactor = Math.abs(u - 0.5) * 2.0; // 0 at crown, 1 at base
    const radiusY = THREE.MathUtils.lerp(3.1, 7.6, Math.pow(edgeFactor, 1.8));
    const radiusZ = THREE.MathUtils.lerp(4.4, 9.2, Math.pow(edgeFactor, 1.6));

    for (let j = 0; j <= ringSegs; j++) {
      const phi = (j / ringSegs) * Math.PI * 2.0;
      const cp = Math.cos(phi);
      const sp = Math.sin(phi);

      const crag =
        1.0 +
        0.16 * Math.sin(phi * 3.0 + u * 11.0 + seed) +
        0.10 * Math.cos(phi * 5.0 - u * 17.0) +
        0.07 * Math.sin(u * 26.0 + phi * 2.0);

      const rx = cp * radiusY * crag;
      const rz = sp * radiusZ * crag;

      const vx = pt.x + normal.x * rx;
      const vy = pt.y + normal.y * rx;
      const vz = pt.z + rz;

      positions.push(vx, vy, vz);
      // Horizontal world-Y sandstone strata UV mapping!
      uvs.push((vx + vz) * 0.045, vy * 0.065);
    }
  }

  const stride = ringSegs + 1;
  for (let i = 0; i < archSteps; i++) {
    for (let j = 0; j < ringSegs; j++) {
      const a = i * stride + j;
      const b = (i + 1) * stride + j;
      const c = i * stride + j + 1;
      const d = (i + 1) * stride + j + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * CANYON: Sculpted iconic Saguaro Cactus (fluted trunk + 2 classic bent arms merged into 1 geometry).
 */
function createSaguaroGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];

  const trunk = new THREE.CylinderGeometry(0.24, 0.30, 1.0, 8, 2);
  trunk.translate(0, 0.5, 0);
  parts.push(trunk);

  const cap = new THREE.SphereGeometry(0.24, 8, 6);
  cap.translate(0, 1.0, 0);
  parts.push(cap);

  // Left arm (elbow + vertical rise + rounded tip)
  const armLHoriz = new THREE.CylinderGeometry(0.15, 0.18, 0.36, 7);
  armLHoriz.rotateZ(Math.PI * 0.5);
  armLHoriz.translate(0.32, 0.52, 0);
  parts.push(armLHoriz);

  const armLVert = new THREE.CylinderGeometry(0.15, 0.16, 0.42, 7);
  armLVert.translate(0.48, 0.72, 0);
  parts.push(armLVert);

  const armLCap = new THREE.SphereGeometry(0.15, 7, 5);
  armLCap.translate(0.48, 0.93, 0);
  parts.push(armLCap);

  // Right arm (lower + shorter for natural asymmetry)
  const armRHoriz = new THREE.CylinderGeometry(0.14, 0.17, 0.30, 7);
  armRHoriz.rotateZ(Math.PI * 0.5);
  armRHoriz.translate(-0.28, 0.38, 0.06);
  parts.push(armRHoriz);

  const armRVert = new THREE.CylinderGeometry(0.13, 0.15, 0.34, 7);
  armRVert.translate(-0.41, 0.54, 0.06);
  parts.push(armRVert);

  const armRCap = new THREE.SphereGeometry(0.13, 7, 5);
  armRCap.translate(-0.41, 0.71, 0.06);
  parts.push(armRCap);

  const merged = mergeSimpleGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * CANYON: Sculpted multi-blade Desert Yucca / Agave rosette cluster (no blobby spheres!).
 */
function createDesertYuccaGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bladeCount = 12;
  for (let i = 0; i < bladeCount; i++) {
    const a = (i / bladeCount) * Math.PI * 2;
    const isOuter = i % 2 === 0;
    const len = isOuter ? 1.15 : 0.85;
    const tilt = isOuter ? 0.92 : 0.48;
    const blade = new THREE.ConeGeometry(0.14, len, 4);
    blade.scale(1.0, 1.0, 0.32);
    blade.translate(0, len * 0.5, 0);
    blade.rotateX(tilt);
    blade.rotateY(a);
    parts.push(blade);
  }
  const merged = mergeSimpleGeometries(parts);
  for (const p of parts) p.dispose();
  return merged;
}

/**
 * PASS: Sculpted 4-tier notched Alpine Pine / Spruce canopy geometry with organic scalloped
 * bough tips, drooping branch skirts, UVs for pine needle texture, and interior AO shading!
 */
function createDetailedPineCanopyGeometry(): THREE.BufferGeometry {
  const tiers = [
    { y0: 0.18, y1: 0.48, r0: 1.05, r1: 0.34, phase: 0.0 },
    { y0: 0.39, y1: 0.67, r0: 0.86, r1: 0.25, phase: 0.45 },
    { y0: 0.58, y1: 0.84, r0: 0.64, r1: 0.16, phase: 0.9 },
    { y0: 0.76, y1: 1.04, r0: 0.40, r1: 0.01, phase: 1.35 },
  ];
  const segs = 12;
  const positions: number[] = [];
  const uvs: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let vertBase = 0;

  for (let tIdx = 0; tIdx < tiers.length; tIdx++) {
    const tier = tiers[tIdx];
    for (let i = 0; i <= segs; i++) {
      const frac = i / segs;
      const a = frac * Math.PI * 2 + tier.phase;
      // Scalloped alternating branch boughs & recessed notches so silhouettes look genuinely conifer-like!
      const notch = i % 2 === 0 ? 1.14 : 0.76;
      const droop = i % 2 === 0 ? -0.035 : 0.015;
      const ca = Math.cos(a);
      const sa = Math.sin(a);

      // Bottom bough tip vertex
      positions.push(ca * tier.r0 * notch, tier.y0 + droop, sa * tier.r0 * notch);
      uvs.push(frac * 3.0, 1.0);
      const botAO = 0.66 + tIdx * 0.06;
      colors.push(botAO, botAO, botAO);

      // Upper collar vertex
      positions.push(ca * tier.r1, tier.y1, sa * tier.r1);
      uvs.push(frac * 3.0, 0.0);
      const topLight = 0.95 + tIdx * 0.04;
      colors.push(topLight, topLight, topLight * 1.05);
    }

    for (let i = 0; i < segs; i++) {
      const b0 = vertBase + i * 2;
      const t0 = b0 + 1;
      const b1 = b0 + 2;
      const t1 = b0 + 3;
      indices.push(b0, t0, b1);
      indices.push(b1, t0, t1);
    }
    vertBase += (segs + 1) * 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * PASS: Craggy Alpine Granite Cliff Outcrop geometry (for uphill mountain wall cuts & rocky spurs).
 */
function createAlpineCliffBlockGeometry(seed = 41): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(0.55, 1.1, 1.0, 12, 6, false);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    const h01 = pos.getY(i) + 0.5;
    let z = pos.getZ(i);
    const a = Math.atan2(z, x);
    const r = Math.hypot(x, z);
    if (r > 0.005) {
      const jag =
        1.0 +
        0.22 * Math.sin(a * 3.0 + seed) +
        0.14 * Math.cos(a * 5.0 - h01 * 3.0) +
        0.09 * Math.sin(h01 * 9.0 + a * 4.0);
      const taper = THREE.MathUtils.lerp(1.12, 0.42, Math.pow(h01, 1.15));
      x = (x / r) * taper * jag;
      z = (z / r) * taper * jag;
    }
    const y = h01 + (h01 > 0.95 ? 0.12 * Math.sin(x * 3.0 + seed) : 0);
    pos.setXYZ(i, x, y, z);
    uv.setXY(i, (a / (Math.PI * 2) + 0.5) * 2.2, h01 * 1.5);
  }
  geo.computeVertexNormals();
  return geo;
}

/**
 * PASS: Multi-ridge towering 360° jagged Alpine Mountain Range geometry (5 radial rings per angle
 * with craggy ridges, glacial peaks, and world-scale UVs for granite + height snowline shader!).
 */
function createAlpineMountainRangeGeometry(
  innerR: number,
  outerR: number,
  segments: number,
  heightBoost: number,
  phaseOffset: number
): THREE.BufferGeometry {
  const rings = 5; // valley base -> lower forested slope -> craggy rock face -> jagged summit crest -> back slope
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);

    // Sharp multi-harmonic jagged alpine horn profile (Matterhorn / Dolomites silhouettes!)
    const ridge1 = Math.pow(Math.abs(Math.sin(a * 3.0 + phaseOffset)), 0.72) * 86;
    const ridge2 = Math.pow(Math.abs(Math.sin(a * 7.0 - phaseOffset * 1.7)), 0.85) * 58;
    const ridge3 = Math.abs(Math.sin(a * 13.0 + phaseOffset * 2.4)) * 32;
    const microCrag = Math.sin(a * 29.0 + phaseOffset) * 10;
    const peakH = heightBoost + ridge1 + ridge2 + ridge3 + microCrag;

    const shoulderH = peakH * (0.48 + 0.14 * Math.sin(a * 11.0 + 0.9));
    const subPeakH = peakH * (0.76 + 0.10 * Math.cos(a * 17.0 - 0.5));

    const rFracs = [0.0, 0.28, 0.54, 0.74, 1.0];
    const heights = [-26, shoulderH * 0.55 - 8, subPeakH, peakH, -38];
    const radialWobble = [0, 18 * Math.sin(a * 9.0), -14 * Math.cos(a * 13.0), 12 * Math.sin(a * 7.0), 0];

    for (let k = 0; k < rings; k++) {
      const r = THREE.MathUtils.lerp(innerR, outerR, rFracs[k]) + radialWobble[k];
      const wx = ca * r;
      const wy = heights[k];
      const wz = sa * r;
      positions.push(wx, wy, wz);
      uvs.push((i / segments) * 28.0, (wy + 30) * 0.018);
    }
  }

  for (let i = 0; i < segments; i++) {
    for (let k = 0; k < rings - 1; k++) {
      const a = i * rings + k;
      const b = i * rings + k + 1;
      const c = (i + 1) * rings + k;
      const d = (i + 1) * rings + k + 1;
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * PASS: Height-based & Slope-based Snowline Mountain ShaderMaterial (on top of MeshStandardMaterial)
 * Dark textured alpine granite below snowline, crisp twilight snow ledges above,
 * and glowing rose-gold alpenglow on sun-facing high ridges!
 */
function createAlpineSnowMountainMaterial(
  sunDir: THREE.Vector3,
  envMaps: EnvironmentTextureMaps | undefined
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: envMaps?.alpineRockMap ?? null,
    bumpMap: envMaps?.alpineRockBumpMap ?? null,
    bumpScale: 1.6,
    color: '#9aa8c4',
    roughness: 0.88,
    metalness: 0.04,
  });

  const uSunDir = sunDir.clone().normalize();
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uAlpenSunDir = { value: uSunDir };
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        varying vec3 vMtnWorldPos;
        varying vec3 vMtnWorldNormal;
        `
      )
      .replace(
        '#include <begin_vertex>',
        /* glsl */ `
        #include <begin_vertex>
        vMtnWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vMtnWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
        `
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        uniform vec3 uAlpenSunDir;
        varying vec3 vMtnWorldPos;
        varying vec3 vMtnWorldNormal;
        `
      )
      .replace(
        '#include <color_fragment>',
        /* glsl */ `
        #include <color_fragment>
        vec3 wn = normalize(vMtnWorldNormal);
        float ridgeNoise = sin(vMtnWorldPos.x * 0.019 + vMtnWorldPos.z * 0.017) * 14.0
                         + cos(vMtnWorldPos.x * 0.043 - vMtnWorldPos.z * 0.037) * 7.0;
        float snowHeight = smoothstep(52.0, 128.0, vMtnWorldPos.y + ridgeNoise);
        float slopeSnow = smoothstep(0.32, 0.72, wn.y);
        float snowMask = clamp(snowHeight * (0.45 + 0.75 * slopeSnow), 0.0, 1.0);

        // Dark blue-slate lower forest/rock base -> crisp twilight snow -> glowing rose-gold alpenglow peak!
        float valleyDark = smoothstep(-20.0, 58.0, vMtnWorldPos.y);
        vec3 rockTint = mix(vec3(0.24, 0.30, 0.44), vec3(0.58, 0.66, 0.80), valleyDark);
        diffuseColor.rgb *= rockTint;

        float sunFacing = clamp(dot(wn, uAlpenSunDir) * 0.85 + 0.25, 0.0, 1.0);
        vec3 twilightSnow = vec3(0.76, 0.84, 0.98);
        vec3 alpenSnow = vec3(1.0, 0.68, 0.56);
        vec3 snowCol = mix(twilightSnow, alpenSnow, sunFacing * smoothstep(70.0, 155.0, vMtnWorldPos.y));
        diffuseColor.rgb = mix(diffuseColor.rgb, snowCol, snowMask * 0.92);
        `
      );
  };
  mat.customProgramCacheKey = () => 'strada-alpine-snow-mtn-v1';
  return mat;
}

// ============================================================================
// SHARED MOTORSPORT ELEMENTS (START GANTRY, SIGHTLINES, SPONSOR BARRIER BOARDS)
// ============================================================================

/**
 * Builds the Start/Finish Gantry Arch with 5 StartLightPods, overhead banner signage,
 * flush checkered start/finish line, and 2x3 staggered starting grid boxes.
 */
function buildStartGantryAndGrid(
  definition: TrackDefinition,
  spline: TrackSpline,
  textures: TrackTextureSet,
  castShadow: boolean,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): {
  group: THREE.Group;
  startLights: StartLightPod[];
} {
  const gantryGroup = new THREE.Group();
  const f0 = spline.getFrameAtS(0);
  const hw = f0.width * 0.5;
  const bl = hw + definition.curbWidth + definition.shoulderWidth;
  const legLat = bl + 1.05;
  const beamHeight = 7.4;
  const spanWidth = legLat * 2 + 1.2;

  const xAxis = f0.right.clone().negate();
  const basisMat = new THREE.Matrix4().makeBasis(xAxis, f0.up, f0.tangent);
  gantryGroup.position.copy(f0.position);
  gantryGroup.quaternion.setFromRotationMatrix(basisMat);

  const isPort = definition.id === 'port';
  const frameColor = isPort ? '#222a38' : definition.id === 'canyon' ? '#332928' : '#262d3d';
  const accentColor = isPort ? '#ff9d2e' : definition.id === 'canyon' ? '#e85d35' : '#5f8dff';

  const steelMat = new THREE.MeshStandardMaterial({
    color: frameColor,
    roughness: 0.42,
    metalness: 0.72,
  });
  const accentMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    emissive: new THREE.Color(accentColor),
    emissiveIntensity: definition.atmosphere.headlightsRequired ? 0.85 : 0.25,
    roughness: 0.35,
    metalness: 0.3,
  });
  ownedMats.push(steelMat, accentMat);

  const legGeo = new THREE.BoxGeometry(0.95, beamHeight + 1.1, 1.15);
  const baseGeo = new THREE.BoxGeometry(1.55, 0.95, 1.75);
  ownedGeos.push(legGeo, baseGeo);

  for (const sign of [-1, 1]) {
    const leg = new THREE.Mesh(legGeo, steelMat);
    leg.position.set(sign * legLat, (beamHeight + 1.1) * 0.5 - 0.3, 0);
    leg.castShadow = castShadow;
    gantryGroup.add(leg);

    const plinth = new THREE.Mesh(baseGeo, steelMat);
    plinth.position.set(sign * legLat, 0.25, 0);
    gantryGroup.add(plinth);
  }

  const beamGeo = new THREE.BoxGeometry(spanWidth, 1.25, 1.15);
  const trimGeo = new THREE.BoxGeometry(spanWidth - 0.6, 0.16, 1.26);
  ownedGeos.push(beamGeo, trimGeo);

  const beam = new THREE.Mesh(beamGeo, steelMat);
  beam.position.set(0, beamHeight, 0);
  beam.castShadow = castShadow;
  gantryGroup.add(beam);

  const topTrim = new THREE.Mesh(trimGeo, accentMat);
  topTrim.position.set(0, beamHeight + 0.66, 0);
  gantryGroup.add(topTrim);

  const bannerTex = createTextBoardTexture(1024, 192, (ctx, w, h) => {
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, '#10141f');
    grad.addColorStop(0.5, '#192033');
    grad.addColorStop(1, '#10141f');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    ctx.fillStyle = accentColor;
    ctx.fillRect(0, 0, w, 12);
    ctx.fillRect(0, h - 12, w, 12);

    ctx.fillStyle = '#ffffff';
    ctx.font = '900 72px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('STRADA GT', w * 0.5, h * 0.41);

    ctx.fillStyle = accentColor;
    ctx.font = '700 30px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.fillText(definition.atmosphere.name.toUpperCase(), w * 0.5, h * 0.78);
  });
  ownedTexs.push(bannerTex);

  const bannerMat = new THREE.MeshStandardMaterial({
    map: bannerTex,
    emissiveMap: bannerTex,
    emissive: new THREE.Color('#ffffff'),
    emissiveIntensity: definition.atmosphere.headlightsRequired ? 1.0 : 0.35,
    roughness: 0.4,
    metalness: 0.15,
  });
  ownedMats.push(bannerMat);

  const bannerW = Math.min(spanWidth - 3.0, 14.5);
  const bannerGeo = new THREE.PlaneGeometry(bannerW, 1.9);
  ownedGeos.push(bannerGeo);

  const bannerFront = new THREE.Mesh(bannerGeo, bannerMat);
  bannerFront.position.set(0, beamHeight + 0.15, -0.66);
  bannerFront.rotation.y = Math.PI;
  gantryGroup.add(bannerFront);

  const bannerBack = new THREE.Mesh(bannerGeo, bannerMat);
  bannerBack.position.set(0, beamHeight + 0.15, 0.66);
  gantryGroup.add(bannerBack);

  const startLights: StartLightPod[] = [];
  const podBarGeo = new THREE.BoxGeometry(5.6, 0.85, 0.65);
  const housingGeo = new THREE.CylinderGeometry(0.32, 0.34, 0.42, 16);
  housingGeo.rotateX(Math.PI * 0.5);
  const lensGeo = new THREE.CircleGeometry(0.26, 18);
  ownedGeos.push(podBarGeo, housingGeo, lensGeo);

  const podBarMat = new THREE.MeshStandardMaterial({
    color: '#111319',
    roughness: 0.55,
    metalness: 0.5,
  });
  ownedMats.push(podBarMat);

  const podBar = new THREE.Mesh(podBarGeo, podBarMat);
  podBar.position.set(0, beamHeight - 1.05, -0.3);
  gantryGroup.add(podBar);

  for (let i = 0; i < 5; i++) {
    const px = (2 - i) * 1.02;
    const py = beamHeight - 1.05;

    const housing = new THREE.Mesh(housingGeo, podBarMat);
    housing.position.set(px, py, -0.58);
    gantryGroup.add(housing);

    const lensMat = new THREE.MeshStandardMaterial({
      color: '#221414',
      emissive: new THREE.Color('#120505'),
      emissiveIntensity: 0.15,
      roughness: 0.25,
      metalness: 0.1,
    });
    ownedMats.push(lensMat);

    const lensMesh = new THREE.Mesh(lensGeo, lensMat);
    lensMesh.position.set(px, py, -0.8);
    lensMesh.rotation.y = Math.PI;
    gantryGroup.add(lensMesh);

    startLights.push({ mesh: lensMesh, material: lensMat });
  }

  const startLineGeo = new THREE.PlaneGeometry(f0.width - 0.3, 3.2);
  startLineGeo.rotateX(-Math.PI * 0.5);
  const startLineMat = new THREE.MeshStandardMaterial({
    map: textures.startGridMap,
    transparent: true,
    roughness: definition.atmosphere.wetness > 0.5 ? 0.22 : 0.64,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  ownedGeos.push(startLineGeo);
  ownedMats.push(startLineMat);

  const startLine = new THREE.Mesh(startLineGeo, startLineMat);
  startLine.position.set(0, 0.024, 0);
  startLine.receiveShadow = true;
  gantryGroup.add(startLine);

  const gridPaintMat = new THREE.MeshStandardMaterial({
    color: '#eae7df',
    roughness: definition.atmosphere.wetness > 0.5 ? 0.24 : 0.68,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const frontBarGeo = new THREE.PlaneGeometry(2.6, 0.28);
  frontBarGeo.rotateX(-Math.PI * 0.5);
  const sideBarGeo = new THREE.PlaneGeometry(0.24, 2.2);
  sideBarGeo.rotateX(-Math.PI * 0.5);
  ownedMats.push(gridPaintMat);
  ownedGeos.push(frontBarGeo, sideBarGeo);

  const lateralStagger = Math.min(2.8, f0.width * 0.21);
  for (let slot = 0; slot < 6; slot++) {
    const zSlot = -10.5 - slot * 8.0;
    const xSlot = slot % 2 === 0 ? lateralStagger : -lateralStagger;

    const frontBar = new THREE.Mesh(frontBarGeo, gridPaintMat);
    frontBar.position.set(xSlot, 0.022, zSlot);
    gantryGroup.add(frontBar);

    const leftSide = new THREE.Mesh(sideBarGeo, gridPaintMat);
    leftSide.position.set(xSlot - 1.18, 0.022, zSlot - 1.1);
    gantryGroup.add(leftSide);

    const rightSide = new THREE.Mesh(sideBarGeo, gridPaintMat);
    rightSide.position.set(xSlot + 1.18, 0.022, zSlot - 1.1);
    gantryGroup.add(rightSide);
  }

  return { group: gantryGroup, startLights };
}

/**
 * Places sleek trackside motorsport sponsor advertising boards (`STRADA GT`, `SOLARIS OIL`,
 * `ALBA TIRES`, `VELOCE`, `CORSA`) cleanly mounted behind outer barriers on straights & key bends.
 */
function buildSponsorBanners(
  definition: TrackDefinition,
  spline: TrackSpline,
  envMaps: EnvironmentTextureMaps | undefined,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[]
): THREE.Group {
  const bannerGroup = new THREE.Group();
  if (!envMaps?.sponsorBannerMap) return bannerGroup;

  const isDark = definition.atmosphere.headlightsRequired;
  const boardGeo = new THREE.BoxGeometry(10.5, 1.35, 0.14);
  const postGeo = new THREE.BoxGeometry(0.14, 1.6, 0.14);
  ownedGeos.push(boardGeo, postGeo);

  const faceMat = new THREE.MeshStandardMaterial({
    map: envMaps.sponsorBannerMap,
    emissiveMap: isDark ? envMaps.sponsorBannerMap : null,
    emissive: new THREE.Color(isDark ? '#d8e4ff' : '#000000'),
    emissiveIntensity: isDark ? 0.36 : 0.0,
    roughness: 0.42,
    metalness: 0.12,
  });
  const frameMat = new THREE.MeshStandardMaterial({
    color: '#202631',
    roughness: 0.65,
    metalness: 0.55,
  });
  ownedMats.push(faceMat, frameMat);

  const boardMats: THREE.Matrix4[] = [];
  const postMats: THREE.Matrix4[] = [];

  // Place clean motorsport advertising runs along start straight & selected scenic straight sectors
  const targetZones: Array<{ startS: number; endS: number; sides: number[] }> =
    definition.id === 'canyon'
      ? [
          { startS: 20, endS: 175, sides: [-1, 1] },
          { startS: 1620, endS: 1740, sides: [-1, 1] },
          { startS: 790, endS: 900, sides: [-1] },
        ]
      : definition.id === 'pass'
      ? [
          { startS: 18, endS: 145, sides: [-1, 1] },
          { startS: 1545, endS: 1645, sides: [-1, 1] },
          { startS: 865, endS: 950, sides: [1] },
        ]
      : [
          { startS: 20, endS: 205, sides: [-1] }, // inland left side of waterfront straight
          { startS: 1605, endS: 1740, sides: [-1] },
          { startS: 445, endS: 545, sides: [1] },
          { startS: 965, endS: 1095, sides: [-1, 1] },
        ];

  const step = 12.2;
  const xAxis = new THREE.Vector3();
  const baseMat = new THREE.Matrix4();

  for (const zone of targetZones) {
    for (let s = zone.startS; s <= zone.endS; s += step) {
      const f = spline.getFrameAtS(s);
      const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
      xAxis.copy(f.right).negate();
      baseMat.makeBasis(xAxis, f.up, f.tangent);
      baseMat.setPosition(f.position);

      for (const side of zone.sides) {
        // side = +1 => +frame.right (local -X), side = -1 => -frame.right (local +X)
        const latLocalX = -side * (bl + 0.58);
        const yaw = side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
        const m = baseMat
          .clone()
          .multiply(new THREE.Matrix4().makeTranslation(latLocalX, 1.55, 0))
          .multiply(new THREE.Matrix4().makeRotationY(yaw));
        boardMats.push(m);

        for (const px of [-3.8, 3.8]) {
          postMats.push(
            m.clone().multiply(new THREE.Matrix4().makeTranslation(px, -0.78, -0.09))
          );
        }
      }
    }
  }

  const instBoards = buildInstanced(boardGeo, faceMat, boardMats, undefined, false, true);
  const instPosts = buildInstanced(postGeo, frameMat, postMats);
  if (instBoards) bannerGroup.add(instBoards);
  if (instPosts) bannerGroup.add(instPosts);

  return bannerGroup;
}

/**
 * Places automatic curvature-triggered corner chevron warning signs (`>>>`)
 * and 150m/100m/50m braking marker boards ahead of heavy braking corners.
 */
function buildSightlines(
  definition: TrackDefinition,
  spline: TrackSpline,
  textures: TrackTextureSet,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): THREE.Group {
  const sightGroup = new THREE.Group();
  const samples = spline.samples;
  const n = samples.length;
  const isDark = definition.atmosphere.headlightsRequired;

  const chevronRightGeo = new THREE.PlaneGeometry(3.2, 1.35);
  const chevronLeftGeo = new THREE.PlaneGeometry(3.2, 1.35);
  const leftUvs = chevronLeftGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < leftUvs.count; i++) {
    leftUvs.setX(i, 1 - leftUvs.getX(i));
  }
  leftUvs.needsUpdate = true;

  const backPlateGeo = new THREE.BoxGeometry(3.26, 1.4, 0.1);
  const postGeo = new THREE.CylinderGeometry(0.06, 0.06, 2.3, 6);
  ownedGeos.push(chevronRightGeo, chevronLeftGeo, backPlateGeo, postGeo);

  const chevronMat = new THREE.MeshStandardMaterial({
    map: textures.chevronMap,
    emissiveMap: textures.chevronMap,
    emissive: new THREE.Color(isDark ? '#ffdd88' : '#ffaa88'),
    emissiveIntensity: isDark ? 0.95 : 0.25,
    roughness: 0.35,
    metalness: 0.15,
  });
  const backMat = new THREE.MeshStandardMaterial({
    color: '#252933',
    roughness: 0.7,
    metalness: 0.4,
  });
  ownedMats.push(chevronMat, backMat);

  const rightChevronMats: THREE.Matrix4[] = [];
  const leftChevronMats: THREE.Matrix4[] = [];
  const backPlateMats: THREE.Matrix4[] = [];
  const postMats: THREE.Matrix4[] = [];

  const dummy = new THREE.Object3D();
  const pos = new THREE.Vector3();
  const lookTarget = new THREE.Vector3();

  let lastPlacedS = -999;
  for (let i = 0; i < n; i++) {
    const f = samples[i];
    const absK = Math.abs(f.curvature);
    if (absK < 0.0092) continue;

    const spacing = absK > 0.014 ? 14.5 : 19.0;
    if (f.s - lastPlacedS < spacing) continue;
    lastPlacedS = f.s;

    const isLeftTurn = f.curvature > 0;
    const sideSign = isLeftTurn ? 1 : -1;
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const lat = sideSign * (bl + 1.05);

    pos.copy(f.position).addScaledVector(f.right, lat).addScaledVector(f.up, 1.55);
    lookTarget
      .copy(pos)
      .addScaledVector(f.tangent, -18)
      .addScaledVector(f.right, -sideSign * 5.5);
    lookTarget.y = pos.y;

    dummy.position.copy(pos);
    dummy.up.copy(WORLD_UP);
    dummy.lookAt(lookTarget);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();

    const frontMat = dummy.matrix.clone().multiply(new THREE.Matrix4().makeTranslation(0, 0, 0.06));
    if (isLeftTurn) {
      leftChevronMats.push(frontMat);
    } else {
      rightChevronMats.push(frontMat);
    }
    backPlateMats.push(dummy.matrix.clone());

    for (const lx of [-1.05, 1.05]) {
      const pMat = dummy.matrix
        .clone()
        .multiply(new THREE.Matrix4().makeTranslation(lx, -1.15, -0.05));
      postMats.push(pMat);
    }
  }

  const instRight = buildInstanced(chevronRightGeo, chevronMat, rightChevronMats);
  const instLeft = buildInstanced(chevronLeftGeo, chevronMat, leftChevronMats);
  const instBack = buildInstanced(backPlateGeo, backMat, backPlateMats);
  const instPosts = buildInstanced(postGeo, backMat, postMats);
  if (instRight) sightGroup.add(instRight);
  if (instLeft) sightGroup.add(instLeft);
  if (instBack) sightGroup.add(instBack);
  if (instPosts) sightGroup.add(instPosts);

  interface BrakingZone {
    entryS: number;
    sideSign: number;
  }
  const brakingZones: BrakingZone[] = [];
  let inSharp = false;
  let lastZoneS = -300;

  for (let i = 0; i < n; i++) {
    const f = samples[i];
    const absK = Math.abs(f.curvature);
    if (!inSharp && absK >= 0.0112) {
      let approachSum = 0;
      const checkSteps = Math.max(8, Math.round(135 / spline.sampleStep));
      for (let k = 1; k <= checkSteps; k++) {
        approachSum += Math.abs(samples[(i - k + n) % n].curvature);
      }
      const avgApproach = approachSum / checkSteps;
      if (avgApproach < 0.0075 && f.s - lastZoneS > 220) {
        brakingZones.push({
          entryS: f.s,
          sideSign: f.curvature > 0 ? 1 : -1,
        });
        lastZoneS = f.s;
      }
      inSharp = true;
    } else if (inSharp && absK < 0.007) {
      inSharp = false;
    }
  }

  const distances = [150, 100, 50] as const;
  const boardGeo = new THREE.BoxGeometry(1.55, 1.05, 0.1);
  const legBoardGeo = new THREE.CylinderGeometry(0.055, 0.055, 1.6, 6);
  ownedGeos.push(boardGeo, legBoardGeo);

  const boardMats: Record<number, THREE.MeshStandardMaterial> = {};
  for (const dist of distances) {
    const tex = createTextBoardTexture(256, 176, (ctx, w, h) => {
      ctx.fillStyle = isDark ? '#f5f2e6' : '#ffffff';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = dist === 50 ? '#d9261c' : '#161b26';
      ctx.lineWidth = 14;
      ctx.strokeRect(7, 7, w - 14, h - 14);

      ctx.fillStyle = dist === 50 ? '#d9261c' : '#161b26';
      const barCount = dist === 150 ? 3 : dist === 100 ? 2 : 1;
      for (let b = 0; b < barCount; b++) {
        ctx.fillRect(22, 24 + b * 44, 24, 28);
      }

      ctx.fillStyle = '#11151e';
      ctx.font = '900 84px system-ui, -apple-system, Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(dist), w * 0.6, h * 0.54);
    });
    ownedTexs.push(tex);
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      emissiveMap: tex,
      emissive: new THREE.Color('#ffffff'),
      emissiveIntensity: isDark ? 0.62 : 0.15,
      roughness: 0.38,
      metalness: 0.05,
    });
    ownedMats.push(mat);
    boardMats[dist] = mat;
  }

  for (const zone of brakingZones) {
    for (const dist of distances) {
      const boardS = spline.wrapS(zone.entryS - dist);
      if (boardS < 18 || boardS > spline.totalLength - 18) continue;

      const f = spline.getFrameAtS(boardS);
      const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
      const lat = zone.sideSign * (bl + 1.15);

      pos.copy(f.position).addScaledVector(f.right, lat).addScaledVector(f.up, 1.35);
      lookTarget.copy(pos).addScaledVector(f.tangent, -20);
      lookTarget.y = pos.y;

      const holder = new THREE.Group();
      holder.position.copy(pos);
      holder.lookAt(lookTarget);

      const board = new THREE.Mesh(boardGeo, [
        backMat,
        backMat,
        backMat,
        backMat,
        boardMats[dist],
        backMat,
      ]);
      holder.add(board);

      const leg = new THREE.Mesh(legBoardGeo, backMat);
      leg.position.set(0, -1.0, 0);
      holder.add(leg);

      sightGroup.add(holder);
    }
  }

  return sightGroup;
}

/**
 * Helper to build a track-spanning overhead gantry arch (desert route gantry / port sector portal).
 */
function buildOverheadSectorGantry(
  definition: TrackDefinition,
  spline: TrackSpline,
  sMeters: number,
  title: string,
  subtitle: string,
  bgColor: string,
  accentColor: string,
  emissiveStrength: number,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): THREE.Group {
  const f = spline.getFrameAtS(sMeters);
  const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
  const legLat = bl + 1.2;
  const beamY = 7.7;
  const spanW = legLat * 2 + 1.4;

  const g = new THREE.Group();
  const xAxis = f.right.clone().negate();
  g.position.copy(f.position);
  g.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(xAxis, f.up, f.tangent));

  const frameMat = new THREE.MeshStandardMaterial({
    color: definition.id === 'canyon' ? '#5e6268' : '#242d3d',
    roughness: 0.48,
    metalness: 0.72,
  });
  ownedMats.push(frameMat);

  const legGeo = new THREE.BoxGeometry(0.75, beamY + 1.0, 0.9);
  const beamGeo = new THREE.BoxGeometry(spanW, 0.9, 0.85);
  ownedGeos.push(legGeo, beamGeo);

  for (const side of [-1, 1]) {
    const leg = new THREE.Mesh(legGeo, frameMat);
    leg.position.set(side * legLat, (beamY + 0.4) * 0.5 - 0.3, 0);
    g.add(leg);
  }

  const beam = new THREE.Mesh(beamGeo, frameMat);
  beam.position.set(0, beamY, 0);
  g.add(beam);

  const signTex = createTextBoardTexture(768, 160, (ctx, w, h) => {
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = accentColor;
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, w - 10, h - 10);

    ctx.fillStyle = '#f8fbff';
    ctx.font = '900 54px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, w * 0.5, h * 0.40);

    ctx.fillStyle = accentColor;
    ctx.font = '700 26px system-ui, -apple-system, Segoe UI, sans-serif';
    ctx.fillText(subtitle, w * 0.5, h * 0.76);
  });
  ownedTexs.push(signTex);

  const signMat = new THREE.MeshStandardMaterial({
    map: signTex,
    emissiveMap: signTex,
    emissive: new THREE.Color('#ffffff'),
    emissiveIntensity: emissiveStrength,
    roughness: 0.38,
    metalness: 0.15,
  });
  ownedMats.push(signMat);

  const signGeo = new THREE.PlaneGeometry(Math.min(spanW - 3.6, 13.0), 1.9);
  ownedGeos.push(signGeo);

  const signFront = new THREE.Mesh(signGeo, signMat);
  signFront.position.set(0, beamY + 0.2, -0.48);
  signFront.rotation.y = Math.PI;
  g.add(signFront);

  const signBack = new THREE.Mesh(signGeo, signMat);
  signBack.position.set(0, beamY + 0.2, 0.48);
  g.add(signBack);

  return g;
}

// ============================================================================
// TRACK 1: КАНЬОН СОЛАРИС (MONUMENT VALLEY RED CANYON SUNSET)
// ============================================================================

function buildCanyonEnvironment(
  definition: TrackDefinition,
  spline: TrackSpline,
  envMaps: EnvironmentTextureMaps | undefined,
  quality: QualityLevel,
  castShadow: boolean,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): THREE.Group {
  const envGroup = new THREE.Group();
  const qScale = qualityScale(quality);
  const rng = createRng(104729);
  const b = spline.bounds;
  const cx = (b.minX + b.maxX) * 0.5;
  const cz = (b.minZ + b.maxZ) * 0.5;

  // 1) Sculpted Textured Undulating Desert Canyon Floor (NO flat solid red floor!)
  const terrainRes = quality === 'low' ? 76 : 120;
  const terrainGeo = new THREE.PlaneGeometry(2100, 2100, terrainRes, terrainRes);
  terrainGeo.rotateX(-Math.PI * 0.5);
  const tPos = terrainGeo.attributes.position as THREE.BufferAttribute;
  const tUv = terrainGeo.attributes.uv as THREE.BufferAttribute;
  const tColors = new Float32Array(tPos.count * 3);

  const colValley = new THREE.Color('#c8805a');
  const colSunRidge = new THREE.Color('#f0b682');
  const colDeepWash = new THREE.Color('#9e583d');
  const tmpC = new THREE.Color();

  for (let i = 0; i < tPos.count; i++) {
    const wx = tPos.getX(i) + cx;
    const wz = tPos.getZ(i) + cz;
    const { dist, y: roadY, barrierLimit } = nearestTrackDistanceAndHeight(wx, wz, spline);

    // Stay cleanly below road corridor; sculpt dramatic undulating canyon terrain outside
    const outsideBlend = THREE.MathUtils.smoothstep(dist, barrierLimit + 12, barrierLimit + 68);
    const wave =
      Math.sin(wx * 0.0085 + 0.3) * Math.cos(wz * 0.0092) * 14.5 +
      Math.sin(wx * 0.021 + wz * 0.017) * 5.8 +
      Math.cos(wx * 0.039 - wz * 0.031) * 2.4;
    const canyonRim = THREE.MathUtils.smoothstep(Math.hypot(wx - cx, wz - cz), 420, 940) * 64;
    const underTrackY = Math.min(roadY - 2.6, -2.0);
    const wy = THREE.MathUtils.lerp(underTrackY, wave + canyonRim + roadY * 0.45 - 1.5, outsideBlend);

    tPos.setXYZ(i, wx, wy, wz);
    tUv.setXY(i, wx / 28.0, wz / 28.0);

    const hMix = THREE.MathUtils.clamp((wy + 8) / 48, 0, 1);
    tmpC
      .copy(colDeepWash)
      .lerp(colValley, 0.35 + 0.65 * hMix)
      .lerp(colSunRidge, Math.max(0, hMix - 0.42) * 0.75);
    tColors[i * 3] = tmpC.r;
    tColors[i * 3 + 1] = tmpC.g;
    tColors[i * 3 + 2] = tmpC.b;
  }
  terrainGeo.setAttribute('color', new THREE.BufferAttribute(tColors, 3));
  terrainGeo.computeVertexNormals();

  const terrainMat = new THREE.MeshStandardMaterial({
    map: envMaps?.desertFloorMap ?? null,
    vertexColors: true,
    roughness: 0.93,
    metalness: 0.02,
  });
  ownedGeos.push(terrainGeo);
  ownedMats.push(terrainMat);

  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = true;
  envGroup.add(terrainMesh);

  // Shared Stratified Utah Sandstone Material (PBR strata albedo + deep geological bumpMap!)
  const sandstoneMat = new THREE.MeshStandardMaterial({
    map: envMaps?.sandstoneMap ?? null,
    bumpMap: envMaps?.sandstoneBumpMap ?? null,
    bumpScale: 1.55,
    color: '#f2ded0',
    roughness: 0.89,
    metalness: 0.03,
  });
  ownedMats.push(sandstoneMat);

  // 2) Signature Landmark: Monumental Sculpted Continuous Natural Sandstone Rock Arch (s ≈ 955m)
  const archFrame = spline.getFrameAtS(955);
  const archGroup = new THREE.Group();
  const archX = archFrame.right.clone().negate();
  archGroup.position.copy(archFrame.position);
  archGroup.quaternion.setFromRotationMatrix(
    new THREE.Matrix4().makeBasis(archX, archFrame.up, archFrame.tangent)
  );

  const archBl = archFrame.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
  const archHalfSpan = archBl + 13.5; // massive clearance outside barriers!
  const archGeo = createNaturalRockArchGeometry(archHalfSpan, 24.5, 31);
  ownedGeos.push(archGeo);

  const archMesh = new THREE.Mesh(archGeo, sandstoneMat);
  archMesh.castShadow = castShadow;
  archMesh.receiveShadow = true;
  archGroup.add(archMesh);

  // Flanking craggy cliff abutments anchoring the natural arch seamlessly into the canyon walls
  const abutGeo = createCanyonMesaGeometry(91, false);
  ownedGeos.push(abutGeo);
  for (const side of [-1, 1]) {
    const abut = new THREE.Mesh(abutGeo, sandstoneMat);
    abut.position.set(side * (archHalfSpan + 11.0), -8.0, side * 3.5);
    abut.scale.set(18.5, 36.0, 21.0);
    abut.rotation.y = side * 0.85;
    abut.castShadow = castShadow;
    abut.receiveShadow = true;
    archGroup.add(abut);
  }
  envGroup.add(archGroup);

  // 3) Continuous Flanking Stratified Canyon Cliff Walls + Sculpted Mesas & Spires (InstancedMesh)
  const mesaGeo = createCanyonMesaGeometry(17, false);
  const spireGeo = createCanyonMesaGeometry(53, true);
  ownedGeos.push(mesaGeo, spireGeo);

  const sandstoneTints = [
    new THREE.Color('#ffece0'),
    new THREE.Color('#f5d5c2'),
    new THREE.Color('#e8c4ae'),
    new THREE.Color('#ffdcc2'),
    new THREE.Color('#dfb9a6'),
  ];

  const mesaMats: THREE.Matrix4[] = [];
  const mesaCols: THREE.Color[] = [];
  const spireMats: THREE.Matrix4[] = [];
  const spireCols: THREE.Color[] = [];
  const dummy = new THREE.Object3D();

  // A) Continuous Canyon Cliff Corridor hugging the outside & scenic flanks of EVERY major turn & launch straight!
  const cliffSampleStep = Math.max(8, Math.round(14 / qScale));
  for (let i = 0; i < spline.samples.length; i += cliffSampleStep) {
    const f = spline.samples[i];
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;

    // Prioritize outside of turns AND both sides of the main launch straight for dramatic canyon depth
    const isLaunchStraight = f.position.x < 25 && f.position.z > -100 && f.position.z < 240;
    const sidesToBuild: number[] = [];
    if (isLaunchStraight) {
      sidesToBuild.push(1); // West (-X) dramatic sunset cliff wall on right of driver
      if (i % (cliffSampleStep * 2) === 0) sidesToBuild.push(-1); // East (+X) rock ridge on left
    } else if (Math.abs(f.curvature) > 0.0045) {
      sidesToBuild.push(f.curvature > 0 ? 1 : -1); // Outside cliff wall framing the corner!
    } else if (rng() < 0.65) {
      sidesToBuild.push(rng() > 0.5 ? 1 : -1);
    }

    for (const side of sidesToBuild) {
      const radius = 16 + rng() * 14;
      const offset = bl + radius + 9.0 + rng() * 16.0;
      const wx = f.position.x + f.right.x * side * offset;
      const wz = f.position.z + f.right.z * side * offset;
      if (!isClearOfTrack(wx, wz, radius * 1.15, spline, 5.5)) continue;

      const h = 28 + rng() * 44;
      const baseY = f.position.y - 8.0;
      dummy.position.set(wx, baseY, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(radius * (0.95 + rng() * 0.45), h, radius * (0.85 + rng() * 0.45));
      dummy.updateMatrix();
      mesaMats.push(dummy.matrix.clone());
      mesaCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);

      // Occasionally crown adjacent ridge with a dramatic Monument Valley rock spire!
      if (rng() < 0.48) {
        const spRad = 8 + rng() * 8;
        const spOff = offset + radius * 0.9 + 12 + rng() * 20;
        const sx = f.position.x + f.right.x * side * spOff;
        const sz = f.position.z + f.right.z * side * spOff;
        if (isClearOfTrack(sx, sz, spRad * 1.1, spline, 6.0)) {
          dummy.position.set(sx, baseY - 2, sz);
          dummy.rotation.set(0, rng() * Math.PI * 2, 0);
          dummy.scale.set(spRad, 38 + rng() * 52, spRad * (0.8 + rng() * 0.4));
          dummy.updateMatrix();
          spireMats.push(dummy.matrix.clone());
          spireCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
        }
      }
    }
  }

  // B) Hero Sunset Vista Monument Buttes framing the launch straight horizon (+Z ahead of player!)
  const vistaButtes = [
    { x: -125, z: 390, rx: 46, h: 98, rz: 38, spire: false },
    { x: -45, z: 485, rx: 32, h: 112, rz: 28, spire: true },
    { x: 92, z: 515, rx: 58, h: 105, rz: 44, spire: false },
    { x: 265, z: 480, rx: 48, h: 92, rz: 42, spire: false },
    { x: -170, z: 165, rx: 42, h: 82, rz: 48, spire: false },
    { x: 165, z: 85, rx: 32, h: 66, rz: 28, spire: true }, // dramatic inner canyon centerpiece spire!
    { x: 215, z: -95, rx: 38, h: 58, rz: 34, spire: false }, // inner south mesa
  ];
  for (const vb of vistaButtes) {
    if (!isClearOfTrack(vb.x, vb.z, Math.max(vb.rx, vb.rz), spline, 7.0)) continue;
    dummy.position.set(vb.x, -8, vb.z);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(vb.rx, vb.h, vb.rz);
    dummy.updateMatrix();
    if (vb.spire) {
      spireMats.push(dummy.matrix.clone());
      spireCols.push(sandstoneTints[0]);
    } else {
      mesaMats.push(dummy.matrix.clone());
      mesaCols.push(sandstoneTints[1]);
    }
  }

  // C) Mid-ground canyon buttes & spires filling bowls and outer desert slopes
  const extraMesas = Math.round(52 * qScale);
  let attempts = 0;
  let addedExtra = 0;
  while (addedExtra < extraMesas && attempts < 900) {
    attempts++;
    const x = b.minX - 240 + rng() * (b.maxX - b.minX + 480);
    const z = b.minZ - 240 + rng() * (b.maxZ - b.minZ + 480);
    const isSp = rng() < 0.42;
    const rad = isSp ? 10 + rng() * 14 : 18 + rng() * 26;
    if (!isClearOfTrack(x, z, rad * 1.15, spline, 8.0)) continue;
    addedExtra++;

    const h = isSp ? 36 + rng() * 58 : 26 + rng() * 54;
    dummy.position.set(x, -6.5, z);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(rad * (0.85 + rng() * 0.4), h, rad * (0.85 + rng() * 0.4));
    dummy.updateMatrix();
    if (isSp) {
      spireMats.push(dummy.matrix.clone());
      spireCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
    } else {
      mesaMats.push(dummy.matrix.clone());
      mesaCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
    }
  }

  // D) 360° Distant Monument Valley Horizon Mesa Silhouette Ring (R = 540..880m, strictly < camera.far!)
  const rimCount = Math.round(44 * qScale);
  for (let i = 0; i < rimCount; i++) {
    const angle = (i / rimCount) * Math.PI * 2 + (rng() - 0.5) * 0.12;
    const dist = 540 + rng() * 320;
    const x = cx + Math.cos(angle) * dist;
    const z = cz + Math.sin(angle) * dist;
    const rad = 48 + rng() * 64;
    const h = 72 + rng() * 124;
    dummy.position.set(x, -12, z);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(rad, h, rad * (0.65 + rng() * 0.55));
    dummy.updateMatrix();
    if (i % 3 === 0) {
      spireMats.push(dummy.matrix.clone());
      spireCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
    } else {
      mesaMats.push(dummy.matrix.clone());
      mesaCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
    }
  }

  const instMesas = buildInstanced(mesaGeo, sandstoneMat, mesaMats, mesaCols, castShadow, true);
  const instSpires = buildInstanced(spireGeo, sandstoneMat, spireMats, spireCols, castShadow, true);
  if (instMesas) envGroup.add(instMesas);
  if (instSpires) envGroup.add(instSpires);

  // 4) Textured Sandstone Boulders + Sculpted Saguaro Cacti + Desert Yucca & Sagebrush Clusters
  const boulderGeo = createCanyonMesaGeometry(77, true);
  const saguaroGeo = createSaguaroGeometry();
  const yuccaGeo = createDesertYuccaGeometry();
  const sageGeo = new THREE.DodecahedronGeometry(0.85, 1);

  const saguaroMat = new THREE.MeshStandardMaterial({
    color: '#4e6f41',
    roughness: 0.86,
    metalness: 0.02,
  });
  const yuccaMat = new THREE.MeshStandardMaterial({
    color: '#6b824a',
    roughness: 0.88,
    metalness: 0.02,
  });
  const sageMat = new THREE.MeshStandardMaterial({
    color: '#7a7c4b',
    roughness: 0.94,
    metalness: 0.0,
  });
  ownedGeos.push(boulderGeo, saguaroGeo, yuccaGeo, sageGeo);
  ownedMats.push(saguaroMat, yuccaMat, sageMat);

  const boulderMats: THREE.Matrix4[] = [];
  const boulderCols: THREE.Color[] = [];
  const saguaroMats: THREE.Matrix4[] = [];
  const saguaroCols: THREE.Color[] = [];
  const yuccaMats: THREE.Matrix4[] = [];
  const sageMats: THREE.Matrix4[] = [];
  const sageCols: THREE.Color[] = [];

  const floraStep = Math.max(2, Math.round(3 / qScale));
  for (let i = 0; i < spline.samples.length; i += floraStep) {
    const f = spline.samples[i];
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    for (const side of [-1, 1]) {
      const offset = bl + 6.5 + rng() * 34;
      const wx = f.position.x + f.right.x * side * offset;
      const wz = f.position.z + f.right.z * side * offset;
      const rad = 1.2 + rng() * 2.6;
      if (!isClearOfTrack(wx, wz, rad, spline, 4.5)) continue;
      const groundY = f.position.y - 1.15 - (offset - bl) * 0.055;

      const pick = rng();
      if (pick < 0.34) {
        // Stratified sandstone boulder cluster
        dummy.position.set(wx, groundY - 0.3, wz);
        dummy.rotation.set((rng() - 0.5) * 0.35, rng() * Math.PI * 2, (rng() - 0.5) * 0.35);
        dummy.scale.set(rad * 1.1, rad * (0.75 + rng() * 0.65), rad * (0.9 + rng() * 0.4));
        dummy.updateMatrix();
        boulderMats.push(dummy.matrix.clone());
        boulderCols.push(sandstoneTints[Math.floor(rng() * sandstoneTints.length)]);
      } else if (pick < 0.56) {
        // Iconic Saguaro cactus
        const h = 3.2 + rng() * 3.8;
        dummy.position.set(wx, groundY, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, (rng() - 0.5) * 0.08);
        dummy.scale.set(h * 0.36, h, h * 0.36);
        dummy.updateMatrix();
        saguaroMats.push(dummy.matrix.clone());
        saguaroCols.push(new THREE.Color(rng() > 0.5 ? '#4c6e3f' : '#5c7c49'));
      } else if (pick < 0.78) {
        // Spiky desert yucca / agave
        const s = 0.85 + rng() * 1.25;
        dummy.position.set(wx, groundY + 0.1, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(s, s * (0.85 + rng() * 0.35), s);
        dummy.updateMatrix();
        yuccaMats.push(dummy.matrix.clone());
      } else {
        // Dusty sagebrush cluster
        const s = 0.9 + rng() * 1.3;
        dummy.position.set(wx, groundY + 0.25, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(s * 1.35, s * 0.68, s * 1.2);
        dummy.updateMatrix();
        sageMats.push(dummy.matrix.clone());
        sageCols.push(new THREE.Color(rng() > 0.5 ? '#7c804c' : '#65693d'));
      }
    }
  }

  const instBoulders = buildInstanced(boulderGeo, sandstoneMat, boulderMats, boulderCols, false, true);
  const instSaguaro = buildInstanced(saguaroGeo, saguaroMat, saguaroMats, saguaroCols, castShadow, true);
  const instYucca = buildInstanced(yuccaGeo, yuccaMat, yuccaMats, undefined, false, false);
  const instSage = buildInstanced(sageGeo, sageMat, sageMats, sageCols, false, false);
  if (instBoulders) envGroup.add(instBoulders);
  if (instSaguaro) envGroup.add(instSaguaro);
  if (instYucca) envGroup.add(instYucca);
  if (instSage) envGroup.add(instSage);

  // 5) Weathered Galvanized Steel & Timber Guardrail Support Posts along W-beam barrier
  const postGeo = new THREE.BoxGeometry(0.16, 1.12, 0.18);
  const postMat = new THREE.MeshStandardMaterial({
    color: '#6b6058',
    roughness: 0.72,
    metalness: 0.45,
  });
  ownedGeos.push(postGeo);
  ownedMats.push(postMat);

  const postMats: THREE.Matrix4[] = [];
  const postStep = Math.max(2, Math.round(6.5 / spline.sampleStep));
  for (let i = 0; i < spline.samples.length; i += postStep) {
    const f = spline.samples[i];
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    for (const side of [-1, 1]) {
      const lat = side * (bl + 0.36);
      dummy.position
        .copy(f.position)
        .addScaledVector(f.right, lat)
        .addScaledVector(f.up, 0.42);
      dummy.rotation.set(0, Math.atan2(f.tangent.x, f.tangent.z), 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      postMats.push(dummy.matrix.clone());
    }
  }
  const instRailPosts = buildInstanced(postGeo, postMat, postMats);
  if (instRailPosts) envGroup.add(instRailPosts);

  // 6) Desert Highway Overhead Route Gantries framing key straights
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      205,
      'СОЛАРИС • СЕКТОР 1',
      'ВИРАЖ КАСКАД  •  180 М',
      '#13422c',
      '#ffd166',
      0.18,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      1380,
      'КАНЬОН СОЛАРИС',
      'ФИНИШНАЯ ПРЯМАЯ  •  380 М',
      '#13422c',
      '#ffd166',
      0.18,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );

  return envGroup;
}

// ============================================================================
// TRACK 2: ПЕРЕВАЛ АЛЬБА (ALPINE MOUNTAIN PASS DUSK & ALPENGLOW)
// ============================================================================

/**
 * Helper: constructs a charming illuminated Stone-and-Timber Alpine Chalet / Mountain Refuge.
 */
function createAlpineChaletMesh(
  width: number,
  height: number,
  depth: number,
  wallMat: THREE.Material,
  roofMat: THREE.Material,
  trimMat: THREE.Material,
  ownedGeos: THREE.BufferGeometry[]
): THREE.Group {
  const g = new THREE.Group();

  const bodyGeo = new THREE.BoxGeometry(width, height, depth);
  const body = new THREE.Mesh(bodyGeo, wallMat);
  body.position.y = height * 0.5;
  g.add(body);

  // Steep pitched overhanging alpine gable roof (2 sloped planes forming snow-dusted eaves)
  const roofOverhang = 1.6;
  const roofRise = height * 0.52;
  const halfSpan = width * 0.5 + roofOverhang;
  const slopeLen = Math.hypot(halfSpan, roofRise);
  const slopeAngle = Math.atan2(roofRise, halfSpan);
  const roofSlopeGeo = new THREE.BoxGeometry(slopeLen, 0.42, depth + roofOverhang * 2.0);
  ownedGeos.push(bodyGeo, roofSlopeGeo);

  const leftSlope = new THREE.Mesh(roofSlopeGeo, roofMat);
  leftSlope.position.set(-halfSpan * 0.5, height + roofRise * 0.5 - 0.1, 0);
  leftSlope.rotation.z = slopeAngle;
  g.add(leftSlope);

  const rightSlope = new THREE.Mesh(roofSlopeGeo, roofMat);
  rightSlope.position.set(halfSpan * 0.5, height + roofRise * 0.5 - 0.1, 0);
  rightSlope.rotation.z = -slopeAngle;
  g.add(rightSlope);

  // Triangular gable end infill plates
  const gableShape = new THREE.Shape();
  gableShape.moveTo(-width * 0.5, 0);
  gableShape.lineTo(width * 0.5, 0);
  gableShape.lineTo(0, roofRise);
  gableShape.closePath();
  const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: depth - 0.1, bevelEnabled: false });
  gableGeo.translate(0, height, -(depth - 0.1) * 0.5);
  ownedGeos.push(gableGeo);
  g.add(new THREE.Mesh(gableGeo, trimMat));

  // Wooden wrap-around alpine balcony ledge + stone chimney
  const balcGeo = new THREE.BoxGeometry(width + 1.4, 0.35, depth + 1.4);
  const chimGeo = new THREE.BoxGeometry(1.1, roofRise + 1.8, 1.1);
  ownedGeos.push(balcGeo, chimGeo);

  const balc = new THREE.Mesh(balcGeo, trimMat);
  balc.position.y = height * 0.42;
  g.add(balc);

  const chim = new THREE.Mesh(chimGeo, trimMat);
  chim.position.set(width * 0.24, height + roofRise * 0.65, -depth * 0.22);
  g.add(chim);

  return g;
}

function buildPassEnvironment(
  definition: TrackDefinition,
  spline: TrackSpline,
  envMaps: EnvironmentTextureMaps | undefined,
  quality: QualityLevel,
  castShadow: boolean,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): THREE.Group {
  const envGroup = new THREE.Group();
  const qScale = qualityScale(quality);
  const rng = createRng(219403);
  const b = spline.bounds;
  const cx = (b.minX + b.maxX) * 0.5;
  const cz = (b.minZ + b.maxZ) * 0.5;
  const sunDir = new THREE.Vector3(...definition.atmosphere.sunDirection).normalize();

  // 1) Sculpted Textured Alpine Valley & Steep Mountain Slopes Terrain
  const terrainRes = quality === 'low' ? 76 : 120;
  const terrainGeo = new THREE.PlaneGeometry(2100, 2100, terrainRes, terrainRes);
  terrainGeo.rotateX(-Math.PI * 0.5);
  const tPos = terrainGeo.attributes.position as THREE.BufferAttribute;
  const tUv = terrainGeo.attributes.uv as THREE.BufferAttribute;
  const tCols = new Float32Array(tPos.count * 3);

  const valleyCol = new THREE.Color('#6b7b8f');
  const slopeCol = new THREE.Color('#8694a8');
  const snowFrostCol = new THREE.Color('#d2dff2');
  const tmpC = new THREE.Color();

  // Helper matching terrain elevation so chalets, rocks & pines sit naturally on slopes!
  const sampleAlpineTerrainY = (wx: number, wz: number): number => {
    const { dist, y: roadY, barrierLimit } = nearestTrackDistanceAndHeight(wx, wz, spline);
    const underTrackY = Math.min(roadY - 3.6, -2.5);
    const outsideT = THREE.MathUtils.smoothstep(dist, barrierLimit + 12, barrierLimit + 68);
    // Steep mountain rise toward western/northern summit side (-X, +Z) and enclosing alpine ridges
    const summitSlope = THREE.MathUtils.clamp((-wx + 40) * 0.065, 0, 34);
    const undulation =
      Math.sin(wx * 0.0085 + 0.4) * Math.cos(wz * 0.009) * 24 +
      Math.sin(wx * 0.020 - wz * 0.017) * 9.5 +
      Math.cos(wx * 0.042 + wz * 0.035) * 3.0;
    const outerRim = THREE.MathUtils.smoothstep(Math.hypot(wx - cx, wz - cz), 380, 900) * 74;
    const mountainH = summitSlope + undulation + outerRim + 6;
    return THREE.MathUtils.lerp(underTrackY, mountainH, outsideT);
  };

  for (let i = 0; i < tPos.count; i++) {
    const wx = tPos.getX(i) + cx;
    const wz = tPos.getZ(i) + cz;
    const wy = sampleAlpineTerrainY(wx, wz);
    tPos.setXYZ(i, wx, wy, wz);
    tUv.setXY(i, wx / 24.0, wz / 24.0);

    const h01 = THREE.MathUtils.clamp((wy + 8) / 76, 0, 1);
    tmpC
      .copy(valleyCol)
      .lerp(slopeCol, Math.min(1, h01 * 1.4))
      .lerp(snowFrostCol, Math.max(0, h01 - 0.56) * 1.65);
    tCols[i * 3] = tmpC.r;
    tCols[i * 3 + 1] = tmpC.g;
    tCols[i * 3 + 2] = tmpC.b;
  }
  terrainGeo.setAttribute('color', new THREE.BufferAttribute(tCols, 3));
  terrainGeo.computeVertexNormals();

  const terrainMat = new THREE.MeshStandardMaterial({
    map: envMaps?.alpineFloorMap ?? null,
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.04,
  });
  ownedGeos.push(terrainGeo);
  ownedMats.push(terrainMat);

  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.receiveShadow = true;
  envGroup.add(terrainMesh);

  // 2) Dual Concentric 360° Towering Jagged Snow-Capped Alpine Mountain Ranges (Height Snowline + Alpenglow Shader!)
  const snowMtnMat = createAlpineSnowMountainMaterial(sunDir, envMaps);
  ownedMats.push(snowMtnMat);

  const midRangeGeo = createAlpineMountainRangeGeometry(450, 690, 96, 52, 0.35);
  const farRangeGeo = createAlpineMountainRangeGeometry(670, 1020, 112, 92, 1.85);
  ownedGeos.push(midRangeGeo, farRangeGeo);

  const midRange = new THREE.Mesh(midRangeGeo, snowMtnMat);
  midRange.position.set(cx, 0, cz);
  envGroup.add(midRange);

  const farRange = new THREE.Mesh(farRangeGeo, snowMtnMat);
  farRange.position.set(cx, 0, cz);
  envGroup.add(farRange);

  // 3) Sculpted Steep Snow-Veined Alpine Granite Cliff Cuts flanking the uphill mountain pass
  const alpineRockMat = new THREE.MeshStandardMaterial({
    map: envMaps?.alpineRockMap ?? null,
    bumpMap: envMaps?.alpineRockBumpMap ?? null,
    bumpScale: 1.4,
    color: '#c2cde0',
    roughness: 0.88,
    metalness: 0.05,
  });
  ownedMats.push(alpineRockMat);

  const cliffGeo = createAlpineCliffBlockGeometry(41);
  ownedGeos.push(cliffGeo);

  const cliffMats: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  const cliffStep = Math.max(8, Math.round(13 / qScale));

  for (let i = 0; i < spline.samples.length; i += cliffStep) {
    const f = spline.samples[i];
    if (f.position.y < 3.0) continue; // focus rocky cliff walls on mountain climb, summit & switchbacks
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    // Place dramatic granite cliff wall on uphill side (left = -1 along climb, alternating on switchbacks)
    const side = f.curvature < 0 ? -1 : 1;
    const rad = 11 + rng() * 11;
    const off = bl + rad + 7.5 + rng() * 12;
    const wx = f.position.x + f.right.x * side * off;
    const wz = f.position.z + f.right.z * side * off;
    if (!isClearOfTrack(wx, wz, rad * 1.15, spline, 5.0)) continue;

    dummy.position.set(wx, f.position.y - 7.5, wz);
    dummy.rotation.set(0, rng() * Math.PI * 2, 0);
    dummy.scale.set(rad * 1.1, 22 + rng() * 34, rad * (0.85 + rng() * 0.45));
    dummy.updateMatrix();
    cliffMats.push(dummy.matrix.clone());
  }

  // Granite roadside outcrops / boulders
  const rockStep = Math.max(3, Math.round(5 / qScale));
  for (let i = 0; i < spline.samples.length; i += rockStep) {
    const f = spline.samples[i];
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const side = i % 2 === 0 ? 1 : -1;
    const offset = bl + 7.0 + rng() * 15;
    const wx = f.position.x + f.right.x * side * offset;
    const wz = f.position.z + f.right.z * side * offset;
    const r = 1.8 + rng() * 3.4;
    if (!isClearOfTrack(wx, wz, r, spline, 4.5)) continue;
    dummy.position.set(wx, f.position.y - 2.0, wz);
    dummy.rotation.set((rng() - 0.5) * 0.4, rng() * Math.PI * 2, (rng() - 0.5) * 0.4);
    dummy.scale.set(r * 1.3, r * 0.9, r);
    dummy.updateMatrix();
    cliffMats.push(dummy.matrix.clone());
  }

  const instCliffs = buildInstanced(cliffGeo, alpineRockMat, cliffMats, undefined, castShadow, true);
  if (instCliffs) envGroup.add(instCliffs);

  // 4) Concrete & Steel Alpine Viaduct Bridge with Sculpted Piers & Curved Arches across elevated descent
  const stoneMasonryMat = new THREE.MeshStandardMaterial({
    map: envMaps?.stoneGalleryMap ?? null,
    color: '#9aa4b5',
    roughness: 0.86,
    metalness: 0.08,
  });
  const viaductSteelMat = new THREE.MeshStandardMaterial({
    color: '#343d4c',
    roughness: 0.55,
    metalness: 0.65,
  });
  ownedMats.push(stoneMasonryMat, viaductSteelMat);

  const pierGeo = new THREE.BoxGeometry(2.4, 1.0, 2.2);
  const pierCapGeo = new THREE.BoxGeometry(definition.defaultWidth + 3.0, 1.05, 2.8);
  const girderGeo = new THREE.BoxGeometry(1.1, 1.35, 24.5);
  const archSpanGeo = new THREE.TorusGeometry(11.5, 1.15, 7, 14, Math.PI);
  archSpanGeo.rotateY(Math.PI * 0.5);
  ownedGeos.push(pierGeo, pierCapGeo, girderGeo, archSpanGeo);

  const pierMats: THREE.Matrix4[] = [];
  const capMats: THREE.Matrix4[] = [];
  const girderMats: THREE.Matrix4[] = [];
  const archMats: THREE.Matrix4[] = [];

  const pierStep = Math.max(4, Math.round(24 / spline.sampleStep));
  for (let i = 0; i < spline.samples.length; i += pierStep) {
    const f = spline.samples[i];
    if (f.position.y < 4.5) continue;
    const h = f.position.y + 10.0;
    const yaw = Math.atan2(f.tangent.x, f.tangent.z);

    for (const side of [-4.4, 4.4]) {
      dummy.position.set(
        f.position.x + f.right.x * side,
        f.position.y - h * 0.5 - 0.65,
        f.position.z + f.right.z * side
      );
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, h, 1);
      dummy.updateMatrix();
      pierMats.push(dummy.matrix.clone());

      // Longitudinal steel box-girder under deck
      dummy.position.set(
        f.position.x + f.right.x * side,
        f.position.y - 1.35,
        f.position.z + f.right.z * side
      );
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      girderMats.push(dummy.matrix.clone());
    }

    dummy.position.set(f.position.x, f.position.y - 0.9, f.position.z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    capMats.push(dummy.matrix.clone());

    // Graceful masonry viaduct arch beneath taller viaduct sections (y > 9m)
    if (f.position.y > 9.0) {
      for (const side of [-4.4, 4.4]) {
        dummy.position.set(
          f.position.x + f.right.x * side + f.tangent.x * 12,
          f.position.y - 13.0,
          f.position.z + f.right.z * side + f.tangent.z * 12
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1.0, 1);
        dummy.updateMatrix();
        archMats.push(dummy.matrix.clone());
      }
    }
  }

  const instPiers = buildInstanced(pierGeo, stoneMasonryMat, pierMats, undefined, false, true);
  const instCaps = buildInstanced(pierCapGeo, stoneMasonryMat, capMats, undefined, false, true);
  const instGirders = buildInstanced(girderGeo, viaductSteelMat, girderMats);
  const instArches = buildInstanced(archSpanGeo, stoneMasonryMat, archMats, undefined, false, true);
  if (instPiers) envGroup.add(instPiers);
  if (instCaps) envGroup.add(instCaps);
  if (instGirders) envGroup.add(instGirders);
  if (instArches) envGroup.add(instArches);

  // 5) Signature Landmark: Illuminated Curved Arched Stone Mountain Gallery / Tunnel (s = 700..825m)
  const galleryStartS = 700;
  const galleryEndS = 825;
  const galleryStep = 7.8;

  const galleryLampMat = new THREE.MeshStandardMaterial({
    color: '#ffe8b8',
    emissive: new THREE.Color('#ffba4e'),
    emissiveIntensity: 3.6,
    roughness: 0.2,
  });
  const galleryHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#ffbe62',
    transparent: true,
    opacity: 0.42,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  ownedMats.push(galleryLampMat, galleryHaloMat);

  const roofGeo = new THREE.BoxGeometry(definition.barrierOffset * 2 + 2.8, 1.1, galleryStep + 0.85);
  const wallGeo = new THREE.BoxGeometry(1.4, 7.8, galleryStep + 0.85);
  const colGeo = new THREE.BoxGeometry(1.15, 7.6, 1.45);
  const archLintelGeo = new THREE.TorusGeometry(galleryStep * 0.42, 0.55, 6, 12, Math.PI);
  archLintelGeo.rotateY(Math.PI * 0.5);
  const lampStripGeo = new THREE.BoxGeometry(0.55, 0.22, 3.8);
  const ceilingHaloGeo = new THREE.PlaneGeometry(5.8, 5.8);
  ceilingHaloGeo.rotateX(Math.PI * 0.5);
  ownedGeos.push(roofGeo, wallGeo, colGeo, archLintelGeo, lampStripGeo, ceilingHaloGeo);

  const roofMats: THREE.Matrix4[] = [];
  const wallMats: THREE.Matrix4[] = [];
  const colMats: THREE.Matrix4[] = [];
  const lintelMats: THREE.Matrix4[] = [];
  const lampStripMats: THREE.Matrix4[] = [];
  const ceilingHaloMats: THREE.Matrix4[] = [];

  let segIdx = 0;
  for (let s = galleryStartS; s <= galleryEndS; s += galleryStep) {
    const f = spline.getFrameAtS(s);
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const xAxis = f.right.clone().negate();
    const frameMat = new THREE.Matrix4().makeBasis(xAxis, f.up, f.tangent);
    frameMat.setPosition(f.position);
    const staggerY = (segIdx % 2) * 0.03;
    const staggerX = (segIdx % 2) * 0.02;
    segIdx++;

    roofMats.push(
      frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(0, 7.45 + staggerY, 0))
    );
    // Solid uphill mountain masonry wall on left (+X), open arched stone colonnade looking out over valley (-X)
    wallMats.push(
      frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(bl + 1.15 + staggerX, 3.7 + staggerY, 0))
    );
    colMats.push(frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(-(bl + 1.05), 3.65, 0)));
    if (s + galleryStep <= galleryEndS) {
      lintelMats.push(
        frameMat
          .clone()
          .multiply(new THREE.Matrix4().makeTranslation(-(bl + 1.05), 4.0, galleryStep * 0.5))
      );
    }

    lampStripMats.push(frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(0, 6.8, 0)));
    ceilingHaloMats.push(frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(0, 6.55, 0)));
  }

  const instRoof = buildInstanced(roofGeo, stoneMasonryMat, roofMats, undefined, castShadow, true);
  const instWall = buildInstanced(wallGeo, stoneMasonryMat, wallMats, undefined, false, true);
  const instCols = buildInstanced(colGeo, stoneMasonryMat, colMats, undefined, castShadow, true);
  const instLintels = buildInstanced(archLintelGeo, stoneMasonryMat, lintelMats, undefined, false, true);
  const instGalleryLamps = buildInstanced(lampStripGeo, galleryLampMat, lampStripMats);
  const instGalleryHalos = buildInstanced(ceilingHaloGeo, galleryHaloMat, ceilingHaloMats);
  if (instRoof) envGroup.add(instRoof);
  if (instWall) envGroup.add(instWall);
  if (instCols) envGroup.add(instCols);
  if (instLintels) envGroup.add(instLintels);
  if (instGalleryLamps) envGroup.add(instGalleryLamps);
  if (instGalleryHalos) envGroup.add(instGalleryHalos);

  // Monumental stone tunnel entrance sign portal (cleanly ahead of first roof slab at s=695.7!)
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      galleryStartS - 6.2,
      'ГАЛЕРЕЯ АЛЬБА',
      'ТУННЕЛЬ  •  125 М  •  ВКЛ. ФАРЫ',
      '#1a2235',
      '#ffbe45',
      0.85,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );

  // Warm interior PointLights inside the gallery (medium/high quality)
  if (quality !== 'low') {
    for (const frac of [0.28, 0.72]) {
      const gf = spline.getFrameAtS(THREE.MathUtils.lerp(galleryStartS, galleryEndS, frac));
      const galLight = new THREE.PointLight('#ffbb5c', 55, 78, 1.5);
      galLight.position.copy(gf.position).addScaledVector(gf.up, 5.9);
      envGroup.add(galLight);
    }
  }

  // 6) Dense Layered Sculpted Alpine Conifer Forest (4-tier notched pine trees with needle texture!)
  const trunkGeo = new THREE.CylinderGeometry(0.18, 0.36, 1.0, 6);
  trunkGeo.translate(0, 0.5, 0);
  const canopyGeo = createDetailedPineCanopyGeometry();
  const trunkMat = new THREE.MeshStandardMaterial({ color: '#3b2b22', roughness: 0.95 });
  const canopyMat = new THREE.MeshStandardMaterial({
    map: envMaps?.pineFoliageMap ?? null,
    vertexColors: true,
    color: '#ffffff',
    roughness: 0.88,
    metalness: 0.02,
  });
  ownedGeos.push(trunkGeo, canopyGeo);
  ownedMats.push(trunkMat, canopyMat);

  const pinePalette = [
    new THREE.Color('#234a3e'),
    new THREE.Color('#2c5949'),
    new THREE.Color('#1c3c36'),
    new THREE.Color('#346354'),
    new THREE.Color('#25424d'), // frosted blue spruce
  ];

  const trunkMats: THREE.Matrix4[] = [];
  const canopyMats: THREE.Matrix4[] = [];
  const canopyCols: THREE.Color[] = [];

  const targetPines = Math.round(920 * qScale);
  let pineAttempts = 0;
  while (canopyMats.length < targetPines && pineAttempts < 7200) {
    pineAttempts++;
    const useTrackBand = rng() < 0.76;
    let x: number;
    let z: number;

    if (useTrackBand) {
      const f = spline.samples[Math.floor(rng() * spline.samples.length)];
      const side = rng() > 0.5 ? 1 : -1;
      const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
      const latDist = bl + 7.5 + rng() * 78;
      x = f.position.x + f.right.x * side * latDist;
      z = f.position.z + f.right.z * side * latDist;
    } else {
      x = b.minX - 240 + rng() * (b.maxX - b.minX + 480);
      z = b.minZ - 240 + rng() * (b.maxZ - b.minZ + 480);
    }

    const crownR = 2.6 + rng() * 3.2;
    if (!isClearOfTrack(x, z, crownR, spline, 4.8)) continue;

    const baseY = sampleAlpineTerrainY(x, z) - 0.6;
    const h = 11.5 + rng() * 17.5;
    const yaw = rng() * Math.PI * 2;

    dummy.position.set(x, baseY, z);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(crownR * 0.45, h * 0.34, crownR * 0.45);
    dummy.updateMatrix();
    trunkMats.push(dummy.matrix.clone());

    dummy.position.set(x, baseY, z);
    dummy.rotation.set((rng() - 0.5) * 0.05, yaw, (rng() - 0.5) * 0.05);
    dummy.scale.set(crownR, h, crownR);
    dummy.updateMatrix();
    canopyMats.push(dummy.matrix.clone());
    canopyCols.push(pinePalette[Math.floor(rng() * pinePalette.length)]);
  }

  const instTrunks = buildInstanced(trunkGeo, trunkMat, trunkMats);
  const instCanopies = buildInstanced(canopyGeo, canopyMat, canopyMats, canopyCols, castShadow, true);
  if (instTrunks) envGroup.add(instTrunks);
  if (instCanopies) envGroup.add(instCanopies);

  // 7) Illuminated Stone-and-Timber Alpine Chalets / Mountain Refuges overlooking key bends
  const chaletWallMat = new THREE.MeshStandardMaterial({
    map: envMaps?.chaletFacadeMap ?? null,
    emissiveMap: envMaps?.chaletEmissiveMap ?? null,
    emissive: new THREE.Color('#ffcb70'),
    emissiveIntensity: 2.1,
    roughness: 0.78,
    metalness: 0.06,
  });
  const chaletRoofMat = new THREE.MeshStandardMaterial({
    color: '#c7d3e6', // snow-dusted alpine gable roof catching twilight!
    roughness: 0.82,
    metalness: 0.05,
  });
  const chaletTrimMat = new THREE.MeshStandardMaterial({
    color: '#4a3224',
    roughness: 0.88,
    metalness: 0.04,
  });
  ownedMats.push(chaletWallMat, chaletRoofMat, chaletTrimMat);

  const chaletPlacements = [
    { x: 36, z: 68, w: 16, h: 9.5, d: 12, rot: -0.35 },    // Right of valley launch straight!
    { x: -34, z: 120, w: 18, h: 10.5, d: 13, rot: 0.55 },  // Left hillside overlooking start straight!
    { x: -75, z: 225, w: 17, h: 10.0, d: 12, rot: 0.2 },   // Inner T1 climb slope refuge
    { x: -165, z: 155, w: 20, h: 11.0, d: 14, rot: 1.1 },  // Central alpine meadow lodge
    { x: -120, z: -20, w: 18, h: 10.2, d: 13, rot: -0.8 }, // Summit overlook chalet
    { x: -160, z: -175, w: 16, h: 9.5, d: 12, rot: 0.45 }, // Hairpin valley refuge
    { x: 46, z: -140, w: 17, h: 9.8, d: 13, rot: -1.1 },   // Final straight approach chalet
  ];

  for (const ch of chaletPlacements) {
    if (!isClearOfTrack(ch.x, ch.z, Math.max(ch.w, ch.d) * 0.65, spline, 6.0)) continue;
    const chalet = createAlpineChaletMesh(
      ch.w,
      ch.h,
      ch.d,
      chaletWallMat,
      chaletRoofMat,
      chaletTrimMat,
      ownedGeos
    );
    const groundY = sampleAlpineTerrainY(ch.x, ch.z);
    chalet.position.set(ch.x, groundY - 0.8, ch.z);
    chalet.rotation.y = ch.rot;
    envGroup.add(chalet);
  }

  // 8) Glowing Amber-White Roadside Snow Delineators along the ENTIRE mountain pass
  const delinPostGeo = new THREE.BoxGeometry(0.14, 1.1, 0.14);
  const delinGlowGeo = new THREE.BoxGeometry(0.19, 0.30, 0.19);
  const delinPostMat = new THREE.MeshStandardMaterial({ color: '#e6ebf2', roughness: 0.45 });
  const delinGlowMat = new THREE.MeshStandardMaterial({
    color: '#ffce52',
    emissive: new THREE.Color('#ff9d1a'),
    emissiveIntensity: 3.2,
    roughness: 0.2,
  });
  ownedGeos.push(delinPostGeo, delinGlowGeo);
  ownedMats.push(delinPostMat, delinGlowMat);

  const delinPostMats: THREE.Matrix4[] = [];
  const delinGlowMats: THREE.Matrix4[] = [];
  const delinStep = Math.max(4, Math.round(16 / spline.sampleStep));

  for (let i = 0; i < spline.samples.length; i += delinStep) {
    const f = spline.samples[i];
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const yaw = Math.atan2(f.tangent.x, f.tangent.z);
    for (const side of [-1, 1]) {
      const lat = side * (bl + 0.36);
      dummy.position
        .copy(f.position)
        .addScaledVector(f.right, lat)
        .addScaledVector(f.up, 1.15);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      delinPostMats.push(dummy.matrix.clone());

      dummy.position.addScaledVector(f.up, 0.38);
      dummy.updateMatrix();
      delinGlowMats.push(dummy.matrix.clone());
    }
  }
  const instDelinPosts = buildInstanced(delinPostGeo, delinPostMat, delinPostMats);
  const instDelinGlow = buildInstanced(delinGlowGeo, delinGlowMat, delinGlowMats);
  if (instDelinPosts) envGroup.add(instDelinPosts);
  if (instDelinGlow) envGroup.add(instDelinGlow);

  // 9) Warm Alpine Hairpin & Switchback Floodlight Towers with ULTRA-SOFT Feathered Halos (ZERO hard triangles!)
  const floodSList = [195, 340, 560, 885, 1085, 1145, 1190, 1235, 1280, 1455];
  const poleGeo = new THREE.CylinderGeometry(0.14, 0.22, 10.8, 8);
  const headGeo = new THREE.BoxGeometry(1.8, 0.55, 0.65);
  const bulbGeo = new THREE.PlaneGeometry(1.6, 0.44);
  const haloGeo = createCrossedHaloGeometry(5.6);
  const beamGeo = createFeatheredLightBeamGeometry(14.5, 14.0);

  const poleMat = new THREE.MeshStandardMaterial({ color: '#394254', roughness: 0.48, metalness: 0.72 });
  const bulbMat = new THREE.MeshStandardMaterial({
    color: '#fff2d2',
    emissive: new THREE.Color('#ffbe58'),
    emissiveIntensity: 4.2,
    roughness: 0.15,
  });
  const floodHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#ffc66e',
    transparent: true,
    opacity: 0.68,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const floodBeamMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightConeMap ?? null,
    color: '#ffbe66',
    transparent: true,
    opacity: 0.14,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  ownedGeos.push(poleGeo, headGeo, bulbGeo, haloGeo, beamGeo);
  ownedMats.push(poleMat, bulbMat, floodHaloMat, floodBeamMat);

  for (const sPos of floodSList) {
    const f = spline.getFrameAtS(sPos);
    const side = f.curvature >= 0 ? 1 : -1;
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const base = f.position.clone().addScaledVector(f.right, side * (bl + 2.4));

    const tower = new THREE.Group();
    tower.position.copy(base);
    tower.lookAt(f.position.x, base.y, f.position.z);

    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.y = 5.4;
    tower.add(pole);

    const head = new THREE.Mesh(headGeo, poleMat);
    head.position.set(0, 10.65, 0.6);
    head.rotation.x = 0.52;
    tower.add(head);

    const bulb = new THREE.Mesh(bulbGeo, bulbMat);
    bulb.position.set(0, 10.48, 0.94);
    bulb.rotation.x = 0.52;
    tower.add(bulb);

    const halo = new THREE.Mesh(haloGeo, floodHaloMat);
    halo.position.set(0, 10.3, 1.0);
    tower.add(halo);

    if (quality !== 'low') {
      const beam = new THREE.Mesh(beamGeo, floodBeamMat);
      beam.position.set(0, 4.9, 4.0);
      beam.rotation.x = -0.42;
      tower.add(beam);
    }

    envGroup.add(tower);
  }

  if (quality !== 'low') {
    const hairpinF = spline.getFrameAtS(1207);
    const hpLight = new THREE.PointLight('#ffbd62', 72, 100, 1.5);
    hpLight.position.copy(hairpinF.position).addScaledVector(WORLD_UP, 11.5);
    envGroup.add(hpLight);
  }

  return envGroup;
}

// ============================================================================
// TRACK 3: ДОК-9 (DENSE ILLUMINATED INDUSTRIAL NIGHT PORT & WET ASPHALT)
// ============================================================================

/**
 * Helper: builds a detailed Steel-Truss Ship-to-Shore Harbor Gantry Crane with A-frame legs,
 * X cross-bracing trusses, lattice horizontal girder boom, glowing glass operator trolley cab,
 * suspended spreader holding a shipping container mid-air, boom floodlight halos & red beacons!
 */
function buildDetailedGantryCrane(
  primaryMat: THREE.Material,
  darkSteelMat: THREE.Material,
  cabGlassMat: THREE.Material,
  hazardMat: THREE.Material,
  containerMat: THREE.Material,
  beaconMat: THREE.Material,
  haloMat: THREE.Material,
  ownedGeos: THREE.BufferGeometry[],
  sharedGeos: {
    leg: THREE.BufferGeometry;
    xBrace: THREE.BufferGeometry;
    portalBeam: THREE.BufferGeometry;
    boomChord: THREE.BufferGeometry;
    boomDiag: THREE.BufferGeometry;
    boomVert: THREE.BufferGeometry;
    stayRod: THREE.BufferGeometry;
    cab: THREE.BufferGeometry;
    spreader: THREE.BufferGeometry;
    hangingBox: THREE.BufferGeometry;
    cable: THREE.BufferGeometry;
    lamp: THREE.BufferGeometry;
    halo: THREE.BufferGeometry;
    beacon: THREE.BufferGeometry;
    bogie: THREE.BufferGeometry;
  }
): THREE.Group {
  const crane = new THREE.Group();

  // 4 Steel rail bogies + tapered A-frame vertical structural legs
  for (const lx of [-6.8, 6.8]) {
    const bogie = new THREE.Mesh(sharedGeos.bogie, darkSteelMat);
    bogie.position.set(lx, 1.1, 0);
    crane.add(bogie);

    for (const lz of [-7.5, 7.5]) {
      const leg = new THREE.Mesh(sharedGeos.leg, primaryMat);
      leg.position.set(lx * 0.92, 22.0, lz);
      leg.rotation.z = lx > 0 ? 0.045 : -0.045;
      crane.add(leg);
    }

    // Diagonal X cross-bracing along Z sides of each portal leg pair!
    for (const levelY of [11.5, 24.5]) {
      const braceA = new THREE.Mesh(sharedGeos.xBrace, primaryMat);
      braceA.position.set(lx * 0.92, levelY, 0);
      braceA.rotation.x = 0.72;
      crane.add(braceA);

      const braceB = new THREE.Mesh(sharedGeos.xBrace, primaryMat);
      braceB.position.set(lx * 0.92, levelY, 0);
      braceB.rotation.x = -0.72;
      crane.add(braceB);
    }
  }

  // Portal horizontal cross-beams & X cross-bracing across X faces!
  for (const py of [15.5, 31.0, 43.2]) {
    for (const pz of [-7.5, 7.5]) {
      const bar = new THREE.Mesh(sharedGeos.portalBeam, primaryMat);
      bar.position.set(0, py, pz);
      crane.add(bar);
    }
  }
  for (const pz of [-7.5, 7.5]) {
    const xb1 = new THREE.Mesh(sharedGeos.xBrace, primaryMat);
    xb1.position.set(0, 23.2, pz);
    xb1.rotation.z = 0.68;
    crane.add(xb1);

    const xb2 = new THREE.Mesh(sharedGeos.xBrace, primaryMat);
    xb2.position.set(0, 23.2, pz);
    xb2.rotation.z = -0.68;
    crane.add(xb2);
  }

  // Open-Lattice Truss Horizontal Girder Boom projecting 48m over water (-X) & back-reach (+X)
  for (const bz of [-2.2, 2.2]) {
    const lowerChord = new THREE.Mesh(sharedGeos.boomChord, primaryMat);
    lowerChord.position.set(-15, 31.2, bz);
    crane.add(lowerChord);

    const upperChord = new THREE.Mesh(sharedGeos.boomChord, primaryMat);
    upperChord.position.set(-15, 34.4, bz);
    crane.add(upperChord);
  }
  // Vertical & diagonal lattice truss struts along the entire boom length
  for (let bx = -44; bx <= 14; bx += 5.8) {
    for (const bz of [-2.2, 2.2]) {
      const vStrut = new THREE.Mesh(sharedGeos.boomVert, primaryMat);
      vStrut.position.set(bx, 32.8, bz);
      crane.add(vStrut);

      if (bx < 10) {
        const dStrut = new THREE.Mesh(sharedGeos.boomDiag, primaryMat);
        dStrut.position.set(bx + 2.9, 32.8, bz);
        dStrut.rotation.z = bx % 2 === 0 ? 0.92 : -0.92;
        crane.add(dStrut);
      }
    }
  }

  // Steel Tension Stay Rods from apex tower down to boom tip & back-reach!
  for (const sz of [-2.4, 2.4]) {
    const stayFront = new THREE.Mesh(sharedGeos.stayRod, darkSteelMat);
    stayFront.position.set(-21.5, 38.8, sz);
    stayFront.rotation.z = 1.28;
    crane.add(stayFront);

    const stayBack = new THREE.Mesh(sharedGeos.stayRod, darkSteelMat);
    stayBack.position.set(7.5, 38.8, sz);
    stayBack.rotation.z = -1.02;
    crane.add(stayBack);
  }

  // Illuminated Glass Operator Trolley Cab suspended under boom
  const cab = new THREE.Mesh(sharedGeos.cab, cabGlassMat);
  cab.position.set(-14.5, 28.4, 0);
  crane.add(cab);

  // Hoist cables + Yellow-Black Spreader Beam + Suspended Shipping Container mid-air!
  for (const [cxOff, czOff] of [
    [-1.4, -1.0],
    [1.4, -1.0],
    [-1.4, 1.0],
    [1.4, 1.0],
  ]) {
    const cable = new THREE.Mesh(sharedGeos.cable, darkSteelMat);
    cable.position.set(-24 + cxOff, 24.5, czOff);
    crane.add(cable);
  }
  const spreader = new THREE.Mesh(sharedGeos.spreader, hazardMat);
  spreader.position.set(-24, 18.2, 0);
  crane.add(spreader);

  const hangingBox = new THREE.Mesh(sharedGeos.hangingBox, containerMat);
  hangingBox.position.set(-24, 16.4, 0);
  crane.add(hangingBox);

  // Boom Work Floodlights with Soft Radial Halo Sprites
  for (const bx of [-38, -22, -4, 10]) {
    const workLamp = new THREE.Mesh(sharedGeos.lamp, cabGlassMat);
    workLamp.position.set(bx, 30.2, 0);
    crane.add(workLamp);

    const halo = new THREE.Mesh(sharedGeos.halo, haloMat);
    halo.position.set(bx, 29.8, 0);
    crane.add(halo);
  }

  // Blinking Red Aviation Warning Beacons atop twin apex peaks
  for (const bz of [-7.5, 7.5]) {
    const beacon = new THREE.Mesh(sharedGeos.beacon, beaconMat);
    beacon.position.set(0, 44.6, bz);
    crane.add(beacon);
  }

  void ownedGeos;
  return crane;
}

/**
 * Helper: builds a monumental Moored Cargo Container Freighter Ship with tapered bow,
 * multi-tier illuminated Bridge Superstructure, funnel, radar mast, and stacked deck containers!
 */
function buildCargoFreighterShip(
  x: number,
  z: number,
  yaw: number,
  containerMat: THREE.Material,
  beaconMat: THREE.Material,
  haloMat: THREE.Material,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[]
): THREE.Group {
  const ship = new THREE.Group();
  ship.position.set(x, -2.5, z);
  ship.rotation.y = yaw;

  const hullMat = new THREE.MeshStandardMaterial({ color: '#18212e', roughness: 0.72, metalness: 0.36 });
  const bootTopMat = new THREE.MeshStandardMaterial({ color: '#8c2820', roughness: 0.68, metalness: 0.25 });
  const superMat = new THREE.MeshStandardMaterial({ color: '#cad3e0', roughness: 0.62, metalness: 0.22 });
  const winMat = new THREE.MeshStandardMaterial({
    color: '#fff1cc',
    emissive: new THREE.Color('#ffbd56'),
    emissiveIntensity: 3.0,
    roughness: 0.2,
  });
  const funnelMat = new THREE.MeshStandardMaterial({ color: '#b53424', roughness: 0.55, metalness: 0.35 });
  ownedMats.push(hullMat, bootTopMat, superMat, winMat, funnelMat);

  // Main hull body + sculpted tapered bow prow + crimson waterline boot-top
  const hullGeo = new THREE.BoxGeometry(30, 12.5, 160);
  const bowGeo = new THREE.CylinderGeometry(2.5, 15.0, 34, 4);
  bowGeo.rotateY(Math.PI * 0.25);
  bowGeo.rotateX(Math.PI * 0.5);
  bowGeo.scale(1.42, 0.58, 1.0);
  const bootGeo = new THREE.BoxGeometry(30.5, 2.4, 162);
  const trimGeo = new THREE.BoxGeometry(30.4, 0.65, 161);
  ownedGeos.push(hullGeo, bowGeo, bootGeo, trimGeo);

  const hull = new THREE.Mesh(hullGeo, hullMat);
  hull.position.y = 5.6;
  ship.add(hull);

  const bow = new THREE.Mesh(bowGeo, hullMat);
  bow.position.set(0, 6.2, 95);
  ship.add(bow);

  const boot = new THREE.Mesh(bootGeo, bootTopMat);
  boot.position.y = 1.0;
  ship.add(boot);

  const trim = new THREE.Mesh(trimGeo, superMat);
  trim.position.y = 11.7;
  ship.add(trim);

  // Multi-tier White/Grey Bridge Superstructure with 3 glowing window decks!
  const deck1Geo = new THREE.BoxGeometry(26, 9.5, 24);
  const deck2Geo = new THREE.BoxGeometry(24, 7.5, 18);
  const bridgeWingGeo = new THREE.BoxGeometry(32, 3.6, 8.5);
  const winBand1Geo = new THREE.BoxGeometry(26.4, 1.6, 20);
  const winBand2Geo = new THREE.BoxGeometry(24.4, 1.5, 15);
  const bridgeWinGeo = new THREE.BoxGeometry(32.4, 1.9, 6.5);
  const funnelGeo = new THREE.BoxGeometry(5.5, 10.5, 7.5);
  const mastGeo = new THREE.CylinderGeometry(0.25, 0.45, 13.0, 6);
  const beaconGeo = new THREE.SphereGeometry(0.55, 8, 6);
  const deckHaloGeo = createCrossedHaloGeometry(8.5);
  ownedGeos.push(
    deck1Geo,
    deck2Geo,
    bridgeWingGeo,
    winBand1Geo,
    winBand2Geo,
    bridgeWinGeo,
    funnelGeo,
    mastGeo,
    beaconGeo,
    deckHaloGeo
  );

  const deck1 = new THREE.Mesh(deck1Geo, superMat);
  deck1.position.set(0, 16.5, -54);
  ship.add(deck1);

  const win1 = new THREE.Mesh(winBand1Geo, winMat);
  win1.position.set(0, 18.0, -54);
  ship.add(win1);

  const deck2 = new THREE.Mesh(deck2Geo, superMat);
  deck2.position.set(0, 24.5, -55);
  ship.add(deck2);

  const win2 = new THREE.Mesh(winBand2Geo, winMat);
  win2.position.set(0, 25.5, -55);
  ship.add(win2);

  const bridgeWing = new THREE.Mesh(bridgeWingGeo, superMat);
  bridgeWing.position.set(0, 29.8, -53);
  ship.add(bridgeWing);

  const bridgeWin = new THREE.Mesh(bridgeWinGeo, winMat);
  bridgeWin.position.set(0, 30.1, -52.5);
  ship.add(bridgeWin);

  const funnel = new THREE.Mesh(funnelGeo, funnelMat);
  funnel.position.set(0, 25.5, -66);
  ship.add(funnel);

  const mast = new THREE.Mesh(mastGeo, superMat);
  mast.position.set(0, 37.5, -53);
  ship.add(mast);

  const beacon = new THREE.Mesh(beaconGeo, beaconMat);
  beacon.position.set(0, 44.3, -53);
  ship.add(beacon);

  // Soft deck floodlight halos illuminating stacked cargo deck
  for (const lz of [-38, 12, 58]) {
    const h = new THREE.Mesh(deckHaloGeo, haloMat);
    h.position.set(0, 22.5, lz);
    ship.add(h);
  }

  // Stacked colorful corrugated deck containers (InstancedMesh on ship deck!)
  const deckBoxGeo = new THREE.BoxGeometry(2.6, 2.65, 12.2);
  ownedGeos.push(deckBoxGeo);
  const palette = [
    new THREE.Color('#275f8f'),
    new THREE.Color('#ad372b'),
    new THREE.Color('#cc6e26'),
    new THREE.Color('#1f7368'),
    new THREE.Color('#bc922c'),
    new THREE.Color('#4a586b'),
  ];
  const boxMats: THREE.Matrix4[] = [];
  const boxCols: THREE.Color[] = [];
  const dummy = new THREE.Object3D();
  const rng = createRng(Math.abs(Math.round(x * 13 + z * 7)) + 99);

  const bayZPositions = [-28, -14, 0, 14, 28, 42, 56, 70];
  for (const bz of bayZPositions) {
    for (let col = -3; col <= 3; col++) {
      const tiers = 2 + Math.floor(rng() * 3); // 2 to 4 high!
      for (let t = 0; t < tiers; t++) {
        dummy.position.set(col * 3.1, 11.9 + 1.325 + t * 2.68, bz);
        dummy.rotation.set(0, 0, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        boxMats.push(dummy.matrix.clone());
        boxCols.push(palette[Math.floor(rng() * palette.length)]);
      }
    }
  }
  const instDeckBoxes = buildInstanced(deckBoxGeo, containerMat, boxMats, boxCols);
  if (instDeckBoxes) ship.add(instDeckBoxes);

  return ship;
}

function buildPortEnvironment(
  definition: TrackDefinition,
  spline: TrackSpline,
  envMaps: EnvironmentTextureMaps | undefined,
  quality: QualityLevel,
  castShadow: boolean,
  ownedGeos: THREE.BufferGeometry[],
  ownedMats: THREE.Material[],
  ownedTexs: THREE.Texture[]
): {
  group: THREE.Group;
  waterUniforms: { uTime: { value: number }; uCameraPos: { value: THREE.Vector3 } };
  beaconMaterial: THREE.MeshStandardMaterial;
} {
  const envGroup = new THREE.Group();
  const qScale = qualityScale(quality);
  const rng = createRng(331891);
  const b = spline.bounds;

  // 1) Animated Shimmering Dark Ocean Harbor Water (y = -2.65m)
  const waterGeo = new THREE.PlaneGeometry(2400, 2400, 1, 1);
  waterGeo.rotateX(-Math.PI * 0.5);
  const waterUniforms = {
    uTime: { value: 0 },
    uCameraPos: { value: new THREE.Vector3() },
  };
  const waterMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: waterUniforms.uTime,
      uCameraPos: waterUniforms.uCameraPos,
      uMoonDir: { value: new THREE.Vector3(...definition.atmosphere.sunDirection).normalize() },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uCameraPos;
      uniform vec3 uMoonDir;
      varying vec3 vWorldPos;

      void main() {
        vec2 p = vWorldPos.xz;
        float w1 = sin(p.x * 0.16 + p.y * 0.11 + uTime * 1.45);
        float w2 = cos(p.x * 0.28 - p.y * 0.21 + uTime * 1.95);
        float w3 = sin(p.x * 0.56 + p.y * 0.44 - uTime * 2.55) * 0.45;
        vec3 n = normalize(vec3((w1 + w2) * 0.08, 1.0, (w2 - w3) * 0.08));

        vec3 toCam = uCameraPos - vWorldPos;
        float dist = length(toCam);
        vec3 vDir = toCam / max(dist, 0.001);
        float fresnel = pow(1.0 - max(dot(n, vDir), 0.0), 3.4);

        vec3 deepWater = vec3(0.014, 0.034, 0.066);
        vec3 skyRefl = vec3(0.068, 0.14, 0.24);
        vec3 col = mix(deepWater, skyRefl, fresnel * 0.85);

        // Moonlight ripple specular glints
        vec3 refl = reflect(-uMoonDir, n);
        float moonSpec = pow(max(dot(refl, vDir), 0.0), 52.0);
        col += vec3(0.58, 0.78, 1.0) * moonSpec * 0.72;

        // Vertical shimmering warm-amber & harbor-blue reflections of cranes, freighter & seawall!
        float quayProx = exp(-max(0.0, (-32.5 - p.x)) * 0.0075);
        float lampStripe = 0.5 + 0.5 * sin(p.y * 0.095 + (w1 + w2) * 1.9);
        vec3 dockCol = mix(vec3(1.0, 0.58, 0.18), vec3(0.16, 0.62, 0.96), smoothstep(0.3, 0.7, sin(p.y * 0.048)));
        col += dockCol * quayProx * pow(lampStripe, 2.8) * (0.25 + 0.75 * fresnel) * 0.75;

        // Warm freighter bridge & deck floodlight reflection shimmer near x = -62, z = 40..160
        float shipProx = exp(-length((p - vec2(-62.0, 90.0)) * vec2(0.018, 0.008)));
        col += vec3(1.0, 0.66, 0.28) * shipProx * (0.4 + 0.6 * abs(w2)) * 0.42;

        // Blend seamlessly into night harbor fog (#0f1e34 linear ≈ 0.005,0.013,0.034 -> sRGB approx)
        float fogF = 1.0 - exp(-pow(dist * 0.00074, 2.0));
        col = mix(col, vec3(0.058, 0.115, 0.202), clamp(fogF, 0.0, 1.0));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  ownedGeos.push(waterGeo);
  ownedMats.push(waterMat);

  const waterMesh = new THREE.Mesh(waterGeo, waterMat);
  waterMesh.position.set(60, -2.65, 65);
  envGroup.add(waterMesh);

  // 2) Textured Concrete Quay Apron, Seawall Coping, Fender Pilings & Mooring Bollards
  const dockDeckGeo = new THREE.BoxGeometry(620, 3.2, 860);
  const dockUvs = dockDeckGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < dockUvs.count; i++) {
    dockUvs.setXY(i, dockUvs.getX(i) * 34, dockUvs.getY(i) * 46);
  }
  dockUvs.needsUpdate = true;
  const dockDeckMat = new THREE.MeshStandardMaterial({
    map: envMaps?.portGroundMap ?? null,
    color: '#9aa8bd',
    roughness: 0.56,
    metalness: 0.14,
  });
  ownedGeos.push(dockDeckGeo);
  ownedMats.push(dockDeckMat);

  // West seawall stands cleanly at x = -32.5 so both waterfront road (-10.25) AND crane rails (-17..-30) stand solidly on concrete!
  const dockDeck = new THREE.Mesh(dockDeckGeo, dockDeckMat);
  dockDeck.position.set(277.5, -2.15, 70); // x spans [-32.5 .. 587.5], top at y = -0.55m
  dockDeck.receiveShadow = true;
  envGroup.add(dockDeck);

  // Heavy yellow/charcoal quay seawall coping curb + instanced mooring bollards along x = -32.0
  const copingGeo = new THREE.BoxGeometry(1.1, 0.85, 860);
  const copingMat = new THREE.MeshStandardMaterial({ color: '#d49a24', roughness: 0.62, metalness: 0.16 });
  const bollardGeo = new THREE.CylinderGeometry(0.32, 0.42, 0.85, 8);
  const bollardMat = new THREE.MeshStandardMaterial({ color: '#e5a922', roughness: 0.5, metalness: 0.45 });
  ownedGeos.push(copingGeo, bollardGeo);
  ownedMats.push(copingMat, bollardMat);

  const coping = new THREE.Mesh(copingGeo, copingMat);
  coping.position.set(-32.0, -0.20, 70);
  envGroup.add(coping);

  const bollardMats: THREE.Matrix4[] = [];
  const dummy = new THREE.Object3D();
  for (let bz = -240; bz <= 410; bz += 26) {
    dummy.position.set(-31.6, 0.55, bz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    bollardMats.push(dummy.matrix.clone());
  }
  const instBollards = buildInstanced(bollardGeo, bollardMat, bollardMats);
  if (instBollards) envGroup.add(instBollards);

  // Shared Port Materials (Corrugated Container PBR + Beacon + Soft Halos)
  const containerMat = new THREE.MeshStandardMaterial({
    map: envMaps?.containerMap ?? null,
    bumpMap: envMaps?.containerBumpMap ?? null,
    bumpScale: 0.35,
    roughness: 0.52,
    metalness: 0.42,
  });
  const beaconMaterial = new THREE.MeshStandardMaterial({
    color: '#ff281e',
    emissive: new THREE.Color('#ff1810'),
    emissiveIntensity: 4.5,
    roughness: 0.2,
  });
  const craneHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#9ee4ff',
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const warmHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#ffbc5e',
    transparent: true,
    opacity: 0.62,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  ownedMats.push(containerMat, beaconMaterial, craneHaloMat, warmHaloMat);

  // 3) Monumental Moored Cargo Freighter Ships along Harbor Channel (-X)
  envGroup.add(
    buildCargoFreighterShip(
      -64,
      95,
      0,
      containerMat,
      beaconMaterial,
      warmHaloMat,
      ownedGeos,
      ownedMats
    )
  );
  envGroup.add(
    buildCargoFreighterShip(
      -132,
      305,
      0.16,
      containerMat,
      beaconMaterial,
      warmHaloMat,
      ownedGeos,
      ownedMats
    )
  );

  // 4) Detailed Steel-Truss Ship-to-Shore Harbor Gantry Cranes (6 Waterfront Cranes!)
  const craneRedMat = new THREE.MeshStandardMaterial({ color: '#bd3328', roughness: 0.48, metalness: 0.58 });
  const craneBlueMat = new THREE.MeshStandardMaterial({ color: '#245d94', roughness: 0.46, metalness: 0.60 });
  const craneDarkMat = new THREE.MeshStandardMaterial({ color: '#1b222e', roughness: 0.55, metalness: 0.72 });
  const craneCabMat = new THREE.MeshStandardMaterial({
    color: '#dff6ff',
    emissive: new THREE.Color('#86ddff'),
    emissiveIntensity: 3.4,
    roughness: 0.18,
  });
  const hazardMat = new THREE.MeshStandardMaterial({ color: '#f0ab24', roughness: 0.48, metalness: 0.3 });
  const hangingContainerMat = new THREE.MeshStandardMaterial({
    map: envMaps?.containerMap ?? null,
    color: '#cc6e26',
    roughness: 0.52,
    metalness: 0.4,
  });
  ownedMats.push(craneRedMat, craneBlueMat, craneDarkMat, craneCabMat, hazardMat, hangingContainerMat);

  const craneSharedGeos = {
    leg: new THREE.BoxGeometry(1.45, 44, 1.45),
    xBrace: new THREE.BoxGeometry(0.52, 19.5, 0.52),
    portalBeam: new THREE.BoxGeometry(15.2, 1.85, 1.85),
    boomChord: new THREE.BoxGeometry(66, 1.05, 1.05),
    boomDiag: new THREE.BoxGeometry(0.45, 6.4, 0.45),
    boomVert: new THREE.BoxGeometry(0.48, 3.2, 0.48),
    stayRod: new THREE.BoxGeometry(0.42, 33, 0.42),
    cab: new THREE.BoxGeometry(4.6, 3.2, 3.4),
    spreader: new THREE.BoxGeometry(2.9, 0.85, 12.6),
    hangingBox: new THREE.BoxGeometry(2.6, 2.65, 12.2),
    cable: new THREE.CylinderGeometry(0.08, 0.08, 12.2, 5),
    lamp: new THREE.BoxGeometry(2.6, 0.45, 0.9),
    halo: createCrossedHaloGeometry(7.2),
    beacon: new THREE.SphereGeometry(0.62, 10, 8),
    bogie: new THREE.BoxGeometry(2.6, 2.2, 18.0),
  };
  ownedGeos.push(...Object.values(craneSharedGeos));

  const craneZPositions = [-175, -75, 25, 125, 225, 325];
  craneZPositions.forEach((czPos, idx) => {
    const crane = buildDetailedGantryCrane(
      idx % 2 === 0 ? craneRedMat : craneBlueMat,
      craneDarkMat,
      craneCabMat,
      hazardMat,
      hangingContainerMat,
      beaconMaterial,
      craneHaloMat,
      ownedGeos,
      craneSharedGeos
    );
    // Portal legs stand solidly on concrete wharf at x = -17.2 .. -30.8 (well outside -10.25 barrier!)
    crane.position.set(-24, -0.55, czPos);
    envGroup.add(crane);
  });

  // 5) Dense Illuminated Multi-Story Port Warehouses, Logistics Terminals, Control Tower & Fuel Silos
  const roofMetalMat = new THREE.MeshStandardMaterial({
    color: '#18202c',
    roughness: 0.68,
    metalness: 0.45,
  });
  const hvacMat = new THREE.MeshStandardMaterial({
    color: '#2c3647',
    roughness: 0.6,
    metalness: 0.55,
  });
  ownedMats.push(roofMetalMat, hvacMat);

  interface WarehouseSpec {
    x: number;
    z: number;
    w: number;
    h: number;
    d: number;
    rot: number;
    roofSign?: string;
    signColor?: string;
  }

  // Strategically ring the circuit & inland port island so ZERO black void exists in any view!
  const warehouseSpecs: WarehouseSpec[] = [
    // Hero North Terminal wall directly ahead of launch straight & T1 90° braking zone!
    { x: 34, z: 446, w: 108, h: 24, d: 38, rot: 0, roofSign: 'ДОК-9 • ТЕРМИНАЛ A', signColor: '#ffaa32' },
    { x: 162, z: 452, w: 92, h: 20, d: 36, rot: 0, roofSign: 'СЕКТОР B', signColor: '#5ad8ff' },
    // Inland left flank right along the Waterfront Launch Straight (+X)!
    { x: 56, z: 32, w: 46, h: 19, d: 92, rot: 0, roofSign: 'ДОК-9', signColor: '#ffaa32' },
    { x: 64, z: 162, w: 50, h: 22, d: 88, rot: 0, roofSign: 'ЛОГИСТИКА', signColor: '#5ad8ff' },
    { x: 58, z: -102, w: 44, h: 17, d: 78, rot: 0 },
    // Central Port Island Terminals (inside track loop)
    { x: 170, z: 118, w: 72, h: 21, d: 52, rot: 0.04, roofSign: 'СЕКТОР C', signColor: '#ffaa32' },
    { x: 168, z: -16, w: 68, h: 18, d: 48, rot: -0.04 },
    { x: 145, z: -158, w: 64, h: 16, d: 42, rot: 0.08 },
    // East Freight Back-Straight Warehouse Wall (x ≈ 435..460)
    { x: 438, z: 195, w: 44, h: 22, d: 104, rot: 0, roofSign: 'ТЕРМИНАЛ B', signColor: '#5ad8ff' },
    { x: 436, z: 45, w: 46, h: 20, d: 108, rot: 0, roofSign: 'ДОК-9', signColor: '#ffaa32' },
    { x: 428, z: -110, w: 48, h: 18, d: 92, rot: 0.12 },
    // South Quay Logistics Halls closing the southern horizon
    { x: 255, z: -318, w: 96, h: 19, d: 40, rot: -0.08, roofSign: 'ЮЖНЫЙ ДОК', signColor: '#ffaa32' },
    { x: 96, z: -328, w: 92, h: 18, d: 38, rot: 0.12 },
  ];

  const roofHvacGeo = new THREE.BoxGeometry(5.5, 2.4, 4.2);
  ownedGeos.push(roofHvacGeo);

  // Single shared GPU material for all illuminated port warehouse facades (UVs scaled per-geometry!)
  const warehouseWallMat = new THREE.MeshStandardMaterial({
    map: envMaps?.warehouseFacadeMap ?? null,
    emissiveMap: envMaps?.warehouseEmissiveMap ?? null,
    emissive: new THREE.Color('#ffffff'),
    emissiveIntensity: 1.55,
    roughness: 0.65,
    metalness: 0.35,
  });
  ownedMats.push(warehouseWallMat);

  for (const ws of warehouseSpecs) {
    // Check corners + center so large rectangular warehouses strictly respect road clearance!
    const halfW = ws.w * 0.5;
    const halfD = ws.d * 0.5;
    const clearCenter = isClearOfTrack(ws.x, ws.z, Math.min(halfW, halfD), spline, 4.5);
    const cosR = Math.cos(ws.rot);
    const sinR = Math.sin(ws.rot);
    let cornersClear = clearCenter;
    if (cornersClear) {
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const cxp = ws.x + sx * halfW * cosR - sz * halfD * sinR;
          const czp = ws.z + sx * halfW * sinR + sz * halfD * cosR;
          if (!isClearOfTrack(cxp, czp, 2.5, spline, 4.5)) {
            cornersClear = false;
            break;
          }
        }
        if (!cornersClear) break;
      }
    }
    if (!cornersClear) continue;

    const whGroup = new THREE.Group();
    whGroup.position.set(ws.x, -0.55, ws.z);
    whGroup.rotation.y = ws.rot;

    // Scale BoxGeometry UVs per face so windows & bay doors keep authentic proportions with 1 shared material!
    const repeatX = Math.max(1, Math.round(ws.w / 28));
    const repeatZ = Math.max(1, Math.round(ws.d / 28));
    const bodyGeo = new THREE.BoxGeometry(ws.w, ws.h, ws.d);
    const bUv = bodyGeo.attributes.uv as THREE.BufferAttribute;
    // BoxGeometry vertex groups: 0..7 = +X/-X faces (width ws.d), 16..23 = +Z/-Z faces (width ws.w)
    for (let i = 0; i < 8; i++) {
      bUv.setX(i, bUv.getX(i) * repeatZ);
    }
    for (let i = 16; i < 24; i++) {
      bUv.setX(i, bUv.getX(i) * repeatX);
    }
    bUv.needsUpdate = true;
    ownedGeos.push(bodyGeo);

    const body = new THREE.Mesh(bodyGeo, [
      warehouseWallMat,
      warehouseWallMat,
      roofMetalMat,
      roofMetalMat,
      warehouseWallMat,
      warehouseWallMat,
    ]);
    body.position.y = ws.h * 0.5;
    whGroup.add(body);

    // Rooftop mechanical penthouses / HVAC units
    for (let k = -1; k <= 1; k++) {
      const hvac = new THREE.Mesh(roofHvacGeo, hvacMat);
      hvac.position.set(k * ws.w * 0.24, ws.h + 1.2, (k % 2) * 4);
      whGroup.add(hvac);
    }

    // Illuminated glowing rooftop port terminal LED sign facing the track!
    if (ws.roofSign) {
      const signCol = ws.signColor ?? '#ffaa32';
      const signTex = createTextBoardTexture(512, 96, (ctx, w, h) => {
        ctx.fillStyle = '#0c1320';
        ctx.fillRect(0, 0, w, h);
        ctx.strokeStyle = signCol;
        ctx.lineWidth = 6;
        ctx.strokeRect(3, 3, w - 6, h - 6);
        ctx.fillStyle = signCol;
        ctx.font = '900 44px system-ui, -apple-system, Segoe UI, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(ws.roofSign!, w * 0.5, h * 0.52);
      });
      ownedTexs.push(signTex);
      const signMat = new THREE.MeshStandardMaterial({
        map: signTex,
        emissiveMap: signTex,
        emissive: new THREE.Color('#ffffff'),
        emissiveIntensity: 1.9,
        roughness: 0.3,
        side: THREE.DoubleSide,
      });
      ownedMats.push(signMat);

      const alongZ = ws.d > ws.w * 1.15;
      const signW = Math.min((alongZ ? ws.d : ws.w) * 0.58, 28);
      const signGeo = new THREE.PlaneGeometry(signW, 4.4);
      ownedGeos.push(signGeo);

      if (alongZ) {
        const signWest = new THREE.Mesh(signGeo, signMat);
        signWest.position.set(-ws.w * 0.46, ws.h + 2.9, 0);
        signWest.rotation.y = -Math.PI * 0.5;
        whGroup.add(signWest);

        const signEast = new THREE.Mesh(signGeo, signMat);
        signEast.position.set(ws.w * 0.46, ws.h + 2.9, 0);
        signEast.rotation.y = Math.PI * 0.5;
        whGroup.add(signEast);
      } else {
        const signSouth = new THREE.Mesh(signGeo, signMat);
        signSouth.position.set(0, ws.h + 2.9, -ws.d * 0.46);
        signSouth.rotation.y = Math.PI;
        whGroup.add(signSouth);

        const signNorth = new THREE.Mesh(signGeo, signMat);
        signNorth.position.set(0, ws.h + 2.9, ws.d * 0.46);
        whGroup.add(signNorth);
      }
    }

    envGroup.add(whGroup);
  }

  // 6) Illuminated Harbor Control Tower (visible along Waterfront straight & T1!)
  if (isClearOfTrack(86, 265, 11, spline, 6.0)) {
    const tower = new THREE.Group();
    tower.position.set(86, -0.55, 265);

    const shaftGeo = new THREE.CylinderGeometry(4.4, 6.2, 34, 8);
    const cabBaseGeo = new THREE.CylinderGeometry(8.8, 5.2, 3.6, 8);
    const cabGlassGeo = new THREE.CylinderGeometry(9.4, 8.6, 4.6, 8);
    const cabRoofGeo = new THREE.CylinderGeometry(9.8, 9.8, 1.4, 8);
    const radarMastGeo = new THREE.CylinderGeometry(0.35, 0.55, 10, 6);
    const radarBarGeo = new THREE.BoxGeometry(7.2, 0.75, 0.55);
    const towerBeaconGeo = new THREE.SphereGeometry(0.65, 8, 6);
    ownedGeos.push(shaftGeo, cabBaseGeo, cabGlassGeo, cabRoofGeo, radarMastGeo, radarBarGeo, towerBeaconGeo);

    const towerConcreteMat = new THREE.MeshStandardMaterial({
      color: '#283242',
      roughness: 0.72,
      metalness: 0.25,
    });
    const towerGlassMat = new THREE.MeshStandardMaterial({
      color: '#d4f6ff',
      emissive: new THREE.Color('#5ad8ff'),
      emissiveIntensity: 2.5,
      roughness: 0.12,
      metalness: 0.35,
    });
    ownedMats.push(towerConcreteMat, towerGlassMat);

    const shaft = new THREE.Mesh(shaftGeo, towerConcreteMat);
    shaft.position.y = 17;
    tower.add(shaft);

    const cabBase = new THREE.Mesh(cabBaseGeo, towerConcreteMat);
    cabBase.position.y = 35.8;
    tower.add(cabBase);

    const cabGlass = new THREE.Mesh(cabGlassGeo, towerGlassMat);
    cabGlass.position.y = 39.8;
    tower.add(cabGlass);

    const cabRoof = new THREE.Mesh(cabRoofGeo, craneDarkMat);
    cabRoof.position.y = 42.8;
    tower.add(cabRoof);

    const rMast = new THREE.Mesh(radarMastGeo, craneDarkMat);
    rMast.position.y = 48.2;
    tower.add(rMast);

    const rBar = new THREE.Mesh(radarBarGeo, hazardMat);
    rBar.position.y = 51.4;
    tower.add(rBar);

    const tBeacon = new THREE.Mesh(towerBeaconGeo, beaconMaterial);
    tBeacon.position.y = 53.5;
    tower.add(tBeacon);

    envGroup.add(tower);
  }

  // 7) Industrial Fuel & Grain Storage Silos (InstancedMesh clusters in inner/east port yard)
  const siloGeo = new THREE.CylinderGeometry(6.8, 6.8, 22, 16);
  const siloCapGeo = new THREE.SphereGeometry(6.8, 16, 8, 0, Math.PI * 2, 0, Math.PI * 0.45);
  const siloBandGeo = new THREE.CylinderGeometry(7.0, 7.0, 1.4, 16);
  const siloMat = new THREE.MeshStandardMaterial({ color: '#6b778a', roughness: 0.48, metalness: 0.62 });
  ownedGeos.push(siloGeo, siloCapGeo, siloBandGeo);
  ownedMats.push(siloMat);

  const siloCenters = [
    [258, 128], [276, 128], [294, 128],
    [258, 148], [276, 148], [294, 148],
    [262, 16], [280, 16], [262, 36], [280, 36],
  ];
  const siloMats: THREE.Matrix4[] = [];
  const siloCapMats: THREE.Matrix4[] = [];
  const siloBandMats: THREE.Matrix4[] = [];

  for (const [sx, sz] of siloCenters) {
    if (!isClearOfTrack(sx, sz, 7.4, spline, 5.0)) continue;
    dummy.position.set(sx, 10.45, sz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    siloMats.push(dummy.matrix.clone());

    dummy.position.set(sx, 21.4, sz);
    dummy.updateMatrix();
    siloCapMats.push(dummy.matrix.clone());

    dummy.position.set(sx, 18.2, sz);
    dummy.updateMatrix();
    siloBandMats.push(dummy.matrix.clone());
  }
  const instSilos = buildInstanced(siloGeo, siloMat, siloMats, undefined, castShadow, true);
  const instSiloCaps = buildInstanced(siloCapGeo, siloMat, siloCapMats);
  const instSiloBands = buildInstanced(siloBandGeo, hazardMat, siloBandMats);
  if (instSilos) envGroup.add(instSilos);
  if (instSiloCaps) envGroup.add(instSiloCaps);
  if (instSiloBands) envGroup.add(instSiloBands);

  // 8) Towering 2–4 High Corrugated Shipping Container Canyons (flanking chicane + straights + yard!)
  const containerGeo = new THREE.BoxGeometry(12.2, 2.65, 2.55);
  ownedGeos.push(containerGeo);

  const containerPalette = [
    new THREE.Color('#286294'), // maritime blue
    new THREE.Color('#b0382c'), // rust crimson
    new THREE.Color('#cf6f26'), // freight orange
    new THREE.Color('#1f766b'), // shipping teal
    new THREE.Color('#4d5b6e'), // industrial slate
    new THREE.Color('#c2952c'), // cargo ochre
    new THREE.Color('#803442'), // oxblood red
  ];

  const containerMats: THREE.Matrix4[] = [];
  const containerCols: THREE.Color[] = [];

  // A) Deliberate Towering Container Canyon Walls tightly flanking Container Terminal Chicane & Customs Yard!
  const canyonSectors = [
    { startS: 440, endS: 890, step: 14.0, sides: [-1, 1], minTiers: 2, maxTiers: 4 },
    { startS: 910, endS: 1460, step: 17.5, sides: [-1, 1], minTiers: 2, maxTiers: 4 },
    { startS: 20, endS: 320, step: 18.0, sides: [-1], minTiers: 2, maxTiers: 3 }, // left inland side of launch straight!
  ];

  for (const sec of canyonSectors) {
    for (let s = sec.startS; s <= sec.endS; s += sec.step) {
      const f = spline.getFrameAtS(s);
      const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
      const yaw = Math.atan2(f.tangent.x, f.tangent.z) + Math.PI * 0.5;

      for (const side of sec.sides) {
        const offset = bl + 7.2 + rng() * 3.8;
        const wx = f.position.x + f.right.x * side * offset;
        const wz = f.position.z + f.right.z * side * offset;
        if (!isClearOfTrack(wx, wz, 6.4, spline, 4.4)) continue;

        const tiers = sec.minTiers + Math.floor(rng() * (sec.maxTiers - sec.minTiers + 1));
        for (let t = 0; t < tiers; t++) {
          dummy.position.set(wx, -0.55 + 1.325 + t * 2.68, wz);
          dummy.rotation.set(0, yaw + (rng() - 0.5) * 0.03, 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          containerMats.push(dummy.matrix.clone());
          containerCols.push(containerPalette[Math.floor(rng() * containerPalette.length)]);
        }
      }
    }
  }

  // B) Structured Inland Container Terminal Yard Blocks (2–4 high!)
  const yardStacks = Math.round(95 * qScale);
  let stackAttempts = 0;
  let placedStacks = 0;
  while (placedStacks < yardStacks && stackAttempts < 1400) {
    stackAttempts++;
    const x = 22 + rng() * (b.maxX + 95);
    const z = b.minZ - 35 + rng() * (b.maxZ - b.minZ + 75);
    const rotY = rng() > 0.5 ? 0 : Math.PI * 0.5;
    if (!isClearOfTrack(x, z, 7.6, spline, 5.0)) continue;

    placedStacks++;
    const tiers = 2 + Math.floor(rng() * 3); // 2 to 4 high!
    for (let t = 0; t < tiers; t++) {
      dummy.position.set(x, -0.55 + 1.325 + t * 2.68, z);
      dummy.rotation.set(0, rotY + (rng() - 0.5) * 0.025, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      containerMats.push(dummy.matrix.clone());
      containerCols.push(containerPalette[Math.floor(rng() * containerPalette.length)]);
    }
  }

  const instContainers = buildInstanced(
    containerGeo,
    containerMat,
    containerMats,
    containerCols,
    castShadow,
    true
  );
  if (instContainers) envGroup.add(instContainers);

  // 9) Distant Illuminated Port City & Industrial Skyline Ring (zero dead black horizon!)
  const skylineGeo = new THREE.BoxGeometry(1.0, 1.0, 1.0);
  const skylineMat = new THREE.MeshStandardMaterial({
    map: envMaps?.warehouseFacadeMap ?? null,
    emissiveMap: envMaps?.warehouseEmissiveMap ?? null,
    emissive: new THREE.Color('#cfe4ff'),
    emissiveIntensity: 1.2,
    color: '#243044',
    roughness: 0.78,
    metalness: 0.25,
  });
  ownedGeos.push(skylineGeo);
  ownedMats.push(skylineMat);

  const skyMats: THREE.Matrix4[] = [];
  const skyCount = Math.round(68 * qScale);
  const portCx = (b.minX + b.maxX) * 0.5;
  const portCz = (b.minZ + b.maxZ) * 0.5;
  for (let i = 0; i < skyCount; i++) {
    const a = (i / skyCount) * Math.PI * 2 + (rng() - 0.5) * 0.08;
    const dist = 580 + rng() * 260;
    const sx = portCx + Math.cos(a) * dist;
    const sz = portCz + Math.sin(a) * dist;
    const sw = 24 + rng() * 38;
    const sh = 26 + rng() * 78;
    const sd = 22 + rng() * 30;
    dummy.position.set(sx, sh * 0.5 - 3.0, sz);
    dummy.rotation.set(0, a + Math.PI * 0.5, 0);
    dummy.scale.set(sw, sh, sd);
    dummy.updateMatrix();
    skyMats.push(dummy.matrix.clone());
  }
  const instSkyline = buildInstanced(skylineGeo, skylineMat, skyMats);
  if (instSkyline) envGroup.add(instSkyline);

  // 10) Illuminated Overhead Port Sector Gantry Arches (spaced midway between 42m streetlamps!)
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      210,
      'ДОК-9  •  ПРИЧАЛ',
      'СЕКТОР 1  •  ТОРМОЖЕНИЕ 90°',
      '#101929',
      '#ffaa32',
      0.95,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      630,
      'ТЕРМИНАЛ B',
      'КОНТЕЙНЕРНАЯ ШИКАНА',
      '#101929',
      '#58d6ff',
      0.95,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );
  envGroup.add(
    buildOverheadSectorGantry(
      definition,
      spline,
      1134,
      'ТАМОЖНЯ  •  СЕКТОР C',
      'ВЫХОД К ПРИЧАЛУ 9',
      '#101929',
      '#ffaa32',
      0.95,
      ownedGeos,
      ownedMats,
      ownedTexs
    )
  );

  // 11) Alternating Sodium-Amber & Harbor-Cyan Overhead Streetlamps with ULTRA-SOFT Feathered Glows (ZERO hard triangles!)
  const mastGeo = new THREE.CylinderGeometry(0.14, 0.24, 12.2, 8);
  const armGeo = new THREE.BoxGeometry(4.4, 0.24, 0.24);
  const fixtureGeo = new THREE.BoxGeometry(1.45, 0.28, 0.65);
  const lampHaloGeo = createCrossedHaloGeometry(5.2);
  const lampBeamGeo = createFeatheredLightBeamGeometry(11.5, 11.8);
  ownedGeos.push(mastGeo, armGeo, fixtureGeo, lampHaloGeo, lampBeamGeo);

  const mastMat = new THREE.MeshStandardMaterial({
    color: '#343f52',
    roughness: 0.45,
    metalness: 0.78,
  });
  const amberBulbMat = new THREE.MeshStandardMaterial({
    color: '#ffe5a8',
    emissive: new THREE.Color('#ff9d24'),
    emissiveIntensity: 4.5,
    roughness: 0.15,
  });
  const cyanBulbMat = new THREE.MeshStandardMaterial({
    color: '#d8f6ff',
    emissive: new THREE.Color('#42c4ff'),
    emissiveIntensity: 4.0,
    roughness: 0.15,
  });
  const amberHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#ffb448',
    transparent: true,
    opacity: 0.68,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const cyanHaloMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightHaloMap ?? null,
    color: '#52c8ff',
    transparent: true,
    opacity: 0.56,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const amberBeamMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightConeMap ?? null,
    color: '#ffab38',
    transparent: true,
    opacity: 0.11,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const cyanBeamMat = new THREE.MeshBasicMaterial({
    map: envMaps?.lightConeMap ?? null,
    color: '#46c0ff',
    transparent: true,
    opacity: 0.09,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  ownedMats.push(
    mastMat,
    amberBulbMat,
    cyanBulbMat,
    amberHaloMat,
    cyanHaloMat,
    amberBeamMat,
    cyanBeamMat
  );

  const mastMats: THREE.Matrix4[] = [];
  const armMats: THREE.Matrix4[] = [];
  const amberFixMats: THREE.Matrix4[] = [];
  const cyanFixMats: THREE.Matrix4[] = [];
  const amberHaloMats: THREE.Matrix4[] = [];
  const cyanHaloMats: THREE.Matrix4[] = [];
  const amberBeamMats: THREE.Matrix4[] = [];
  const cyanBeamMats: THREE.Matrix4[] = [];

  const lampCount = Math.floor(spline.totalLength / LAMP_SPACING_M);
  for (let i = 0; i < lampCount; i++) {
    const s = i * LAMP_SPACING_M + LAMP_SPACING_M * 0.5;
    if (s < 14 || s > spline.totalLength - 14) continue;
    const f = spline.getFrameAtS(s);
    const bl = f.width * 0.5 + definition.curbWidth + definition.shoulderWidth;
    const isCyan = i % 2 === 1;
    const side = i % 2 === 0 ? -1 : 1;

    const horizTan = new THREE.Vector3(f.tangent.x, 0, f.tangent.z).normalize();
    const horizLeft = new THREE.Vector3().crossVectors(WORLD_UP, horizTan).normalize();
    const frameMat = new THREE.Matrix4().makeBasis(horizLeft, WORLD_UP, horizTan);
    frameMat.setPosition(f.position);

    const poleX = -side * (bl + 1.35);
    const armDir = side;

    mastMats.push(frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(poleX, 6.1, 0)));
    armMats.push(
      frameMat.clone().multiply(new THREE.Matrix4().makeTranslation(poleX + armDir * 2.1, 12.1, 0))
    );

    const fixM = frameMat
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(poleX + armDir * 3.9, 11.9, 0));
    const haloM = frameMat
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(poleX + armDir * 3.9, 11.65, 0));
    const beamM = frameMat
      .clone()
      .multiply(new THREE.Matrix4().makeTranslation(poleX + armDir * 3.9, 6.0, 0));

    if (isCyan) {
      cyanFixMats.push(fixM);
      cyanHaloMats.push(haloM);
      if (quality !== 'low') cyanBeamMats.push(beamM);
    } else {
      amberFixMats.push(fixM);
      amberHaloMats.push(haloM);
      if (quality !== 'low') amberBeamMats.push(beamM);
    }
  }

  const instMasts = buildInstanced(mastGeo, mastMat, mastMats);
  const instArms = buildInstanced(armGeo, mastMat, armMats);
  const instAmberFix = buildInstanced(fixtureGeo, amberBulbMat, amberFixMats);
  const instCyanFix = buildInstanced(fixtureGeo, cyanBulbMat, cyanFixMats);
  const instAmberHalos = buildInstanced(lampHaloGeo, amberHaloMat, amberHaloMats);
  const instCyanHalos = buildInstanced(lampHaloGeo, cyanHaloMat, cyanHaloMats);
  const instAmberBeams = buildInstanced(lampBeamGeo, amberBeamMat, amberBeamMats);
  const instCyanBeams = buildInstanced(lampBeamGeo, cyanBeamMat, cyanBeamMats);
  if (instMasts) envGroup.add(instMasts);
  if (instArms) envGroup.add(instArms);
  if (instAmberFix) envGroup.add(instAmberFix);
  if (instCyanFix) envGroup.add(instCyanFix);
  if (instAmberHalos) envGroup.add(instAmberHalos);
  if (instCyanHalos) envGroup.add(instCyanHalos);
  if (instAmberBeams) envGroup.add(instAmberBeams);
  if (instCyanBeams) envGroup.add(instCyanBeams);

  // Strategic real PointLights illuminating Start/Finish, T1 90° Braking Zone, Chicane & Customs!
  if (quality !== 'low') {
    const startLamp = new THREE.PointLight('#ffae42', 85, 105, 1.5);
    startLamp.position.set(0, 12.5, -18);
    envGroup.add(startLamp);

    const t1Frame = spline.getFrameAtS(382);
    const t1Lamp = new THREE.PointLight('#4cc8ff', 80, 105, 1.5);
    t1Lamp.position.copy(t1Frame.position).add(new THREE.Vector3(0, 13, 0));
    envGroup.add(t1Lamp);

    const chicaneFrame = spline.getFrameAtS(665);
    const chicaneLamp = new THREE.PointLight('#ffaa38', 72, 95, 1.5);
    chicaneLamp.position.copy(chicaneFrame.position).add(new THREE.Vector3(0, 13, 0));
    envGroup.add(chicaneLamp);

    const customsFrame = spline.getFrameAtS(1255);
    const customsLamp = new THREE.PointLight('#52c4ff', 68, 95, 1.5);
    customsLamp.position.copy(customsFrame.position).add(new THREE.Vector3(0, 13, 0));
    envGroup.add(customsLamp);
  }

  return { group: envGroup, waterUniforms, beaconMaterial };
}

// ============================================================================
// MAIN TRACK BUILDER ENTRY POINT
// ============================================================================

export async function buildTrackScene(
  definition: TrackDefinition,
  spline: TrackSpline,
  textures: TrackTextureSet,
  quality: QualityLevel,
  onProgress?: (stepLabel: string, ratio: number) => void
): Promise<TrackBuildResult> {
  const group = new THREE.Group();
  const ownedGeos: THREE.BufferGeometry[] = [];
  const ownedMats: THREE.Material[] = [];
  const ownedTexs: THREE.Texture[] = [];

  const envMaps = getEnvironmentTextures(textures);
  const atmo = definition.atmosphere;
  const castShadow = quality !== 'low';

  onProgress?.('Построение полотна, поребриков и отбойников', 0.12);
  await nextFrameYield();

  // 1) Lighting Rig (Directional Sun/Moon with crisp calibrated shadow bias + Hemisphere Bounce)
  const sunDir = new THREE.Vector3(...atmo.sunDirection).normalize();
  const sunLight = new THREE.DirectionalLight(atmo.sunColor, atmo.sunIntensity);
  sunLight.position.copy(sunDir).multiplyScalar(220);
  sunLight.castShadow = castShadow;
  if (castShadow) {
    const shadowRes = quality === 'high' ? 2048 : 1024;
    const frustum = quality === 'high' ? 115 : 92;
    sunLight.shadow.mapSize.set(shadowRes, shadowRes);
    sunLight.shadow.camera.near = 20;
    sunLight.shadow.camera.far = 480;
    sunLight.shadow.camera.left = -frustum;
    sunLight.shadow.camera.right = frustum;
    sunLight.shadow.camera.top = frustum;
    sunLight.shadow.camera.bottom = -frustum;
    sunLight.shadow.bias = -0.0004;
    sunLight.shadow.normalBias = 0.045;
  }
  group.add(sunLight);
  group.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight(
    atmo.ambientSkyColor,
    atmo.ambientGroundColor,
    atmo.ambientIntensity
  );
  group.add(hemiLight);

  // 2) Custom Shader Sky Dome (radius 1280 < camera.far 1600, depthWrite: false)
  const sky = createSkyDome(definition);
  ownedGeos.push(sky.geometry);
  ownedMats.push(sky.material);
  group.add(sky.mesh);

  // 3) Main Asphalt Road Ribbon (sleek motorsport tarmac!)
  const roadGeo = buildClosedRibbonGeometry(
    spline,
    [
      { getLat: (f) => -f.width * 0.5, getHeight: () => 0, u: 0.0 },
      { getLat: (f) => -f.width * 0.25, getHeight: () => 0, u: 0.25 },
      { getLat: () => 0, getHeight: () => 0, u: 0.5 },
      { getLat: (f) => f.width * 0.25, getHeight: () => 0, u: 0.75 },
      { getLat: (f) => f.width * 0.5, getHeight: () => 0, u: 1.0 },
    ],
    18.0
  );
  const { material: roadMat, uniforms: asphaltUniforms } = createAsphaltMaterial(
    definition,
    textures
  );
  ownedGeos.push(roadGeo);
  ownedMats.push(roadMat);

  const roadMesh = new THREE.Mesh(roadGeo, roadMat);
  roadMesh.receiveShadow = true;
  group.add(roadMesh);

  // 4) Left & Right Beveled Apex Rumble Curbs
  const curbMat = new THREE.MeshStandardMaterial({
    map: textures.curbMap,
    roughness: atmo.wetness > 0.5 ? 0.24 : 0.7,
    metalness: 0.04,
  });
  ownedMats.push(curbMat);

  const leftCurbGeo = buildClosedRibbonGeometry(
    spline,
    [
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth), getHeight: () => 0.0, u: 1.0 },
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth - 0.14), getHeight: () => 0.04, u: 0.85 },
      { getLat: (f) => -(f.width * 0.5 + 0.14), getHeight: () => 0.046, u: 0.15 },
      { getLat: (f) => -f.width * 0.5, getHeight: () => 0.0, u: 0.0 },
    ],
    6.0
  );
  const rightCurbGeo = buildClosedRibbonGeometry(
    spline,
    [
      { getLat: (f) => f.width * 0.5, getHeight: () => 0.0, u: 0.0 },
      { getLat: (f) => f.width * 0.5 + 0.14, getHeight: () => 0.046, u: 0.15 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth - 0.14, getHeight: () => 0.04, u: 0.85 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth, getHeight: () => 0.0, u: 1.0 },
    ],
    6.0
  );
  ownedGeos.push(leftCurbGeo, rightCurbGeo);

  const leftCurbMesh = new THREE.Mesh(leftCurbGeo, curbMat);
  const rightCurbMesh = new THREE.Mesh(rightCurbGeo, curbMat);
  leftCurbMesh.receiveShadow = true;
  rightCurbMesh.receiveShadow = true;
  group.add(leftCurbMesh, rightCurbMesh);

  // 5) Left & Right Runoff Shoulders
  const shoulderMat = new THREE.MeshStandardMaterial({
    map: textures.shoulderMap,
    roughness: atmo.wetness > 0.5 ? 0.34 : 0.9,
    metalness: atmo.wetness > 0.5 ? 0.08 : 0.02,
  });
  ownedMats.push(shoulderMat);

  const leftShoulderGeo = buildClosedRibbonGeometry(
    spline,
    [
      {
        getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.7),
        getHeight: () => -0.04,
        u: 1.0,
      },
      {
        getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth),
        getHeight: () => -0.02,
        u: 0.85,
      },
      {
        getLat: (f, d) => -(f.width * 0.5 + d.curbWidth),
        getHeight: () => 0.0,
        u: 0.0,
      },
    ],
    14.0
  );
  const rightShoulderGeo = buildClosedRibbonGeometry(
    spline,
    [
      {
        getLat: (f, d) => f.width * 0.5 + d.curbWidth,
        getHeight: () => 0.0,
        u: 0.0,
      },
      {
        getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth,
        getHeight: () => -0.02,
        u: 0.85,
      },
      {
        getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.7,
        getHeight: () => -0.04,
        u: 1.0,
      },
    ],
    14.0
  );
  ownedGeos.push(leftShoulderGeo, rightShoulderGeo);

  const leftShoulderMesh = new THREE.Mesh(leftShoulderGeo, shoulderMat);
  const rightShoulderMesh = new THREE.Mesh(rightShoulderGeo, shoulderMat);
  leftShoulderMesh.receiveShadow = true;
  rightShoulderMesh.receiveShadow = true;
  group.add(leftShoulderMesh, rightShoulderMesh);

  // 6) Solid Outer Safety Barriers / W-Beam Guardrails strictly at ±barrierLimit
  const barrierMat = new THREE.MeshStandardMaterial({
    map: definition.id === 'canyon' ? envMaps?.guardrailMap ?? null : null,
    color:
      definition.id === 'canyon' ? '#d4d6da' : definition.id === 'pass' ? '#7b8494' : '#586270',
    roughness: definition.id === 'canyon' ? 0.42 : 0.7,
    metalness: definition.id === 'canyon' ? 0.68 : 0.16,
  });
  ownedMats.push(barrierMat);

  const barrierH = definition.id === 'canyon' ? 0.96 : 1.08;
  const leftBarrierGeo = buildClosedRibbonGeometry(
    spline,
    [
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.52), getHeight: () => -0.05, u: 0.0 },
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.44), getHeight: () => barrierH, u: 0.28 },
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.14), getHeight: () => barrierH, u: 0.45 },
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.04), getHeight: () => 0.3, u: 0.78 },
      { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth), getHeight: () => -0.05, u: 1.0 },
    ],
    8.0
  );
  const rightBarrierGeo = buildClosedRibbonGeometry(
    spline,
    [
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth, getHeight: () => -0.05, u: 0.0 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.04, getHeight: () => 0.3, u: 0.22 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.14, getHeight: () => barrierH, u: 0.55 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.44, getHeight: () => barrierH, u: 0.72 },
      { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.52, getHeight: () => -0.05, u: 1.0 },
    ],
    8.0
  );
  ownedGeos.push(leftBarrierGeo, rightBarrierGeo);

  const leftBarrierMesh = new THREE.Mesh(leftBarrierGeo, barrierMat);
  const rightBarrierMesh = new THREE.Mesh(rightBarrierGeo, barrierMat);
  leftBarrierMesh.castShadow = castShadow;
  leftBarrierMesh.receiveShadow = true;
  rightBarrierMesh.castShadow = castShadow;
  rightBarrierMesh.receiveShadow = true;
  group.add(leftBarrierMesh, rightBarrierMesh);

  // High-visibility safety accent stripe along top inner lip on Port & Pass
  if (definition.id === 'port' || definition.id === 'pass') {
    const stripeMat = new THREE.MeshStandardMaterial({
      color: definition.id === 'port' ? '#f5b324' : '#e6ebf5',
      emissive: new THREE.Color(definition.id === 'port' ? '#c97e10' : '#4a6085'),
      emissiveIntensity: definition.id === 'port' ? 0.48 : 0.28,
      roughness: 0.4,
    });
    ownedMats.push(stripeMat);
    const lStripeGeo = buildClosedRibbonGeometry(
      spline,
      [
        { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.44), getHeight: () => barrierH + 0.02, u: 0 },
        { getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.14), getHeight: () => barrierH + 0.02, u: 1 },
      ],
      10.0
    );
    const rStripeGeo = buildClosedRibbonGeometry(
      spline,
      [
        { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.14, getHeight: () => barrierH + 0.02, u: 0 },
        { getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.44, getHeight: () => barrierH + 0.02, u: 1 },
      ],
      10.0
    );
    ownedGeos.push(lStripeGeo, rStripeGeo);
    group.add(new THREE.Mesh(lStripeGeo, stripeMat), new THREE.Mesh(rStripeGeo, stripeMat));
  }

  // 7) Textured Continuous Embankment / Retaining Wall Skirts
  const skirtOut = definition.id === 'port' ? 2.4 : 18.0;
  const skirtMat = new THREE.MeshStandardMaterial({
    map:
      definition.id === 'canyon'
        ? envMaps?.sandstoneMap ?? null
        : definition.id === 'pass'
        ? envMaps?.alpineRockMap ?? null
        : envMaps?.portGroundMap ?? null,
    color:
      definition.id === 'canyon' ? '#dfb69c' : definition.id === 'pass' ? '#7b879c' : '#4e596b',
    roughness: 0.92,
    metalness: 0.04,
  });
  ownedMats.push(skirtMat);

  const leftSkirtGeo = buildClosedRibbonGeometry(
    spline,
    [
      {
        getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + skirtOut),
        getHeight: () => 0,
        worldY: -5.5,
        u: 1.0,
      },
      {
        getLat: (f, d) => -(f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.5),
        getHeight: () => -0.05,
        u: 0.0,
      },
    ],
    20.0
  );
  const rightSkirtGeo = buildClosedRibbonGeometry(
    spline,
    [
      {
        getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + 0.5,
        getHeight: () => -0.05,
        u: 0.0,
      },
      {
        getLat: (f, d) => f.width * 0.5 + d.curbWidth + d.shoulderWidth + skirtOut,
        getHeight: () => 0,
        worldY: -5.5,
        u: 1.0,
      },
    ],
    20.0
  );
  ownedGeos.push(leftSkirtGeo, rightSkirtGeo);
  const leftSkirt = new THREE.Mesh(leftSkirtGeo, skirtMat);
  const rightSkirt = new THREE.Mesh(rightSkirtGeo, skirtMat);
  leftSkirt.receiveShadow = true;
  rightSkirt.receiveShadow = true;
  group.add(leftSkirt, rightSkirt);

  onProgress?.('Установка стартовой арки, баннеров и ориентиров поворотов', 0.42);
  await nextFrameYield();

  // 8) Start/Finish Gantry Arch + 5 LED StartLightPods + Grid + Motorsport Sponsor Banners
  const { group: gantryGroup, startLights } = buildStartGantryAndGrid(
    definition,
    spline,
    textures,
    castShadow,
    ownedGeos,
    ownedMats,
    ownedTexs
  );
  group.add(gantryGroup);

  const sponsorGroup = buildSponsorBanners(definition, spline, envMaps, ownedGeos, ownedMats);
  group.add(sponsorGroup);

  const setStartLights = (litRedCount: number, isGreen: boolean): void => {
    for (let i = 0; i < startLights.length; i++) {
      const mat = startLights[i].material;
      if (isGreen) {
        mat.color.set('#30ff72');
        mat.emissive.set('#18ff58');
        mat.emissiveIntensity = 3.6;
      } else if (i < litRedCount) {
        mat.color.set('#ff3226');
        mat.emissive.set('#ff1c12');
        mat.emissiveIntensity = 3.4;
      } else {
        mat.color.set('#221414');
        mat.emissive.set('#120505');
        mat.emissiveIntensity = 0.14;
      }
    }
  };
  setStartLights(0, false);

  // 9) Curvature-Triggered Corner Chevrons & Braking Distance Boards (150 / 100 / 50m)
  const sightlinesGroup = buildSightlines(
    definition,
    spline,
    textures,
    ownedGeos,
    ownedMats,
    ownedTexs
  );
  group.add(sightlinesGroup);

  onProgress?.('Сборка ландшафта и архитектурного окружения трассы', 0.68);
  await nextFrameYield();

  // 10) Track-Specific Dense Textured Environment
  let portWaterUniforms: { uTime: { value: number }; uCameraPos: { value: THREE.Vector3 } } | null = null;
  let portBeaconMat: THREE.MeshStandardMaterial | null = null;

  if (definition.id === 'canyon') {
    group.add(
      buildCanyonEnvironment(
        definition,
        spline,
        envMaps,
        quality,
        castShadow,
        ownedGeos,
        ownedMats,
        ownedTexs
      )
    );
  } else if (definition.id === 'pass') {
    group.add(
      buildPassEnvironment(
        definition,
        spline,
        envMaps,
        quality,
        castShadow,
        ownedGeos,
        ownedMats,
        ownedTexs
      )
    );
  } else {
    const portRes = buildPortEnvironment(
      definition,
      spline,
      envMaps,
      quality,
      castShadow,
      ownedGeos,
      ownedMats,
      ownedTexs
    );
    group.add(portRes.group);
    portWaterUniforms = portRes.waterUniforms;
    portBeaconMat = portRes.beaconMaterial;
  }

  onProgress?.('Сборка сцены трассы завершена', 1.0);

  const shadowSnap = quality === 'high' ? 2.0 : 3.5;

  const updateDynamicMaterials = (timeSec: number, cameraPos: THREE.Vector3): void => {
    sky.mesh.position.copy(cameraPos);
    sky.material.uniforms.uTime.value = timeSec;

    asphaltUniforms.uTime.value = timeSec;
    asphaltUniforms.uCameraPos.value.copy(cameraPos);

    if (castShadow) {
      const sx = Math.round(cameraPos.x / shadowSnap) * shadowSnap;
      const sy = Math.round(cameraPos.y / shadowSnap) * shadowSnap;
      const sz = Math.round(cameraPos.z / shadowSnap) * shadowSnap;
      sunLight.target.position.set(sx, sy, sz);
      sunLight.position.set(
        sx + sunDir.x * 220,
        sy + sunDir.y * 220,
        sz + sunDir.z * 220
      );
      sunLight.target.updateMatrixWorld();
    }

    if (portWaterUniforms) {
      portWaterUniforms.uTime.value = timeSec;
      portWaterUniforms.uCameraPos.value.copy(cameraPos);
    }
    if (portBeaconMat) {
      const pulse = 0.5 + 0.5 * Math.sin(timeSec * 3.8);
      const sharpBlink = pulse > 0.62 ? 1.0 : 0.14;
      portBeaconMat.emissiveIntensity = 0.5 + sharpBlink * 4.5;
    }
  };

  const dispose = (): void => {
    for (const g of ownedGeos) g.dispose();
    for (const m of ownedMats) m.dispose();
    for (const t of ownedTexs) t.dispose();
    textures.dispose();
  };

  return {
    definition,
    spline,
    group,
    textures,
    sunLight,
    hemiLight,
    startLights,
    setStartLights,
    updateDynamicMaterials,
    dispose,
  };
}
