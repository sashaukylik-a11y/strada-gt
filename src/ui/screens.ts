import { CAR_LIST, getCarSpec } from '../cars/carSpecs';
import { TRACK_LIST, getTrackDefinition } from '../tracks/trackData';
import { TrackSpline } from '../core/spline';
import { CAMERA_LABELS } from '../game/cameraRig';
import { getAllTrackRecords } from '../game/storage';
import type {
  CameraMode,
  CarId,
  GameMode,
  GameSettings,
  LoadStageProgress,
  QualityLevel,
  StandingsEntry,
  TouchControlPref,
  TrackId,
} from '../types';
import { formatDelta, formatDistanceKm, formatTime } from './format';
import { buildTrackSvgPath } from './minimap';

export interface FinishSummary {
  mode: GameMode;
  trackId: TrackId;
  carId: CarId;
  position: number;
  totalCars: number;
  totalTimeSec: number;
  bestLapSec: number | null;
  lapTimes: number[];
  topSpeedKmh: number;
  isNewBestLap: boolean;
  previousBestLapSec: number | null;
  isNewBestRace: boolean;
  standings: StandingsEntry[];
}

export interface ScreenCallbacks {
  onSelectCar: (carId: CarId) => void;
  onSelectTrack: (trackId: TrackId) => void;
  onSelectMode: (mode: GameMode) => void;
  onStartRace: () => void;
  onUpdateSettings: (patch: Partial<GameSettings>) => void;
  onResumeRace: () => void;
  onRestartRace: () => void;
  onCycleCamera: () => CameraMode;
  onExitToGarage: () => void;
}

const STAGE_TITLES = [
  'Данные трассы и автомобиля',
  'Процедурные текстуры и PBR-карты',
  'Геометрия трассы и окружение',
  'Сборка 3D-моделей автомобилей',
  'Синтез и буферы звукового движка',
  'Компиляция и прогрев шейдеров',
];

export class ScreenController {
  private readonly container: HTMLElement;
  private readonly callbacks: ScreenCallbacks;

  private selectedCarId: CarId = 'strada';
  private selectedTrackId: TrackId = 'canyon';
  private selectedMode: GameMode = 'race';
  private selectedLaps = 3;
  private settings: GameSettings;
  private activeCameraMode: CameraMode = 'far';

  private trackPreviewCache = new Map<TrackId, { svgPath: string; lengthM: number }>();

  // Persistent DOM roots
  private readonly garageEl: HTMLDivElement;
  private readonly loadingEl: HTMLDivElement;
  private readonly modalEl: HTMLDivElement;

  private activeModal: 'none' | 'settings' | 'controls' | 'pause' | 'finish' = 'none';
  private returnModalAfterSub: 'none' | 'pause' = 'none';

  constructor(container: HTMLElement, initialSettings: GameSettings, callbacks: ScreenCallbacks) {
    this.container = container;
    this.settings = { ...initialSettings };
    this.callbacks = callbacks;

    // Precompute lightweight track spline silhouettes for garage cards
    for (const def of TRACK_LIST) {
      const spline = new TrackSpline(def, 180);
      this.trackPreviewCache.set(def.id, {
        svgPath: buildTrackSvgPath(spline, 112, 74, 9),
        lengthM: spline.totalLength,
      });
    }

    this.garageEl = document.createElement('div');
    this.garageEl.className = 'garage-screen';
    this.container.appendChild(this.garageEl);

    this.loadingEl = document.createElement('div');
    this.loadingEl.className = 'loading-screen is-hidden';
    this.container.appendChild(this.loadingEl);

    this.modalEl = document.createElement('div');
    this.modalEl.className = 'modal-backdrop is-hidden';
    this.container.appendChild(this.modalEl);

    this.renderGarage();
  }

  getSelection(): { carId: CarId; trackId: TrackId; mode: GameMode; laps: number } {
    return {
      carId: this.selectedCarId,
      trackId: this.selectedTrackId,
      mode: this.selectedMode,
      laps: this.selectedLaps,
    };
  }

  setSettings(settings: GameSettings): void {
    this.settings = { ...settings };
    if (this.activeModal === 'settings') {
      this.renderSettingsModal();
    }
  }

  setCameraMode(mode: CameraMode): void {
    this.activeCameraMode = mode;
    if (this.activeModal === 'pause') {
      this.renderPauseModal();
    }
  }

  showGarage(): void {
    this.hideModal();
    this.loadingEl.classList.add('is-hidden');
    this.garageEl.classList.remove('is-hidden');
    this.renderGarage();
  }

  hideGarage(): void {
    this.garageEl.classList.add('is-hidden');
  }

  showLoading(trackId: TrackId, carId: CarId, mode: GameMode, laps = 3): void {
    this.hideGarage();
    this.hideModal();
    const track = getTrackDefinition(trackId);
    const car = getCarSpec(carId);
    const lapWord = laps === 1 ? 'круг' : laps < 5 ? 'круга' : 'кругов';
    const modeLabel =
      mode === 'race'
        ? `Гонка • ${laps} ${lapWord} • 6 машин`
        : `Заезд на время • ${laps} ${lapWord}`;

    this.loadingEl.innerHTML = `
      <div class="loading-card">
        <div class="loading-header">
          <div>
            <h2 class="loading-title">${track.atmosphere.name}</h2>
            <p class="loading-subtitle">${car.name} — ${modeLabel}</p>
          </div>
          <div class="loading-percent" data-load="pct">0%</div>
        </div>
        <div class="loading-bar-outer">
          <div class="loading-bar-inner" data-load="bar"></div>
        </div>
        <div class="loading-current-detail" data-load="detail">Инициализация ресурсов заезда…</div>
        <ul class="loading-checklist">
          ${STAGE_TITLES.map(
            (title, idx) => `
              <li class="loading-check-item" data-stage="${idx}">
                <span>${title}</span>
                <span data-stage-status="${idx}">Ожидание</span>
              </li>
            `
          ).join('')}
        </ul>
        <div class="loading-elapsed" data-load="elapsed">0 мс</div>
      </div>
    `;
    this.loadingEl.classList.remove('is-hidden');
  }

  updateLoading(progress: LoadStageProgress): void {
    const pctEl = this.loadingEl.querySelector('[data-load="pct"]');
    const barEl = this.loadingEl.querySelector('[data-load="bar"]') as HTMLElement | null;
    const detailEl = this.loadingEl.querySelector('[data-load="detail"]');
    const elapsedEl = this.loadingEl.querySelector('[data-load="elapsed"]');

    if (pctEl) pctEl.textContent = `${progress.percent}%`;
    if (barEl) barEl.style.transform = `scaleX(${(progress.percent / 100).toFixed(3)})`;
    if (detailEl) detailEl.textContent = progress.detail;
    if (elapsedEl) elapsedEl.textContent = `Подготовка ресурсов: ${progress.elapsedMs} мс`;

    for (let i = 0; i < STAGE_TITLES.length; i++) {
      const item = this.loadingEl.querySelector(`[data-stage="${i}"]`);
      const status = this.loadingEl.querySelector(`[data-stage-status="${i}"]`);
      if (!item || !status) continue;
      const done = progress.completedStages.includes(STAGE_TITLES[i]);
      const active = !done && i === progress.stageIndex;
      item.classList.toggle('is-done', done);
      item.classList.toggle('is-active', active);
      status.textContent = done ? 'Готово' : active ? 'Загрузка…' : 'Ожидание';
    }
  }

  hideLoading(): void {
    this.loadingEl.classList.add('is-hidden');
  }

  showPause(): void {
    this.activeModal = 'pause';
    this.returnModalAfterSub = 'none';
    this.renderPauseModal();
    this.modalEl.classList.remove('is-hidden');
  }

  showFinish(summary: FinishSummary): void {
    this.activeModal = 'finish';
    this.returnModalAfterSub = 'none';
    this.renderFinishModal(summary);
    this.modalEl.classList.remove('is-hidden');
  }

  hideModal(): void {
    this.activeModal = 'none';
    this.modalEl.classList.add('is-hidden');
    this.modalEl.innerHTML = '';
  }

  isModalOpen(): boolean {
    return this.activeModal !== 'none';
  }

  private openSubModal(kind: 'settings' | 'controls', fromPause: boolean): void {
    this.returnModalAfterSub = fromPause ? 'pause' : 'none';
    this.activeModal = kind;
    if (kind === 'settings') {
      this.renderSettingsModal();
    } else {
      this.renderControlsModal();
    }
    this.modalEl.classList.remove('is-hidden');
  }

  private closeSubModal(): void {
    if (this.returnModalAfterSub === 'pause') {
      this.showPause();
    } else {
      this.hideModal();
    }
  }

  private renderGarage(): void {
    const car = getCarSpec(this.selectedCarId);
    const records = getAllTrackRecords();

    this.garageEl.innerHTML = `
      <header class="garage-topbar">
        <div class="brand-lockup">
          <div class="brand-mark">GT</div>
          <div>
            <h1 class="brand-title">STRADA GT</h1>
            <p class="brand-sub">Шоссейно-кольцевые заезды</p>
          </div>
        </div>
        <div class="topbar-actions">
          <div class="mode-switch" role="group" aria-label="Режим заезда">
            <button type="button" class="mode-btn ${this.selectedMode === 'race' ? 'is-active' : ''}" data-mode="race">
              Гонка
            </button>
            <button type="button" class="mode-btn ${this.selectedMode === 'time_trial' ? 'is-active' : ''}" data-mode="time_trial">
              На время
            </button>
          </div>
          <div class="mode-switch" role="group" aria-label="Количество кругов">
            ${[1, 3, 5]
              .map(
                (n) =>
                  `<button type="button" class="mode-btn ${this.selectedLaps === n ? 'is-active' : ''}" data-laps="${n}">${n} кр.</button>`
              )
              .join('')}
          </div>
          <button type="button" class="icon-pill-btn" data-open="controls">Управление</button>
          <button type="button" class="icon-pill-btn" data-open="settings">Настройки</button>
        </div>
      </header>

      <div class="garage-mid">
        <aside class="car-spec-panel">
          <span class="car-role-chip">${car.roleTag}</span>
          <h2 class="car-spec-name">${car.name}</h2>
          <p class="car-spec-desc">${car.description}</p>
          <div class="car-meta-grid">
            <div class="car-meta-item">
              <span class="car-meta-label">Масса</span>
              <span class="car-meta-val">${car.physics.mass} кг</span>
            </div>
            <div class="car-meta-item">
              <span class="car-meta-label">Мощность</span>
              <span class="car-meta-val">${car.powerHp} л.с.</span>
            </div>
            <div class="car-meta-item">
              <span class="car-meta-label">Привод</span>
              <span class="car-meta-val">${car.drivetrain}</span>
            </div>
          </div>
          <div class="stat-bars">
            ${this.renderStatBar('Макс. скорость', car.ratings.speed)}
            ${this.renderStatBar('Разгон', car.ratings.acceleration)}
            ${this.renderStatBar('Управляемость', car.ratings.handling)}
            ${this.renderStatBar('Тормоза', car.ratings.braking)}
          </div>
        </aside>
        <div class="garage-orbit-hint">Потяните фон, чтобы осмотреть машину</div>
      </div>

      <section class="garage-dock">
        <div class="dock-group">
          <span class="dock-label">Автомобиль</span>
          <div class="car-cards-row">
            ${CAR_LIST.map(
              (c) => `
              <button type="button" class="selector-card ${c.id === this.selectedCarId ? 'is-selected' : ''}" data-car="${c.id}">
                <div class="car-card-top">
                  <span class="card-title">${c.name}</span>
                  <span class="car-swatch" style="background:${c.primaryColor}"></span>
                </div>
                <div class="card-sub">${c.roleTag}</div>
                <div class="card-meta-mono">${c.physics.mass} кг · ${c.physics.maxSpeedKmh} км/ч</div>
              </button>
            `
            ).join('')}
          </div>
        </div>

        <div class="dock-group">
          <span class="dock-label">Трасса</span>
          <div class="track-cards-row">
            ${TRACK_LIST.map((t) => {
              const prev = this.trackPreviewCache.get(t.id)!;
              const rec = records[t.id];
              const recText = rec
                ? `Рекорд ${formatTime(rec.bestLapSec)}`
                : `${formatDistanceKm(prev.lengthM)} · ${this.selectedLaps} кр.`;
              const shortTag =
                t.id === 'canyon' ? 'Закат' : t.id === 'pass' ? 'Сумерки' : 'Ночь · Мокро';
              return `
                <button type="button" class="selector-card ${t.id === this.selectedTrackId ? 'is-selected' : ''}" data-track="${t.id}">
                  <div class="card-title">${t.atmosphere.name}</div>
                  <div class="card-sub">${shortTag}</div>
                  <div class="car-card-top" style="margin-top:4px">
                    <span class="track-record-tag" style="margin-top:0">${recText}</span>
                    <span class="track-mini-svg" aria-hidden="true">
                      <svg viewBox="0 0 112 74">
                        <path d="${prev.svgPath}" fill="none" stroke="${t.id === this.selectedTrackId ? '#ff4b2b' : '#8da0bd'}" stroke-width="6" stroke-linejoin="round" />
                      </svg>
                    </span>
                  </div>
                </button>
              `;
            }).join('')}
          </div>
        </div>

        <div class="start-cta-wrap">
          <button type="button" class="primary-cta" data-action="start-race">
            На старт
          </button>
        </div>
      </section>
    `;

    // Bind events
    this.garageEl.querySelectorAll('[data-car]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-car') as CarId;
        if (id && id !== this.selectedCarId) {
          this.selectedCarId = id;
          this.callbacks.onSelectCar(id);
          this.renderGarage();
        }
      });
    });

    this.garageEl.querySelectorAll('[data-track]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-track') as TrackId;
        if (id && id !== this.selectedTrackId) {
          this.selectedTrackId = id;
          this.callbacks.onSelectTrack(id);
          this.renderGarage();
        }
      });
    });

    this.garageEl.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-mode') as GameMode;
        if (mode && mode !== this.selectedMode) {
          this.selectedMode = mode;
          this.callbacks.onSelectMode(mode);
          this.renderGarage();
        }
      });
    });

    this.garageEl.querySelectorAll('[data-laps]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const n = Number(btn.getAttribute('data-laps'));
        if (n && n !== this.selectedLaps) {
          this.selectedLaps = n;
          this.renderGarage();
        }
      });
    });

    this.garageEl.querySelector('[data-open="settings"]')?.addEventListener('click', () => {
      this.openSubModal('settings', false);
    });
    this.garageEl.querySelector('[data-open="controls"]')?.addEventListener('click', () => {
      this.openSubModal('controls', false);
    });
    this.garageEl.querySelector('[data-action="start-race"]')?.addEventListener('click', () => {
      this.callbacks.onStartRace();
    });
  }

  private renderStatBar(label: string, value: number): string {
    const scale = Math.max(0.05, Math.min(1, value / 100));
    return `
      <div class="stat-row">
        <span class="stat-name">${label}</span>
        <div class="stat-track">
          <div class="stat-fill" style="transform: scaleX(${scale.toFixed(2)})"></div>
        </div>
        <span class="stat-num">${value}</span>
      </div>
    `;
  }

  private renderPauseModal(): void {
    this.modalEl.innerHTML = `
      <div class="modal-card">
        <h2 class="modal-title">Пауза</h2>
        <p class="modal-sub">Заезд остановлен. Все настройки графики и звука применяются сразу.</p>
        <div class="modal-stack">
          <button type="button" class="primary-cta" style="height:48px;width:100%" data-pause="resume">
            Продолжить заезд
          </button>
          <button type="button" class="secondary-btn" data-pause="camera">
            Камера: ${CAMERA_LABELS[this.activeCameraMode]} (переключить)
          </button>
          <button type="button" class="secondary-btn" data-pause="restart">
            Рестарт заезда
          </button>
          <button type="button" class="secondary-btn" data-pause="settings">
            Настройки графики и звука
          </button>
          <button type="button" class="secondary-btn" data-pause="controls">
            Управление
          </button>
          <button type="button" class="secondary-btn" data-pause="garage">
            Вернуться в гараж
          </button>
        </div>
      </div>
    `;

    this.modalEl.querySelector('[data-pause="resume"]')?.addEventListener('click', () => {
      this.callbacks.onResumeRace();
    });
    this.modalEl.querySelector('[data-pause="camera"]')?.addEventListener('click', () => {
      const next = this.callbacks.onCycleCamera();
      this.activeCameraMode = next;
      this.renderPauseModal();
    });
    this.modalEl.querySelector('[data-pause="restart"]')?.addEventListener('click', () => {
      this.callbacks.onRestartRace();
    });
    this.modalEl.querySelector('[data-pause="settings"]')?.addEventListener('click', () => {
      this.openSubModal('settings', true);
    });
    this.modalEl.querySelector('[data-pause="controls"]')?.addEventListener('click', () => {
      this.openSubModal('controls', true);
    });
    this.modalEl.querySelector('[data-pause="garage"]')?.addEventListener('click', () => {
      this.callbacks.onExitToGarage();
    });
  }

  private renderSettingsModal(): void {
    const s = this.settings;
    const qBtn = (val: QualityLevel, label: string) =>
      `<button type="button" class="seg-btn ${s.quality === val ? 'is-active' : ''}" data-quality="${val}">${label}</button>`;
    const tBtn = (val: TouchControlPref, label: string) =>
      `<button type="button" class="seg-btn ${s.touchControls === val ? 'is-active' : ''}" data-touch-pref="${val}">${label}</button>`;

    this.modalEl.innerHTML = `
      <div class="modal-card">
        <h2 class="modal-title">Настройки</h2>
        <p class="modal-sub">Графика, счётчик FPS, звук и сенсорные кнопки.</p>
        <div class="settings-group">
          <div class="setting-item">
            <div>
              <div class="setting-label">Качество графики</div>
              <div class="setting-desc">Тени, плотность деталей и разрешение рендера</div>
            </div>
            <div class="segmented">
              ${qBtn('low', 'Низкое')}
              ${qBtn('medium', 'Среднее')}
              ${qBtn('high', 'Высокое')}
            </div>
          </div>

          <div class="setting-item">
            <div>
              <div class="setting-label">Счётчик FPS</div>
              <div class="setting-desc">Частота кадров и время кадра в углу экрана</div>
            </div>
            <div class="segmented">
              <button type="button" class="seg-btn ${s.showFps ? 'is-active' : ''}" data-fps="on">Вкл</button>
              <button type="button" class="seg-btn ${!s.showFps ? 'is-active' : ''}" data-fps="off">Выкл</button>
            </div>
          </div>

          <div class="setting-item">
            <div>
              <div class="setting-label">Громкость звука</div>
              <div class="setting-desc">Двигатель, визг шин, столкновения и сигналы</div>
            </div>
            <div class="range-wrap">
              <input type="range" min="0" max="100" value="${Math.round(s.volume * 100)}" data-vol-range />
              <button type="button" class="seg-btn ${s.muted ? 'is-active' : ''}" data-mute>
                ${s.muted ? 'Без звука' : `${Math.round(s.volume * 100)}%`}
              </button>
            </div>
          </div>

          <div class="setting-item">
            <div>
              <div class="setting-label">Сенсорное управление</div>
              <div class="setting-desc">Экранные педали и руль для планшета или смартфона</div>
            </div>
            <div class="segmented">
              ${tBtn('auto', 'Авто')}
              ${tBtn('on', 'Вкл')}
              ${tBtn('off', 'Выкл')}
            </div>
          </div>
        </div>
        <div class="modal-row">
          <button type="button" class="primary-cta" style="height:44px" data-close-sub>Готово</button>
        </div>
      </div>
    `;

    this.modalEl.querySelectorAll('[data-quality]').forEach((b) => {
      b.addEventListener('click', () => {
        const quality = b.getAttribute('data-quality') as QualityLevel;
        this.callbacks.onUpdateSettings({ quality });
      });
    });

    this.modalEl.querySelectorAll('[data-fps]').forEach((b) => {
      b.addEventListener('click', () => {
        const showFps = b.getAttribute('data-fps') === 'on';
        this.callbacks.onUpdateSettings({ showFps });
      });
    });

    this.modalEl.querySelectorAll('[data-touch-pref]').forEach((b) => {
      b.addEventListener('click', () => {
        const touchControls = b.getAttribute('data-touch-pref') as TouchControlPref;
        this.callbacks.onUpdateSettings({ touchControls });
      });
    });

    const volInput = this.modalEl.querySelector('[data-vol-range]') as HTMLInputElement | null;
    volInput?.addEventListener('input', () => {
      const volume = Number(volInput.value) / 100;
      this.callbacks.onUpdateSettings({ volume, muted: false });
    });

    this.modalEl.querySelector('[data-mute]')?.addEventListener('click', () => {
      this.callbacks.onUpdateSettings({ muted: !this.settings.muted });
    });

    this.modalEl.querySelector('[data-close-sub]')?.addEventListener('click', () => {
      this.closeSubModal();
    });
  }

  private renderControlsModal(): void {
    this.modalEl.innerHTML = `
      <div class="modal-card">
        <h2 class="modal-title">Управление</h2>
        <p class="modal-sub">Поддерживаются клавиатура и мультитач-педали на сенсорных экранах.</p>
        <div class="keys-grid">
          <div class="key-row"><span>Газ</span><span class="key-cap">W / ↑</span></div>
          <div class="key-row"><span>Тормоз / Задний ход</span><span class="key-cap">S / ↓</span></div>
          <div class="key-row"><span>Руль влево / вправо</span><span class="key-cap">A D / ← →</span></div>
          <div class="key-row"><span>Ручной тормоз (занос)</span><span class="key-cap">Space</span></div>
          <div class="key-row"><span>Камера (Дальний / Ближний / Капот)</span><span class="key-cap">C</span></div>
          <div class="key-row"><span>Возврат на трассу</span><span class="key-cap">R</span></div>
          <div class="key-row"><span>Пауза</span><span class="key-cap">Esc / P</span></div>
        </div>
        <div class="modal-row">
          <button type="button" class="primary-cta" style="height:44px" data-close-sub>Понятно</button>
        </div>
      </div>
    `;

    this.modalEl.querySelector('[data-close-sub]')?.addEventListener('click', () => {
      this.closeSubModal();
    });
  }

  private renderFinishModal(summary: FinishSummary): void {
    const track = getTrackDefinition(summary.trackId);
    const car = getCarSpec(summary.carId);

    const heroTitle =
      summary.mode === 'race'
        ? summary.position === 1
          ? 'Победа в заезде!'
          : `Финиш — ${summary.position}-е место`
        : 'Заезд на время завершён';

    let recordHtml = '';
    if (summary.isNewBestLap && summary.bestLapSec !== null) {
      const diffText =
        summary.previousBestLapSec !== null
          ? ` (${formatDelta(summary.bestLapSec - summary.previousBestLapSec)} быстрее прошлого рекорда!)`
          : ' (Первый личный рекорд на этой трассе!)';
      recordHtml = `<div class="finish-record-banner">Новый личный рекорд круга: ${formatTime(summary.bestLapSec)}${diffText}</div>`;
    }

    const tableHtml =
      summary.mode === 'race'
        ? `
        <table class="standings-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Пилот</th>
              <th>Машина</th>
              <th>Лучший круг</th>
              <th>Итог</th>
            </tr>
          </thead>
          <tbody>
            ${summary.standings
              .map(
                (row) => `
              <tr class="${row.isPlayer ? 'is-player' : ''}">
                <td class="mono">${row.position}</td>
                <td>${row.displayName}</td>
                <td>${row.carName}</td>
                <td class="mono">${formatTime(row.bestLap)}</td>
                <td class="mono">${row.finished ? formatTime(row.finishTime) : 'На трассе'}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      `
        : `
        <table class="standings-table">
          <thead>
            <tr>
              <th>Круг</th>
              <th>Время</th>
              <th>От лучшего</th>
            </tr>
          </thead>
          <tbody>
            ${summary.lapTimes
              .map((lt, idx) => {
                const delta =
                  summary.bestLapSec !== null ? lt - summary.bestLapSec : 0;
                const isBest = Math.abs(delta) < 0.002;
                return `
                <tr class="${isBest ? 'is-player' : ''}">
                  <td class="mono">Круг ${idx + 1}</td>
                  <td class="mono">${formatTime(lt)}</td>
                  <td class="mono">${isBest ? 'Лучший' : formatDelta(delta)}</td>
                </tr>
              `;
              })
              .join('')}
          </tbody>
        </table>
      `;

    this.modalEl.innerHTML = `
      <div class="modal-card is-wide">
        <div class="finish-hero">
          <div>
            <h2 class="modal-title">${heroTitle}</h2>
            <p class="modal-sub" style="margin:0">${track.atmosphere.name} • ${car.name}</p>
          </div>
          <div class="finish-place">${
            summary.mode === 'race' ? `${summary.position}/${summary.totalCars}` : formatTime(summary.bestLapSec)
          }</div>
        </div>
        ${recordHtml}
        <div class="finish-stats-grid">
          <div class="finish-stat-card">
            <div class="finish-stat-label">Общее время</div>
            <div class="finish-stat-val">${formatTime(summary.totalTimeSec)}</div>
          </div>
          <div class="finish-stat-card">
            <div class="finish-stat-label">Лучший круг</div>
            <div class="finish-stat-val">${formatTime(summary.bestLapSec)}</div>
          </div>
          <div class="finish-stat-card">
            <div class="finish-stat-label">Макс. скорость</div>
            <div class="finish-stat-val">${Math.round(summary.topSpeedKmh)} км/ч</div>
          </div>
        </div>
        ${tableHtml}
        <div class="modal-row">
          <button type="button" class="primary-cta" style="height:48px" data-finish="retry">Ещё заезд</button>
          <button type="button" class="secondary-btn" style="height:48px" data-finish="garage">В гараж</button>
        </div>
      </div>
    `;

    this.modalEl.querySelector('[data-finish="retry"]')?.addEventListener('click', () => {
      this.callbacks.onRestartRace();
    });
    this.modalEl.querySelector('[data-finish="garage"]')?.addEventListener('click', () => {
      this.callbacks.onExitToGarage();
    });
  }
}
