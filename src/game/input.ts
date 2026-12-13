import type { InputState, TouchControlPref } from '../types';

export interface InputCallbacks {
  onToggleCamera?: () => void;
  onTogglePause?: () => void;
  onResetCar?: () => void;
  onAnyUserGesture?: () => void;
}

export class InputController {
  private keys = new Set<string>();
  private touchState = {
    left: false,
    right: false,
    throttle: false,
    brake: false,
    handbrake: false,
  };
  private smoothedSteer = 0;
  private smoothedThrottle = 0;
  private smoothedBrake = 0;
  private callbacks: InputCallbacks;
  private enabled = false;
  private touchActivePointers = new Map<number, keyof typeof this.touchState>();

  private readonly onKeyDownBound: (e: KeyboardEvent) => void;
  private readonly onKeyUpBound: (e: KeyboardEvent) => void;
  private readonly onBlurBound: () => void;

  constructor(callbacks: InputCallbacks) {
    this.callbacks = callbacks;
    this.onKeyDownBound = this.onKeyDown.bind(this);
    this.onKeyUpBound = this.onKeyUp.bind(this);
    this.onBlurBound = this.clearAllInputs.bind(this);

    window.addEventListener('keydown', this.onKeyDownBound, { passive: false });
    window.addEventListener('keyup', this.onKeyUpBound);
    window.addEventListener('blur', this.onBlurBound);
  }

  setDrivingEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.clearAllInputs();
    }
  }

  clearAllInputs(): void {
    this.keys.clear();
    this.touchState.left = false;
    this.touchState.right = false;
    this.touchState.throttle = false;
    this.touchState.brake = false;
    this.touchState.handbrake = false;
    this.touchActivePointers.clear();
  }

  private onKeyDown(e: KeyboardEvent): void {
    this.callbacks.onAnyUserGesture?.();

    const code = e.code;
    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Space'
    ) {
      if (this.enabled) {
        e.preventDefault();
      }
    }

    if (!e.repeat) {
      if (code === 'Escape' || code === 'KeyP') {
        this.callbacks.onTogglePause?.();
        return;
      }
      if (this.enabled && code === 'KeyC') {
        this.callbacks.onToggleCamera?.();
        return;
      }
      if (this.enabled && code === 'KeyR') {
        this.callbacks.onResetCar?.();
        return;
      }
    }

    this.keys.add(code);
  }

  private onKeyUp(e: KeyboardEvent): void {
    this.keys.delete(e.code);
  }

  /**
   * Bind a touch button element to a control action with reliable multi-touch pointer capture.
   */
  bindTouchButton(
    el: HTMLElement,
    action: 'left' | 'right' | 'throttle' | 'brake' | 'handbrake'
  ): () => void {
    const onDown = (e: PointerEvent) => {
      e.preventDefault();
      this.callbacks.onAnyUserGesture?.();
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer capture unavailable
      }
      this.touchActivePointers.set(e.pointerId, action);
      this.recomputeTouchState();
      el.classList.add('is-pressed');
    };

    const onUpOrCancel = (e: PointerEvent) => {
      this.touchActivePointers.delete(e.pointerId);
      this.recomputeTouchState();
      el.classList.remove('is-pressed');
    };

    el.addEventListener('pointerdown', onDown, { passive: false });
    el.addEventListener('pointerup', onUpOrCancel);
    el.addEventListener('pointercancel', onUpOrCancel);
    el.addEventListener('lostpointercapture', onUpOrCancel);

    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointerup', onUpOrCancel);
      el.removeEventListener('pointercancel', onUpOrCancel);
      el.removeEventListener('lostpointercapture', onUpOrCancel);
    };
  }

  private recomputeTouchState(): void {
    this.touchState.left = false;
    this.touchState.right = false;
    this.touchState.throttle = false;
    this.touchState.brake = false;
    this.touchState.handbrake = false;
    for (const action of this.touchActivePointers.values()) {
      this.touchState[action] = true;
    }
  }

  sample(dt: number): InputState {
    if (!this.enabled) {
      this.smoothedSteer = 0;
      this.smoothedThrottle = 0;
      this.smoothedBrake = 0;
      return { throttle: 0, brake: 0, steer: 0, handbrake: false };
    }

    const rawThrottle =
      this.keys.has('KeyW') || this.keys.has('ArrowUp') || this.touchState.throttle ? 1 : 0;
    const rawBrake =
      this.keys.has('KeyS') || this.keys.has('ArrowDown') || this.touchState.brake ? 1 : 0;
    const steerLeft =
      this.keys.has('KeyA') || this.keys.has('ArrowLeft') || this.touchState.left;
    const steerRight =
      this.keys.has('KeyD') || this.keys.has('ArrowRight') || this.touchState.right;
    const handbrake = this.keys.has('Space') || this.touchState.handbrake;

    let rawSteer = 0;
    if (steerLeft && !steerRight) rawSteer = -1;
    else if (steerRight && !steerLeft) rawSteer = 1;

    // Fast, crisp steering ramp with instant counter-steer response
    const steerRate =
      rawSteer === 0
        ? 12.5
        : Math.sign(rawSteer) !== Math.sign(this.smoothedSteer) && Math.abs(this.smoothedSteer) > 0.1
          ? 16.0
          : 9.5;
    const alphaSteer = 1 - Math.exp(-steerRate * dt);
    this.smoothedSteer += (rawSteer - this.smoothedSteer) * alphaSteer;
    if (Math.abs(this.smoothedSteer) < 0.004 && rawSteer === 0) {
      this.smoothedSteer = 0;
    }

    const alphaPedal = 1 - Math.exp(-18 * dt);
    this.smoothedThrottle += (rawThrottle - this.smoothedThrottle) * alphaPedal;
    this.smoothedBrake += (rawBrake - this.smoothedBrake) * alphaPedal;

    return {
      throttle: this.smoothedThrottle,
      brake: this.smoothedBrake,
      steer: this.smoothedSteer,
      handbrake,
    };
  }

  static shouldShowTouchControls(pref: TouchControlPref): boolean {
    if (pref === 'on') return true;
    if (pref === 'off') return false;
    return (
      window.matchMedia('(pointer: coarse)').matches ||
      navigator.maxTouchPoints > 0
    );
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDownBound);
    window.removeEventListener('keyup', this.onKeyUpBound);
    window.removeEventListener('blur', this.onBlurBound);
  }
}
