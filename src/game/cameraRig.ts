import * as THREE from 'three';
import type { CameraMode, CarPhysicsState, CarRig } from '../types';

const CAMERA_ORDER: CameraMode[] = ['far', 'near', 'hood'];

export const CAMERA_LABELS: Record<CameraMode, string> = {
  far: 'Дальний',
  near: 'Ближний',
  hood: 'Капот',
};

/**
 * Proportion-aware racing camera supporting Far Chase, Near Chase, Hood View,
 * countdown sweep, and finish victory orbit.
 */
export class RaceCameraRig {
  readonly camera: THREE.PerspectiveCamera;
  mode: CameraMode = 'far';

  private currentPos = new THREE.Vector3();
  private currentLookAt = new THREE.Vector3();
  private smoothedYaw = 0;
  private shakeIntensity = 0;
  private shakeTime = 0;
  private initialized = false;
  private orbitAngle = 0.5;
  private baseFov = 58;

  // Scratch objects to avoid per-frame allocations
  private readonly tmpOffset = new THREE.Vector3();
  private readonly tmpLook = new THREE.Vector3();
  private readonly tmpForward = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpUp = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpTargetPos = new THREE.Vector3();
  private readonly tmpTargetLook = new THREE.Vector3();

  constructor(aspect: number) {
    this.camera = new THREE.PerspectiveCamera(this.baseFov, aspect, 0.15, 1600);
  }

  resize(width: number, height: number): void {
    this.camera.aspect = Math.max(0.1, width / Math.max(1, height));
    this.camera.updateProjectionMatrix();
  }

  cycleMode(): CameraMode {
    const idx = CAMERA_ORDER.indexOf(this.mode);
    this.mode = CAMERA_ORDER[(idx + 1) % CAMERA_ORDER.length];
    // Snap smoothly on mode switch so hood/chase switch feels instant & clean
    this.initialized = false;
    return this.mode;
  }

  setMode(mode: CameraMode): void {
    if (this.mode !== mode) {
      this.mode = mode;
      this.initialized = false;
    }
  }

  addImpactShake(intensity: number): void {
    this.shakeIntensity = Math.min(1.0, Math.max(this.shakeIntensity, intensity));
  }

  reset(carRig: CarRig, state: CarPhysicsState): void {
    this.smoothedYaw = state.yaw;
    this.shakeIntensity = 0;
    this.initialized = false;
    this.orbitAngle = 0.55;
    this.update(carRig, state, 0.016, 'racing');
  }

  update(
    carRig: CarRig,
    state: CarPhysicsState,
    dt: number,
    phase: 'countdown' | 'racing' | 'finished'
  ): void {
    const anchors = carRig.cameraAnchors;
    const dims = carRig.spec.dimensions;
    const speedRatio = THREE.MathUtils.clamp(Math.abs(state.speedKmh) / 270, 0, 1);

    // Decay impact shake & add subtle surface/curb vibration
    this.shakeTime += dt * 42;
    this.shakeIntensity = Math.max(0, this.shakeIntensity - dt * 2.6);
    const surfaceShake =
      state.onCurb && Math.abs(state.speedKmh) > 25
        ? 0.06 * speedRatio
        : state.offRoad && Math.abs(state.speedKmh) > 20
          ? 0.09 * speedRatio
          : 0;
    const totalShake = this.shakeIntensity * 0.22 + surfaceShake;

    if (phase === 'finished') {
      // Celebratory hero orbit around player car scaled to car length
      this.orbitAngle += dt * 0.42;
      const radius = dims.length * 1.45 + 1.1;
      const height = dims.height * 1.35 + 0.55;
      this.tmpTargetPos.set(
        state.x + Math.sin(state.yaw + this.orbitAngle) * radius,
        state.y + height,
        state.z + Math.cos(state.yaw + this.orbitAngle) * radius
      );
      this.tmpTargetLook.set(state.x, state.y + dims.height * 0.52, state.z);

      const alpha = 1 - Math.exp(-3.5 * dt);
      this.currentPos.lerp(this.tmpTargetPos, alpha);
      this.currentLookAt.lerp(this.tmpTargetLook, alpha);
      this.camera.position.copy(this.currentPos);
      this.camera.lookAt(this.currentLookAt);
      this.updateFov(50, dt);
      return;
    }

    if (this.mode === 'hood') {
      // Rigidly attached to chassis world transform so pitch, roll, road banking, and hood surface align identically
      carRig.root.updateMatrixWorld(true);
      this.tmpOffset.copy(anchors.hoodOffset);
      this.tmpLook.copy(anchors.hoodLookAt);

      // Transform hood position and look target through chassis matrix so nose dive/roll shows subtly on hood!
      this.tmpTargetPos.copy(this.tmpOffset).applyMatrix4(carRig.chassis.matrixWorld);
      this.tmpTargetLook.copy(this.tmpLook).applyMatrix4(carRig.chassis.matrixWorld);

      // Subtle turn-in horizontal look ahead
      const lateralLookShift = -state.steerAngle * 1.8 * speedRatio;
      this.tmpRight.set(-Math.cos(state.yaw), 0, Math.sin(state.yaw));
      this.tmpTargetLook.addScaledVector(this.tmpRight, lateralLookShift);

      if (totalShake > 0.001) {
        this.tmpTargetPos.y += Math.sin(this.shakeTime * 1.7) * totalShake * 0.35;
        this.tmpTargetPos.x += Math.cos(this.shakeTime * 1.3) * totalShake * 0.25;
      }

      this.currentPos.copy(this.tmpTargetPos);
      this.currentLookAt.copy(this.tmpTargetLook);
      this.camera.position.copy(this.currentPos);
      this.camera.lookAt(this.currentLookAt);

      // Slight FOV expansion with speed for thrilling hood-cam sensation
      const targetFov = 62 + speedRatio * 12;
      this.updateFov(targetFov, dt);
      this.initialized = true;
      return;
    }

    // Chase cameras ('far' & 'near')
    // Smooth angular lag + dramatic drift camera swing so sliding sideways showcases
    // the car's sculpted 3/4 profile, counter-steered wheels, and thick rear tire smoke!
    let yawDiff = state.yaw - this.smoothedYaw;
    while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
    while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;

    const driftLagScale = 1 - Math.min(0.45, state.driftIntensity * 0.42);
    const yawFollowRate = (this.mode === 'near' ? 9.5 : 7.0) * driftLagScale;
    if (!this.initialized) {
      this.smoothedYaw = state.yaw;
    } else {
      this.smoothedYaw += yawDiff * (1 - Math.exp(-yawFollowRate * dt));
    }

    // Blend camera heading toward actual travel vector during drifts so you see clearly through the apex
    let camYaw = this.smoothedYaw;
    let slipSwing = 0;
    if (state.speed > 8) {
      const velYaw = Math.atan2(state.vx, state.vz);
      let velDiff = velYaw - camYaw;
      while (velDiff > Math.PI) velDiff -= Math.PI * 2;
      while (velDiff < -Math.PI) velDiff += Math.PI * 2;
      const clampedVelDiff = THREE.MathUtils.clamp(velDiff, -0.55, 0.55);
      const driftBlend = this.mode === 'near' ? 0.36 : 0.44;
      camYaw += clampedVelDiff * driftBlend;
      // Subtle lateral camera offset toward outside of slide to frame the drifting flank & smoke
      slipSwing = clampedVelDiff * (this.mode === 'far' ? 1.45 : 0.95) * (0.35 + state.driftIntensity * 0.65);
    }

    // Build road-aligned horizontal basis for camera
    this.tmpForward.set(Math.sin(camYaw), 0, Math.cos(camYaw));
    this.tmpRight.set(-Math.cos(camYaw), 0, Math.sin(camYaw));
    this.tmpUp.set(0, 1, 0);

    const baseOffset = this.mode === 'far' ? anchors.farOffset : anchors.nearOffset;
    const baseLook = this.mode === 'far' ? anchors.farLookAt : anchors.nearLookAt;

    // Slight dynamic pull-back at high speed & mild lift on downhill slopes
    const speedPullback = speedRatio * (this.mode === 'far' ? 0.68 : 0.44) + state.driftIntensity * 0.35;
    const slopeElevation = THREE.MathUtils.clamp(-state.roadPitch * 1.4, -0.25, 0.45);

    this.tmpTargetPos
      .set(state.x, state.y, state.z)
      .addScaledVector(this.tmpForward, baseOffset.z - speedPullback)
      .addScaledVector(this.tmpRight, -baseOffset.x + slipSwing)
      .addScaledVector(this.tmpUp, baseOffset.y + slopeElevation);

    // Look ahead into steering & travel direction so corners are always clearly visible
    const lookAheadSide =
      -state.steerAngle * (this.mode === 'far' ? 2.1 : 1.5) * (0.3 + speedRatio * 0.7) -
      slipSwing * 0.4;
    this.tmpTargetLook
      .set(state.x, state.y, state.z)
      .addScaledVector(this.tmpForward, baseLook.z + speedRatio * 2.5)
      .addScaledVector(this.tmpRight, -baseLook.x + lookAheadSide)
      .addScaledVector(this.tmpUp, baseLook.y);

    // Subtle countdown cinematic low sweep settling into chase cam
    if (phase === 'countdown') {
      this.tmpTargetPos.y += 0.28;
    }

    if (!this.initialized) {
      this.currentPos.copy(this.tmpTargetPos);
      this.currentLookAt.copy(this.tmpTargetLook);
      this.initialized = true;
    } else {
      const posAlpha = 1 - Math.exp(-(this.mode === 'near' ? 14 : 11) * dt);
      const lookAlpha = 1 - Math.exp(-15 * dt);
      this.currentPos.lerp(this.tmpTargetPos, posAlpha);
      this.currentLookAt.lerp(this.tmpTargetLook, lookAlpha);
    }

    // Apply micro shake
    this.camera.position.copy(this.currentPos);
    if (totalShake > 0.001) {
      this.camera.position.x += Math.cos(this.shakeTime * 1.9) * totalShake;
      this.camera.position.y += Math.sin(this.shakeTime * 2.3) * totalShake * 0.7;
    }

    // Keep camera above road surface on extreme crests
    const minCamY = state.y + 0.45;
    if (this.camera.position.y < minCamY) {
      this.camera.position.y = minCamY;
    }

    this.camera.lookAt(this.currentLookAt);

    // Speed-sensitive FOV
    const baseModeFov = this.mode === 'far' ? 56 : 60;
    const targetFov = baseModeFov + speedRatio * (this.mode === 'far' ? 13 : 11);
    this.updateFov(targetFov, dt);
  }

  private updateFov(targetFov: number, dt: number): void {
    const nextFov = THREE.MathUtils.lerp(this.camera.fov, targetFov, 1 - Math.exp(-6 * dt));
    if (Math.abs(nextFov - this.camera.fov) > 0.02) {
      this.camera.fov = nextFov;
      this.camera.updateProjectionMatrix();
    }
  }
}
