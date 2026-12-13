import type { CarId, CarPhysicsState, CarSpec } from '../types';
import type { TrackSpline } from '../core/spline';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function updateDerivedLocalVelocities(state: CarPhysicsState): void {
  const fx = Math.sin(state.yaw);
  const fz = Math.cos(state.yaw);
  const rx = -Math.cos(state.yaw);
  const rz = Math.sin(state.yaw);
  state.speed = state.vx * fx + state.vz * fz;
  state.speedKmh = Math.abs(state.speed) * 3.6;
  state.lateralSpeed = state.vx * rx + state.vz * rz;
}

function clampCarInsideBarrier(
  state: CarPhysicsState,
  spec: CarSpec,
  spline: TrackSpline
): void {
  const proj = spline.projectPoint(state.x, state.z, state.splineS);
  const halfCarWidth = spec.dimensions.width * 0.52;
  const maxLat = Math.max(2.0, proj.barrierLimit - halfCarWidth);

  if (Math.abs(proj.lateral) > maxLat) {
    const wallSign = Math.sign(proj.lateral);
    const excess = Math.abs(proj.lateral) - maxLat;
    const frame = proj.frame;
    const rLen = Math.hypot(frame.right.x, frame.right.z) || 1;
    const rHx = frame.right.x / rLen;
    const rHz = frame.right.z / rLen;

    state.x -= rHx * wallSign * excess;
    state.z -= rHz * wallSign * excess;

    const vOut = (state.vx * rHx + state.vz * rHz) * wallSign;
    if (vOut > 0) {
      state.vx -= rHx * wallSign * vOut * 1.15;
      state.vz -= rHz * wallSign * vOut * 1.15;
    }

    const updated = spline.projectPoint(state.x, state.z, proj.s);
    state.y = updated.roadHeight;
    state.splineS = updated.s;
    state.splineT = updated.t;
    state.lateralOffset = updated.lateral;
  } else {
    state.y = proj.roadHeight;
    state.splineS = proj.s;
    state.splineT = proj.t;
    state.lateralOffset = proj.lateral;
  }
}

/**
 * Resolves solid bumper-to-bumper and door-to-door car-to-car collisions using
 * an oriented dual-circle (capsule) representation per vehicle with real mass ratios.
 */
export function resolveCarCollisions(
  states: CarPhysicsState[],
  specs: Record<CarId, CarSpec>,
  spline: TrackSpline
): void {
  const n = states.length;
  if (n < 2) return;

  for (let i = 0; i < n; i++) {
    const a = states[i];
    const specA = specs[a.carId];
    if (!specA) continue;

    const rA = specA.dimensions.width * 0.49;
    const offA = Math.max(0.25, specA.dimensions.length * 0.5 - rA);
    const fxA = Math.sin(a.yaw);
    const fzA = Math.cos(a.yaw);
    const massA = Math.max(700, specA.physics.mass);
    const invMassA = 1 / massA;
    const inertiaA =
      (massA * (specA.dimensions.length * specA.dimensions.length + specA.dimensions.width * specA.dimensions.width)) /
      10.5;
    const invInertiaA = 1 / inertiaA;

    for (let j = i + 1; j < n; j++) {
      const b = states[j];
      const specB = specs[b.carId];
      if (!specB) continue;

      // Fast broadphase cull
      const centerDx = b.x - a.x;
      const centerDz = b.z - a.z;
      const maxReach = (specA.dimensions.length + specB.dimensions.length) * 0.58;
      if (centerDx * centerDx + centerDz * centerDz > maxReach * maxReach) continue;

      const rB = specB.dimensions.width * 0.49;
      const offB = Math.max(0.25, specB.dimensions.length * 0.5 - rB);
      const fxB = Math.sin(b.yaw);
      const fzB = Math.cos(b.yaw);

      const minDist = rA + rB;
      const minDistSq = minDist * minDist;

      // Evaluate all 4 circle pairs (front/rear of A against front/rear of B)
      // and select the deepest contact for clean, non-double-counted impulses.
      let maxPen = 0;
      let bestNx = 0;
      let bestNz = 0;
      let bestCx = 0;
      let bestCz = 0;

      for (let sa = -1; sa <= 1; sa += 2) {
        const ax = a.x + fxA * offA * sa;
        const az = a.z + fzA * offA * sa;

        for (let sb = -1; sb <= 1; sb += 2) {
          const bx = b.x + fxB * offB * sb;
          const bz = b.z + fzB * offB * sb;

          const dx = bx - ax;
          const dz = bz - az;
          const dSq = dx * dx + dz * dz;
          if (dSq < minDistSq) {
            const d = Math.sqrt(dSq);
            const pen = minDist - d;
            if (pen > maxPen) {
              maxPen = pen;
              if (d > 1e-5) {
                bestNx = dx / d;
                bestNz = dz / d;
              } else {
                // Coincident circle fallback: separate along vector between car centers or track right
                const cLen = Math.hypot(centerDx, centerDz);
                if (cLen > 1e-4) {
                  bestNx = centerDx / cLen;
                  bestNz = centerDz / cLen;
                } else {
                  bestNx = -Math.cos(a.yaw);
                  bestNz = Math.sin(a.yaw);
                }
              }
              // Contact point on surface between overlapping circles
              bestCx = ax + bestNx * (rA - pen * 0.5);
              bestCz = az + bestNz * (rA - pen * 0.5);
            }
          }
        }
      }

      if (maxPen <= 0.001) continue;

      const massB = Math.max(700, specB.physics.mass);
      const invMassB = 1 / massB;
      const invMassSum = invMassA + invMassB;
      const inertiaB =
        (massB * (specB.dimensions.length * specB.dimensions.length + specB.dimensions.width * specB.dimensions.width)) /
        10.5;
      const invInertiaB = 1 / inertiaB;

      // 1. Mass-weighted positional separation (heavy Magnum moves less, nimble Veloce moves more)
      const sepAmount = Math.max(0, maxPen - 0.004) * 0.88;
      if (sepAmount > 0) {
        const moveA = sepAmount * (invMassA / invMassSum);
        const moveB = sepAmount * (invMassB / invMassSum);
        a.x -= bestNx * moveA;
        a.z -= bestNz * moveA;
        b.x += bestNx * moveB;
        b.z += bestNz * moveB;
      }

      // 2. Lever arms from car centers to contact point in XZ
      const rAx = bestCx - a.x;
      const rAz = bestCz - a.z;
      const rBx = bestCx - b.x;
      const rBz = bestCz - b.z;

      // Contact velocity including Y-axis yaw rotation:
      // omega = (0, yawRate, 0), r = (rx, 0, rz) => omega x r = (yawRate * rz, 0, -yawRate * rx)
      const vAx = a.vx + a.yawRate * rAz;
      const vAz = a.vz - a.yawRate * rAx;
      const vBx = b.vx + b.yawRate * rBz;
      const vBz = b.vz - b.yawRate * rBx;

      const rvx = vBx - vAx;
      const rvz = vBz - vAz;
      const velAlongNormal = rvx * bestNx + rvz * bestNz;

      // 2D cross product for Y-torque: (r x F)_y = r.z * F.x - r.x * F.z
      const rACrossN = rAz * bestNx - rAx * bestNz;
      const rBCrossN = rBz * bestNx - rBx * bestNz;

      let impactImpulse = 0;
      if (velAlongNormal < 0) {
        const restitution = 0.26;
        const denom =
          invMassSum +
          rACrossN * rACrossN * invInertiaA * 0.45 +
          rBCrossN * rBCrossN * invInertiaB * 0.45;

        const jN = (-(1 + restitution) * velAlongNormal) / Math.max(denom, 1e-6);
        impactImpulse = jN;

        // Linear momentum exchange (n points from A -> B)
        a.vx -= bestNx * jN * invMassA;
        a.vz -= bestNz * jN * invMassA;
        b.vx += bestNx * jN * invMassB;
        b.vz += bestNz * jN * invMassB;

        // Subtle realistic yaw nudge on off-center quarter-panel/bumper contact (capped against wild spins)
        const yawScale = 0.36;
        const dYawA = clamp(-rACrossN * jN * invInertiaA * yawScale, -0.95, 0.95);
        const dYawB = clamp(rBCrossN * jN * invInertiaB * yawScale, -0.95, 0.95);
        a.yawRate = clamp(a.yawRate + dYawA, -3.2, 3.2);
        b.yawRate = clamp(b.yawRate + dYawB, -3.2, 3.2);

        // Tangential rubbing friction along contact tangent
        const tx = -bestNz;
        const tz = bestNx;
        const velTang = rvx * tx + rvz * tz;
        const jTMax = jN * 0.22;
        const jT = clamp(-velTang / invMassSum, -jTMax, jTMax);
        a.vx -= tx * jT * invMassA;
        a.vz -= tz * jT * invMassA;
        b.vx += tx * jT * invMassB;
        b.vz += tz * jT * invMassB;
      }

      // Tangential rub speed for door-to-door spark emission
      const tangSpeed = Math.abs(rvx * -bestNz + rvz * bestNx);
      const closingSpeed = Math.max(0, -velAlongNormal);
      const rawImpact = clamp((closingSpeed - 0.7) / 12.5, 0, 1);

      const contactY = (a.y + b.y) * 0.5 + 0.52;

      if (rawImpact > 0.06 || impactImpulse > 900) {
        // Lighter car absorbs a proportionally bigger shock feel
        const ratioA = clamp((invMassA / invMassSum) * 2.0, 0.65, 1.35);
        const ratioB = clamp((invMassB / invMassSum) * 2.0, 0.65, 1.35);
        const impA = clamp(rawImpact * ratioA, 0, 1);
        const impB = clamp(rawImpact * ratioB, 0, 1);

        if (impA > a.impactIntensity) {
          a.impactIntensity = impA;
          a.impactWorldX = bestCx;
          a.impactWorldY = contactY;
          a.impactWorldZ = bestCz;
        }
        if (impB > b.impactIntensity) {
          b.impactIntensity = impB;
          b.impactWorldX = bestCx;
          b.impactWorldY = contactY;
          b.impactWorldZ = bestCz;
        }
      }

      if (tangSpeed > 2.5 && maxPen > 0.015) {
        const scrape = clamp(tangSpeed / 28, 0.22, 0.9);
        if (scrape > a.scrapeIntensity) {
          a.scrapeIntensity = scrape;
          if (a.impactIntensity < 0.08) {
            a.impactWorldX = bestCx;
            a.impactWorldY = contactY;
            a.impactWorldZ = bestCz;
          }
        }
        if (scrape > b.scrapeIntensity) {
          b.scrapeIntensity = scrape;
          if (b.impactIntensity < 0.08) {
            b.impactWorldX = bestCx;
            b.impactWorldY = contactY;
            b.impactWorldZ = bestCz;
          }
        }
      }

      // Re-clamp both cars cleanly inside track barriers and refresh local speeds
      clampCarInsideBarrier(a, specA, spline);
      clampCarInsideBarrier(b, specB, spline);
      updateDerivedLocalVelocities(a);
      updateDerivedLocalVelocities(b);
    }
  }
}
