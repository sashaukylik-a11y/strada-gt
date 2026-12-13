import * as THREE from 'three';
import { getCarSpec, CAR_SPECS } from '../cars/carSpecs';
import { buildCarRig } from '../cars/carBuilder';
import { getTrackDefinition } from '../tracks/trackData';
import { generateTrackTextures } from '../tracks/proceduralTextures';
import { buildTrackScene } from '../tracks/trackBuilder';
import { TrackSpline } from '../core/spline';
import { AI_ROSTER, AIDriverController } from '../physics/aiDriver';
import { createCarPhysicsState, syncCarRigFromState } from '../physics/vehiclePhysics';
import { EffectsManager } from '../effects/particles';
import { SoundEngine } from '../audio/soundEngine';
import { getTrackRecord } from './storage';
import type {
  CarId,
  CarPhysicsState,
  CarRig,
  GameMode,
  GhostSample,
  LoadStageProgress,
  QualityLevel,
  TrackBuildResult,
  TrackId,
} from '../types';

export interface LoadedRaceBundle {
  trackId: TrackId;
  playerCarId: CarId;
  mode: GameMode;
  totalLaps: number;
  scene: THREE.Scene;
  track: TrackBuildResult;
  spline: TrackSpline;
  carRigs: Map<string, CarRig>;
  carStates: CarPhysicsState[];
  aiControllers: Map<string, AIDriverController>;
  ghostRig: CarRig | null;
  ghostSamples: GhostSample[] | null;
  effects: EffectsManager;
  personalBestLap: number | null;
  dispose: () => void;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

const STAGE_LABELS = [
  'Данные трассы и автомобиля',
  'Процедурные текстуры и PBR-карты',
  'Геометрия трассы и окружение',
  'Сборка 3D-моделей автомобилей',
  'Синтез и буферы звукового движка',
  'Компиляция и прогрев шейдеров',
];

/**
 * Genuine staged pre-race resource loader.
 * Builds real geometry, PBR textures, car rigs, audio buffers, and compiles GPU shaders
 * while reporting actual resource readiness to the UI.
 */
export async function loadRaceResources(params: {
  renderer: THREE.WebGLRenderer;
  camera: THREE.PerspectiveCamera;
  soundEngine: SoundEngine;
  trackId: TrackId;
  carId: CarId;
  mode: GameMode;
  laps?: number;
  quality: QualityLevel;
  onProgress: (progress: LoadStageProgress) => void;
}): Promise<LoadedRaceBundle> {
  const { renderer, camera, soundEngine, trackId, carId, mode, laps, quality, onProgress } = params;
  const startTime = performance.now();
  const completedStages: string[] = [];

  const report = (stageIndex: number, subFraction: number, detail: string) => {
    const clampedSub = Math.max(0, Math.min(1, subFraction));
    const percent = Math.round(((stageIndex + clampedSub) / STAGE_LABELS.length) * 100);
    onProgress({
      stageIndex,
      stageCount: STAGE_LABELS.length,
      stageLabel: STAGE_LABELS[stageIndex],
      detail,
      percent,
      elapsedMs: Math.round(performance.now() - startTime),
      completedStages: [...completedStages],
    });
  };

  // Stage 0: Load track definition, spline math, car specs & saved personal best / ghost
  report(0, 0.1, 'Загрузка профиля трассы, сплайна и параметров машин…');
  await nextFrame();

  const trackDef = getTrackDefinition(trackId);
  const playerSpec = getCarSpec(carId);
  const spline = new TrackSpline(trackDef, 760);
  const record = getTrackRecord(trackId);
  const ghostSamples =
    mode === 'time_trial' && record?.ghostSamples && record.ghostSamples.length > 5
      ? record.ghostSamples
      : null;

  report(
    0,
    1,
    `${trackDef.atmosphere.name} (${(spline.totalLength / 1000).toFixed(2)} км) • ${playerSpec.name}`
  );
  completedStages.push(STAGE_LABELS[0]);
  await nextFrame();

  // Stage 1: Generate & upload real procedural PBR textures & PMREM sky environment
  report(1, 0.05, 'Генерация карт асфальта, нормалей и шероховатости…');
  await nextFrame();

  const textures = await generateTrackTextures(trackDef, renderer, quality, (stepLabel, ratio) => {
    report(1, ratio, stepLabel);
  });

  // Upload generated textures to GPU memory right now
  for (let i = 0; i < textures.allTextures.length; i++) {
    renderer.initTexture(textures.allTextures[i]);
  }
  completedStages.push(STAGE_LABELS[1]);
  await nextFrame();

  // Stage 2: Build track geometry, barriers, sightlines, lighting & instanced props
  report(2, 0.05, 'Построение полотна, поребриков, знаков и окружения…');
  await nextFrame();

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(trackDef.atmosphere.fogColor);
  scene.fog = new THREE.FogExp2(trackDef.atmosphere.fogColor, trackDef.atmosphere.fogDensity);
  scene.environment = textures.envMap;

  const track = await buildTrackScene(trackDef, spline, textures, quality, (stepLabel, ratio) => {
    report(2, ratio, stepLabel);
  });
  scene.add(track.group);
  completedStages.push(STAGE_LABELS[2]);
  await nextFrame();

  // Stage 3: Build player car + AI opponents (or ghost car in time trial)
  report(3, 0.1, `Сборка 3D-модели ${playerSpec.name}…`);
  await nextFrame();

  const carRigs = new Map<string, CarRig>();
  const carStates: CarPhysicsState[] = [];
  const aiControllers = new Map<string, AIDriverController>();
  const castShadow = quality !== 'low';
  const headlightsOn = trackDef.atmosphere.headlightsRequired;

  if (mode === 'race') {
    // 6-car staggered starting grid (2 columns x 3 rows) behind start line s = 0
    // Player starts P4 so overtaking battle begins immediately!
    const gridSlots = [
      { sOffset: -12, lat: -3.0 }, // P1
      { sOffset: -20, lat: 3.0 },  // P2
      { sOffset: -28, lat: -3.0 }, // P3
      { sOffset: -36, lat: 3.0 },  // P4 (Player)
      { sOffset: -44, lat: -3.0 }, // P5
      { sOffset: -52, lat: 3.0 },  // P6
    ];

    const entries: Array<{
      slotIdx: number;
      id: string;
      carId: CarId;
      isPlayer: boolean;
      displayName: string;
      primaryOverride?: string;
      accentOverride?: string;
      aiIdx?: number;
    }> = [
      { slotIdx: 0, id: AI_ROSTER[0].id, carId: AI_ROSTER[0].carId, isPlayer: false, displayName: AI_ROSTER[0].displayName, primaryOverride: AI_ROSTER[0].primaryColor, accentOverride: AI_ROSTER[0].accentColor, aiIdx: 0 },
      { slotIdx: 1, id: AI_ROSTER[1].id, carId: AI_ROSTER[1].carId, isPlayer: false, displayName: AI_ROSTER[1].displayName, primaryOverride: AI_ROSTER[1].primaryColor, accentOverride: AI_ROSTER[1].accentColor, aiIdx: 1 },
      { slotIdx: 2, id: AI_ROSTER[2].id, carId: AI_ROSTER[2].carId, isPlayer: false, displayName: AI_ROSTER[2].displayName, primaryOverride: AI_ROSTER[2].primaryColor, accentOverride: AI_ROSTER[2].accentColor, aiIdx: 2 },
      { slotIdx: 3, id: 'player', carId: playerSpec.id, isPlayer: true, displayName: 'Вы' },
      { slotIdx: 4, id: AI_ROSTER[3].id, carId: AI_ROSTER[3].carId, isPlayer: false, displayName: AI_ROSTER[3].displayName, primaryOverride: AI_ROSTER[3].primaryColor, accentOverride: AI_ROSTER[3].accentColor, aiIdx: 3 },
      { slotIdx: 5, id: AI_ROSTER[4].id, carId: AI_ROSTER[4].carId, isPlayer: false, displayName: AI_ROSTER[4].displayName, primaryOverride: AI_ROSTER[4].primaryColor, accentOverride: AI_ROSTER[4].accentColor, aiIdx: 4 },
    ];

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const spec = CAR_SPECS[e.carId];
      const slot = gridSlots[e.slotIdx];
      const startS = spline.wrapS(slot.sOffset);
      const rig = buildCarRig(spec, {
        primaryColorOverride: e.primaryOverride,
        accentColorOverride: e.accentOverride,
        enableHeadlightSpotlights: e.isPlayer && headlightsOn,
        castShadow,
      });
      rig.setHeadlightsEnabled(headlightsOn, e.isPlayer ? 1.0 : 0.65);
      scene.add(rig.root);
      carRigs.set(e.id, rig);

      const state = createCarPhysicsState({
        id: e.id,
        carId: e.carId,
        isPlayer: e.isPlayer,
        displayName: e.displayName,
        spline,
        startS,
        lateralOffset: slot.lat,
      });
      state.position = e.slotIdx + 1;
      syncCarRigFromState(rig, state, spline);
      carStates.push(state);

      if (e.aiIdx !== undefined) {
        aiControllers.set(e.id, new AIDriverController(AI_ROSTER[e.aiIdx]));
      }

      report(3, (i + 1) / (entries.length + 1), `Собрано автомобилей: ${i + 1} из ${entries.length}`);
      await nextFrame();
    }
  } else {
    // Time Trial: solo player on pole + optional ghost car
    const rig = buildCarRig(playerSpec, {
      enableHeadlightSpotlights: headlightsOn,
      castShadow,
    });
    rig.setHeadlightsEnabled(headlightsOn, 1.0);
    scene.add(rig.root);
    carRigs.set('player', rig);

    const state = createCarPhysicsState({
      id: 'player',
      carId: playerSpec.id,
      isPlayer: true,
      displayName: 'Вы',
      spline,
      startS: spline.wrapS(-12),
      lateralOffset: 0,
    });
    state.position = 1;
    syncCarRigFromState(rig, state, spline);
    carStates.push(state);
  }

  let ghostRig: CarRig | null = null;
  if (mode === 'time_trial' && ghostSamples) {
    const ghostCarId = record?.bestLapCarId ?? playerSpec.id;
    ghostRig = buildCarRig(CAR_SPECS[ghostCarId], {
      isGhost: true,
      enableHeadlightSpotlights: false,
      castShadow: false,
    });
    ghostRig.root.visible = false;
    scene.add(ghostRig.root);
  }

  // Initialize pooled particle & skidmark manager
  const effects = new EffectsManager(scene, trackDef.atmosphere, quality);
  report(3, 1, 'Автомобили, оптика и эффекты готовы');
  completedStages.push(STAGE_LABELS[3]);
  await nextFrame();

  // Stage 4: Bake procedural Web Audio buffers
  report(4, 0.1, 'Подготовка аудио-буферов двигателя, шин и окружения…');
  await nextFrame();
  await soundEngine.prepareBuffers((label, ratio) => {
    report(4, ratio, label);
  });
  completedStages.push(STAGE_LABELS[4]);
  await nextFrame();

  // Stage 5: Real GPU shader compilation & warmup pass
  report(5, 0.15, 'Компиляция шейдеров трассы, неба и автомобилей…');
  await nextFrame();

  // Position camera behind player car for accurate shader compilation frustum
  const playerState = carStates.find((c) => c.isPlayer)!;
  const playerRig = carRigs.get('player')!;
  const anchors = playerRig.cameraAnchors;
  const fwd = new THREE.Vector3(Math.sin(playerState.yaw), 0, Math.cos(playerState.yaw));
  camera.position
    .set(playerState.x, playerState.y + anchors.farOffset.y, playerState.z)
    .addScaledVector(fwd, anchors.farOffset.z);
  camera.lookAt(
    playerState.x + fwd.x * anchors.farLookAt.z,
    playerState.y + anchors.farLookAt.y,
    playerState.z + fwd.z * anchors.farLookAt.z
  );
  camera.updateMatrixWorld();

  if (typeof renderer.compileAsync === 'function') {
    await renderer.compileAsync(scene, camera);
  } else {
    renderer.compile(scene, camera);
  }

  report(5, 0.72, 'Прогрев рендер-пайплайна и буферов теней…');
  await nextFrame();

  // Execute one real off-reveal warmup render frame so frame 1 of countdown is silky smooth
  renderer.toneMappingExposure = trackDef.atmosphere.exposure;
  track.updateDynamicMaterials(0, camera.position);
  renderer.render(scene, camera);

  report(5, 1.0, 'Трасса готова к старту');
  completedStages.push(STAGE_LABELS[5]);
  await nextFrame();

  return {
    trackId,
    playerCarId: carId,
    mode,
    totalLaps: laps ?? trackDef.laps,
    scene,
    track,
    spline,
    carRigs,
    carStates,
    aiControllers,
    ghostRig,
    ghostSamples,
    effects,
    personalBestLap: record?.bestLapSec ?? null,
    dispose: () => {
      effects.dispose();
      for (const rig of carRigs.values()) {
        rig.dispose();
      }
      ghostRig?.dispose();
      track.dispose();
      scene.clear();
    },
  };
}
