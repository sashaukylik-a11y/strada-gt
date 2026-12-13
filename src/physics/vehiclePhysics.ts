import * as THREE from 'three';
import type {
  CarId,
  CarPhysicsState,
  CarRig,
  CarSpec,
  InputState,
  SurfaceType,
} from '../types';
import type { TrackFrame, TrackSpline } from '../core/spline';

const GRAVITY = 9.81;
const DEFAULT_GEAR_RATIOS = [3.25, 2.24, 1.64, 1.26, 1.0, 0.82];

// Per-car transient physics helpers (kept outside CarPhysicsState to preserve exact schema)
interface VehicleAuxState {
  shiftCooldown: number;
  shiftCutTimer: number;
  prevSpeed: number;
  longAccelFiltered: number;
  latAccelFiltered: number;
  heaveVel: number;
  curbPhase: number;
  // Dynamic drift state & internal steering
  driftFactor: number;       // 0..1 smooth drift engagement
  driftDir: number;          // +1 = left drift (vLat > 0, tail out right), -1 = right drift
  physicsSteerAngle: number; // actual front steering angle used by tire physics
}

const auxMap = new WeakMap<CarPhysicsState, VehicleAuxState>();

function getAux(state: CarPhysicsState): VehicleAuxState {
  let aux = auxMap.get(state);
  if (!aux) {
    aux = {
      shiftCooldown: 0,
      shiftCutTimer: 0,
      prevSpeed: state.speed,
      longAccelFiltered: 0,
      latAccelFiltered: 0,
      heaveVel: 0,
      curbPhase: 0,
      driftFactor: 0,
      driftDir: 0,
      physicsSteerAngle: state.steerAngle,
    };
    auxMap.set(state, aux);
  }
  return aux;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function wrapAngle(a: number): number {
  let res = a;
  while (res > Math.PI) res -= Math.PI * 2;
  while (res < -Math.PI) res += Math.PI * 2;
  return res;
}

/**
 * Non-linear lateral tire grip factor (Pacejka-inspired):
 * Smooth linear-to-sine rise to peakMu at alphaPeak (~9.2 deg),
 * followed by progressive controllable falloff toward driftMu past peak.
 */
function evalTireLateralMu(
  absAlphaRad: number,
  peakMu: number,
  driftMu: number,
  alphaPeak = 0.165
): number {
  if (absAlphaRad <= 1e-5) return 0;
  if (absAlphaRad <= alphaPeak) {
    return peakMu * Math.sin((absAlphaRad / alphaPeak) * (Math.PI * 0.5));
  }
  const excess = clamp((absAlphaRad - alphaPeak) / 0.45, 0, 1);
  const smooth = excess * (2 - excess);
  return peakMu + (driftMu - peakMu) * smooth;
}

/**
 * Computes normalized weight transfer factor (~0.6..1.6) regardless of whether
 * a spec defines it as a unitless multiplier (~1.0) or raw radian scale (~0.04).
 */
function normalizeWeightFactor(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 1.0;
  if (raw < 0.25) return clamp(raw * 22, 0.5, 1.8);
  return clamp(raw, 0.5, 1.8);
}

/**
 * Computes speed-dependent aerodynamic downforce grip bonus (mu units),
 * resilient to both normalized (0..0.6) and N/(m/s)^2 (1..5) definitions.
 */
function computeDownforceGrip(downforce: number, speed: number, mass: number): number {
  if (!Number.isFinite(downforce) || downforce <= 0) return 0;
  const vSq = speed * speed;
  if (downforce > 1.2) {
    return clamp((downforce * vSq) / (mass * GRAVITY), 0, 0.55);
  }
  const vNorm = speed / 75;
  return clamp(downforce * vNorm * vNorm, 0, 0.55);
}

function getGearRatios(spec: CarSpec): number[] {
  const ratios = spec.physics.gearRatios;
  if (ratios && ratios.length >= 4) return ratios;
  return DEFAULT_GEAR_RATIOS;
}

function getGearMaxSpeed(gear: number, ratios: number[], vMax: number): number {
  const count = ratios.length;
  const idx = clamp(gear - 1, 0, count - 1);
  const topRatio = ratios[count - 1];
  const r = Math.max(ratios[idx], 0.1);
  return vMax * (topRatio / r);
}

export function createCarPhysicsState(params: {
  id: string;
  carId: CarId;
  isPlayer: boolean;
  displayName: string;
  spline: TrackSpline;
  startS: number;
  lateralOffset: number;
}): CarPhysicsState {
  const { id, carId, isPlayer, displayName, spline, startS, lateralOffset } = params;
  const wrappedS = spline.wrapS(startS);
  const frame: TrackFrame = spline.getFrameAtS(wrappedS);
  const rightHorizLen = Math.hypot(frame.right.x, frame.right.z) || 1;
  const rightHx = frame.right.x / rightHorizLen;
  const rightHz = frame.right.z / rightHorizLen;

  const x = frame.position.x + rightHx * lateralOffset;
  const z = frame.position.z + rightHz * lateralOffset;
  const y = frame.position.y + frame.right.y * lateralOffset;
  const yaw = Math.atan2(frame.tangent.x, frame.tangent.z);
  const splineT = wrappedS / spline.totalLength;
  const totalProgress = startS < 0 ? startS / spline.totalLength : splineT;

  const state: CarPhysicsState = {
    id,
    carId,
    isPlayer,
    displayName,
    x,
    y,
    z,
    vx: 0,
    vz: 0,
    yaw,
    yawRate: 0,
    speed: 0,
    speedKmh: 0,
    lateralSpeed: 0,
    steerAngle: 0,
    gear: 1,
    rpm: 1100,
    throttle: 0,
    brake: 0,
    handbrake: false,
    pitch: 0,
    roll: 0,
    heave: 0,
    wheelSpin: 0,
    slipRatio: 0,
    slipAngleDeg: 0,
    driftIntensity: 0,
    surface: 'asphalt',
    onCurb: false,
    offRoad: false,
    splineS: wrappedS,
    splineT,
    lateralOffset,
    roadNormalX: frame.up.x,
    roadNormalY: frame.up.y,
    roadNormalZ: frame.up.z,
    roadPitch: Math.asin(clamp(frame.tangent.y, -0.5, 0.5)),
    roadBank: frame.bank,
    wrongWay: false,
    impactIntensity: 0,
    impactWorldX: x,
    impactWorldY: y,
    impactWorldZ: z,
    scrapeIntensity: 0,
    lap: 1,
    maxProgressOnLap: 0,
    totalProgress,
    lapStartTime: 0,
    lapTimes: [],
    finished: false,
    finishTime: 0,
    position: 1,
  };

  getAux(state);
  return state;
}

export function resetCarToTrack(state: CarPhysicsState, spline: TrackSpline): void {
  const frame = spline.getFrameAtS(state.splineS);
  state.x = frame.position.x;
  state.y = frame.position.y;
  state.z = frame.position.z;
  state.vx = 0;
  state.vz = 0;
  state.yaw = Math.atan2(frame.tangent.x, frame.tangent.z);
  state.yawRate = 0;
  state.speed = 0;
  state.speedKmh = 0;
  state.lateralSpeed = 0;
  state.steerAngle = 0;
  state.gear = 1;
  state.rpm = 1100;
  state.throttle = 0;
  state.brake = 0;
  state.handbrake = false;
  state.pitch = 0;
  state.roll = 0;
  state.heave = 0;
  state.slipRatio = 0;
  state.slipAngleDeg = 0;
  state.driftIntensity = 0;
  state.surface = 'asphalt';
  state.onCurb = false;
  state.offRoad = false;
  state.lateralOffset = 0;
  state.roadNormalX = frame.up.x;
  state.roadNormalY = frame.up.y;
  state.roadNormalZ = frame.up.z;
  state.roadPitch = Math.asin(clamp(frame.tangent.y, -0.5, 0.5));
  state.roadBank = frame.bank;
  state.wrongWay = false;
  state.impactIntensity = 0;
  state.scrapeIntensity = 0;

  const aux = getAux(state);
  aux.shiftCooldown = 0;
  aux.shiftCutTimer = 0;
  aux.prevSpeed = 0;
  aux.longAccelFiltered = 0;
  aux.latAccelFiltered = 0;
  aux.heaveVel = 0;
  aux.driftFactor = 0;
  aux.driftDir = 0;
  aux.physicsSteerAngle = 0;
}

export function stepVehiclePhysics(
  state: CarPhysicsState,
  spec: CarSpec,
  input: InputState,
  spline: TrackSpline,
  roadGripMultiplier: number,
  dt: number
): void {
  const clampedDt = clamp(dt, 0.0005, 0.05);

  // Clear per-step impact spike; decay continuous scrape smoothly across 120Hz substeps
  state.impactIntensity = 0;
  state.scrapeIntensity =
    state.scrapeIntensity > 0.02 ? state.scrapeIntensity * Math.exp(-18 * clampedDt) : 0;

  // Sub-step at >=120Hz for rock-solid tire dynamics and barrier containment
  const substeps = clampedDt > 0.011 ? 2 : 1;
  const subDt = clampedDt / substeps;

  for (let s = 0; s < substeps; s++) {
    stepVehicleSubstep(state, spec, input, spline, roadGripMultiplier, subDt);
  }
}

function stepVehicleSubstep(
  state: CarPhysicsState,
  spec: CarSpec,
  input: InputState,
  spline: TrackSpline,
  roadGripMultiplier: number,
  dt: number
): void {
  const phys = spec.physics;
  const dims = spec.dimensions;
  const aux = getAux(state);

  const throttleIn = clamp(input.throttle, 0, 1);
  const brakeIn = clamp(input.brake, 0, 1);
  const steerIn = clamp(input.steer, -1, 1); // -1 = LEFT, +1 = RIGHT
  const handbrake = Boolean(input.handbrake);

  state.throttle = throttleIn;
  state.brake = brakeIn;
  state.handbrake = handbrake;

  // Orientation basis in world XZ (car local +Z = forward, +X = left, -X = right)
  let forwardX = Math.sin(state.yaw);
  let forwardZ = Math.cos(state.yaw);
  let rightX = -Math.cos(state.yaw);
  let rightZ = Math.sin(state.yaw);

  // Decompose world velocity into car local frame
  let vLong = state.vx * forwardX + state.vz * forwardZ;
  let vLat = state.vx * rightX + state.vz * rightZ; // + along local RIGHT
  const speedAbs = Math.abs(vLong);
  const vMax = Math.max(40, phys.maxSpeedKmh / 3.6);

  // Detect external teleport / race restart via Object.assign and reset transient filters cleanly
  if (Math.abs(vLong - aux.prevSpeed) > 15) {
    aux.prevSpeed = vLong;
    aux.longAccelFiltered = 0;
    aux.latAccelFiltered = 0;
    aux.shiftCooldown = 0;
    aux.shiftCutTimer = 0;
    aux.heaveVel = 0;
    aux.driftFactor = 0;
    aux.driftDir = 0;
    aux.physicsSteerAngle = state.steerAngle;
  }

  // Road surface & frame lookup
  const proj = spline.projectPoint(state.x, state.z, state.splineS);
  const frame = proj.frame;
  const surface: SurfaceType = proj.surface;

  let surfaceGrip = roadGripMultiplier;
  let rollingCoeff = 0.014;
  if (surface === 'curb') {
    surfaceGrip = 0.94 * roadGripMultiplier;
    rollingCoeff = 0.022;
  } else if (surface === 'shoulder') {
    surfaceGrip = 0.62 * Math.min(1.0, roadGripMultiplier + 0.05);
    rollingCoeff = 0.095;
  }

  // Smoothly align road normal for visual pitch/roll & exact slope/banking gravity
  const normalLerp = 1 - Math.exp(-18 * dt);
  state.roadNormalX = lerp(state.roadNormalX, frame.up.x, normalLerp);
  state.roadNormalY = lerp(state.roadNormalY, frame.up.y, normalLerp);
  state.roadNormalZ = lerp(state.roadNormalZ, frame.up.z, normalLerp);
  const nLen = Math.hypot(state.roadNormalX, state.roadNormalY, state.roadNormalZ) || 1;
  state.roadNormalX /= nLen;
  state.roadNormalY /= nLen;
  state.roadNormalZ /= nLen;

  // Project car's heading & right axes onto the banked/sloped road plane for exact gravity components
  const nySafe = Math.max(0.25, state.roadNormalY);
  const fY = -(forwardX * state.roadNormalX + forwardZ * state.roadNormalZ) / nySafe;
  const f3Len = Math.hypot(forwardX, fY, forwardZ) || 1;
  const gravityLong = -GRAVITY * (fY / f3Len); // negative uphill, positive downhill

  const rY = -(rightX * state.roadNormalX + rightZ * state.roadNormalZ) / nySafe;
  const r3Len = Math.hypot(rightX, rY, rightZ) || 1;
  // Subtle banking lateral assist (full gravity component along banked road right)
  const gravityLat = -GRAVITY * (rY / r3Len) * 1.12;

  // --- Gearbox & RPM ---
  const ratios = getGearRatios(spec);
  const gearCount = ratios.length;
  const firstRatio = ratios[0];
  const topRatio = ratios[gearCount - 1];
  const idleRpm = phys.idleRpm || 1000;
  const redlineRpm = phys.redlineRpm || 7800;

  if (aux.shiftCooldown > 0) aux.shiftCooldown = Math.max(0, aux.shiftCooldown - dt);
  if (aux.shiftCutTimer > 0) aux.shiftCutTimer = Math.max(0, aux.shiftCutTimer - dt);

  // Reverse / Forward engagement
  if (state.gear === -1) {
    if (throttleIn > 0.12 && vLong >= -1.2) {
      state.gear = 1;
      aux.shiftCooldown = 0.25;
    }
  } else {
    if (brakeIn > 0.22 && throttleIn < 0.08 && vLong <= 0.75) {
      state.gear = -1;
      aux.shiftCooldown = 0.25;
    }
  }

  let effectiveThrottle = throttleIn;
  let effectiveBrake = brakeIn;
  let reverseDrive = false;

  if (state.gear === -1) {
    if (brakeIn > 0.05 && throttleIn < 0.1) {
      reverseDrive = true;
      effectiveThrottle = brakeIn;
      effectiveBrake = 0;
    } else if (throttleIn > 0.05 && vLong < -0.5) {
      // Pressing throttle while reversing brakes to a stop
      effectiveThrottle = 0;
      effectiveBrake = throttleIn;
    }
  }

  // Compute current gear speed ceiling & RPM
  let targetRpm: number;
  if (state.gear === -1) {
    const revMax = 16.5; // ~59 km/h reverse max
    const revFrac = clamp(Math.abs(Math.min(0, vLong)) / revMax, 0, 1.05);
    targetRpm = lerp(idleRpm + effectiveThrottle * 900, redlineRpm * 0.76, revFrac);
  } else {
    const gearMax = getGearMaxSpeed(state.gear, ratios, vMax);
    const speedRatio = clamp(Math.max(0, vLong) / Math.max(gearMax, 1), 0, 1.08);
    // Clutch engagement blend in 1st gear at low speed
    const clutchBlend = state.gear === 1 ? clamp(vLong / 7.5, 0, 1) : 1;
    const launchRpm = idleRpm + effectiveThrottle * (redlineRpm - idleRpm) * 0.36;
    const drivenRpm = lerp(idleRpm * 1.15, redlineRpm, speedRatio);
    targetRpm = lerp(launchRpm, drivenRpm, clutchBlend);

    // Automatic upshift / downshift with hysteresis
    if (aux.shiftCooldown <= 0) {
      if (state.gear < gearCount && drivenRpm >= redlineRpm * 0.945 && vLong > 6) {
        state.gear += 1;
        aux.shiftCooldown = 0.24;
        // Lighter nimble cars snap gears faster; heavy V10 has a punchy mechanical shift beat
        aux.shiftCutTimer = clamp(0.035 + (phys.mass - 1050) * 0.000055, 0.038, 0.082);
      } else if (state.gear > 1) {
        const lowerGearMax = getGearMaxSpeed(state.gear - 1, ratios, vMax);
        const downshiftThresh = effectiveThrottle > 0.65 ? lowerGearMax * 0.80 : lowerGearMax * 0.68;
        if (vLong < downshiftThresh) {
          state.gear -= 1;
          aux.shiftCooldown = 0.2;
        }
      }
    }
  }

  // Smooth RPM response (snappier on nimble high-revving cars)
  const rpmRate = state.gear === 1 && speedAbs < 5 ? 11 : 18;
  state.rpm = clamp(
    lerp(state.rpm, targetRpm, 1 - Math.exp(-rpmRate * dt)),
    idleRpm * 0.85,
    redlineRpm * 1.02
  );

  // --- Steering Angle (with speed sensitivity, drift authority & countersteer agility) ---
  const speedFrac = clamp(speedAbs / (vMax * 0.96), 0, 1);
  const highSpeedFactor = clamp(phys.highSpeedSteerFactor, 0.16, 0.65);
  const speedSteerScale = lerp(1.0, highSpeedFactor, Math.pow(speedFrac, 0.68));
  const rawMaxSteer = clamp(phys.maxSteerAngle, 0.28, 0.68);
  // input.steer: -1 = LEFT -> targetSteer > 0 (+left); +1 = RIGHT -> targetSteer < 0 (-right)
  let targetSteer = -steerIn * rawMaxSteer * speedSteerScale;

  // Speed-sensitive steering envelope: keeps digital keyboard/touch full-lock right in the
  // front tire's maximum-grip sweet spot across all speeds (never understeer-choked, never twitchy).
  if (vLong > 12) {
    const turnBonus = 0.92 + 0.16 * (phys.turnResponse || 1.0);
    const ackermannNeeded =
      ((phys.cornerGrip * surfaceGrip * GRAVITY * dims.wheelbase) / (vLong * vLong)) * 1.35 * turnBonus;
    const peakSlipAllowance =
      0.105 * turnBonus + (handbrake ? 0.12 : 0) + aux.driftFactor * 0.08;
    const safeGripAngle = clamp(ackermannNeeded + peakSlipAllowance, 0.11, rawMaxSteer);
    // Allow generous counter-steering lock when catching a drift
    const isCounterSteer = targetSteer * vLat < 0;
    const lockCap = isCounterSteer ? Math.max(safeGripAngle * 1.95, 0.38) : safeGripAngle;
    targetSteer = clamp(targetSteer, -lockCap, lockCap);
  }

  const turnResp = clamp(phys.turnResponse || 1.0, 0.6, 1.8);
  const isReturning =
    Math.abs(targetSteer) < Math.abs(aux.physicsSteerAngle) ||
    targetSteer * aux.physicsSteerAngle < 0;
  const steerRate = isReturning ? 8.2 + 2.8 * turnResp : 4.6 + 2.6 * turnResp;
  const maxSteerDelta = steerRate * dt;
  const steerDiff = targetSteer - aux.physicsSteerAngle;
  aux.physicsSteerAngle += clamp(steerDiff, -maxSteerDelta, maxSteerDelta);

  // --- Dynamic Drift State (Smooth Initiation, Sustained Power-Slide & Crisp Exit) ---
  const isFR = spec.drivetrain === 'FR';
  const isAWD = spec.drivetrain === 'AWD';
  const carDriftEase = isFR ? 1.22 : isAWD ? 0.98 : 0.94;
  // Per-car peak controllable drift angles (calibrated to crisp 18-36 deg sweet spot, zero spinouts!)
  const targetDriftMaxRad = isFR
    ? handbrake
      ? 0.56 // ~32 deg target (soft cushion caps ~35-36 deg)
      : 0.45 // ~26 deg natural muscle RWD power-slide
    : isAWD
      ? handbrake
        ? 0.49 // ~28 deg target (cushion caps ~31-32 deg)
        : 0.43 // ~24.5 deg balanced AWD power-slide
      : handbrake
        ? 0.48 // ~27.5 deg target (cushion caps ~31 deg)
        : 0.41; // ~23.5 deg nimble mid-engine slide

  const preBodySlipRad = speedAbs > 2.5 ? Math.atan2(vLat, Math.max(speedAbs, 2.5)) : 0;
  const preAbsBodySlip = Math.abs(preBodySlipRad);
  const steerCmdDir = -steerIn; // +1 = LEFT, -1 = RIGHT
  const absSteerIn = Math.abs(steerIn);

  if (vLong > 7.5 && !reverseDrive) {
    const hbDriftTrigger = handbrake && absSteerIn > 0.12 && vLong > 8.0;
    // Natural FR throttle oversteer (Magnum V10!) & aggressive brake-flick initiation
    const frPowerOversteerTrigger =
      isFR &&
      effectiveThrottle > 0.82 &&
      absSteerIn > 0.78 &&
      vLong > 16.0 &&
      preAbsBodySlip > 0.12;
    const brakeFlickTrigger =
      effectiveBrake > 0.42 &&
      absSteerIn > 0.76 &&
      vLong > 19.0 &&
      preAbsBodySlip > 0.145;
    // Veloce (MR) & Strada (AWD) stay pure crisp grip until Space or a genuine high-slip flick (>13 deg)
    const highSlipCornerTrigger =
      preAbsBodySlip > (isFR ? 0.18 : 0.235) &&
      absSteerIn > 0.62 &&
      vLong > 14.0 &&
      (effectiveThrottle > 0.55 || effectiveBrake > 0.35);

    if (hbDriftTrigger) {
      // Fast, responsive handbrake drift initiation (a quick 0.2-0.3s tap cleanly kicks the tail out!)
      aux.driftFactor = clamp(aux.driftFactor + dt * 6.5 * carDriftEase, 0, 1);
      if (preAbsBodySlip > 0.14 && steerCmdDir * Math.sign(preBodySlipRad) > -0.45) {
        aux.driftDir = Math.sign(preBodySlipRad);
      } else {
        aux.driftDir = Math.sign(steerCmdDir);
      }
    } else if (frPowerOversteerTrigger || brakeFlickTrigger || highSlipCornerTrigger) {
      const buildRate = frPowerOversteerTrigger ? 3.2 : brakeFlickTrigger ? 3.0 : 2.4;
      const targetNatural = frPowerOversteerTrigger ? 0.76 : 0.72;
      aux.driftFactor = lerp(
        aux.driftFactor,
        Math.max(aux.driftFactor, targetNatural),
        1 - Math.exp(-buildRate * dt)
      );
      aux.driftDir =
        preAbsBodySlip > 0.08 ? Math.sign(preBodySlipRad) : Math.sign(steerCmdDir);
    } else if (aux.driftFactor > 0.005) {
      // Sustain while steering on throttle, OR smoothly unwind & hook up when releasing steer / counter-steering!
      if (preAbsBodySlip > 0.095) {
        aux.driftDir = Math.sign(preBodySlipRad);
      }
      const activeDir = aux.driftDir || (preAbsBodySlip > 0.05 ? Math.sign(preBodySlipRad) : 0);
      const steerWithDrift = steerCmdDir * activeDir; // +1 into drift, 0 neutral, -1 counter-steer

      if (effectiveThrottle > 0.30 && preAbsBodySlip > 0.11 && vLong > 9.0) {
        if (steerWithDrift > 0.15) {
          // Holding throttle + steering into turn sustains a flowing long power-slide!
          const sustainTarget = clamp(0.64 + 0.32 * steerWithDrift * carDriftEase, 0.52, 0.94);
          aux.driftFactor = lerp(aux.driftFactor, sustainTarget, 1 - Math.exp(-4.0 * dt));
        } else if (steerWithDrift > -0.15) {
          // Neutral steer on throttle: smoothly unwinds & hooks up cleanly onto the exit straight!
          aux.driftFactor = Math.max(0, aux.driftFactor - dt * 1.95);
        } else {
          // Counter-steering opposite the drift: rapid crisp recovery onto straight or S-bend switch
          aux.driftFactor = Math.max(0, aux.driftFactor - dt * (3.0 + 1.8 * Math.abs(steerWithDrift)));
        }
      } else {
        // Off throttle or straightened out: clean progressive grip hook-up
        const exitRate = preAbsBodySlip < 0.10 ? 5.0 : 2.8;
        aux.driftFactor = Math.max(0, aux.driftFactor - dt * exitRate);
      }
    }
  } else {
    aux.driftFactor = Math.max(0, aux.driftFactor - dt * 5.8);
    if (aux.driftFactor <= 0.01) aux.driftDir = 0;
  }

  // --- Longitudinal Forces (Engine, Calibrated Aero Drag, Brakes, Rolling Resistance) ---
  const mass = Math.max(700, phys.mass);
  const rpmFrac = clamp((state.rpm - idleRpm) / Math.max(1, redlineRpm - idleRpm), 0, 1);
  const torqueCurve = 0.78 + 0.27 * Math.sin(rpmFrac * Math.PI * 0.86);

  let driveForce = 0;
  const shiftMult = aux.shiftCutTimer > 0 ? 0.28 : 1.0;

  // Reference top-gear drive force for exact vMax equilibrium calibration on flat asphalt
  const topGearForceFactor = lerp(0.38, 1.0, clamp(topRatio / firstRatio, 0.2, 1.0));
  const topGearFullForce = phys.engineForce * topGearForceFactor * 0.87;
  const flatRollingAtVmax = 0.014 * mass * GRAVITY;
  const calibratedAeroCoeff = Math.max(
    0.15,
    (topGearFullForce - flatRollingAtVmax) / (vMax * vMax)
  );
  // Subtle coasting blend with spec.physics.aeroDrag while preserving accurate vMax target
  const aeroCoeff =
    phys.aeroDrag > 0.05 && phys.aeroDrag < 3.5
      ? lerp(calibratedAeroCoeff, phys.aeroDrag, 0.06)
      : calibratedAeroCoeff;

  if (reverseDrive) {
    const revSpeed = Math.max(0, -vLong);
    const revLimiter = revSpeed < 16 ? 1 - (revSpeed / 18) : 0;
    driveForce = -phys.engineForce * 0.44 * effectiveThrottle * Math.max(0, revLimiter);
  } else if (state.gear >= 1 && effectiveThrottle > 0.001) {
    const currRatio = ratios[clamp(state.gear - 1, 0, gearCount - 1)];
    const gearForceFactor = lerp(0.38, 1.0, clamp(currRatio / firstRatio, 0.2, 1.0));
    // Soft rev limiter just past flat top speed (allows authentic downhill overspeed up to +6%)
    const speedOvershoot = vLong > vMax * 1.005 ? clamp(1 - (vLong - vMax * 1.005) / (vMax * 0.075), 0, 1) : 1;
    driveForce = phys.engineForce * gearForceFactor * torqueCurve * effectiveThrottle * shiftMult * speedOvershoot;

    // Traction-limit drive force to realistic tire grip on surface (heavy V10 on wet road feels wheelspin!)
    const driveAxleFrac = isAWD ? 0.98 : spec.drivetrain === 'MR' ? 0.68 : 0.64;
    const maxTractionForce = mass * GRAVITY * phys.cornerGrip * surfaceGrip * driveAxleFrac * 1.42;
    if (driveForce > maxTractionForce) {
      driveForce = lerp(maxTractionForce, driveForce, 0.36);
    }
  }

  // Dynamic longitudinal weight transfer (realistic CG height/wheelbase ratio + tire load sensitivity)
  const pitchFactor = normalizeWeightFactor(phys.weightTransferPitch);
  const frontLoadFrac = clamp(0.49 - aux.longAccelFiltered * 0.0068 * pitchFactor, 0.41, 0.59);
  const rearLoadFrac = 1.0 - frontLoadFrac;

  // Aero downforce adds speed-proportional grip
  const downforceMu = computeDownforceGrip(phys.downforce, speedAbs, mass);
  const basePeakMu = (phys.cornerGrip + downforceMu) * surfaceGrip;
  const baseDriftMu = (phys.driftGrip + downforceMu * 0.65) * surfaceGrip;

  // Braking & Handbrake forces
  let brakeLongForce = 0;
  let brakeSlip = 0;
  if (effectiveBrake > 0.001 && speedAbs > 0.15) {
    const brakeDir = -Math.sign(vLong);
    // Max braking capped by tire friction circle (subtle ABS threshold)
    const maxTireBrake = mass * GRAVITY * (basePeakMu * 1.18);
    const rawBrake = phys.brakeForce * effectiveBrake;
    const appliedBrake = Math.min(rawBrake, maxTireBrake);
    brakeLongForce += brakeDir * appliedBrake;
    if (rawBrake > maxTireBrake * 0.78 && speedAbs > 8) {
      brakeSlip = clamp((rawBrake / (maxTireBrake * 0.78) - 1) * 0.85 + effectiveBrake * 0.32, 0, 1);
    }
  }

  // Smart handbrake drag: when steering at speed (>40 km/h) to drift, dramatically slash
  // longitudinal drag (0.58 -> 0.12 on throttle!) so Space kicks the rear out into a fast
  // flowing 110-180 km/h power-slide instead of stalling the car!
  if (handbrake && speedAbs > 0.4) {
    const isDriftHandbrake =
      speedAbs > 10.8 && (absSteerIn > 0.12 || aux.driftFactor > 0.22);
    let hbLongFactor = 0.56; // straight-line / low-speed stopping handbrake
    if (isDriftHandbrake) {
      hbLongFactor = lerp(0.24, 0.12, clamp(effectiveThrottle, 0, 1));
    } else if (speedAbs > 10.8 && effectiveThrottle > 0.45) {
      hbLongFactor = 0.32;
    }
    brakeLongForce += -Math.sign(vLong) * phys.handbrakeForce * hbLongFactor;
    // Keep front tires sharp during drift handbrake instead of inducing front brake understeer
    brakeSlip = Math.max(brakeSlip, isDriftHandbrake ? 0.14 : 0.65);
  }

  // Rolling resistance, engine braking, and aerodynamic drag
  const aeroForce = -aeroCoeff * vLong * speedAbs;
  const rollForce = speedAbs > 0.08 ? -Math.sign(vLong) * rollingCoeff * mass * GRAVITY : 0;
  const engineBrakeForce =
    effectiveThrottle < 0.05 && speedAbs > 1.5 && state.gear >= 1
      ? -Math.sign(vLong) * phys.engineForce * 0.055
      : 0;

  // Cornering scrub drag: light during active paved drift so exit momentum stays thrilling,
  // still heavy on off-road shoulder so cutting corners slows the car realistically
  const pavedScrubCoeff = lerp(0.082, 0.022, aux.driftFactor);
  const scrubDrag =
    -Math.sign(vLong) *
    Math.abs(vLat) *
    mass *
    (surface === 'shoulder' ? 0.14 : pavedScrubCoeff);

  // --- Dual-Axle Lateral Tire Physics & Yaw Dynamics ---
  const lf = Math.max(0.8, Math.abs(dims.frontAxleZ) || dims.wheelbase * 0.5);
  const lr = Math.max(0.8, Math.abs(dims.rearAxleZ) || dims.wheelbase * 0.5);
  const wheelbase = lf + lr;
  const inertiaY = (mass * (dims.length * dims.length + dims.width * dims.width)) / 10.5;
  const baseTorqueScale = mass * GRAVITY * wheelbase;

  // Normal loads per axle (Newtons)
  const frontNormal = mass * GRAVITY * frontLoadFrac;
  const rearNormal = mass * GRAVITY * rearLoadFrac;

  // Friction circle reduction: heavy braking slightly eats into front lateral capacity;
  // heavy FR/MR throttle eats into rear lateral capacity (gives Magnum expressive muscle oversteer!)
  const brakeLatScale = 1 - brakeSlip * 0.14;
  const rwdPowerOversteer = isAWD ? 0.04 : spec.drivetrain === 'MR' ? 0.12 : 0.22;
  const driveRatioToWeight = clamp(driveForce / (mass * GRAVITY) / 1.1, 0, 1);
  const rearPowerSlipScale =
    1 - driveRatioToWeight * rwdPowerOversteer * (0.35 + 0.65 * absSteerIn);

  // Smooth progressive rear lateral grip release tied to driftFactor & handbrake
  // (releasing Space never snaps rear grip violently back to 1.0!)
  const rearGripTarget = handbrake ? 0.58 : 0.74;
  const rearDriftGripScale = lerp(1.0, rearGripTarget, aux.driftFactor);
  const rearSlideGripScale = lerp(1.0, handbrake ? 0.66 : 0.80, aux.driftFactor);

  // Front & rear lateral velocities along local RIGHT (+right = -X)
  // Positive yawRate turns LEFT -> front moves LEFT (-right), rear moves RIGHT (+right)
  const vLatFront = vLat - state.yawRate * lf;
  const vLatRear = vLat + state.yawRate * lr;
  const vDenom = Math.max(speedAbs, 4.0);

  let alphaFront: number;
  if (vLong >= -0.1) {
    alphaFront = Math.atan2(vLatFront, vDenom) + aux.physicsSteerAngle;
  } else {
    alphaFront = Math.atan2(vLatFront, vDenom) - aux.physicsSteerAngle;
  }
  const alphaRear = Math.atan2(vLatRear, vDenom);

  // Evaluate non-linear tire lateral forces:
  // Front tires stay authoritative during drifts so the nose tracks the apex cleanly;
  // rear tires ease progressively into a flowing, controlled slide via driftFactor.
  const rearBalanceBias = isAWD ? 1.11 : spec.drivetrain === 'MR' ? 1.07 : 1.02;
  const frontDriftAuthority = 1 + aux.driftFactor * 0.08;
  const frontPeakMu = basePeakMu * (0.98 + 0.06 * turnResp) * brakeLatScale * frontDriftAuthority;
  const frontDriftMu = frontPeakMu * 0.92;
  const rearPeakMu = basePeakMu * rearBalanceBias * rearPowerSlipScale * rearDriftGripScale;
  const rearDriftMu = baseDriftMu * rearBalanceBias * rearPowerSlipScale * rearSlideGripScale;

  const muFront = evalTireLateralMu(Math.abs(alphaFront), frontPeakMu, frontDriftMu, 0.195);
  const muRear = evalTireLateralMu(Math.abs(alphaRear), rearPeakMu, rearDriftMu, 0.165);

  const fLatFront = -Math.sign(alphaFront) * muFront * frontNormal;
  const fLatRear = -Math.sign(alphaRear) * muRear * rearNormal;

  // --- Drift Forward-Thrust Assist (Carries Exhilarating Speed Through Long Slides!) ---
  // In a 20-35 deg drift, lateral tire force has a large geometric component opposing the velocity
  // vector (-F_lat * sin(beta)). While drifting on throttle (> 0.35), smoothly blend forward
  // power-slide thrust along a nose/velocity vector so the car flows through sweepers & hairpins
  // at thrilling speed (115-175 km/h) without stalling OR feeling artificially faster than grip!
  let driftLongAssist = 0;
  let driftLatAssist = 0;
  if (aux.driftFactor > 0.05 && effectiveThrottle > 0.32 && vLong > 8.0 && !reverseDrive) {
    const throttleDrive = clamp((effectiveThrottle - 0.30) / 0.70, 0, 1);
    const speedEnvelope = clamp(1 - (speedAbs - vMax * 0.60) / (vMax * 0.28), 0.12, 1.0);
    const surfaceDriveMult = surface === 'shoulder' ? 0.22 : 1.0;
    const drivetrainDriftDrive = isAWD ? 1.08 : isFR ? 1.02 : 1.0;

    const rawLatMag = Math.abs(fLatFront + fLatRear);
    const sinSlip = Math.sin(clamp(preAbsBodySlip, 0, 0.65));
    const slipLossForce = rawLatMag * sinSlip;

    const rawAssist =
      (slipLossForce * 0.53 + phys.engineForce * 0.03 * throttleDrive) *
      aux.driftFactor *
      throttleDrive *
      speedEnvelope *
      surfaceDriveMult *
      drivetrainDriftDrive;

    const clampedAssist = Math.min(rawAssist, phys.engineForce * 0.44);
    const vTot = Math.max(Math.hypot(vLong, vLat), 4.0);
    const velDirLong = vLong / vTot;
    const velDirLat = vLat / vTot;

    // 76% nose pull (hugs the apex crisply!) + 24% velocity carry (sustains flowing drift speed)
    driftLongAssist = clampedAssist * (0.76 + 0.24 * velDirLong);
    driftLatAssist = clampedAssist * (0.24 * velDirLat);
  }

  const totalLongForce =
    driveForce +
    driftLongAssist +
    brakeLongForce +
    aeroForce +
    rollForce +
    engineBrakeForce +
    scrubDrag +
    mass * gravityLong;

  const longAccel = totalLongForce / mass;

  // Prevent braking / rolling drag from reversing velocity past zero
  let nextVLong = vLong + longAccel * dt;
  if (
    effectiveThrottle < 0.05 &&
    !reverseDrive &&
    vLong * nextVLong < 0 &&
    speedAbs < 4.5
  ) {
    nextVLong = 0;
  }

  // --- Progressive Drift Envelope, Angle Control & Anti-Spin Stabilization ---
  const stab = clamp(phys.stabilityAssist ?? 0.75, 0.45, 1.1);
  const bodySlipRad = preBodySlipRad;
  const absBodySlip = preAbsBodySlip;

  let driftAssistTorque = 0;
  let counterSteerTorque = 0;

  if (vLong > 7.5 && !reverseDrive) {
    const activeDriftDir =
      aux.driftDir !== 0
        ? aux.driftDir
        : absBodySlip > 0.07
          ? Math.sign(bodySlipRad)
          : absSteerIn > 0.12
            ? Math.sign(steerCmdDir)
            : 0;

    if (activeDriftDir !== 0) {
      const steerInto = clamp(steerCmdDir * activeDriftDir, 0, 1);
      const steerCounter = clamp(-steerCmdDir * activeDriftDir, 0, 1);

      // Desired target drift angle controlled effortlessly by steering & throttle/handbrake
      let desiredSlipRad = 0;
      if (handbrake && absSteerIn > 0.12) {
        desiredSlipRad = targetDriftMaxRad * (0.80 + 0.20 * steerInto);
      } else if (aux.driftFactor > 0.12 && effectiveThrottle > 0.28 && steerInto > 0.14) {
        // Steering into the turn on throttle holds a crisp 20-32 deg power-slide!
        desiredSlipRad = lerp(0.28, targetDriftMaxRad, steerInto);
      }

      // Smooth rotational torque to kick out & hold the desired drift angle
      if (desiredSlipRad > absBodySlip && (handbrake || (aux.driftFactor > 0.15 && steerInto > 0.14))) {
        const angleGap = clamp((desiredSlipRad - absBodySlip) / 0.30, 0, 1);
        const kickCoeff = handbrake
          ? 0.26 * carDriftEase
          : 0.14 * aux.driftFactor * clamp(effectiveThrottle, 0.35, 1.0) * carDriftEase;
        driftAssistTorque =
          activeDriftDir *
          baseTorqueScale *
          kickCoeff *
          angleGap *
          (0.55 + 0.45 * Math.max(steerInto, handbrake ? 0.65 : 0.25));
      }

      // Crisp counter-steer recovery when steering opposite the slide, PLUS smooth natural
      // caster self-centering when releasing steering to neutral so exits straighten cleanly!
      if (steerCounter > 0.10 && absBodySlip > 0.06) {
        counterSteerTorque =
          -Math.sign(bodySlipRad) *
          baseTorqueScale *
          0.36 *
          steerCounter *
          clamp(absBodySlip / 0.26, 0.30, 1.3);
      } else if (!handbrake && steerInto < 0.14 && absBodySlip > 0.07) {
        // Natural front-wheel caster self-alignment pulls the car smoothly straight onto exits!
        counterSteerTorque =
          -Math.sign(bodySlipRad) *
          baseTorqueScale *
          (0.14 + 0.08 * stab) *
          clamp(absBodySlip / 0.28, 0.22, 1.15);
      }
    }
  }

  // Self-aligning anti-spin envelope: opens smoothly during active drift so it NEVER fights an
  // 18-32 deg slide, then forms a rock-solid silky cushion past targetDriftMaxRad (caps ~32-37 deg,
  // ZERO 360 spinouts even if Space is held down continuously!)
  const gripSlipThreshold = isFR ? 0.23 : 0.21;
  const driftSlipThreshold = targetDriftMaxRad - 0.04;
  const slipThreshold = lerp(gripSlipThreshold, driftSlipThreshold, aux.driftFactor);
  const excessSlip = Math.max(0, absBodySlip - slipThreshold);
  const antiSpinTorque =
    -Math.sign(bodySlipRad) *
    (excessSlip * 1.65 + excessSlip * excessSlip * 11.5) *
    baseTorqueScale *
    (0.75 + 0.85 * stab);

  // Analytical slip-angle-rate (dBeta/dt) damping: eliminates entry overshoot & tail wobble
  // WITHOUT resisting cornering yaw rate around sweeping bends or hairpins!
  const rawTotalLatForce = fLatFront + fLatRear + driftLatAssist + mass * gravityLat;
  const rawLatAccel = rawTotalLatForce / mass;
  const vSqSafe = Math.max(vLong * vLong + vLat * vLat, 25);
  const betaRate = state.yawRate + (vLong * rawLatAccel - vLat * longAccel) / vSqSafe;
  const driftBetaDampTorque =
    -betaRate * inertiaY * (3.4 + 1.5 * stab) * aux.driftFactor;

  // Baseline yaw-rate damping (eases during active drift so corner rotation stays effortless)
  const yawDampingTorque =
    -state.yawRate * inertiaY * (0.8 + 0.62 * stab) * lerp(1.0, 0.38, aux.driftFactor);

  // Total lateral force & yaw torque
  // Check torque sign: front force along +right pushes nose RIGHT -> negative yaw torque (-lf * fLatFront)
  // Rear force along +right pushes tail RIGHT -> positive yaw torque (+lr * fLatRear)
  const totalLatForce = rawTotalLatForce;
  const totalYawTorque =
    -lf * fLatFront +
    lr * fLatRear +
    driftAssistTorque +
    counterSteerTorque +
    antiSpinTorque +
    driftBetaDampTorque +
    yawDampingTorque;

  // Integrate lateral velocity & yaw rate with low-speed kinematic blend for zero jitter
  let nextVLat: number;
  let nextYawRate: number;

  if (speedAbs < 3.5) {
    // Smooth low-speed Ackermann kinematic steering so parking/launches are silky smooth
    const blend = clamp(speedAbs / 3.5, 0, 1);
    const kinYawRate = (vLong / wheelbase) * Math.tan(aux.physicsSteerAngle);
    const dynVLat = vLat + (totalLatForce / mass) * dt;
    const dynYawRate = state.yawRate + (totalYawTorque / inertiaY) * dt;
    // Heavy lateral damping at near-zero speed to prevent creeping
    const dampedVLat = vLat * Math.exp(-12 * dt);
    nextVLat = lerp(dampedVLat, dynVLat, blend * blend);
    nextYawRate = lerp(kinYawRate, dynYawRate, blend);
  } else {
    nextVLat = vLat + (totalLatForce / mass) * dt;
    nextYawRate = state.yawRate + (totalYawTorque / inertiaY) * dt;
  }

  // Hard cap absurd angular rates to keep gameplay crisp even after wild collisions
  nextYawRate = clamp(nextYawRate, -3.6, 3.6);

  // Rotate local velocity slightly by yaw change (centripetal coupling in rotating body frame)
  const dYaw = nextYawRate * dt;
  state.yaw = wrapAngle(state.yaw + dYaw);
  state.yawRate = nextYawRate;

  // Note: because we integrated forces in body frame, convert updated (nextVLong, nextVLat)
  // back to world space using the NEW yaw, PLUS account for body rotation of existing velocity
  // Let's apply exact rotating-frame inertial term: dvLong/dt += -yawRate*vLat? Wait:
  // Check! When turning LEFT (+yawRate), car nose rotates toward +X (LEFT).
  // A velocity vector fixed in world space rotates relative to the car toward RIGHT (+vLat) by +vLong * dYaw!
  // Let's verify: world velocity is vLong * F + vLat * R.
  // dF/dt = yawRate * (-R) (forward turns toward left = -right!).
  // dR/dt = yawRate * (+F) (right turns toward forward!).
  // So a_world = (dvLong/dt + yawRate*vLat) * F + (dvLat/dt - yawRate*vLong) * R!
  // Therefore in body frame:
  // dvLong/dt = a_long_body - yawRate * vLat
  // dvLat/dt  = a_lat_body + yawRate * vLong!
  // Let's check the sign of `+yawRate * vLong` on dvLat/dt:
  // Turning LEFT (`yawRate > 0`) while moving forward (`vLong > 0`):
  // Nose swings LEFT, so without lateral tire force, the car's forward velocity becomes POSITIVE `vLat` (slipping RIGHT)!
  // YES! `nextVLat += nextYawRate * vLong * dt` and `nextVLong -= nextYawRate * vLat * dt`!
  // Wait — when speedAbs >= 3.5, we MUST include that rotating-frame term so cornering generates real slip angles!
  if (speedAbs >= 3.5) {
    const rotTermLong = -nextYawRate * vLat * dt;
    const rotTermLat = nextYawRate * vLong * dt;
    nextVLong += rotTermLong;
    nextVLat += rotTermLat;
  } else {
    // Low-speed kinematic blend already tracks the arc cleanly; blend inertial term smoothly
    const blend = clamp(speedAbs / 3.5, 0, 1);
    nextVLat += nextYawRate * vLong * dt * blend * blend;
  }

  // Recompute updated orientation basis and world velocities
  forwardX = Math.sin(state.yaw);
  forwardZ = Math.cos(state.yaw);
  rightX = -Math.cos(state.yaw);
  rightZ = Math.sin(state.yaw);

  state.vx = forwardX * nextVLong + rightX * nextVLat;
  state.vz = forwardZ * nextVLong + rightZ * nextVLat;

  // Advance world position
  state.x += state.vx * dt;
  state.z += state.vz * dt;

  // --- Re-project onto spline & enforce solid barrier containment ---
  let postProj = spline.projectPoint(state.x, state.z, proj.s);
  const postFrame = postProj.frame;
  const postRightH = Math.hypot(postFrame.right.x, postFrame.right.z) || 1;
  const rHx = postFrame.right.x / postRightH;
  const rHz = postFrame.right.z / postRightH;
  const tH = Math.hypot(postFrame.tangent.x, postFrame.tangent.z) || 1;
  const tHx = postFrame.tangent.x / tH;
  const tHz = postFrame.tangent.z / tH;

  const halfCarWidth = dims.width * 0.52;
  const maxAllowedLat = Math.max(2.0, postProj.barrierLimit - halfCarWidth);

  if (Math.abs(postProj.lateral) > maxAllowedLat) {
    const wallSign = Math.sign(postProj.lateral); // +1 right barrier, -1 left barrier
    const penetration = Math.abs(postProj.lateral) - maxAllowedLat;

    // Push car cleanly inside barrier
    state.x -= rHx * wallSign * penetration;
    state.z -= rHz * wallSign * penetration;

    // Decompose velocity into wall outward normal & wall tangent
    const vOut = (state.vx * rHx + state.vz * rHz) * wallSign;
    const vTang = state.vx * tHx + state.vz * tHz;

    if (vOut > 0) {
      // Impact energy scales with outward impact speed; heavier cars keep slightly less bounce
      const massBounceFactor = clamp(1.15 - (mass - 1080) * 0.00025, 0.85, 1.15);
      const restitution = 0.22 * massBounceFactor;
      const newVOut = -vOut * restitution;

      // Glancing wall friction (harder impact angle scrubs more speed; shallow brush glides smoothly)
      const frictionLoss = Math.min(Math.abs(vTang) * 0.48, vOut * 0.62);
      const newVTang = vTang - Math.sign(vTang) * frictionLoss;

      state.vx = tHx * newVTang + rHx * wallSign * newVOut;
      state.vz = tHz * newVTang + rHz * wallSign * newVOut;

      const hitStrength = clamp((vOut - 1.1) / 13.5, 0, 1);
      if (hitStrength > state.impactIntensity) {
        state.impactIntensity = hitStrength;
        state.impactWorldX = state.x + rHx * wallSign * halfCarWidth;
        state.impactWorldY = postProj.roadHeight + 0.48;
        state.impactWorldZ = state.z + rHz * wallSign * halfCarWidth;
      }
    } else {
      // Gentle ongoing wall rub friction
      const rubDrag = Math.exp(-1.1 * dt);
      state.vx *= rubDrag;
      state.vz *= rubDrag;
    }

    // Gently steer nose parallel to barrier so player NEVER gets wedged/stuck in wall
    const forwardIntoWall = (forwardX * rHx + forwardZ * rHz) * wallSign;
    if (forwardIntoWall > 0.08) {
      // Align yaw smoothly away from wall
      const tangYaw = Math.atan2(tHx * (vTang >= -1 ? 1 : -1), tHz * (vTang >= -1 ? 1 : -1));
      const yawDelta = wrapAngle(tangYaw - state.yaw);
      state.yaw = wrapAngle(state.yaw + clamp(yawDelta, -0.35, 0.35) * Math.min(1, dt * 8.5));
      state.yawRate *= 0.65;
      forwardX = Math.sin(state.yaw);
      forwardZ = Math.cos(state.yaw);
      rightX = -Math.cos(state.yaw);
      rightZ = Math.sin(state.yaw);
    }

    // Scrape sparks & audio signal while sliding along barrier
    const tangSpeed = Math.abs(vTang);
    if (tangSpeed > 2.2) {
      state.scrapeIntensity = Math.max(state.scrapeIntensity, clamp(tangSpeed / 36, 0.18, 1.0));
      if (state.impactIntensity < 0.05) {
        state.impactWorldX = state.x + rHx * wallSign * halfCarWidth;
        state.impactWorldY = postProj.roadHeight + 0.42;
        state.impactWorldZ = state.z + rHz * wallSign * halfCarWidth;
      }
    }

    postProj = spline.projectPoint(state.x, state.z, postProj.s);
  }

  // Update road height & tracking fields
  state.y = postProj.roadHeight;
  state.splineS = postProj.s;
  state.splineT = postProj.t;
  state.lateralOffset = postProj.lateral;
  state.surface = postProj.surface;
  state.onCurb = postProj.surface === 'curb';
  state.offRoad = postProj.surface === 'shoulder';
  state.roadPitch = Math.asin(clamp(postProj.frame.tangent.y, -0.5, 0.5));
  state.roadBank = postProj.frame.bank;

  // Re-evaluate final local speeds after barrier resolution
  const finalVLong = state.vx * forwardX + state.vz * forwardZ;
  const finalVLat = state.vx * rightX + state.vz * rightZ;
  state.speed = finalVLong;
  state.speedKmh = Math.abs(finalVLong) * 3.6;
  state.lateralSpeed = finalVLat;

  // Wheel rolling spin (+X rotates wheel forward toward +Z)
  const wheelRadius = Math.max(0.24, dims.wheelRadius || 0.34);
  state.wheelSpin += (finalVLong / wheelRadius) * dt;
  if (state.wheelSpin > Math.PI * 200) state.wheelSpin -= Math.PI * 200;
  if (state.wheelSpin < -Math.PI * 200) state.wheelSpin += Math.PI * 200;

  // Wrong-way detection
  const fwdDotTrack = forwardX * postProj.frame.tangent.x + forwardZ * postProj.frame.tangent.z;
  const worldSpeed = Math.hypot(state.vx, state.vz);
  state.wrongWay = fwdDotTrack < -0.35 && worldSpeed > 3.0;

  // --- Tire Slip, Visual Counter-Steer, Drift Intensity & Suspension Body Motion ---
  const slipAngleRad = worldSpeed > 2.5 ? Math.atan2(finalVLat, Math.max(Math.abs(finalVLong), 2.5)) : 0;
  const finalAbsSlipRad = Math.abs(slipAngleRad);
  state.slipAngleDeg = THREE.MathUtils.radToDeg(slipAngleRad);

  // Visual Front-Wheel Counter-Steer: during normal grip driving, wheels track physical steer 1:1;
  // when sliding sideways (absSlip > 0.14 rad / 8 deg), front wheels dynamically counter-steer
  // opposite the tail so chase view shows authentic opposite-lock wheel angle!
  let desiredVisualSteer = aux.physicsSteerAngle;
  if (finalAbsSlipRad > 0.14 && finalVLong > 6.5) {
    const counterBlend =
      clamp((finalAbsSlipRad - 0.14) / 0.19, 0, 1) * clamp((finalVLong - 6.0) / 13.0, 0, 1);
    const counterWheelTarget = clamp(
      -slipAngleRad * 0.88 + aux.physicsSteerAngle * 0.36,
      -rawMaxSteer * 0.96,
      rawMaxSteer * 0.96
    );
    desiredVisualSteer = lerp(aux.physicsSteerAngle, counterWheelTarget, counterBlend * 0.9);
  }
  state.steerAngle = lerp(state.steerAngle, desiredVisualSteer, 1 - Math.exp(-18 * dt));

  const absSlipDeg = Math.abs(state.slipAngleDeg);
  const wheelspinSlip =
    effectiveThrottle > 0.78 && state.gear === 1 && finalVLong > 1 && finalVLong < 19
      ? clamp((driveForce / (mass * GRAVITY) - 0.85) * 0.75, 0, 0.65)
      : 0;
  state.slipRatio = clamp(Math.max(brakeSlip, wheelspinSlip), 0, 1);

  // Responsive driftIntensity (0..1): ramps promptly as soon as slip > 6.5 deg or handbrake > 28 km/h
  const worldSpeedKmh = worldSpeed * 3.6;
  const slipDrift =
    worldSpeedKmh > 24
      ? clamp((absSlipDeg - 6.2) / 16.8, 0, 1) * clamp((worldSpeedKmh - 20) / 34, 0, 1)
      : 0;
  const handbrakeDrift =
    handbrake && worldSpeedKmh > 28
      ? clamp(0.56 + absSlipDeg / 20, 0.56, 1.0) * clamp((worldSpeedKmh - 24) / 26, 0.4, 1.0)
      : 0;
  const auxDriftSignal =
    aux.driftFactor > 0.16 && worldSpeedKmh > 26
      ? aux.driftFactor * clamp(absSlipDeg / 14, 0.28, 0.94)
      : 0;
  const targetDrift = clamp(Math.max(slipDrift, handbrakeDrift, auxDriftSignal), 0, 1);
  const driftSmoothRate = targetDrift > state.driftIntensity ? 17 : 8.5;
  state.driftIntensity = lerp(
    state.driftIntensity,
    targetDrift,
    1 - Math.exp(-driftSmoothRate * dt)
  );

  // Filter longitudinal & lateral accelerations for realistic damped suspension pitch & roll
  const measLongAccel = clamp((finalVLong - aux.prevSpeed) / dt, -22, 18);
  aux.prevSpeed = finalVLong;
  aux.longAccelFiltered = lerp(aux.longAccelFiltered, measLongAccel, 1 - Math.exp(-10 * dt));

  // Centripetal lateral accel to the LEFT = (totalLatForce / mass) negated?
  // Check: turning LEFT -> fLatFront + fLatRear is NEGATIVE (pushing LEFT = -right).
  // Roof leans RIGHT -> positive roll (+Z). So positive roll proportional to -(fLatFront + fLatRear) / mass!
  const latAccelLeft = clamp(-(fLatFront + fLatRear) / mass, -24, 24);
  aux.latAccelFiltered = lerp(aux.latAccelFiltered, latAccelLeft, 1 - Math.exp(-11 * dt));

  const rollFactor = normalizeWeightFactor(phys.weightTransferRoll);

  // Pitch: >0 nose dips DOWN (braking, longAccel < 0); <0 nose lifts UP (accelerating)
  const targetPitch = clamp(-aux.longAccelFiltered * 0.0038 * pitchFactor, -0.058, 0.072);
  // Roll: >0 roof leans RIGHT (turning LEFT, latAccelLeft > 0)
  const targetRoll = clamp(aux.latAccelFiltered * 0.0044 * rollFactor, -0.095, 0.095);

  const suspLerp = 1 - Math.exp(-12 * dt);
  state.pitch = lerp(state.pitch, targetPitch, suspLerp);
  state.roll = lerp(state.roll, targetRoll, suspLerp);

  // Suspension heave: rhythmic curb rumble, rough off-road bounce, and subtle speed micro-texture
  aux.curbPhase += worldSpeed * dt;
  let targetHeave = 0;
  if (state.onCurb && worldSpeed > 2) {
    targetHeave = Math.sin(aux.curbPhase * 4.6) * 0.022 * clamp(worldSpeed / 18, 0.25, 1);
  } else if (state.offRoad && worldSpeed > 2) {
    targetHeave =
      (Math.sin(aux.curbPhase * 2.9) * 0.018 + Math.cos(aux.curbPhase * 6.7) * 0.011) *
      clamp(worldSpeed / 16, 0.25, 1);
  } else if (worldSpeed > 15) {
    targetHeave = Math.sin(aux.curbPhase * 1.4) * 0.0035;
  }
  // Subtle downforce squat at very high speed
  targetHeave -= clamp(downforceMu * 0.035, 0, 0.024);

  // Spring-damper heave response
  const heaveAccel = (targetHeave - state.heave) * 140 - aux.heaveVel * 16;
  aux.heaveVel += heaveAccel * dt;
  state.heave = clamp(state.heave + aux.heaveVel * dt, -0.055, 0.055);
}

// Reusable scratch objects for zero-allocation visual rig sync
const _upAxis = new THREE.Vector3();
const _fwdFlat = new THREE.Vector3();
const _leftAxis = new THREE.Vector3();
const _fwdAxis = new THREE.Vector3();
const _basisMat = new THREE.Matrix4();

export function syncCarRigFromState(
  rig: CarRig,
  state: CarPhysicsState,
  _spline: TrackSpline
): void {
  rig.root.position.set(state.x, state.y, state.z);

  // Orthonormal right-handed basis aligned to road surface normal (+Y) and car yaw (+Z forward, +X left)
  _upAxis.set(state.roadNormalX, state.roadNormalY, state.roadNormalZ);
  if (_upAxis.lengthSq() < 1e-4) {
    _upAxis.set(0, 1, 0);
  } else {
    _upAxis.normalize();
  }

  _fwdFlat.set(Math.sin(state.yaw), 0, Math.cos(state.yaw));
  // +Y (up) x +Z (forward) = +X (LEFT)
  _leftAxis.crossVectors(_upAxis, _fwdFlat);
  if (_leftAxis.lengthSq() < 1e-6) {
    _leftAxis.set(Math.cos(state.yaw), 0, -Math.sin(state.yaw));
  } else {
    _leftAxis.normalize();
  }
  // +X (left) x +Y (up) = +Z (forward on road plane)
  _fwdAxis.crossVectors(_leftAxis, _upAxis).normalize();

  _basisMat.makeBasis(_leftAxis, _upAxis, _fwdAxis);
  rig.root.quaternion.setFromRotationMatrix(_basisMat);

  // Chassis weight transfer & suspension travel
  rig.chassis.rotation.x = state.pitch;
  rig.chassis.rotation.z = state.roll;
  rig.chassis.position.y = state.heave;

  // Front wheel steering (+steerAngle = turned LEFT)
  rig.wheels.fl.rotation.y = state.steerAngle;
  rig.wheels.fr.rotation.y = state.steerAngle;

  // Rolling spin on all 4 wheels (+X = rolling forward toward +Z)
  const meshes = rig.wheelMeshes;
  for (let i = 0; i < meshes.length; i++) {
    meshes[i].rotation.x = state.wheelSpin;
  }

  // Brake light glow intensity
  const brakeGlow =
    state.handbrake
      ? Math.max(0.85, state.brake)
      : state.gear === -1 && state.speed < -0.5
        ? state.throttle > 0.05
          ? state.throttle
          : 0.25
        : state.brake;
  rig.setBrakeIntensity(clamp(brakeGlow, 0, 1));
}
