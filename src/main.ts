import './styles.css';
import * as THREE from 'three';
import { getCarSpec } from './cars/carSpecs';
import { GarageScene } from './cars/garageScene';
import { SoundEngine } from './audio/soundEngine';
import { loadRaceResources } from './game/assetLoader';
import { RaceCameraRig } from './game/cameraRig';
import { InputController } from './game/input';
import { RaceEngine } from './game/raceEngine';
import { loadSettings, saveSettings } from './game/storage';
import { RaceHud } from './ui/hud';
import { ScreenController } from './ui/screens';
import type { GameSettings } from './types';

type AppState = 'garage' | 'loading' | 'race';

function initApp(): void {
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const uiRoot = document.getElementById('ui-root') as HTMLDivElement;
  const fpsBadge = document.getElementById('fps-badge') as HTMLDivElement;
  const fpsValEl = document.getElementById('fps-value') as HTMLSpanElement;
  const fpsMsEl = document.getElementById('fps-ms') as HTMLSpanElement;
  const speedVignetteEl = document.getElementById('speed-vignette') as HTMLDivElement | null;

  let settings: GameSettings = loadSettings();
  let appState: AppState = 'garage';

  // Core WebGLRenderer
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    powerPreference: 'high-performance',
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.12;
  renderer.shadowMap.enabled = settings.quality !== 'low';
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const applyRendererQuality = (q: GameSettings['quality']) => {
    const dprCap = q === 'high' ? 1.5 : q === 'medium' ? 1.25 : 1.0;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    renderer.shadowMap.enabled = q !== 'low';
    renderer.shadowMap.needsUpdate = true;
  };
  applyRendererQuality(settings.quality);

  const soundEngine = new SoundEngine();
  soundEngine.setVolume(settings.volume, settings.muted);

  const raceCameraRig = new RaceCameraRig(window.innerWidth / Math.max(1, window.innerHeight));
  const garageScene = new GarageScene(renderer);
  garageScene.setQuality(settings.quality);

  let raceEngine: RaceEngine | null = null;
  let loadRequestToken = 0;

  // Input controller (keyboard + touch)
  const input = new InputController({
    onAnyUserGesture: () => {
      soundEngine.unlock();
    },
    onToggleCamera: () => {
      if (appState === 'race' && raceEngine && (raceEngine.phase === 'racing' || raceEngine.phase === 'countdown')) {
        const mode = raceEngine.cycleCamera();
        screens.setCameraMode(mode);
      }
    },
    onTogglePause: () => {
      if (appState !== 'race' || !raceEngine) return;
      if (raceEngine.phase === 'racing' || raceEngine.phase === 'countdown') {
        raceEngine.pause();
        screens.showPause();
      } else if (raceEngine.phase === 'paused') {
        screens.hideModal();
        raceEngine.resume();
      }
    },
    onResetCar: () => {
      if (appState === 'race' && raceEngine && raceEngine.phase === 'racing') {
        raceEngine.resetPlayerCar();
      }
    },
  });

  // In-race HUD
  const hud = new RaceHud(uiRoot, input, {
    onToggleCamera: () => {
      if (raceEngine && (raceEngine.phase === 'racing' || raceEngine.phase === 'countdown')) {
        const mode = raceEngine.cycleCamera();
        screens.setCameraMode(mode);
      }
    },
    onTogglePause: () => {
      if (raceEngine && (raceEngine.phase === 'racing' || raceEngine.phase === 'countdown')) {
        raceEngine.pause();
        screens.showPause();
      }
    },
    onResetCar: () => {
      if (raceEngine && raceEngine.phase === 'racing') {
        raceEngine.resetPlayerCar();
      }
    },
  });

  const applySettings = (patch: Partial<GameSettings>) => {
    settings = { ...settings, ...patch };
    saveSettings(settings);
    screens.setSettings(settings);

    fpsBadge.classList.toggle('is-hidden', !settings.showFps);
    soundEngine.setVolume(settings.volume, settings.muted);
    hud.setTouchControlsVisible(InputController.shouldShowTouchControls(settings.touchControls));

    if (patch.quality) {
      applyRendererQuality(settings.quality);
      garageScene.setQuality(settings.quality);
      raceEngine?.applyQuality(settings.quality);
    }
  };

  // Screen controller (Garage, Loader, Pause, Settings, Controls, Finish)
  const screens = new ScreenController(uiRoot, settings, {
    onSelectCar: (carId) => {
      soundEngine.unlock();
      garageScene.setCar(getCarSpec(carId));
    },
    onSelectTrack: () => {
      soundEngine.unlock();
    },
    onSelectMode: () => {
      soundEngine.unlock();
    },
    onStartRace: () => {
      soundEngine.unlock();
      void startSelectedRace();
    },
    onUpdateSettings: (patch) => {
      applySettings(patch);
    },
    onResumeRace: () => {
      screens.hideModal();
      raceEngine?.resume();
    },
    onRestartRace: () => {
      screens.hideModal();
      raceEngine?.restart();
    },
    onCycleCamera: () => {
      if (!raceEngine) return raceCameraRig.mode;
      return raceEngine.cycleCamera();
    },
    onExitToGarage: () => {
      exitToGarage();
    },
  });

  // Initial garage setup
  const initialSelection = screens.getSelection();
  garageScene.setCar(getCarSpec(initialSelection.carId));
  applySettings({});

  // Garage pointer drag-to-orbit on canvas
  let draggingGarage = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  canvas.addEventListener('pointerdown', (e) => {
    soundEngine.unlock();
    if (appState !== 'garage' || screens.isModalOpen()) return;
    draggingGarage = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  });

  window.addEventListener('pointermove', (e) => {
    if (!draggingGarage || appState !== 'garage') return;
    const dx = e.clientX - lastPointerX;
    const dy = e.clientY - lastPointerY;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    garageScene.onPointerDrag(dx, dy);
  });

  window.addEventListener('pointerup', () => {
    draggingGarage = false;
  });
  window.addEventListener('pointercancel', () => {
    draggingGarage = false;
  });

  async function startSelectedRace(): Promise<void> {
    const token = ++loadRequestToken;
    const { carId, trackId, mode, laps } = screens.getSelection();

    // Dispose any existing race
    if (raceEngine) {
      raceEngine.dispose();
      raceEngine = null;
    }

    appState = 'loading';
    screens.showLoading(trackId, carId, mode, laps);

    try {
      const bundle = await loadRaceResources({
        renderer,
        camera: raceCameraRig.camera,
        soundEngine,
        trackId,
        carId,
        mode,
        laps,
        quality: settings.quality,
        onProgress: (progress) => {
          if (token === loadRequestToken) {
            screens.updateLoading(progress);
          }
        },
      });

      if (token !== loadRequestToken) {
        bundle.dispose();
        return;
      }

      screens.hideLoading();
      appState = 'race';
      hud.setTouchControlsVisible(InputController.shouldShowTouchControls(settings.touchControls));

      raceEngine = new RaceEngine({
        bundle,
        cameraRig: raceCameraRig,
        renderer,
        input,
        sound: soundEngine,
        hud,
        speedVignetteEl,
        onFinish: (summary) => {
          screens.showFinish(summary);
        },
      });
    } catch (err) {
      console.error('Failed to load race resources:', err);
      exitToGarage();
    }
  }

  function exitToGarage(): void {
    loadRequestToken++;
    if (raceEngine) {
      raceEngine.dispose();
      raceEngine = null;
    }
    input.setDrivingEnabled(false);
    hud.setVisible(false);
    renderer.toneMappingExposure = 1.12;
    appState = 'garage';
    const sel = screens.getSelection();
    garageScene.setCar(getCarSpec(sel.carId));
    screens.showGarage();
  }

  // Responsive viewport resize
  const handleResize = () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h, false);
    garageScene.resize(w, h);
    raceCameraRig.resize(w, h);
    hud.setTouchControlsVisible(InputController.shouldShowTouchControls(settings.touchControls));
  };
  handleResize();
  window.addEventListener('resize', handleResize);

  // Main animation & FPS loop
  let prevTime = performance.now();
  let fpsAccumFrames = 0;
  let fpsAccumTime = 0;
  let currentFps = 60;

  // Expose read-only inspection handle for verification
  (window as unknown as Record<string, unknown>).__STRADA_GT__ = {
    getState: () => ({
      appState,
      fps: currentFps,
      settings,
      selection: screens.getSelection(),
      race: raceEngine ? raceEngine.getTelemetrySnapshot() : null,
    }),
  };

  const loop = (now: number) => {
    requestAnimationFrame(loop);

    const rawDt = (now - prevTime) / 1000;
    prevTime = now;
    const clampedDt = Math.min(Math.max(rawDt, 0.001), 0.05);

    // FPS counter update every 0.35s
    fpsAccumFrames++;
    fpsAccumTime += rawDt;
    if (fpsAccumTime >= 0.35) {
      currentFps = Math.round(fpsAccumFrames / fpsAccumTime);
      const ms = (fpsAccumTime / fpsAccumFrames) * 1000;
      fpsValEl.textContent = String(currentFps);
      fpsMsEl.textContent = `${ms.toFixed(1)} мс`;
      fpsBadge.classList.toggle('is-warn', currentFps < 45 && currentFps >= 28);
      fpsBadge.classList.toggle('is-low', currentFps < 28);
      fpsAccumFrames = 0;
      fpsAccumTime = 0;
    }

    if (appState === 'garage') {
      garageScene.update(clampedDt);
      renderer.render(garageScene.scene, garageScene.camera);
    } else if (appState === 'race' && raceEngine) {
      raceEngine.update(clampedDt);
    }
  };

  requestAnimationFrame(loop);
}

initApp();
