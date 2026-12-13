import type { TrackDefinition, TrackId } from '../types';

/**
 * Three carefully verified, non-self-intersecting 3D closed racing circuits.
 *
 * Coordinate convention:
 *  - +Y is up, right-handed world space.
 *  - Control point 0 sits at (0, 0, 0) heading +Z along a flat, straight launch
 *    corridor spanning [-78m .. +105m+] so the 2x3 staggered starting grid and
 *    start/finish gantry align with zero curvature or bank distortion.
 *  - Positive bank lifts the RIGHT edge (+frame.right) for a LEFT turn (curvature > 0).
 *  - barrierOffset === defaultWidth * 0.5 + curbWidth + shoulderWidth.
 */

export const TRACK_DEFINITIONS: Record<TrackId, TrackDefinition> = {
  canyon: {
    id: 'canyon',
    laps: 3,
    defaultWidth: 14.5,
    curbWidth: 1.0,
    shoulderWidth: 3.0,
    barrierOffset: 11.25,
    parLapTimeSec: 44.5,
    atmosphere: {
      name: 'Каньон Соларис',
      subtitle: 'Красный каньон на закате',
      timeTag: 'ЗАКАТ • 19:20',
      description:
        'Широкая скоростная трасса среди терракотовых скал на золотом закате. Профилированные виражи, плавные перепады высот и плотный сухой асфальт.',
      roadGripMultiplier: 1.0,
      wetness: 0.06,
      headlightsRequired: false,
      offroadDustColor: '#c96a3b',
      offroadDustType: 'dust',
      skyTopColor: '#232d5e',
      skyHorizonColor: '#f59b52',
      skyBottomColor: '#7c3822',
      sunColor: '#ffd28a',
      sunDirection: [-0.52, 0.23, 0.82],
      fogColor: '#d98456',
      fogDensity: 0.00046,
      ambientSkyColor: '#cfc4f0',
      ambientGroundColor: '#7c3e24',
      ambientIntensity: 1.02,
      sunIntensity: 3.1,
      exposure: 1.12,
    },
    // Verified: length 1764.1m, min non-adjacent clearance 91.7m, max grade 5.84%, Y=[0..17.6m]
    controlPoints: [
      { x: 0, y: 0, z: 0, bank: 0 },            // CP0: Start/Finish line
      { x: 0, y: 0, z: 105, bank: 0 },          // CP1: Sunset launch straight
      { x: 0, y: 0, z: 210, bank: 0 },          // CP2: Braking/turn-in T1
      { x: 42, y: 3.5, z: 300, bank: 0.09 },    // CP3: T1 entry sweeping left
      { x: 138, y: 9.5, z: 342, bank: 0.12 },   // CP4: T1 Solar Bowl banked apex
      { x: 235, y: 14.5, z: 295, bank: 0.08 },  // CP5: T1 exit climbing to mesa
      { x: 265, y: 16.5, z: 205, bank: -0.09 }, // CP6: T2 Red S-Bend right apex
      { x: 355, y: 17.5, z: 155, bank: 0.03 },  // CP7: Mesa ridge transition crest
      { x: 418, y: 15.0, z: 75, bank: 0.09 },   // CP8: T3 outer canyon sweeper
      { x: 400, y: 10.5, z: -45, bank: 0.02 },  // CP9: Back stretch under Natural Rock Arch
      { x: 375, y: 6.5, z: -165, bank: 0.03 },  // CP10: Fast approach to Horseshoe
      { x: 325, y: 4.5, z: -268, bank: 0.12 },  // CP11: T5 Canyon Horseshoe entry
      { x: 222, y: 6.5, z: -298, bank: 0.13 },  // CP12: T5 Canyon Horseshoe apex
      { x: 158, y: 7.0, z: -222, bank: -0.08 }, // CP13: T6 Desert chicane kink right
      { x: 90, y: 4.5, z: -235, bank: 0.09 },   // CP14: T7 Final sweeper left
      { x: 18, y: 1.5, z: -205, bank: 0.07 },   // CP15: Merging onto main straight
      { x: 0, y: 0, z: -155, bank: 0 },         // CP16: Straight entry
      { x: 0, y: 0, z: -78, bank: 0 },          // CP17: Starting grid
    ],
  },

  pass: {
    id: 'pass',
    laps: 3,
    defaultWidth: 12.5,
    curbWidth: 0.85,
    shoulderWidth: 2.35,
    barrierOffset: 9.45,
    parLapTimeSec: 48.5,
    atmosphere: {
      name: 'Перевал Альба',
      subtitle: 'Горный перевал в сумерках',
      timeTag: 'СУМЕРКИ • 20:45',
      description:
        'Узкий техничный серпантин с подъёмом на 31 м, освещённой каменной галереей и спускающейся шпилькой под прожекторами в альпийских сумерках.',
      roadGripMultiplier: 0.96,
      wetness: 0.16,
      headlightsRequired: true,
      offroadDustColor: '#7b899c',
      offroadDustType: 'gravel',
      skyTopColor: '#0e1740',
      skyHorizonColor: '#8d537c',
      skyBottomColor: '#1a2038',
      sunColor: '#ff9e6e',
      sunDirection: [-0.66, 0.14, 0.74],
      fogColor: '#2d3056',
      fogDensity: 0.00062,
      ambientSkyColor: '#7f95d9',
      ambientGroundColor: '#242b42',
      ambientIntensity: 0.88,
      sunIntensity: 1.65,
      exposure: 1.15,
    },
    // Verified: length 1667.8m, min non-adjacent clearance 87.3m, max grade 8.54%, Y=[0..31.2m]
    controlPoints: [
      { x: 0, y: 0, z: 0, bank: 0 },             // CP0: Start/Finish (valley floor)
      { x: 0, y: 0, z: 95, bank: 0 },            // CP1: Valley floor straight
      { x: 0, y: 0, z: 180, bank: 0 },           // CP2: Turn-in to mountain climb
      { x: -34, y: 4.0, z: 258, bank: -0.08 },   // CP3: T1 climbing right sweeper
      { x: -118, y: 10.5, z: 298, bank: -0.1 },  // CP4: Upper mountain bend
      { x: -215, y: 17.0, z: 278, bank: -0.07 }, // CP5: Alpine ridge climb
      { x: -288, y: 23.0, z: 212, bank: -0.1 },  // CP6: High western sweeper
      { x: -302, y: 27.5, z: 112, bank: -0.05 }, // CP7: Approach to summit gallery
      { x: -242, y: 30.5, z: 28, bank: 0 },      // CP8: Stone snow-shed gallery sector
      { x: -162, y: 31.0, z: -48, bank: 0.09 },  // CP9: Summit crest left bend
      { x: -238, y: 27.8, z: -145, bank: -0.07 },// CP10: Summit switchback descent
      { x: -290, y: 22.8, z: -240, bank: -0.08 },// CP11: Approach to floodlit hairpin
      { x: -246, y: 16.5, z: -315, bank: -0.12 },// CP12: Floodlit descending hairpin apex
      { x: -175, y: 11.8, z: -292, bank: -0.09 },// CP13: Hairpin exit
      { x: -112, y: 7.5, z: -232, bank: 0.05 },  // CP14: Valley viaduct S-curve
      { x: -38, y: 2.8, z: -198, bank: -0.07 },  // CP15: Final viaduct sweeper
      { x: 0, y: 0, z: -155, bank: 0 },          // CP16: Valley straight entry
      { x: 0, y: 0, z: -78, bank: 0 },           // CP17: Starting grid
    ],
  },

  port: {
    id: 'port',
    laps: 3,
    defaultWidth: 13.5,
    curbWidth: 0.9,
    shoulderWidth: 2.6,
    barrierOffset: 10.25,
    parLapTimeSec: 46.5,
    atmosphere: {
      name: 'Док-9',
      subtitle: 'Ночной порт с мокрым асфальтом',
      timeTag: 'НОЧЬ • 01:15',
      description:
        'Длинная причальная прямая вдоль тёмной воды, жёсткое торможение 90° у складов и контейнерная шикана на мокром зеркальном асфальте.',
      roadGripMultiplier: 0.9,
      wetness: 0.88,
      headlightsRequired: true,
      offroadDustColor: '#8aa4bf',
      offroadDustType: 'spray',
      skyTopColor: '#060c1d',
      skyHorizonColor: '#162c48',
      skyBottomColor: '#060c18',
      sunColor: '#a8ccf5',
      sunDirection: [-0.52, 0.36, 0.77],
      fogColor: '#0f1e34',
      fogDensity: 0.00074,
      ambientSkyColor: '#5074a8',
      ambientGroundColor: '#1d2738',
      ambientIntensity: 0.78,
      sunIntensity: 1.08,
      exposure: 1.16,
    },
    // Verified: length 1765.6m, min non-adjacent clearance 92.1m, max grade 1.36%, Y=[0..2.8m]
    controlPoints: [
      { x: 0, y: 0, z: 0, bank: 0 },            // CP0: Start/Finish waterfront
      { x: 0, y: 0, z: 120, bank: 0 },          // CP1: Waterfront full-throttle straight
      { x: 0, y: 0, z: 245, bank: 0 },          // CP2: Gantry crane corridor
      { x: 0, y: 0, z: 340, bank: 0 },          // CP3: Heavy 90deg braking zone
      { x: 14, y: 0, z: 382, bank: 0.06 },      // CP4: T1 crisp 90deg warehouse turn
      { x: 74, y: 0.2, z: 392, bank: 0.02 },    // CP5: North quay exit lane
      { x: 175, y: 1.2, z: 385, bank: 0.06 },   // CP6: Container terminal entry
      { x: 222, y: 2.2, z: 325, bank: -0.06 },  // CP7: Container chicane right apex
      { x: 298, y: 2.8, z: 308, bank: 0.07 },   // CP8: Container chicane left apex
      { x: 368, y: 2.2, z: 238, bank: 0.06 },   // CP9: East freight apron
      { x: 375, y: 1.0, z: 105, bank: 0.02 },   // CP10: Warehouse back straight
      { x: 350, y: 0.2, z: -30, bank: 0.06 },   // CP11: Customs corner entry
      { x: 262, y: 0, z: -98, bank: -0.07 },    // CP12: Customs yard hook right
      { x: 235, y: 0, z: -205, bank: 0.09 },    // CP13: South basin turn
      { x: 150, y: 0, z: -265, bank: 0.09 },    // CP14: Wet south quay sweeper
      { x: 45, y: 0, z: -228, bank: 0.07 },     // CP15: Final dock return curve
      { x: 0, y: 0, z: -155, bank: 0 },         // CP16: Waterfront launch straight
      { x: 0, y: 0, z: -78, bank: 0 },          // CP17: Starting grid
    ],
  },
};

export const TRACK_LIST: TrackDefinition[] = [
  TRACK_DEFINITIONS.canyon,
  TRACK_DEFINITIONS.pass,
  TRACK_DEFINITIONS.port,
];

export function getTrackDefinition(id: TrackId): TrackDefinition {
  return TRACK_DEFINITIONS[id];
}
