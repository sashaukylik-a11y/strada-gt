import type { TrackSpline } from '../core/spline';
import type { CameraMode, CarPhysicsState, GameMode } from '../types';
import { CAMERA_LABELS } from '../game/cameraRig';
import { InputController } from '../game/input';
import { formatDelta, formatTime } from './format';
import { MinimapRenderer, type GhostMarker } from './minimap';

export interface HudCallbacks {
  onToggleCamera: () => void;
  onTogglePause: () => void;
  onResetCar: () => void;
}

export class RaceHud {
  readonly root: HTMLDivElement;
  private readonly minimap: MinimapRenderer;
  private readonly posValueEl: HTMLElement;
  private readonly posTotalEl: HTMLElement;
  private readonly posLabelEl: HTMLElement;
  private readonly lapValEl: HTMLElement;
  private readonly currentTimeEl: HTMLElement;
  private readonly bestTimeEl: HTMLElement;
  private readonly deltaPillEl: HTMLElement;
  private readonly cameraLabelEl: HTMLElement;
  private readonly countdownBoxEl: HTMLElement;
  private readonly countdownLamps: HTMLElement[];
  private readonly countdownTextEl: HTMLElement;
  private readonly toastEl: HTMLElement;
  private readonly wrongWayEl: HTMLElement;
  private readonly speedNumEl: HTMLElement;
  private readonly gearBadgeEl: HTMLElement;
  private readonly rpmFillEl: HTMLElement;
  private readonly rpmTextEl: HTMLElement;
  private readonly brakePillEl: HTMLElement;
  private readonly driftPillEl: HTMLElement;
  private readonly touchWrapEl: HTMLElement;

  private toastTimer = 0;
  private touchUnbinders: Array<() => void> = [];

  constructor(container: HTMLElement, input: InputController, callbacks: HudCallbacks) {
    this.root = document.createElement('div');
    this.root.className = 'hud-layer is-hidden';
    this.root.innerHTML = `
      <div class="hud-top-left">
        <div class="hud-pos-box">
          <span class="hud-micro-label" data-el="pos-label">Позиция</span>
          <div class="hud-pos-val">
            <span data-el="pos-val">1</span><span class="hud-pos-total" data-el="pos-total"> / 6</span>
          </div>
        </div>
        <div class="hud-timing-box">
          <div class="hud-time-col">
            <span class="hud-micro-label">Круг</span>
            <span class="hud-time-val" data-el="lap-val">1 / 3</span>
          </div>
          <div class="hud-time-col">
            <span class="hud-micro-label">Текущий</span>
            <span class="hud-time-val" data-el="cur-time">0:00.000</span>
          </div>
          <div class="hud-time-col">
            <span class="hud-micro-label">Лучший</span>
            <span class="hud-time-sub" data-el="best-time">--:--.---</span>
          </div>
          <span class="hud-delta-pill is-hidden" data-el="delta-pill">+0.00 с</span>
        </div>
      </div>

      <div class="hud-top-right">
        <button type="button" class="hud-action-btn" data-action="camera" title="Сменить камеру (C)">
          <span data-el="cam-label">Дальний</span>
          <span class="hud-kbd">C</span>
        </button>
        <button type="button" class="hud-action-btn" data-action="reset" title="Вернуть на трассу (R)">
          <span>На трассу</span>
          <span class="hud-kbd">R</span>
        </button>
        <button type="button" class="hud-action-btn" data-action="pause" title="Пауза (Esc)">
          <span>Пауза</span>
          <span class="hud-kbd">Esc</span>
        </button>
      </div>

      <div class="hud-center-banner">
        <div class="countdown-box is-hidden" data-el="countdown-box">
          <div class="countdown-lights">
            <span class="countdown-lamp" data-lamp="0"></span>
            <span class="countdown-lamp" data-lamp="1"></span>
            <span class="countdown-lamp" data-lamp="2"></span>
            <span class="countdown-lamp" data-lamp="3"></span>
            <span class="countdown-lamp" data-lamp="4"></span>
          </div>
          <div class="countdown-text" data-el="countdown-text">3</div>
        </div>
        <div class="race-toast is-hidden" data-el="toast"></div>
      </div>

      <div class="wrong-way-banner is-hidden" data-el="wrong-way">
        Неверное направление — развернитесь или нажмите R
      </div>

      <div class="hud-minimap-wrap">
        <canvas data-el="minimap" width="152" height="152"></canvas>
      </div>

      <div class="hud-cluster">
        <div class="rpm-bar-track">
          <div class="rpm-bar-fill" data-el="rpm-fill"></div>
        </div>
        <div class="cluster-main">
          <div class="speed-readout">
            <span class="speed-num" data-el="speed-num">0</span>
            <span class="speed-unit">км/ч</span>
          </div>
          <div class="gear-badge" data-el="gear-badge">1</div>
        </div>
        <div class="cluster-footer">
          <span data-el="rpm-text">1100 об/мин</span>
          <div class="pedal-indicators">
            <span class="pedal-pill" data-el="brake-pill">ТОРМ</span>
            <span class="pedal-pill" data-el="drift-pill">ЗАНОС</span>
          </div>
        </div>
      </div>

      <div class="touch-controls is-hidden" data-el="touch-wrap">
        <div class="touch-left-pad">
          <button type="button" class="touch-btn" data-touch="left" aria-label="Повернуть налево">◄</button>
          <button type="button" class="touch-btn" data-touch="right" aria-label="Повернуть направо">►</button>
        </div>
        <div class="touch-right-pad">
          <button type="button" class="touch-btn is-drift" data-touch="handbrake" aria-label="Ручник">РУЧН</button>
          <button type="button" class="touch-btn is-brake" data-touch="brake" aria-label="Тормоз">ТОРМ</button>
          <button type="button" class="touch-btn is-throttle" data-touch="throttle" aria-label="Газ">ГАЗ</button>
        </div>
      </div>
    `;

    container.appendChild(this.root);

    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    this.posLabelEl = q('[data-el="pos-label"]');
    this.posValueEl = q('[data-el="pos-val"]');
    this.posTotalEl = q('[data-el="pos-total"]');
    this.lapValEl = q('[data-el="lap-val"]');
    this.currentTimeEl = q('[data-el="cur-time"]');
    this.bestTimeEl = q('[data-el="best-time"]');
    this.deltaPillEl = q('[data-el="delta-pill"]');
    this.cameraLabelEl = q('[data-el="cam-label"]');
    this.countdownBoxEl = q('[data-el="countdown-box"]');
    this.countdownLamps = Array.from(this.root.querySelectorAll('[data-lamp]'));
    this.countdownTextEl = q('[data-el="countdown-text"]');
    this.toastEl = q('[data-el="toast"]');
    this.wrongWayEl = q('[data-el="wrong-way"]');
    this.speedNumEl = q('[data-el="speed-num"]');
    this.gearBadgeEl = q('[data-el="gear-badge"]');
    this.rpmFillEl = q('[data-el="rpm-fill"]');
    this.rpmTextEl = q('[data-el="rpm-text"]');
    this.brakePillEl = q('[data-el="brake-pill"]');
    this.driftPillEl = q('[data-el="drift-pill"]');
    this.touchWrapEl = q('[data-el="touch-wrap"]');

    this.minimap = new MinimapRenderer(q<HTMLCanvasElement>('[data-el="minimap"]'));

    q('[data-action="camera"]').addEventListener('click', (e) => {
      (e.currentTarget as HTMLElement).blur();
      callbacks.onToggleCamera();
    });
    q('[data-action="reset"]').addEventListener('click', (e) => {
      (e.currentTarget as HTMLElement).blur();
      callbacks.onResetCar();
    });
    q('[data-action="pause"]').addEventListener('click', (e) => {
      (e.currentTarget as HTMLElement).blur();
      callbacks.onTogglePause();
    });

    const actions: Array<'left' | 'right' | 'throttle' | 'brake' | 'handbrake'> = [
      'left',
      'right',
      'throttle',
      'brake',
      'handbrake',
    ];
    for (const act of actions) {
      const btn = this.root.querySelector(`[data-touch="${act}"]`) as HTMLElement | null;
      if (btn) {
        this.touchUnbinders.push(input.bindTouchButton(btn, act));
      }
    }
  }

  configure(spline: TrackSpline, mode: GameMode, totalLaps: number, totalCars: number): void {
    this.minimap.setTrack(spline);
    if (mode === 'race') {
      this.posLabelEl.textContent = 'Позиция';
      this.posTotalEl.textContent = ` / ${totalCars}`;
      this.posTotalEl.classList.remove('is-hidden');
    } else {
      this.posLabelEl.textContent = 'Режим';
      this.posValueEl.textContent = 'TT';
      this.posTotalEl.classList.add('is-hidden');
    }
    this.lapValEl.textContent = `1 / ${totalLaps}`;
    this.deltaPillEl.classList.add('is-hidden');
    this.wrongWayEl.classList.add('is-hidden');
    this.toastEl.classList.add('is-hidden');
    this.toastTimer = 0;
  }

  setVisible(visible: boolean): void {
    this.root.classList.toggle('is-hidden', !visible);
  }

  setTouchControlsVisible(visible: boolean): void {
    this.touchWrapEl.classList.toggle('is-hidden', !visible);
    this.root.classList.toggle('has-touch', visible);
  }

  setCameraMode(mode: CameraMode): void {
    this.cameraLabelEl.textContent = CAMERA_LABELS[mode];
  }

  setCountdown(visible: boolean, litRedCount: number, isGreen: boolean, label: string): void {
    this.countdownBoxEl.classList.toggle('is-hidden', !visible);
    if (!visible) return;

    this.countdownTextEl.textContent = label;
    for (let i = 0; i < this.countdownLamps.length; i++) {
      const lamp = this.countdownLamps[i];
      lamp.classList.toggle('is-red', !isGreen && i < litRedCount);
      lamp.classList.toggle('is-green', isGreen);
    }
  }

  showToast(message: string, isRecord = false, durationSec = 2.2): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.toggle('is-record', isRecord);
    this.toastEl.classList.remove('is-hidden');
    this.toastTimer = durationSec;
  }

  update(params: {
    dt: number;
    mode: GameMode;
    totalLaps: number;
    player: CarPhysicsState;
    allCars: CarPhysicsState[];
    currentLapTime: number;
    bestLapTime: number | null;
    ghostDeltaSec: number | null;
    ghostMarker: GhostMarker | null;
    redlineRpm: number;
    idleRpm: number;
  }): void {
    const {
      dt,
      mode,
      totalLaps,
      player,
      allCars,
      currentLapTime,
      bestLapTime,
      ghostDeltaSec,
      ghostMarker,
      redlineRpm,
      idleRpm,
    } = params;

    if (mode === 'race') {
      this.posValueEl.textContent = String(player.position);
    }
    const clampedLap = Math.min(totalLaps, Math.max(1, player.lap));
    this.lapValEl.textContent = `${clampedLap} / ${totalLaps}`;
    this.currentTimeEl.textContent = formatTime(currentLapTime);
    this.bestTimeEl.textContent = formatTime(bestLapTime);

    if (ghostDeltaSec !== null && Number.isFinite(ghostDeltaSec)) {
      this.deltaPillEl.classList.remove('is-hidden');
      this.deltaPillEl.textContent = formatDelta(ghostDeltaSec);
      this.deltaPillEl.classList.toggle('is-faster', ghostDeltaSec <= 0);
      this.deltaPillEl.classList.toggle('is-slower', ghostDeltaSec > 0);
    } else {
      this.deltaPillEl.classList.add('is-hidden');
    }

    const kmh = Math.max(0, Math.round(Math.abs(player.speedKmh)));
    this.speedNumEl.textContent = String(kmh);
    this.gearBadgeEl.textContent = player.gear < 0 ? 'R' : String(player.gear);

    const rpmNorm = Math.max(
      0.04,
      Math.min(1, (player.rpm - idleRpm * 0.6) / Math.max(1, redlineRpm - idleRpm * 0.6))
    );
    this.rpmFillEl.style.transform = `scaleX(${rpmNorm.toFixed(3)})`;
    this.rpmTextEl.textContent = `${Math.round(player.rpm)} об/мин`;

    this.brakePillEl.classList.toggle('is-brake-on', player.brake > 0.12);
    this.driftPillEl.classList.toggle('is-drift-on', player.driftIntensity > 0.28 || player.handbrake);

    this.wrongWayEl.classList.toggle('is-hidden', !player.wrongWay);

    if (this.toastTimer > 0) {
      this.toastTimer -= dt;
      if (this.toastTimer <= 0) {
        this.toastEl.classList.add('is-hidden');
      }
    }

    this.minimap.render(allCars, ghostMarker);
  }

  dispose(): void {
    for (const unbind of this.touchUnbinders) unbind();
    this.touchUnbinders = [];
    this.root.remove();
  }
}
