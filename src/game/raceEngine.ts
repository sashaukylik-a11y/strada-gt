import * as THREE from 'three';
import { CAR_SPECS } from '../cars/carSpecs';
import {
  createCarPhysicsState,
  resetCarToTrack,
  stepVehiclePhysics,
  syncCarRigFromState,
} from '../physics/vehiclePhysics';
import { resolveCarCollisions } from '../physics/collision';
import type { SoundEngine } from '../audio/soundEngine';
import type { LoadedRaceBundle } from './assetLoader';
import { CAMERA_LABELS, RaceCameraRig } from './cameraRig';
import type { InputController } from './input';
import { saveLapRecord, saveRaceRecord } from './storage';
import type { FinishSummary } from '../ui/screens';
import type { RaceHud } from '../ui/hud';
import type {
  CameraMode,
  CarPhysicsState,
  GhostSample,
  QualityLevel,
  StandingsEntry,
} from '../types';

export type RacePhase = 'countdown' | 'racing' | 'paused' | 'finished';

const FIXED_DT = 1 / 120;
const COUNTDOWN_DURATION = 3.1;

export class RaceEngine {
  readonly bundle: LoadedRaceBundle;
  readonly cameraRig: RaceCameraRig;
  phase: RacePhase = 'countdown';

  private readonly renderer: THREE.WebGLRenderer;
  private readonly input: InputController;
  private readonly sound: SoundEngine;
  private readonly hud: RaceHud;
  private readonly speedVignetteEl: HTMLElement | null;
  private readonly onFinish: (summary: FinishSummary) => void;

  private accumulator = 0;
  private countdownTimer = COUNTDOWN_DURATION;
  private lastCountdownBeepIdx = -1;
  private goBannerTimer = 0;
  private raceElapsed = 0;
  private envTime = 0;
  private playerTopSpeedKmh = 0;
  private bestSessionLap: number | null = null;
  private personalBestLap: number | null = null;
  private prevSplineT = new Map<string, number>();

  // Ghost recording & playback (Time Trial)
  private activeGhostSamples: GhostSample[] | null = null;
  private currentLapRecording: GhostSample[] = [];
  private ghostRecordAccum = 0;
  private isNewRecordThisSession = false;
  private recordBaselineLap: number | null = null;

  constructor(params: {
    bundle: LoadedRaceBundle;
    cameraRig: RaceCameraRig;
    renderer: THREE.WebGLRenderer;
    input: InputController;
    sound: SoundEngine;
    hud: RaceHud;
    speedVignetteEl: HTMLElement | null;
    onFinish: (summary: FinishSummary) => void;
  }) {
    this.bundle = params.bundle;
    this.cameraRig = params.cameraRig;
    this.renderer = params.renderer;
    this.input = params.input;
    this.sound = params.sound;
    this.hud = params.hud;
    this.speedVignetteEl = params.speedVignetteEl;
    this.onFinish = params.onFinish;

    this.personalBestLap = this.bundle.personalBestLap;
    this.recordBaselineLap = this.bundle.personalBestLap;
    this.activeGhostSamples = this.bundle.ghostSamples;

    this.initGridTracking();
    this.startCountdown();
  }

  private getPlayerState(): CarPhysicsState {
    return this.bundle.carStates.find((c) => c.isPlayer)!;
  }

  private initGridTracking(): void {
    this.prevSplineT.clear();
    for (const st of this.bundle.carStates) {
      // Starting grid sits just behind s=0 (splineT near 0.96..0.995)
      st.lap = 1;
      st.lapStartTime = 0;
      st.lapTimes = [];
      st.finished = false;
      st.finishTime = 0;
      st.maxProgressOnLap = 0;
      st.totalProgress = st.splineT > 0.5 ? st.splineT - 1 : st.splineT;
      this.prevSplineT.set(st.id, st.splineT);
    }
  }

  private startCountdown(): void {
    this.phase = 'countdown';
    this.countdownTimer = COUNTDOWN_DURATION;
    this.lastCountdownBeepIdx = -1;
    this.goBannerTimer = 0;
    this.raceElapsed = 0;
    this.accumulator = 0;
    this.playerTopSpeedKmh = 0;
    this.bestSessionLap = null;
    this.currentLapRecording = [];
    this.ghostRecordAccum = 0;
    this.isNewRecordThisSession = false;

    const player = this.getPlayerState();
    const playerRig = this.bundle.carRigs.get(player.id)!;
    this.cameraRig.reset(playerRig, player);

    this.hud.configure(
      this.bundle.spline,
      this.bundle.mode,
      this.bundle.totalLaps,
      this.bundle.carStates.length
    );
    this.hud.setCameraMode(this.cameraRig.mode);
    this.hud.setVisible(true);

    this.bundle.track.setStartLights(0, false);
    this.input.setDrivingEnabled(true);
    this.sound.startEngine(CAR_SPECS[player.carId]);
    this.sound.setPaused(false);
  }

  restart(): void {
    const spline = this.bundle.spline;
    const gridSlots =
      this.bundle.mode === 'race'
        ? [
            { sOffset: -12, lat: -3.0 },
            { sOffset: -20, lat: 3.0 },
            { sOffset: -28, lat: -3.0 },
            { sOffset: -36, lat: 3.0 },
            { sOffset: -44, lat: -3.0 },
            { sOffset: -52, lat: 3.0 },
          ]
        : [{ sOffset: -12, lat: 0 }];

    for (let i = 0; i < this.bundle.carStates.length; i++) {
      const prev = this.bundle.carStates[i];
      const slot = gridSlots[Math.min(i, gridSlots.length - 1)];
      const fresh = createCarPhysicsState({
        id: prev.id,
        carId: prev.carId,
        isPlayer: prev.isPlayer,
        displayName: prev.displayName,
        spline,
        startS: spline.wrapS(slot.sOffset),
        lateralOffset: slot.lat,
      });
      fresh.position = i + 1;
      Object.assign(prev, fresh);
      const rig = this.bundle.carRigs.get(prev.id);
      if (rig) {
        syncCarRigFromState(rig, prev, spline);
      }
      this.bundle.aiControllers.get(prev.id)?.reset();
    }

    if (this.bundle.ghostRig) {
      this.bundle.ghostRig.root.visible = false;
    }

    this.bundle.effects.reset();
    this.initGridTracking();
    this.startCountdown();
  }

  pause(): void {
    if (this.phase === 'racing' || this.phase === 'countdown') {
      this.phase = 'paused';
      this.input.setDrivingEnabled(false);
      this.sound.setPaused(true);
    }
  }

  resume(): void {
    if (this.phase === 'paused') {
      this.phase = this.countdownTimer > 0 ? 'countdown' : 'racing';
      this.input.setDrivingEnabled(true);
      this.sound.setPaused(false);
    }
  }

  cycleCamera(): CameraMode {
    const mode = this.cameraRig.cycleMode();
    this.hud.setCameraMode(mode);
    this.hud.showToast(`Камера: ${CAMERA_LABELS[mode]}`, false, 1.3);
    return mode;
  }

  resetPlayerCar(): void {
    if (this.phase !== 'racing') return;
    const player = this.getPlayerState();
    resetCarToTrack(player, this.bundle.spline);
    this.hud.showToast('Автомобиль возвращён на трассу', false, 1.4);
  }

  applyQuality(quality: QualityLevel): void {
    const dprCap = quality === 'high' ? 1.5 : quality === 'medium' ? 1.25 : 1.0;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));

    const shadowsOn = quality !== 'low';
    this.renderer.shadowMap.enabled = shadowsOn;
    const sun = this.bundle.track.sunLight;
    sun.castShadow = shadowsOn;
    const mapSize = quality === 'high' ? 2048 : 1024;
    if (shadowsOn && sun.shadow.mapSize.width !== mapSize) {
      sun.shadow.mapSize.set(mapSize, mapSize);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
    }
    this.renderer.shadowMap.needsUpdate = true;

    for (const rig of this.bundle.carRigs.values()) {
      rig.root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          obj.castShadow = shadowsOn;
        }
      });
    }

    this.bundle.effects.setQuality(quality);
  }

  update(rawDt: number): void {
    const dt = Math.min(rawDt, 0.05);
    const player = this.getPlayerState();
    const playerSpec = CAR_SPECS[player.carId];
    const playerRig = this.bundle.carRigs.get(player.id)!;

    if (this.phase === 'paused') {
      // Still render static frame cleanly so resize / quality changes show live
      this.renderer.render(this.bundle.scene, this.cameraRig.camera);
      return;
    }

    this.envTime += dt;

    if (this.phase === 'countdown') {
      this.countdownTimer -= dt;
      const elapsed = COUNTDOWN_DURATION - this.countdownTimer;
      const litRed = Math.min(5, Math.max(0, Math.floor(elapsed / 0.55) + 1));

      if (litRed > this.lastCountdownBeepIdx && litRed <= 5 && this.countdownTimer > 0) {
        this.lastCountdownBeepIdx = litRed;
        this.sound.playCountdownTone(false);
      }

      // Allow revving engine cleanly on grid before green light!
      const gridInput = this.input.sample(dt);
      const targetRev =
        playerSpec.physics.idleRpm +
        gridInput.throttle * (playerSpec.physics.redlineRpm * 0.72 - playerSpec.physics.idleRpm);
      player.rpm += (targetRev - player.rpm) * (1 - Math.exp(-10 * dt));
      player.throttle = gridInput.throttle;
      player.brake = 1; // held on launch brake
      playerRig.setBrakeIntensity(0.9);

      if (this.countdownTimer <= 0) {
        this.phase = 'racing';
        this.goBannerTimer = 1.05;
        this.bundle.track.setStartLights(5, true);
        this.hud.setCountdown(true, 5, true, 'СТАРТ!');
        this.sound.playCountdownTone(true);
      } else {
        const displayNum = Math.ceil(this.countdownTimer);
        this.bundle.track.setStartLights(litRed, false);
        this.hud.setCountdown(true, litRed, false, String(Math.max(1, displayNum)));
      }

      this.sound.update(player, playerSpec, this.bundle.track.definition.atmosphere.wetness, dt);
      this.cameraRig.update(playerRig, player, dt, 'countdown');
    } else {
      // Racing or Finished (during finished, AI takes over player car gently for cool victory roll-out)
      if (this.goBannerTimer > 0) {
        this.goBannerTimer -= dt;
        if (this.goBannerTimer <= 0) {
          this.hud.setCountdown(false, 0, false, '');
        }
      }

      const playerInput =
        this.phase === 'racing'
          ? this.input.sample(dt)
          : { throttle: 0.18, brake: 0, steer: 0, handbrake: false };

      this.accumulator += dt;
      let maxPlayerImpact = 0;

      const roadGrip = this.bundle.track.definition.atmosphere.roadGripMultiplier;

      while (this.accumulator >= FIXED_DT) {
        this.accumulator -= FIXED_DT;
        if (this.phase === 'racing') {
          this.raceElapsed += FIXED_DT;
        }

        for (let i = 0; i < this.bundle.carStates.length; i++) {
          const st = this.bundle.carStates[i];
          const spec = CAR_SPECS[st.carId];

          let carInput = playerInput;
          if (!st.isPlayer) {
            const ai = this.bundle.aiControllers.get(st.id);
            carInput = ai
              ? ai.computeInput(st, spec, this.bundle.spline, this.bundle.carStates, roadGrip, FIXED_DT)
              : { throttle: 0.4, brake: 0, steer: 0, handbrake: false };
          } else if (this.phase === 'finished') {
            // Smooth coasting centered on track after finish
            const latFix = THREE.MathUtils.clamp(-st.lateralOffset * 0.18, -0.5, 0.5);
            carInput = { throttle: st.speedKmh < 75 ? 0.25 : 0, brake: st.speedKmh > 95 ? 0.35 : 0, steer: latFix, handbrake: false };
          }

          stepVehiclePhysics(st, spec, carInput, this.bundle.spline, roadGrip, FIXED_DT);
        }

        resolveCarCollisions(this.bundle.carStates, CAR_SPECS, this.bundle.spline);

        if (player.impactIntensity > maxPlayerImpact) {
          maxPlayerImpact = player.impactIntensity;
        }

        if (this.phase === 'racing') {
          this.updateLapProgressAndStandings();
          this.recordGhostSample(player, FIXED_DT);
        }
      }

      if (maxPlayerImpact > 0.12) {
        this.cameraRig.addImpactShake(maxPlayerImpact);
        this.sound.playImpact(maxPlayerImpact);
      }

      if (player.speedKmh > this.playerTopSpeedKmh) {
        this.playerTopSpeedKmh = player.speedKmh;
      }

      // Sync visual 3D car rigs
      for (const st of this.bundle.carStates) {
        const rig = this.bundle.carRigs.get(st.id);
        if (rig) {
          syncCarRigFromState(rig, st, this.bundle.spline);
        }
      }

      // Update pooled drift smoke, offroad dust/spray, sparks, skidmarks
      this.bundle.effects.update(dt, this.bundle.carStates, CAR_SPECS, this.bundle.spline);

      // Update engine, tire, wind, surface audio
      this.sound.update(
        player,
        playerSpec,
        this.bundle.track.definition.atmosphere.wetness,
        dt
      );

      // Update camera
      this.cameraRig.update(
        playerRig,
        player,
        dt,
        this.phase === 'finished' ? 'finished' : 'racing'
      );
    }

    // Update ghost playback & live delta
    const ghostInfo = this.updateGhostPlayback(player);

    // Update track dynamic shaders (wet lamp reflections, water shimmer, beacons)
    this.bundle.track.updateDynamicMaterials(this.envTime, this.cameraRig.camera.position);

    // Speed vignette subtlety above 160 km/h
    if (this.speedVignetteEl) {
      const vig = THREE.MathUtils.clamp((Math.abs(player.speedKmh) - 150) / 140, 0, 1) * 0.72;
      this.speedVignetteEl.style.opacity = vig.toFixed(3);
    }

    // Update HUD
    this.hud.update({
      dt,
      mode: this.bundle.mode,
      totalLaps: this.bundle.totalLaps,
      player,
      allCars: this.bundle.carStates,
      currentLapTime: Math.max(0, this.raceElapsed - player.lapStartTime),
      bestLapTime: this.bestSessionLap ?? this.personalBestLap,
      ghostDeltaSec: ghostInfo.deltaSec,
      ghostMarker: ghostInfo.marker,
      redlineRpm: playerSpec.physics.redlineRpm,
      idleRpm: playerSpec.physics.idleRpm,
    });

    this.renderer.render(this.bundle.scene, this.cameraRig.camera);
  }

  private updateLapProgressAndStandings(): void {
    const totalLaps = this.bundle.totalLaps;

    for (const st of this.bundle.carStates) {
      const prevT = this.prevSplineT.get(st.id) ?? st.splineT;
      let deltaT = st.splineT - prevT;
      if (deltaT < -0.5) deltaT += 1;
      else if (deltaT > 0.5) deltaT -= 1;

      st.totalProgress += deltaT;
      this.prevSplineT.set(st.id, st.splineT);

      if (!st.finished && st.totalProgress >= st.lap) {
        const lapTime = Math.max(5, this.raceElapsed - st.lapStartTime);
        st.lapTimes.push(lapTime);
        st.lapStartTime = this.raceElapsed;

        if (st.isPlayer) {
          this.handlePlayerLapComplete(st, lapTime, totalLaps);
        }

        if (st.lap >= totalLaps) {
          st.finished = true;
          st.finishTime = this.raceElapsed;
          if (st.isPlayer) {
            this.finishRace(st);
          }
        } else {
          st.lap += 1;
        }
      }
    }

    // Sort standings: finished first by finishTime, then racing by descending totalProgress
    const sorted = [...this.bundle.carStates].sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.totalProgress - a.totalProgress;
    });
    for (let i = 0; i < sorted.length; i++) {
      sorted[i].position = i + 1;
    }
  }

  private handlePlayerLapComplete(player: CarPhysicsState, lapTime: number, totalLaps: number): void {
    if (this.bestSessionLap === null || lapTime < this.bestSessionLap) {
      this.bestSessionLap = lapTime;
    }

    const res = saveLapRecord(
      this.bundle.trackId,
      lapTime,
      player.carId,
      this.currentLapRecording.length > 10 ? this.currentLapRecording : undefined
    );

    if (res.isNewBestLap) {
      this.personalBestLap = lapTime;
      this.isNewRecordThisSession = true;
      if (this.currentLapRecording.length > 10) {
        this.activeGhostSamples = [...this.currentLapRecording];
      }
      this.hud.showToast(`Личный рекорд круга: ${lapTime.toFixed(2)} с!`, true, 2.8);
      this.sound.playLapChime(true);
    } else if (player.lap < totalLaps) {
      const nextLap = player.lap + 1;
      const msg = nextLap === totalLaps ? 'Финальный круг!' : `Круг ${nextLap} / ${totalLaps}`;
      this.hud.showToast(msg, false, 2.1);
      this.sound.playLapChime(false);
    }

    this.currentLapRecording = [];
    this.ghostRecordAccum = 0;
  }

  private recordGhostSample(player: CarPhysicsState, dt: number): void {
    if (player.totalProgress < 0) return;
    this.ghostRecordAccum += dt;
    if (this.ghostRecordAccum >= 0.14) {
      this.ghostRecordAccum = 0;
      this.currentLapRecording.push({
        t: this.raceElapsed - player.lapStartTime,
        x: player.x,
        y: player.y,
        z: player.z,
        yaw: player.yaw,
        pitch: player.pitch,
        roll: player.roll,
        splineT: player.splineT,
      });
    }
  }

  private updateGhostPlayback(player: CarPhysicsState): {
    deltaSec: number | null;
    marker: { x: number; z: number; yaw: number; visible: boolean } | null;
  } {
    const samples = this.activeGhostSamples;
    const ghostRig = this.bundle.ghostRig;
    if (this.bundle.mode !== 'time_trial' || !samples || samples.length < 2 || this.phase !== 'racing') {
      if (ghostRig) ghostRig.root.visible = false;
      return { deltaSec: null, marker: null };
    }

    const lapElapsed = Math.max(0, this.raceElapsed - player.lapStartTime);
    const lastSample = samples[samples.length - 1];

    // Binary/linear scan for current ghost pose by time
    let idx = 0;
    while (idx < samples.length - 2 && samples[idx + 1].t < lapElapsed) {
      idx++;
    }
    const a = samples[idx];
    const b = samples[idx + 1];
    const span = Math.max(0.0001, b.t - a.t);
    const alpha = THREE.MathUtils.clamp((lapElapsed - a.t) / span, 0, 1);

    const gx = THREE.MathUtils.lerp(a.x, b.x, alpha);
    const gy = THREE.MathUtils.lerp(a.y, b.y, alpha);
    const gz = THREE.MathUtils.lerp(a.z, b.z, alpha);
    let dyaw = b.yaw - a.yaw;
    while (dyaw > Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    const gyaw = a.yaw + dyaw * alpha;

    const visible = lapElapsed <= lastSample.t + 0.5 && player.totalProgress >= 0;
    if (ghostRig) {
      ghostRig.root.visible = visible;
      if (visible) {
        ghostRig.root.position.set(gx, gy, gz);
        ghostRig.root.rotation.set(0, gyaw, 0);
        ghostRig.chassis.rotation.x = THREE.MathUtils.lerp(a.pitch, b.pitch, alpha);
        ghostRig.chassis.rotation.z = THREE.MathUtils.lerp(a.roll, b.roll, alpha);
      }
    }

    // Live delta vs ghost at player's current splineT
    let deltaSec: number | null = null;
    if (player.totalProgress > 0.02) {
      const targetT = player.splineT;
      for (let i = 0; i < samples.length - 1; i++) {
        const s0 = samples[i];
        const s1 = samples[i + 1];
        if (s0.splineT <= targetT && s1.splineT >= targetT && s1.splineT - s0.splineT < 0.25) {
          const f = (targetT - s0.splineT) / Math.max(0.0001, s1.splineT - s0.splineT);
          const ghostTimeAtPlayerT = THREE.MathUtils.lerp(s0.t, s1.t, f);
          deltaSec = lapElapsed - ghostTimeAtPlayerT;
          break;
        }
      }
    }

    return {
      deltaSec,
      marker: { x: gx, z: gz, yaw: gyaw, visible },
    };
  }

  private finishRace(player: CarPhysicsState): void {
    this.phase = 'finished';
    this.input.setDrivingEnabled(false);

    const raceRec = saveRaceRecord(this.bundle.trackId, player.finishTime, player.carId);

    const sorted = [...this.bundle.carStates].sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.totalProgress - a.totalProgress;
    });

    const standings: StandingsEntry[] = sorted.map((st, idx) => ({
      id: st.id,
      displayName: st.displayName,
      carName: CAR_SPECS[st.carId].name,
      carId: st.carId,
      isPlayer: st.isPlayer,
      position: idx + 1,
      finished: st.finished,
      finishTime: st.finishTime,
      bestLap: st.lapTimes.length > 0 ? Math.min(...st.lapTimes) : null,
      totalProgress: st.totalProgress,
    }));

    const isWin = this.bundle.mode === 'race' ? player.position === 1 : this.isNewRecordThisSession;
    this.sound.playFinishFanfare(isWin);

    this.onFinish({
      mode: this.bundle.mode,
      trackId: this.bundle.trackId,
      carId: player.carId,
      position: player.position,
      totalCars: this.bundle.carStates.length,
      totalTimeSec: player.finishTime,
      bestLapSec: this.bestSessionLap,
      lapTimes: [...player.lapTimes],
      topSpeedKmh: this.playerTopSpeedKmh,
      isNewBestLap: this.isNewRecordThisSession,
      previousBestLapSec: this.recordBaselineLap,
      isNewBestRace: raceRec.isNewBestRace,
      standings,
    });
  }

  /**
   * Read-only telemetry snapshot for debugging & verification.
   */
  getTelemetrySnapshot() {
    const player = this.getPlayerState();
    const frameNow = this.bundle.spline.getFrameAtS(player.splineS);
    const frameAhead = this.bundle.spline.getFrameAtS(player.splineS + 38);
    const targetYaw = Math.atan2(frameAhead.tangent.x, frameAhead.tangent.z);
    let headingError = targetYaw - player.yaw;
    while (headingError > Math.PI) headingError -= Math.PI * 2;
    while (headingError < -Math.PI) headingError += Math.PI * 2;

    return {
      phase: this.phase,
      cameraMode: this.cameraRig.mode,
      trackId: this.bundle.trackId,
      carId: player.carId,
      mode: this.bundle.mode,
      lap: player.lap,
      totalLaps: this.bundle.totalLaps,
      position: player.position,
      speedKmh: Math.round(player.speedKmh),
      gear: player.gear,
      rpm: Math.round(player.rpm),
      totalProgress: Number(player.totalProgress.toFixed(4)),
      raceElapsed: Number(this.raceElapsed.toFixed(2)),
      surface: player.surface,
      driftIntensity: Number(player.driftIntensity.toFixed(2)),
      lateralOffset: Number(player.lateralOffset.toFixed(2)),
      headingError: Number(headingError.toFixed(3)),
      upcomingCurvature: Number(frameAhead.curvature.toFixed(4)),
      roadWidth: Number(frameNow.width.toFixed(2)),
      x: Number(player.x.toFixed(2)),
      y: Number(player.y.toFixed(2)),
      z: Number(player.z.toFixed(2)),
    };
  }

  dispose(): void {
    this.sound.stopAll();
    this.hud.setVisible(false);
    if (this.speedVignetteEl) {
      this.speedVignetteEl.style.opacity = '0';
    }
    this.bundle.dispose();
  }
}
