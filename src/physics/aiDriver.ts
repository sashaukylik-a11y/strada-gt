import * as THREE from 'three';
import type { CarId, CarPhysicsState, CarSpec, InputState } from '../types';
import type { TrackFrame, TrackSpline } from '../core/spline';

export interface AIOpponentConfig {
  id: string;
  displayName: string;
  carId: CarId;
  primaryColor: string;
  accentColor: string;
  skill: number;        // 0.86..0.99
  aggression: number;   // 0..1
  preferredLine: number; // -0.5..+0.5 normalized lateral preference
}

export const AI_ROSTER: AIOpponentConfig[] = [
  {
    id: 'ai-rossi',
    displayName: 'M. ROSSI',
    carId: 'magnum',
    primaryColor: '#d92638',
    accentColor: '#f4f6f9',
    skill: 0.99,
    aggression: 0.84,
    preferredLine: -0.14,
  },
  {
    id: 'ai-takahashi',
    displayName: 'K. TAKAHASHI',
    carId: 'veloce',
    primaryColor: '#1976d2',
    accentColor: '#ffd54f',
    skill: 0.96,
    aggression: 0.72,
    preferredLine: 0.12,
  },
  {
    id: 'ai-lindqvist',
    displayName: 'A. LINDQVIST',
    carId: 'strada',
    primaryColor: '#eef2f6',
    accentColor: '#00bfa5',
    skill: 0.93,
    aggression: 0.64,
    preferredLine: -0.06,
  },
  {
    id: 'ai-moreau',
    displayName: 'L. MOREAU',
    carId: 'magnum',
    primaryColor: '#ff6d3b',
    accentColor: '#1c2430',
    skill: 0.90,
    aggression: 0.78,
    preferredLine: 0.18,
  },
  {
    id: 'ai-kowalski',
    displayName: 'E. KOWALSKI',
    carId: 'veloce',
    primaryColor: '#2e9e4f',
    accentColor: '#e8f5e9',
    skill: 0.86,
    aggression: 0.56,
    preferredLine: -0.20,
  },
];

const GRAVITY = 9.81;
const LOOKAHEAD_DISTANCES = [12, 24, 42, 68, 100, 145];

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function wrapAngle(a: number): number {
  let r = a;
  while (r > Math.PI) r -= Math.PI * 2;
  while (r < -Math.PI) r += Math.PI * 2;
  return r;
}

function createScratchFrame(): TrackFrame {
  return {
    s: 0,
    t: 0,
    position: new THREE.Vector3(),
    tangent: new THREE.Vector3(),
    up: new THREE.Vector3(),
    right: new THREE.Vector3(),
    bank: 0,
    width: 12,
    curvature: 0,
  };
}

export class AIDriverController {
  readonly config: AIOpponentConfig;

  private overtakeOffset = 0;
  private overtakeTarget = 0;
  private overtakeHoldTimer = 0;
  private steerSmoothed = 0;
  private stuckTimer = 0;
  private reverseRecoveryTimer = 0;
  private reverseSteerDir = 1;
  private paceNoisePhase = 0;

  private readonly frameScratch = createScratchFrame();
  private readonly framePrevScratch = createScratchFrame();
  private readonly frameNextScratch = createScratchFrame();
  private readonly aimFrameScratch = createScratchFrame();

  /**
   * Computes exact signed horizontal curvature (1/R in rad/m, >0 left, <0 right)
   * directly from spline tangents across a 12m chord so cornering speed physics is exact.
   */
  private sampleTrueCurvature(spline: TrackSpline, s: number): number {
    const span = 6.0;
    const f0 = spline.getFrameAtS(s - span, this.framePrevScratch);
    const f1 = spline.getFrameAtS(s + span, this.frameNextScratch);
    const x0 = f0.tangent.x;
    const z0 = f0.tangent.z;
    const len0 = Math.hypot(x0, z0) || 1;
    const x1 = f1.tangent.x;
    const z1 = f1.tangent.z;
    const len1 = Math.hypot(x1, z1) || 1;
    const nx0 = x0 / len0;
    const nz0 = z0 / len0;
    const nx1 = x1 / len1;
    const nz1 = z1 / len1;
    const crossY = nz0 * nx1 - nx0 * nz1;
    const dot = clamp(nx0 * nx1 + nz0 * nz1, -1, 1);
    return Math.atan2(crossY, dot) / (span * 2);
  }

  constructor(config: AIOpponentConfig) {
    this.config = config;
    // Deterministic phase offset per driver so pack rhythm feels organic
    let hash = 0;
    for (let i = 0; i < config.id.length; i++) {
      hash = (hash * 31 + config.id.charCodeAt(i)) | 0;
    }
    this.paceNoisePhase = (Math.abs(hash) % 628) * 0.01;
  }

  reset(): void {
    this.overtakeOffset = 0;
    this.overtakeTarget = 0;
    this.overtakeHoldTimer = 0;
    this.steerSmoothed = 0;
    this.stuckTimer = 0;
    this.reverseRecoveryTimer = 0;
    this.reverseSteerDir = 1;
  }

  computeInput(
    state: CarPhysicsState,
    spec: CarSpec,
    spline: TrackSpline,
    allCars: CarPhysicsState[],
    roadGripMultiplier: number,
    dt: number
  ): InputState {
    const safeDt = clamp(dt, 0.001, 0.05);
    this.paceNoisePhase += safeDt * 0.28;

    const phys = spec.physics;
    const dims = spec.dimensions;
    const skill = clamp(this.config.skill, 0.75, 1.0);
    const vMax = Math.max(45, phys.maxSpeedKmh / 3.6);
    const totalLen = spline.totalLength;

    // --- 1. Stuck / Reverse Recovery ---
    if (this.reverseRecoveryTimer > 0) {
      this.reverseRecoveryTimer = Math.max(0, this.reverseRecoveryTimer - safeDt);
      return {
        throttle: 0,
        brake: 0.85,
        steer: this.reverseSteerDir * 0.85,
        handbrake: false,
      };
    }

    const absSpeed = Math.abs(state.speed);
    if ((absSpeed < 1.8 && state.throttle > 0.3) || state.wrongWay) {
      this.stuckTimer += safeDt;
      if (this.stuckTimer > 1.35) {
        this.stuckTimer = 0;
        this.reverseRecoveryTimer = 0.85;
        // Steer rear away from whichever barrier we are closer to
        this.reverseSteerDir = state.lateralOffset >= 0 ? -1 : 1;
        return {
          throttle: 0,
          brake: 0.85,
          steer: this.reverseSteerDir * 0.85,
          handbrake: false,
        };
      }
    } else {
      this.stuckTimer = Math.max(0, this.stuckTimer - safeDt * 2.0);
    }

    // --- 2. Gentle Competitive Pace Modulation ---
    // Keeps races close and thrilling without unfair rubber-banding near the finish
    let paceMultiplier = 0.86 + 0.14 * skill;
    let playerCar: CarPhysicsState | null = null;
    for (let i = 0; i < allCars.length; i++) {
      if (allCars[i].isPlayer) {
        playerCar = allCars[i];
        break;
      }
    }
    if (playerCar && !playerCar.finished && !state.finished) {
      const gapMeters = (state.totalProgress - playerCar.totalProgress) * totalLen;
      const laps = spline.definition.laps || 3;
      const distToFinish = Math.max(0, (laps - state.totalProgress) * totalLen);
      if (distToFinish > 180) {
        if (gapMeters > 55) {
          // Slightly ease off if far ahead of player (max -7.5%)
          const ease = clamp((gapMeters - 55) / 240, 0, 1) * 0.075;
          paceMultiplier *= 1 - ease;
        } else if (gapMeters < -60) {
          // Mild focused push if far behind player (max +5%, never exceeds car physics)
          const push = clamp((-gapMeters - 60) / 240, 0, 1) * 0.05;
          paceMultiplier *= 1 + push;
        }
      }
    }
    // Natural human-like subtle lap rhythm variation (+/- 1.2%)
    paceMultiplier *= 1 + Math.sin(this.paceNoisePhase) * 0.012;

    // --- 3. Multi-Point Curvature Lookahead Speed Planning ---
    const currFrame = spline.getFrameAtS(state.splineS, this.frameScratch);
    const halfWidth = currFrame.width * 0.5;
    const safeEdge = Math.max(1.8, halfWidth - dims.width * 0.62);

    // Account for downhill slope when computing braking envelope (crucial on Alpine Pass!)
    const downhillPenalty = Math.max(0, -currFrame.tangent.y) * GRAVITY * 1.1;
    const brakeDecel = Math.max(
      6.0,
      clamp(phys.brakeForce / Math.max(700, phys.mass), 8.5, 19.0) *
        roadGripMultiplier *
        (0.62 + 0.13 * skill) -
        downhillPenalty
    );

    const downforceBonus =
      phys.downforce > 1.2
        ? clamp((phys.downforce * state.speed * state.speed) / (phys.mass * GRAVITY), 0, 0.34)
        : clamp(phys.downforce * Math.pow(state.speed / 75, 2), 0, 0.34);

    // Stay cleanly inside physical tire peak so high-skill AI (especially heavy Magnum V10)
    // hits apexes cleanly without washing into outer barriers
    const baseCornerMu =
      (phys.cornerGrip + downforceBonus * 0.82) *
      roadGripMultiplier *
      (0.84 + 0.14 * skill) *
      clamp(paceMultiplier, 0.85, 1.03);

    let targetSpeed = vMax * clamp(paceMultiplier, 0.88, 1.02);
    let weightedCurvature = 0;

    for (let i = 0; i < LOOKAHEAD_DISTANCES.length; i++) {
      const dist = LOOKAHEAD_DISTANCES[i];
      const f = spline.getFrameAtS(state.splineS + dist, this.frameScratch);
      const trueCurv = this.sampleTrueCurvature(spline, state.splineS + dist);
      const absCurv = Math.abs(trueCurv);

      // Weight near-to-mid curvature for apex line positioning
      if (i === 1) weightedCurvature += trueCurv * 0.58;
      else if (i === 2) weightedCurvature += trueCurv * 0.42;

      if (absCurv > 0.0015) {
        // Account for favorable road banking in corner speed
        const bankAssist =
          Math.sign(trueCurv) * f.bank > 0 ? Math.abs(Math.sin(f.bank)) * 0.95 : -Math.abs(Math.sin(f.bank)) * 0.4;
        const effectiveLatAccel = Math.max(4.5, (baseCornerMu + bankAssist) * GRAVITY);
        const cornerSpeed = Math.sqrt(effectiveLatAccel / absCurv);

        // Kinematic braking envelope: speed allowable right now to decelerate cleanly to cornerSpeed
        const brakingSpan = Math.max(0, dist - 10);
        const allowedNow = Math.sqrt(cornerSpeed * cornerSpeed + 2 * brakeDecel * brakingSpan);
        if (allowedNow < targetSpeed) {
          targetSpeed = allowedNow;
        }
      }
    }

    // Immediate local curvature check so AI doesn't accelerate too early mid-hairpin
    const immCurv = Math.abs(this.sampleTrueCurvature(spline, state.splineS + 6));
    if (immCurv > 0.002) {
      const immSpeed = Math.sqrt((baseCornerMu * 1.06 * GRAVITY) / immCurv);
      if (immSpeed < targetSpeed) targetSpeed = immSpeed;
    }

    // Off-road recovery: moderate speed while rejoining tarmac cleanly
    if (state.offRoad) {
      targetSpeed = Math.min(targetSpeed, Math.max(24, targetSpeed * 0.82));
    }

    // --- 4. Racing Line (Apex-Seeking) + Smooth Overtake / Avoidance ---
    // trueCurv > 0 = LEFT turn -> apex is negative lateral (-safeEdge)
    // trueCurv < 0 = RIGHT turn -> apex is positive lateral (+safeEdge)
    const apexShift = clamp(-weightedCurvature * 78, -1, 1) * safeEdge * 0.74;
    const baseLine = clamp(this.config.preferredLine * safeEdge * 0.38 + apexShift, -safeEdge, safeEdge);

    // Scan neighboring cars for overtake opportunity or side-by-side racing room
    let blockingAhead = false;
    let closeBehindSlowCar = false;
    let closestAheadDist = 999;
    let closestAheadCar: CarPhysicsState | null = null;
    let sidePush = 0;

    for (let i = 0; i < allCars.length; i++) {
      const other = allCars[i];
      if (other.id === state.id) continue;

      // Signed shortest distance along closed circuit (+ ahead, - behind)
      let ds = other.splineS - state.splineS;
      if (ds > totalLen * 0.5) ds -= totalLen;
      if (ds < -totalLen * 0.5) ds += totalLen;

      const dLat = other.lateralOffset - state.lateralOffset;
      const absDLat = Math.abs(dLat);

      // Directly alongside: maintain respectful side clearance to prevent reckless sideswiping
      if (ds > -5.5 && ds < 6.0 && absDLat < 3.1) {
        const pushDir = dLat >= 0 ? -1 : 1; // push away from neighbor
        const urgency = clamp((3.1 - absDLat) / 1.8, 0, 1);
        sidePush += pushDir * urgency * 2.1;
      }

      // Car ahead within overtaking window
      if (ds > 2.5 && ds < 34.0 && ds < closestAheadDist) {
        const closingRate = state.speed - other.speed;
        if (absDLat < 2.85 && (closingRate > -1.5 || ds < 14)) {
          closestAheadDist = ds;
          closestAheadCar = other;
          blockingAhead = true;
        }
      }
    }

    if (this.overtakeHoldTimer > 0) {
      this.overtakeHoldTimer = Math.max(0, this.overtakeHoldTimer - safeDt);
    }

    if (blockingAhead && closestAheadCar) {
      const passMargin = dims.width + 1.35;
      const roomLeft = closestAheadCar.lateralOffset - (-safeEdge);
      const roomRight = safeEdge - closestAheadCar.lateralOffset;

      let chosenLat: number;
      if (roomLeft >= passMargin && roomRight >= passMargin) {
        // Pick the side closer to our natural racing line (or wider side)
        const candLeft = closestAheadCar.lateralOffset - passMargin;
        const candRight = closestAheadCar.lateralOffset + passMargin;
        chosenLat =
          Math.abs(candLeft - baseLine) <= Math.abs(candRight - baseLine)
            ? candLeft
            : candRight;
      } else if (roomLeft >= roomRight) {
        chosenLat = Math.max(-safeEdge, closestAheadCar.lateralOffset - passMargin);
      } else {
        chosenLat = Math.min(safeEdge, closestAheadCar.lateralOffset + passMargin);
      }

      this.overtakeTarget = chosenLat - baseLine;
      this.overtakeHoldTimer = 0.85;

      // If pinned closely behind a slower car without room to pass yet, match speed to avoid ramming
      if (
        closestAheadDist < 11.5 &&
        Math.abs(closestAheadCar.lateralOffset - state.lateralOffset) < dims.width * 0.95 &&
        state.speed > closestAheadCar.speed + 2.5
      ) {
        closeBehindSlowCar = true;
        targetSpeed = Math.min(targetSpeed, Math.max(10, closestAheadCar.speed - 0.8));
      }
    } else if (this.overtakeHoldTimer <= 0) {
      this.overtakeTarget = 0;
    }

    const overtakeLerp = 1 - Math.exp(-3.6 * safeDt);
    this.overtakeOffset = lerp(this.overtakeOffset, this.overtakeTarget, overtakeLerp);

    const desiredLat = clamp(baseLine + this.overtakeOffset + sidePush, -safeEdge, safeEdge);

    // --- 5. Pure-Pursuit Steering Control ---
    const aimDistance = clamp(11.0 + state.speed * 0.32, 11.0, 29.0);
    const aimFrame = spline.getFrameAtS(state.splineS + aimDistance, this.aimFrameScratch);
    const aimRightLen = Math.hypot(aimFrame.right.x, aimFrame.right.z) || 1;
    const targetX = aimFrame.position.x + (aimFrame.right.x / aimRightLen) * desiredLat;
    const targetZ = aimFrame.position.z + (aimFrame.right.z / aimRightLen) * desiredLat;

    const targetYaw = Math.atan2(targetX - state.x, targetZ - state.z);
    const yawError = wrapAngle(targetYaw - state.yaw);

    // Coordinate convention: input.steer < 0 turns LEFT (+yaw); > 0 turns RIGHT (-yaw)
    const steerGain = lerp(2.5, 1.75, clamp(state.speed / 75, 0, 1));
    const yawDamp = 0.22;
    const rawSteer = clamp(-yawError * steerGain + state.yawRate * yawDamp, -1, 1);

    const steerSmoothRate = 1 - Math.exp(-15.0 * safeDt);
    this.steerSmoothed = lerp(this.steerSmoothed, rawSteer, steerSmoothRate);

    // --- 6. Smooth Throttle & Braking Modulation ---
    let throttle = 1.0;
    let brake = 0.0;
    const speedExcess = state.speed - targetSpeed;

    if (speedExcess > 1.2) {
      throttle = 0;
      const aggressionMargin = lerp(11.5, 14.5, this.config.aggression);
      brake = clamp((speedExcess - 0.8) / aggressionMargin, 0.15, 1.0);
      if (closeBehindSlowCar) {
        brake = Math.max(brake, 0.45);
      }
    } else if (speedExcess > -1.8) {
      // Smooth feathering transition near corner limit
      throttle = clamp(1.0 - (speedExcess + 1.8) / 3.2, 0.12, 1.0);
      brake = 0;
    } else {
      throttle = 1.0;
      brake = 0;
    }

    // Subtle traction control modulation when sliding heavily so AI recovers smoothly
    const absSlip = Math.abs(state.slipAngleDeg);
    if (absSlip > 14 && throttle > 0.3) {
      throttle *= clamp(1 - (absSlip - 14) / 26, 0.32, 1.0);
    }

    // Never leave AI stalled if targetSpeed dropped briefly near zero
    if (state.speed < 4 && !closeBehindSlowCar) {
      throttle = Math.max(throttle, 0.75);
      brake = 0;
    }

    return {
      throttle: clamp(throttle, 0, 1),
      brake: clamp(brake, 0, 1),
      steer: clamp(this.steerSmoothed, -1, 1),
      handbrake: false,
    };
  }
}
