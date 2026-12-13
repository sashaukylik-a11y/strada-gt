import type { CarPhysicsState, CarSpec } from '../types';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function createCrossfadedBuffer(
  ctx: AudioContext,
  durationSec: number,
  generator: (i: number, sampleRate: number, totalSamples: number) => number
): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const totalSamples = Math.max(1024, Math.floor(sampleRate * durationSec));
  const buffer = ctx.createBuffer(1, totalSamples, sampleRate);
  const data = buffer.getChannelData(0);

  for (let i = 0; i < totalSamples; i++) {
    data[i] = generator(i, sampleRate, totalSamples);
  }

  // Crossfade last 6% into start for click-free seamless looping
  const fadeLen = Math.min(Math.floor(totalSamples * 0.06), 4096);
  for (let i = 0; i < fadeLen; i++) {
    const t = i / fadeLen;
    const endIdx = totalSamples - fadeLen + i;
    data[i] = data[i] * t + data[endIdx] * (1 - t);
  }

  return buffer;
}

function createSoftClipCurve(amount: number): Float32Array<ArrayBuffer> {
  const samples = 512;
  const curve = new Float32Array(new ArrayBuffer(samples * 4));
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    curve[i] = Math.tanh(x * amount) / Math.tanh(amount);
  }
  return curve;
}

function yieldTick(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

interface ActiveEngineRig {
  harmonic: 'i4' | 'f6' | 'v10';
  oscPrimary: OscillatorNode;
  oscSecondary: OscillatorNode;
  oscSub: OscillatorNode;
  oscExtra: OscillatorNode | null;
  gainPrimary: GainNode;
  gainSecondary: GainNode;
  gainSub: GainNode;
  gainExtra: GainNode | null;
  filter: BiquadFilterNode;
  shaper: WaveShaperNode | null;
  outputGain: GainNode;
}

interface ActiveEnvLoops {
  tireSrc: AudioBufferSourceNode;
  tireFilter1: BiquadFilterNode;
  tireFilter2: BiquadFilterNode;
  tireGain: GainNode;

  gravelSrc: AudioBufferSourceNode;
  gravelFilter: BiquadFilterNode;
  gravelGain: GainNode;

  windSrc: AudioBufferSourceNode;
  windFilter: BiquadFilterNode;
  windGain: GainNode;

  scrapeSrc: AudioBufferSourceNode;
  scrapeFilter: BiquadFilterNode;
  scrapeGain: GainNode;
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private sceneGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;

  // Pre-baked procedural buffers & engine harmonic waveforms
  private buffersPrepared = false;
  private tireNoiseBuffer: AudioBuffer | null = null;
  private gravelWindBuffer: AudioBuffer | null = null;
  private impactNoiseBuffer: AudioBuffer | null = null;
  private scrapeNoiseBuffer: AudioBuffer | null = null;

  private waveI4: PeriodicWave | null = null;
  private waveF6: PeriodicWave | null = null;
  private waveV10: PeriodicWave | null = null;

  // Live continuous race nodes
  private engineRig: ActiveEngineRig | null = null;
  private envLoops: ActiveEnvLoops | null = null;

  // State tracking
  private volume = 0.75;
  private muted = false;
  private paused = false;
  private lastGear = 1;
  private shiftPopCooldown = 0;
  private lastImpactTime = -1;
  private curbLfoPhase = 0;
  private disposed = false;

  private ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.ctx) return this.ctx;
    if (typeof window === 'undefined') return null;

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;

    try {
      const ctx = new AudioCtx();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -10;
      compressor.knee.value = 18;
      compressor.ratio.value = 4.5;
      compressor.attack.value = 0.004;
      compressor.release.value = 0.14;

      const masterGain = ctx.createGain();
      masterGain.gain.value = this.muted ? 0 : this.volume;

      const sceneGain = ctx.createGain();
      sceneGain.gain.value = this.paused ? 0 : 1;

      sceneGain.connect(masterGain);
      masterGain.connect(compressor);
      compressor.connect(ctx.destination);

      this.ctx = ctx;
      this.compressor = compressor;
      this.masterGain = masterGain;
      this.sceneGain = sceneGain;
      return ctx;
    } catch {
      return null;
    }
  }

  unlock(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {
        // Safely ignored until valid user gesture arrives
      });
    }
  }

  async prepareBuffers(onProgress?: (label: string, ratio: number) => void): Promise<void> {
    if (this.buffersPrepared) {
      onProgress?.('Аудиодвижок готов', 1);
      return;
    }

    const ctx = this.ensureContext();
    if (!ctx) {
      onProgress?.('Аудио недоступно (беззвучный режим)', 1);
      return;
    }

    // 1. Pre-bake pink-weighted tire friction / screech noise buffer
    onProgress?.('Синтез шума сцепления шин и водной взвеси…', 0.2);
    await yieldTick();
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let seed = 48271;
    const nextRand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 4294967296) * 2 - 1;
    };

    this.tireNoiseBuffer = createCrossfadedBuffer(ctx, 2.0, () => {
      const white = nextRand();
      b0 = 0.997 * b0 + white * 0.029;
      b1 = 0.985 * b1 + white * 0.032;
      b2 = 0.950 * b2 + white * 0.048;
      // Blend crisp white highs + textured pink mids for realistic rubber slip & water hiss
      return clamp((b0 + b1 + b2) * 1.45 + white * 0.35, -1, 1);
    });

    // 2. Pre-bake granular off-road gravel + broadband wind ambience buffer
    onProgress?.('Синтез гравия, поребриков и шума ветра…', 0.5);
    await yieldTick();
    let lp = 0;
    this.gravelWindBuffer = createCrossfadedBuffer(ctx, 2.4, (i) => {
      const w = nextRand();
      lp = lp * 0.84 + w * 0.16;
      // Occasional subtle pebble transient pulses baked into gravel texture
      const grain = (i % 197 < 6 ? nextRand() * 0.55 : 0) + (i % 521 < 4 ? nextRand() * 0.4 : 0);
      return clamp(lp * 2.2 + w * 0.22 + grain, -1, 1);
    });

    // 3. Pre-bake metallic collision impact crunch + wall scrape buffer
    onProgress?.('Синтез ударов кузова и скрежета ограждений…', 0.78);
    await yieldTick();
    this.impactNoiseBuffer = createCrossfadedBuffer(ctx, 0.55, (i, sr, total) => {
      const t = i / total;
      const env = Math.exp(-t * 9.5);
      const metallicRing =
        Math.sin((i / sr) * Math.PI * 2 * 315) * 0.32 +
        Math.sin((i / sr) * Math.PI * 2 * 690) * 0.18;
      return clamp((nextRand() * 0.82 + metallicRing) * env, -1, 1);
    });

    this.scrapeNoiseBuffer = createCrossfadedBuffer(ctx, 1.6, (i, sr) => {
      const w = nextRand();
      const ring =
        Math.sin((i / sr) * Math.PI * 2 * 940) * 0.18 +
        Math.sin((i / sr) * Math.PI * 2 * 1420) * 0.14;
      return clamp(w * 0.72 + ring, -1, 1);
    });

    // 4. Build authentic PeriodicWave harmonic banks for I4, F6, and V10 engines
    onProgress?.('Калибровка гармоник двигателей I4 / F6 / V10…', 0.96);
    await yieldTick();

    // Veloce R4 (Inline-4 Turbo): crisp even harmonics + punchy upper zing
    const i4Real = new Float32Array([0, 0.95, 0.82, 0.28, 0.52, 0.16, 0.26, 0.08, 0.12]);
    const i4Imag = new Float32Array(i4Real.length);
    this.waveI4 = ctx.createPeriodicWave(i4Real, i4Imag, { disableNormalization: false });

    // Strada S6 (Flat-Six GT): singing balanced odd & even bark
    const f6Real = new Float32Array([0, 1.0, 0.62, 0.74, 0.36, 0.34, 0.22, 0.14, 0.09]);
    const f6Imag = new Float32Array(f6Real.length);
    this.waveF6 = ctx.createPeriodicWave(f6Real, f6Imag, { disableNormalization: false });

    // Magnum V10: deep growling fundamental + ferocious 2nd/3rd/5th howling overtones
    const v10Real = new Float32Array([0, 1.0, 0.88, 0.64, 0.32, 0.56, 0.24, 0.26, 0.15, 0.12, 0.14]);
    const v10Imag = new Float32Array(v10Real.length);
    this.waveV10 = ctx.createPeriodicWave(v10Real, v10Imag, { disableNormalization: false });

    this.buffersPrepared = true;
    onProgress?.('Аудиодвижок готов', 1.0);
  }

  private ensureBuffersSync(): void {
    if (this.buffersPrepared) return;
    const ctx = this.ensureContext();
    if (!ctx) return;

    let seed = 918273;
    const nextRand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 4294967296) * 2 - 1;
    };
    this.tireNoiseBuffer = createCrossfadedBuffer(ctx, 1.5, () => nextRand() * 0.8);
    this.gravelWindBuffer = createCrossfadedBuffer(ctx, 1.5, () => nextRand() * 0.7);
    this.impactNoiseBuffer = createCrossfadedBuffer(ctx, 0.45, (i, _sr, tot) =>
      nextRand() * Math.exp(-(i / tot) * 9)
    );
    this.scrapeNoiseBuffer = createCrossfadedBuffer(ctx, 1.2, () => nextRand() * 0.75);

    this.waveI4 = ctx.createPeriodicWave(
      new Float32Array([0, 0.95, 0.82, 0.28, 0.52, 0.16, 0.26]),
      new Float32Array(7)
    );
    this.waveF6 = ctx.createPeriodicWave(
      new Float32Array([0, 1.0, 0.62, 0.74, 0.36, 0.34, 0.22]),
      new Float32Array(7)
    );
    this.waveV10 = ctx.createPeriodicWave(
      new Float32Array([0, 1.0, 0.88, 0.64, 0.32, 0.56, 0.24, 0.26]),
      new Float32Array(8)
    );
    this.buffersPrepared = true;
  }

  startEngine(spec: CarSpec): void {
    const ctx = this.ensureContext();
    if (!ctx || !this.sceneGain) return;
    this.ensureBuffersSync();
    this.stopAll();

    const now = ctx.currentTime;
    const harmonic = spec.physics.engineHarmonic || 'f6';
    const baseFreq = clamp(spec.physics.enginePitchBase || 68, 38, 130);

    // --- Engine Voice Synth ---
    const outputGain = ctx.createGain();
    outputGain.gain.setValueAtTime(0.001, now);
    outputGain.gain.exponentialRampToValueAtTime(0.24, now + 0.18);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(420, now);
    filter.Q.setValueAtTime(harmonic === 'i4' ? 2.1 : harmonic === 'v10' ? 2.4 : 1.7, now);

    let shaper: WaveShaperNode | null = null;
    if (harmonic === 'v10' || harmonic === 'f6') {
      shaper = ctx.createWaveShaper();
      shaper.curve = createSoftClipCurve(harmonic === 'v10' ? 2.2 : 1.45);
      shaper.oversample = '2x';
      shaper.connect(filter);
    }

    const preFilterDest: AudioNode = shaper ?? filter;
    filter.connect(outputGain);
    outputGain.connect(this.sceneGain);

    // Primary firing-order harmonic oscillator
    const oscPrimary = ctx.createOscillator();
    const wave =
      harmonic === 'i4' ? this.waveI4 : harmonic === 'v10' ? this.waveV10 : this.waveF6;
    if (wave) {
      oscPrimary.setPeriodicWave(wave);
    } else {
      oscPrimary.type = 'sawtooth';
    }
    oscPrimary.frequency.setValueAtTime(baseFreq, now);
    const gainPrimary = ctx.createGain();
    gainPrimary.gain.value = 0.52;
    oscPrimary.connect(gainPrimary);
    gainPrimary.connect(preFilterDest);

    // Secondary harmonic character oscillator
    const oscSecondary = ctx.createOscillator();
    oscSecondary.type = harmonic === 'i4' ? 'triangle' : 'sawtooth';
    const secMult = harmonic === 'i4' ? 2.0 : harmonic === 'f6' ? 1.5 : 1.25;
    oscSecondary.frequency.setValueAtTime(baseFreq * secMult, now);
    if (harmonic === 'f6') oscSecondary.detune.value = 4.5;
    if (harmonic === 'v10') oscSecondary.detune.value = -3.5;
    const gainSecondary = ctx.createGain();
    gainSecondary.gain.value = harmonic === 'v10' ? 0.34 : harmonic === 'f6' ? 0.30 : 0.26;
    oscSecondary.connect(gainSecondary);
    gainSecondary.connect(preFilterDest);

    // Warm sub-octave bass body
    const oscSub = ctx.createOscillator();
    oscSub.type = 'triangle';
    oscSub.frequency.setValueAtTime(baseFreq * 0.5, now);
    const gainSub = ctx.createGain();
    gainSub.gain.value = harmonic === 'v10' ? 0.55 : harmonic === 'f6' ? 0.38 : 0.28;
    oscSub.connect(gainSub);
    gainSub.connect(filter);

    // Extra signature character layer (turbo whistle for I4, top-end wail for V10)
    let oscExtra: OscillatorNode | null = null;
    let gainExtra: GainNode | null = null;
    if (harmonic === 'i4' || harmonic === 'v10') {
      oscExtra = ctx.createOscillator();
      oscExtra.type = 'sine';
      oscExtra.frequency.setValueAtTime(baseFreq * (harmonic === 'i4' ? 6.5 : 2.5), now);
      gainExtra = ctx.createGain();
      gainExtra.gain.value = 0.001;
      oscExtra.connect(gainExtra);
      gainExtra.connect(outputGain);
      oscExtra.start(now);
    }

    oscPrimary.start(now);
    oscSecondary.start(now);
    oscSub.start(now);

    this.engineRig = {
      harmonic,
      oscPrimary,
      oscSecondary,
      oscSub,
      oscExtra,
      gainPrimary,
      gainSecondary,
      gainSub,
      gainExtra,
      filter,
      shaper,
      outputGain,
    };

    // --- Continuous Environment Loops ---
    if (this.tireNoiseBuffer && this.gravelWindBuffer && this.scrapeNoiseBuffer) {
      // 1. Tire Screech / Wet Hiss
      const tireSrc = ctx.createBufferSource();
      tireSrc.buffer = this.tireNoiseBuffer;
      tireSrc.loop = true;

      const tireFilter1 = ctx.createBiquadFilter();
      tireFilter1.type = 'bandpass';
      tireFilter1.frequency.value = 1120;
      tireFilter1.Q.value = 4.8;

      const tireFilter2 = ctx.createBiquadFilter();
      tireFilter2.type = 'bandpass';
      tireFilter2.frequency.value = 2050;
      tireFilter2.Q.value = 3.8;

      const tireGain = ctx.createGain();
      tireGain.gain.value = 0.0001;

      tireSrc.connect(tireFilter1);
      tireSrc.connect(tireFilter2);
      tireFilter1.connect(tireGain);
      tireFilter2.connect(tireGain);
      tireGain.connect(this.sceneGain);
      tireSrc.start(now);

      // 2. Gravel / Curb Rumble
      const gravelSrc = ctx.createBufferSource();
      gravelSrc.buffer = this.gravelWindBuffer;
      gravelSrc.loop = true;

      const gravelFilter = ctx.createBiquadFilter();
      gravelFilter.type = 'lowpass';
      gravelFilter.frequency.value = 280;
      gravelFilter.Q.value = 1.2;

      const gravelGain = ctx.createGain();
      gravelGain.gain.value = 0.0001;

      gravelSrc.connect(gravelFilter);
      gravelFilter.connect(gravelGain);
      gravelGain.connect(this.sceneGain);
      gravelSrc.start(now);

      // 3. Aerodynamic High-Speed Wind Rush
      const windSrc = ctx.createBufferSource();
      windSrc.buffer = this.gravelWindBuffer;
      windSrc.loop = true;

      const windFilter = ctx.createBiquadFilter();
      windFilter.type = 'bandpass';
      windFilter.frequency.value = 520;
      windFilter.Q.value = 0.9;

      const windGain = ctx.createGain();
      windGain.gain.value = 0.0001;

      windSrc.connect(windFilter);
      windFilter.connect(windGain);
      windGain.connect(this.sceneGain);
      windSrc.start(now);

      // 4. Barrier / Car Metallic Scrape
      const scrapeSrc = ctx.createBufferSource();
      scrapeSrc.buffer = this.scrapeNoiseBuffer;
      scrapeSrc.loop = true;

      const scrapeFilter = ctx.createBiquadFilter();
      scrapeFilter.type = 'bandpass';
      scrapeFilter.frequency.value = 1680;
      scrapeFilter.Q.value = 2.6;

      const scrapeGain = ctx.createGain();
      scrapeGain.gain.value = 0.0001;

      scrapeSrc.connect(scrapeFilter);
      scrapeFilter.connect(scrapeGain);
      scrapeGain.connect(this.sceneGain);
      scrapeSrc.start(now);

      this.envLoops = {
        tireSrc,
        tireFilter1,
        tireFilter2,
        tireGain,
        gravelSrc,
        gravelFilter,
        gravelGain,
        windSrc,
        windFilter,
        windGain,
        scrapeSrc,
        scrapeFilter,
        scrapeGain,
      };
    }

    this.lastGear = 1;
    this.shiftPopCooldown = 0;
  }

  private playShiftPop(isUpshift: boolean, harmonic: 'i4' | 'f6' | 'v10'): void {
    const ctx = this.ctx;
    if (!ctx || !this.sceneGain || ctx.state !== 'running') return;

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';

    const startHz = harmonic === 'v10' ? 115 : harmonic === 'f6' ? 140 : 165;
    const endHz = isUpshift ? startHz * 0.48 : startHz * 1.32;
    osc.frequency.setValueAtTime(startHz, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(32, endHz), now + 0.065);

    const peak = harmonic === 'v10' ? 0.14 : 0.09;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0008, now + 0.075);

    osc.connect(gain);
    gain.connect(this.sceneGain);
    osc.start(now);
    osc.stop(now + 0.085);
  }

  update(state: CarPhysicsState, spec: CarSpec, wetness: number, dt: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.engineRig || this.paused) return;
    if (ctx.state !== 'running') return;

    const now = ctx.currentTime;
    const smoothT = 0.032;
    const phys = spec.physics;
    const idleRpm = phys.idleRpm || 1000;
    const redlineRpm = phys.redlineRpm || 7800;
    const rpmNorm = clamp((state.rpm - idleRpm) / Math.max(500, redlineRpm - idleRpm), 0, 1.06);
    const load = clamp(state.throttle, 0, 1);

    // --- 1. Engine Pitch, Throttle Load Filter & Gear-Shift Transient ---
    const rig = this.engineRig;
    const basePitch = clamp(phys.enginePitchBase || 68, 38, 130);
    const fundFreq = basePitch * (0.72 + 2.62 * rpmNorm);
    const secMult = rig.harmonic === 'i4' ? 2.0 : rig.harmonic === 'f6' ? 1.5 : 1.25;

    rig.oscPrimary.frequency.setTargetAtTime(fundFreq, now, smoothT);
    rig.oscSecondary.frequency.setTargetAtTime(fundFreq * secMult, now, smoothT);
    rig.oscSub.frequency.setTargetAtTime(fundFreq * 0.5, now, smoothT);

    // Lowpass opens aggressively under throttle load & high RPM, closes gently on overrun coast
    const minCut = rig.harmonic === 'v10' ? 240 : rig.harmonic === 'f6' ? 300 : 360;
    const maxCut = rig.harmonic === 'v10' ? 2850 : rig.harmonic === 'f6' ? 2550 : 3200;
    const cutoff = minCut + (maxCut - minCut) * (0.18 + 0.48 * rpmNorm + 0.34 * load * (0.35 + 0.65 * rpmNorm));
    rig.filter.frequency.setTargetAtTime(cutoff, now, 0.04);

    // Engine volume breathes with throttle load & RPM
    let targetEngGain = 0.16 + 0.10 * load + 0.07 * rpmNorm;

    // Detect gear shifts for tactile exhaust pop & brief cut
    if (this.shiftPopCooldown > 0) this.shiftPopCooldown = Math.max(0, this.shiftPopCooldown - dt);
    if (state.gear !== this.lastGear) {
      if (state.gear > 0 && this.lastGear > 0 && this.shiftPopCooldown <= 0 && state.speedKmh > 35) {
        const isUp = state.gear > this.lastGear;
        this.playShiftPop(isUp, rig.harmonic);
        if (isUp) {
          rig.outputGain.gain.setTargetAtTime(targetEngGain * 0.52, now, 0.012);
          targetEngGain *= 0.82;
        }
        this.shiftPopCooldown = 0.16;
      }
      this.lastGear = state.gear;
    }
    rig.outputGain.gain.setTargetAtTime(targetEngGain, now, 0.045);

    // Extra harmonic voice: crisp turbo spool on I4, screaming top-end V10 resonance
    if (rig.oscExtra && rig.gainExtra) {
      if (rig.harmonic === 'i4') {
        const turboFreq = 720 + rpmNorm * 1450 + load * 420;
        const turboGain = clamp((rpmNorm - 0.32) * load * 0.055, 0.0001, 0.045);
        rig.oscExtra.frequency.setTargetAtTime(turboFreq, now, 0.06);
        rig.gainExtra.gain.setTargetAtTime(turboGain, now, 0.07);
      } else {
        // V10 top-end scream harmonic
        rig.oscExtra.frequency.setTargetAtTime(fundFreq * 2.5, now, smoothT);
        const wailGain = clamp((rpmNorm - 0.45) * (0.4 + 0.6 * load) * 0.12, 0.0001, 0.085);
        rig.gainExtra.gain.setTargetAtTime(wailGain, now, 0.05);
      }
    }

    // --- 2. Environmental Continuous Loops ---
    const env = this.envLoops;
    if (env) {
      const speedKmh = state.speedKmh;
      const wet = clamp(wetness, 0, 1);

      // A. Tire Screech (dry) vs Wet Spray Wash (wet port)
      const brakeLock = state.brake > 0.68 && state.slipRatio > 0.2 && speedKmh > 35 ? 0.68 : 0;
      const slipMag = state.offRoad ? 0 : clamp(Math.max(state.driftIntensity, brakeLock), 0, 1);
      const wetRoadSpray =
        wet > 0.45 && !state.offRoad && speedKmh > 65
          ? clamp((speedKmh - 65) / 190, 0, 1) * 0.12 * wet
          : 0;

      if (wet > 0.45) {
        // Wet night port: softer wider bandpass -> cool hissing water wash
        env.tireFilter1.Q.setTargetAtTime(1.5, now, 0.08);
        env.tireFilter2.Q.setTargetAtTime(1.2, now, 0.08);
        env.tireFilter1.frequency.setTargetAtTime(1350 + speedKmh * 3.5, now, 0.06);
        env.tireFilter2.frequency.setTargetAtTime(2450 + slipMag * 650, now, 0.06);
        env.tireGain.gain.setTargetAtTime(
          Math.max(0.0001, slipMag * 0.17 + wetRoadSpray),
          now,
          0.05
        );
      } else {
        // Dry asphalt: pitched resonant rubber chirp/screech
        const slipPitch = 960 + clamp(speedKmh / 240, 0, 1) * 280 + slipMag * 210;
        env.tireFilter1.Q.setTargetAtTime(5.2, now, 0.08);
        env.tireFilter2.Q.setTargetAtTime(4.0, now, 0.08);
        env.tireFilter1.frequency.setTargetAtTime(slipPitch, now, 0.05);
        env.tireFilter2.frequency.setTargetAtTime(slipPitch * 1.82, now, 0.05);
        const screechVol = slipMag > 0.14 ? Math.pow((slipMag - 0.14) / 0.86, 1.15) * 0.22 : 0.0001;
        env.tireGain.gain.setTargetAtTime(screechVol, now, 0.045);
      }

      // B. Off-Road Gravel Rumble & Curb Rumble Strips
      this.curbLfoPhase += Math.abs(state.speed) * dt * 4.8;
      if (state.offRoad && speedKmh > 6) {
        const sp = clamp(speedKmh / 120, 0.12, 1.0);
        env.gravelFilter.frequency.setTargetAtTime(210 + sp * 360, now, 0.06);
        env.gravelGain.gain.setTargetAtTime(sp * 0.26, now, 0.06);
      } else if (state.onCurb && speedKmh > 12) {
        const sp = clamp(speedKmh / 140, 0.15, 1.0);
        const pulse = 0.65 + 0.35 * Math.sin(this.curbLfoPhase);
        env.gravelFilter.frequency.setTargetAtTime(105 + sp * 65, now, 0.03);
        env.gravelGain.gain.setTargetAtTime(sp * 0.18 * pulse, now, 0.03);
      } else {
        env.gravelGain.gain.setTargetAtTime(0.0001, now, 0.07);
      }

      // C. High-Speed Aerodynamic Wind Rush (>95 km/h)
      if (speedKmh > 95) {
        const windNorm = clamp((speedKmh - 95) / 215, 0, 1);
        env.windFilter.frequency.setTargetAtTime(380 + windNorm * 580, now, 0.08);
        env.windGain.gain.setTargetAtTime(windNorm * windNorm * 0.16, now, 0.08);
      } else {
        env.windGain.gain.setTargetAtTime(0.0001, now, 0.09);
      }

      // D. Continuous Barrier / Side-to-Side Metallic Scrape
      if (state.scrapeIntensity > 0.12) {
        env.scrapeFilter.frequency.setTargetAtTime(1300 + state.scrapeIntensity * 1100, now, 0.04);
        env.scrapeGain.gain.setTargetAtTime(state.scrapeIntensity * 0.18, now, 0.04);
      } else {
        env.scrapeGain.gain.setTargetAtTime(0.0001, now, 0.05);
      }
    }

    // Automatic impact thud hook (cooldown-deduplicated with explicit playImpact calls)
    if (state.impactIntensity > 0.14) {
      this.playImpact(state.impactIntensity);
    }
  }

  playImpact(intensity: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.sceneGain || ctx.state !== 'running') return;

    const now = ctx.currentTime;
    if (now - this.lastImpactTime < 0.085) return;
    this.lastImpactTime = now;

    const power = clamp(intensity, 0.1, 1.0);

    // 1. Punchy low-end chassis thud
    const thudOsc = ctx.createOscillator();
    const thudGain = ctx.createGain();
    thudOsc.type = 'sine';
    thudOsc.frequency.setValueAtTime(118 + power * 42, now);
    thudOsc.frequency.exponentialRampToValueAtTime(34, now + 0.15);

    thudGain.gain.setValueAtTime(0.001, now);
    thudGain.gain.linearRampToValueAtTime(0.32 * power, now + 0.006);
    thudGain.gain.exponentialRampToValueAtTime(0.0008, now + 0.18);

    thudOsc.connect(thudGain);
    thudGain.connect(this.sceneGain);
    thudOsc.start(now);
    thudOsc.stop(now + 0.2);

    // 2. Metallic crunch noise burst
    if (this.impactNoiseBuffer) {
      const src = ctx.createBufferSource();
      src.buffer = this.impactNoiseBuffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(900 + power * 2400, now);
      filter.frequency.exponentialRampToValueAtTime(280, now + 0.22);

      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.28 * power, now);
      nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.26);

      src.connect(filter);
      filter.connect(nGain);
      nGain.connect(this.sceneGain);
      src.start(now);
      src.stop(now + 0.28);
    }
  }

  private playToneNote(
    freq: number,
    startOffset: number,
    duration: number,
    peakGain: number,
    type: OscillatorType = 'triangle',
    useMasterBypassPause = true
  ): void {
    const ctx = this.ensureContext();
    const dest = useMasterBypassPause ? this.masterGain : this.sceneGain;
    if (!ctx || !dest || ctx.state !== 'running') return;

    const t0 = ctx.currentTime + startOffset;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);

    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.linearRampToValueAtTime(peakGain, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0005, t0 + duration);

    osc.connect(gain);
    gain.connect(dest);
    osc.start(t0);
    osc.stop(t0 + duration + 0.02);
  }

  playCountdownTone(isGo: boolean): void {
    this.unlock();
    if (isGo) {
      // Bright motorsport green-light GO chord (C6 + E6)
      this.playToneNote(1046.5, 0, 0.38, 0.22, 'triangle', true);
      this.playToneNote(1318.5, 0, 0.36, 0.14, 'sine', true);
    } else {
      // Crisp red-light countdown pip (C5 + subtle octave ping)
      this.playToneNote(523.25, 0, 0.16, 0.2, 'triangle', true);
      this.playToneNote(1046.5, 0, 0.09, 0.06, 'sine', true);
    }
  }

  playLapChime(isRecord: boolean): void {
    if (isRecord) {
      // Sparkling personal-best lap arpeggio (A5 -> C#6 -> E6 -> A6)
      this.playToneNote(880.0, 0.0, 0.18, 0.15, 'triangle', true);
      this.playToneNote(1108.73, 0.075, 0.18, 0.15, 'triangle', true);
      this.playToneNote(1318.51, 0.15, 0.22, 0.16, 'triangle', true);
      this.playToneNote(1760.0, 0.23, 0.36, 0.18, 'sine', true);
    } else {
      // Clean standard lap chime (A5 -> E6)
      this.playToneNote(880.0, 0.0, 0.16, 0.14, 'triangle', true);
      this.playToneNote(1318.51, 0.09, 0.26, 0.15, 'sine', true);
    }
  }

  playFinishFanfare(isWin: boolean): void {
    if (isWin) {
      // Heroic checkered-flag victory fanfare (C5 - E5 - G5 - C6 chord)
      this.playToneNote(523.25, 0.0, 0.24, 0.17, 'triangle', true);
      this.playToneNote(659.25, 0.1, 0.26, 0.17, 'triangle', true);
      this.playToneNote(783.99, 0.2, 0.3, 0.18, 'triangle', true);
      this.playToneNote(1046.5, 0.32, 0.68, 0.22, 'triangle', true);
      this.playToneNote(1318.51, 0.34, 0.65, 0.13, 'sine', true);
      this.playToneNote(523.25, 0.32, 0.65, 0.12, 'sine', true);
    } else {
      // Warm resolving finish cadence
      this.playToneNote(392.0, 0.0, 0.22, 0.15, 'triangle', true);
      this.playToneNote(523.25, 0.12, 0.28, 0.16, 'triangle', true);
      this.playToneNote(659.25, 0.25, 0.52, 0.17, 'sine', true);
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!this.ctx || !this.sceneGain) return;
    const now = this.ctx.currentTime;
    this.sceneGain.gain.cancelScheduledValues(now);
    this.sceneGain.gain.setTargetAtTime(paused ? 0 : 1, now, 0.03);
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = clamp(volume, 0, 1);
    this.muted = muted;
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    this.masterGain.gain.cancelScheduledValues(now);
    this.masterGain.gain.setTargetAtTime(this.muted ? 0 : this.volume, now, 0.03);
  }

  stopAll(): void {
    if (this.engineRig) {
      const rig = this.engineRig;
      try {
        rig.oscPrimary.stop();
        rig.oscSecondary.stop();
        rig.oscSub.stop();
        rig.oscExtra?.stop();
      } catch {
        // Already stopped
      }
      rig.oscPrimary.disconnect();
      rig.oscSecondary.disconnect();
      rig.oscSub.disconnect();
      rig.oscExtra?.disconnect();
      rig.gainPrimary.disconnect();
      rig.gainSecondary.disconnect();
      rig.gainSub.disconnect();
      rig.gainExtra?.disconnect();
      rig.shaper?.disconnect();
      rig.filter.disconnect();
      rig.outputGain.disconnect();
      this.engineRig = null;
    }

    if (this.envLoops) {
      const env = this.envLoops;
      try {
        env.tireSrc.stop();
        env.gravelSrc.stop();
        env.windSrc.stop();
        env.scrapeSrc.stop();
      } catch {
        // Already stopped
      }
      env.tireSrc.disconnect();
      env.tireFilter1.disconnect();
      env.tireFilter2.disconnect();
      env.tireGain.disconnect();
      env.gravelSrc.disconnect();
      env.gravelFilter.disconnect();
      env.gravelGain.disconnect();
      env.windSrc.disconnect();
      env.windFilter.disconnect();
      env.windGain.disconnect();
      env.scrapeSrc.disconnect();
      env.scrapeFilter.disconnect();
      env.scrapeGain.disconnect();
      this.envLoops = null;
    }
  }

  dispose(): void {
    this.stopAll();
    this.disposed = true;
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.masterGain = null;
    this.sceneGain = null;
    this.compressor = null;
    this.tireNoiseBuffer = null;
    this.gravelWindBuffer = null;
    this.impactNoiseBuffer = null;
    this.scrapeNoiseBuffer = null;
    this.waveI4 = null;
    this.waveF6 = null;
    this.waveV10 = null;
    this.buffersPrepared = false;
  }
}
