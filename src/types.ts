import type * as THREE from 'three';
import type { TrackSpline } from './core/spline';

/**
 * COORDINATE SYSTEM CONVENTION (strictly followed across all modules):
 * - World Space: Right-handed Y-up (+Y is up).
 * - Car Local Space (CarRig.root):
 *   - +Z = FORWARD (front bumper & headlights at +length/2, rear & taillights at -length/2)
 *   - +Y = UP (tires touch y = 0 at rest)
 *   - +X = LEFT of driver; -X = RIGHT of driver
 *   - Positive yaw around +Y turns the car LEFT (from +Z toward +X)
 *   - Positive wheelSpin around +X rolls the wheel FORWARD (toward +Z)
 *   - Positive pitch around +X dips the nose DOWN (braking nose dive)
 *   - Positive roll around +Z leans the roof RIGHT (when turning LEFT)
 * - Input convention:
 *   - steer: -1 = full LEFT, 0 = straight, +1 = full RIGHT
 */

export type CarId = 'veloce' | 'strada' | 'magnum';
export type TrackId = 'canyon' | 'pass' | 'port';
export type GameMode = 'race' | 'time_trial';
export type CameraMode = 'far' | 'near' | 'hood';
export type QualityLevel = 'low' | 'medium' | 'high';
export type TouchControlPref = 'auto' | 'on' | 'off';
export type SurfaceType = 'asphalt' | 'curb' | 'shoulder';

export interface CarDimensions {
  length: number;       // total bumper-to-bumper length in meters (e.g. 4.18 - 4.72)
  width: number;        // total body width in meters (e.g. 1.86 - 2.02)
  height: number;       // roof height in meters (e.g. 1.18 - 1.26)
  wheelbase: number;    // axle-to-axle distance in meters
  frontTrack: number;   // front wheel center-to-center width
  rearTrack: number;    // rear wheel center-to-center width
  wheelRadius: number;  // tire outer radius in meters (e.g. 0.33 - 0.35)
  wheelWidth: number;   // tire width in meters
  frontAxleZ: number;   // +Z position of front axle relative to car center
  rearAxleZ: number;    // -Z position of rear axle relative to car center
  hoodHeight: number;   // Y height of cowl/hood base for hood camera placement
  hoodZ: number;        // Z position where hood camera sits (base of windshield looking over hood)
  groundClearance: number;
}

export interface CarPhysicsProfile {
  mass: number;               // kg (1080, 1380, 1710)
  engineForce: number;        // base peak drive force in N
  maxSpeedKmh: number;        // realistic top speed on flat straight
  brakeForce: number;         // peak braking force in N
  handbrakeForce: number;     // rear brake/drift trigger force
  cornerGrip: number;         // peak lateral tire friction coefficient (mu)
  driftGrip: number;          // sliding lateral friction coefficient
  turnResponse: number;       // steering agility multiplier
  maxSteerAngle: number;      // radians at low speed
  highSpeedSteerFactor: number; // steering reduction factor at top speed
  aeroDrag: number;           // quadratic drag coefficient
  downforce: number;          // speed-dependent extra grip
  weightTransferPitch: number;// nose dive/squat visual & load transfer factor
  weightTransferRoll: number; // body roll visual & load transfer factor
  stabilityAssist: number;    // natural self-aligning torque (higher = easier to catch slides)
  redlineRpm: number;         // max engine RPM
  idleRpm: number;
  gearRatios: number[];       // 6 forward gear ratios
  enginePitchBase: number;    // base audio frequency Hz
  engineHarmonic: 'i4' | 'f6' | 'v10';
}

export interface CarRatings {
  speed: number;        // 1..100
  acceleration: number; // 1..100
  handling: number;     // 1..100
  braking: number;      // 1..100
}

export interface CarSpec {
  id: CarId;
  name: string;
  subtitle: string;
  roleTag: string;
  description: string;
  primaryColor: string;
  accentColor: string;
  wheelColor: string;
  caliperColor: string;
  powerHp: number;
  drivetrain: 'MR' | 'FR' | 'AWD';
  dimensions: CarDimensions;
  physics: CarPhysicsProfile;
  ratings: CarRatings;
}

export interface CarCameraAnchors {
  farOffset: THREE.Vector3;   // in car local space (behind is -Z, up is +Y)
  farLookAt: THREE.Vector3;
  nearOffset: THREE.Vector3;
  nearLookAt: THREE.Vector3;
  hoodOffset: THREE.Vector3;
  hoodLookAt: THREE.Vector3;
}

export interface CarRig {
  spec: CarSpec;
  root: THREE.Group;             // positioned at world (x, roadY, z) and oriented to car yaw & road normal
  chassis: THREE.Group;          // child of root; pitches/rolls/heaves on suspension
  wheels: {
    fl: THREE.Group;             // steer pivot -> child wheelSpinMesh
    fr: THREE.Group;
    rl: THREE.Group;
    rr: THREE.Group;
  };
  wheelMeshes: THREE.Object3D[]; // meshes rotated on local X for rolling spin
  brakeLights: THREE.MeshStandardMaterial[];
  headlightSpots: THREE.SpotLight[];
  headlightBeams: THREE.Mesh[];
  exhaustPositions: THREE.Vector3[]; // local positions of exhaust tips
  wheelContactOffsets: THREE.Vector3[]; // [fl, fr, rl, rr] in local XZ at y=0
  cameraAnchors: CarCameraAnchors;
  setBrakeIntensity: (intensity: number) => void;
  setHeadlightsEnabled: (enabled: boolean, intensityScale?: number) => void;
  dispose: () => void;
}

export interface TrackControlPoint {
  x: number;
  y: number;
  z: number;
  bank?: number;  // radians; positive banks road for a left turn (right edge higher)
  width?: number; // overrides track default tarmac width if specified
}

export interface TrackAtmosphere {
  name: string;
  subtitle: string;
  timeTag: string;
  description: string;
  roadGripMultiplier: number; // 1.0 dry canyon, 0.96 alpine dusk, 0.90 wet night port
  wetness: number;            // 0..1 specular wet road sheen
  headlightsRequired: boolean;
  offroadDustColor: string;
  offroadDustType: 'dust' | 'gravel' | 'spray';
  skyTopColor: string;
  skyHorizonColor: string;
  skyBottomColor: string;
  sunColor: string;
  sunDirection: [number, number, number];
  fogColor: string;
  fogDensity: number;
  ambientSkyColor: string;
  ambientGroundColor: string;
  ambientIntensity: number;
  sunIntensity: number;
  exposure: number;
}

export interface TrackDefinition {
  id: TrackId;
  laps: number;
  defaultWidth: number;
  curbWidth: number;
  shoulderWidth: number;
  barrierOffset: number; // distance from centerline to solid barrier
  atmosphere: TrackAtmosphere;
  controlPoints: TrackControlPoint[];
  parLapTimeSec: number; // target competitive lap time
}

export interface TrackTextureSet {
  asphaltMap: THREE.CanvasTexture;
  asphaltNormalMap: THREE.CanvasTexture;
  asphaltRoughnessMap: THREE.CanvasTexture;
  curbMap: THREE.CanvasTexture;
  shoulderMap: THREE.CanvasTexture;
  chevronMap: THREE.CanvasTexture;
  startGridMap: THREE.CanvasTexture;
  envMap: THREE.Texture;
  allTextures: THREE.Texture[];
  dispose: () => void;
}

export interface StartLightPod {
  mesh: THREE.Mesh;
  material: THREE.MeshStandardMaterial;
}

export interface TrackBuildResult {
  definition: TrackDefinition;
  spline: TrackSpline;
  group: THREE.Group;
  textures: TrackTextureSet;
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  startLights: StartLightPod[]; // 5 LED pods on the start gantry
  setStartLights: (litRedCount: number, isGreen: boolean) => void;
  updateDynamicMaterials: (timeSec: number, cameraPos: THREE.Vector3) => void;
  dispose: () => void;
}

export interface InputState {
  throttle: number;  // 0..1
  brake: number;     // 0..1
  steer: number;     // -1 (left) .. +1 (right)
  handbrake: boolean;
}

export interface CarPhysicsState {
  id: string;
  carId: CarId;
  isPlayer: boolean;
  displayName: string;
  // Spatial
  x: number;
  y: number;
  z: number;
  vx: number;
  vz: number;
  yaw: number;        // radians, 0 = +Z, +yaw = turns toward +X (left)
  yawRate: number;    // rad/s
  // Vehicle local velocities
  speed: number;      // signed forward speed m/s
  speedKmh: number;
  lateralSpeed: number; // m/s along local right
  // Steering & drivetrain
  steerAngle: number; // current front wheel angle radians (+ left, - right)
  gear: number;       // -1 (R), 1..6
  rpm: number;
  throttle: number;
  brake: number;
  handbrake: boolean;
  // Weight transfer & suspension visuals
  pitch: number;      // radians (+ nose down)
  roll: number;       // radians (+ lean right)
  heave: number;      // vertical bounce meters
  wheelSpin: number;  // accumulated spin radians
  // Tire slip & surface
  slipRatio: number;      // 0..1 longitudinal/brake slip
  slipAngleDeg: number;   // degrees
  driftIntensity: number; // 0..1 for smoke & screech
  surface: SurfaceType;
  onCurb: boolean;
  offRoad: boolean;
  // Road frame tracking
  splineS: number;
  splineT: number;
  lateralOffset: number; // signed distance from road center (+ right, - left)
  roadNormalX: number;
  roadNormalY: number;
  roadNormalZ: number;
  roadPitch: number;
  roadBank: number;
  wrongWay: boolean;
  // Collision telemetry (consumed by audio/particles/camera)
  impactIntensity: number; // 0..1 spike this step
  impactWorldX: number;
  impactWorldY: number;
  impactWorldZ: number;
  scrapeIntensity: number; // 0..1 continuous wall grind
  // Race progression
  lap: number;            // 1-based current lap
  maxProgressOnLap: number; // 0..1 checkpoint gate validation
  totalProgress: number;  // continuous (lap - 1) + splineT
  lapStartTime: number;
  lapTimes: number[];
  finished: boolean;
  finishTime: number;
  position: number;       // 1..N
}

export interface GhostSample {
  t: number; // elapsed lap time seconds
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  splineT: number;
}

export interface TrackRecord {
  bestLapSec: number;
  bestLapCarId: CarId;
  bestRaceSec?: number;
  bestRaceCarId?: CarId;
  ghostSamples?: GhostSample[];
}

export interface GameSettings {
  quality: QualityLevel;
  showFps: boolean;
  volume: number; // 0..1
  muted: boolean;
  touchControls: TouchControlPref;
}

export interface LoadStageProgress {
  stageIndex: number;
  stageCount: number;
  stageLabel: string;
  detail: string;
  percent: number; // 0..100
  elapsedMs: number;
  completedStages: string[];
}

export interface StandingsEntry {
  id: string;
  displayName: string;
  carName: string;
  carId: CarId;
  isPlayer: boolean;
  position: number;
  finished: boolean;
  finishTime: number;
  bestLap: number | null;
  totalProgress: number;
}
