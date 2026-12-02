// Where is "down"? This turns either the phone's motion sensors or the desktop
// joystick / keyboard into one gravity vector in the container's own frame:
//   +X = right edge of the screen, +Y = top edge, +Z = out of the glass towards the viewer.
// The vector is in units of g, so 1.0 is normal gravity; shaking the phone makes it longer.

import * as THREE from 'three/webgpu';

type MotionPermission = 'granted' | 'denied' | 'unavailable';

interface MotionEventWithPermission {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

const STANDARD_GRAVITY = 9.80665;
/**
 * Readings that have to agree, net, before the motion sensor's sign is taken as known (see
 * checkSign): about a third of a second of them. Only readings taken while the phone is not
 * being shaken count (its pull within SIGN_STILL of 1 g), and only clear ones (SIGN_CLEAR).
 */
const SIGN_VOTES = 20;
const SIGN_STILL = 0.2;
const SIGN_CLEAR = 0.5;
/** The orientation sensor's last reading counts for this long (ms) when checking a motion reading against it. */
const SIGN_FRESH_MS = 250;
const MAX_TILT = THREE.MathUtils.degToRad(90);
const KNOB_KEY_SPEED = 1.3; // knob travel per second while a key is held
/** A key starts at this share of that speed and reaches all of it after KEY_RAMP seconds: a tap nudges, a hold swings. */
const KEY_START = 0.2;
const KEY_RAMP = 0.6;
const TWIST_KEY_SPEED = 1.6; // radians per second for Q / E

export class Tilt {
  /** Current gravity, in g, in the container frame. */
  readonly gravity = new THREE.Vector3();
  source: 'joystick' | 'sensor' = 'joystick';
  /**
   * When set, gravity is steered to this instead of following the sensors or joystick. Used to
   * check directions the joystick cannot reach, such as the phone held face down.
   */
  override: THREE.Vector3 | null = null;

  /** True where the sensors only start after the user taps and grants permission (iOS, and now Chrome too). */
  readonly needsPermission: boolean;

  /**
   * How far the picture is turned against the page, in radians anticlockwise. On a phone the
   * box stays fixed to the device when the page rotates; the joystick is on the page, so its
   * "down" has to be turned to match, or pushing down would send everything sideways.
   */
  frameTurn = 0;

  private readonly knob = new THREE.Vector2(0, -0.45); // x right, y up, length <= 1
  private readonly keys = new Set<string>();
  private readonly sensorGravity = new THREE.Vector3();
  /** Whether the motion sensor reports which way is down (true) or the opposite (false). See checkSign. */
  private flipSensor: boolean;
  /** Settled for good: by `?flip=`, or by enough readings agreeing (see checkSign). */
  private signKnown: boolean;
  private signVotes = 0;
  /** The orientation sensor's last tilt reading, in radians, and when it came (ms). */
  private readonly lastTilt = { beta: 0, gamma: 0, at: -Infinity };
  /** How long a steering key has been held, in seconds. */
  private keyHeld = 0;
  private readonly joystickEl: HTMLDivElement;
  private readonly knobEl: HTMLDivElement;

  constructor(parent: HTMLElement) {
    const motionEvent = (window as unknown as { DeviceMotionEvent?: MotionEventWithPermission }).DeviceMotionEvent;
    this.needsPermission = typeof motionEvent?.requestPermission === 'function';

    // The spec (and Android) report +9.8 on Z for a phone lying face up; iOS reports -9.8. That
    // is only the first guess: it is checked against the orientation sensor (see checkSign).
    // (iOS is told by its name, not by `requestPermission`, which iOS once had alone: Chrome has
    // it too now, and every Android phone was taken for an iPhone, its tank turned upside down.)
    // `?flip=1` in the URL inverts the guess and turns the check off; `?flip=0` keeps the guess.
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
      // (An iPad asking for the desktop site calls itself a Mac, but a Mac has no touch screen.)
      || (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
    const flip = new URLSearchParams(location.search).get('flip');
    this.flipSensor = ios !== (flip === '1');
    this.signKnown = flip === '1' || flip === '0';

    this.joystickEl = document.createElement('div');
    this.joystickEl.className = 'joystick';
    this.knobEl = document.createElement('div');
    this.knobEl.className = 'joystick-knob';
    this.joystickEl.appendChild(this.knobEl);
    parent.appendChild(this.joystickEl);

    this.bindJoystick();
    this.bindKeys();

    // Android and other browsers deliver motion events without asking.
    if (!this.needsPermission) {
      window.addEventListener('devicemotion', this.onMotion);
      window.addEventListener('deviceorientation', this.onOrientation);
    }

    this.gravityFromKnob(this.gravity);
    this.drawKnob();
  }

  /** Must be called directly from a tap/click handler on iOS. */
  async enableSensors(): Promise<MotionPermission> {
    const motionEvent = (window as unknown as { DeviceMotionEvent?: MotionEventWithPermission }).DeviceMotionEvent;
    if (!motionEvent) return 'unavailable';

    if (typeof motionEvent.requestPermission === 'function') {
      // (Both asked for at once, inside the tap: iOS shows one prompt for the two. The
      // orientation sensor is only for checking the motion sensor's sign, so without it the
      // tank still works, on the first guess.)
      const orientationEvent = (window as unknown as { DeviceOrientationEvent?: MotionEventWithPermission }).DeviceOrientationEvent;
      const motionAsked = motionEvent.requestPermission();
      const orientationAsked = typeof orientationEvent?.requestPermission === 'function'
        ? orientationEvent.requestPermission().catch(() => 'denied' as const)
        : Promise.resolve('denied' as const);
      try {
        const result = await motionAsked;
        if (result !== 'granted') return 'denied';
      } catch {
        return 'denied';
      }
      if ((await orientationAsked) === 'granted') window.addEventListener('deviceorientation', this.onOrientation);
    }

    window.addEventListener('devicemotion', this.onMotion);
    return 'granted';
  }

  update(dt: number): void {
    if (this.override) {
      this.swingTo(this.override, 1 - Math.exp(-dt * 12));
      return;
    }

    if (this.source === 'sensor') {
      // Light smoothing only: shakes should still come through.
      this.gravity.lerp(this.sensorGravity, 1 - Math.exp(-dt * 30));
      return;
    }

    let dx = 0;
    let dy = 0;
    if (this.keys.has('arrowleft') || this.keys.has('a')) dx -= 1;
    if (this.keys.has('arrowright') || this.keys.has('d')) dx += 1;
    if (this.keys.has('arrowdown') || this.keys.has('s')) dy -= 1;
    if (this.keys.has('arrowup') || this.keys.has('w')) dy += 1;

    let twist = 0;
    if (this.keys.has('q')) twist += 1; // rotate the phone anticlockwise about the screen normal
    if (this.keys.has('e')) twist -= 1;

    if (dx !== 0 || dy !== 0 || twist !== 0) {
      this.keyHeld += dt;
      const pace = KEY_START + (1 - KEY_START) * Math.min(1, this.keyHeld / KEY_RAMP);
      this.knob.x += dx * KNOB_KEY_SPEED * pace * dt;
      this.knob.y += dy * KNOB_KEY_SPEED * pace * dt;
      // Turning the phone one way swings "down" the other way in the phone's own frame.
      if (twist !== 0) this.knob.rotateAround(ORIGIN, -twist * TWIST_KEY_SPEED * pace * dt);
      this.knob.clampLength(0, 1);
      this.drawKnob();
    } else {
      this.keyHeld = 0;
    }

    this.gravityFromKnob(TARGET);
    this.swingTo(TARGET, 1 - Math.exp(-dt * 12));
  }

  /**
   * Move gravity a share of the way to `target` by turning it, keeping its strength. Blending
   * the two vectors straight would shrink gravity to almost nothing half way through a flip,
   * and everything in the box would drift across in slow motion.
   */
  private swingTo(target: THREE.Vector3, share: number): void {
    const from = this.gravity.length();
    const to = target.length();
    if (from < 1e-4 || to < 1e-4) {
      this.gravity.lerp(target, share);
      return;
    }
    FROM_DIR.copy(this.gravity).divideScalar(from);
    TO_DIR.copy(target).divideScalar(to);
    const angle = FROM_DIR.angleTo(TO_DIR);
    if (angle > 1e-4) {
      AXIS.crossVectors(FROM_DIR, TO_DIR);
      // Exactly opposite: turn end over end, through the back wall, the way a phone is turned
      // over. (Turning about the screen's normal, as this used to, swung "down" through one side
      // wall on every flip, so all of it ran down the left wall and peeled off at a slant.)
      if (AXIS.lengthSq() < 1e-8) {
        AXIS.crossVectors(SCREEN_NORMAL, FROM_DIR);
        // (Flat on its back to face down: then turn it over sideways.)
        if (AXIS.lengthSq() < 1e-8) AXIS.set(0, 1, 0);
      }
      FROM_DIR.applyAxisAngle(AXIS.normalize(), angle * share);
    }
    this.gravity.copy(FROM_DIR).multiplyScalar(from + (to - from) * share);
  }

  /** Knob at the centre = phone lying flat on its back; knob at the rim = phone held on edge. */
  private gravityFromKnob(out: THREE.Vector3): void {
    const length = this.knob.length();
    if (length < 1e-4) {
      out.set(0, 0, -1);
      return;
    }
    const angle = Math.min(length, 1) * MAX_TILT;
    const s = Math.sin(angle) / length;
    const cos = Math.cos(this.frameTurn), sin = Math.sin(this.frameTurn);
    out.set((this.knob.x * cos - this.knob.y * sin) * s, (this.knob.x * sin + this.knob.y * cos) * s, -Math.cos(angle));
  }

  private readonly onMotion = (event: DeviceMotionEvent): void => {
    const a = event.accelerationIncludingGravity;
    if (!a || a.x === null || a.y === null || a.z === null) return;

    if (!this.signKnown) this.checkSign(a.x, a.y, a.z);
    const sign = this.flipSensor ? 1 : -1;
    this.sensorGravity.set(a.x, a.y, a.z).multiplyScalar(sign / STANDARD_GRAVITY);

    if (this.source !== 'sensor') {
      this.source = 'sensor';
      this.gravity.copy(this.sensorGravity);
      this.joystickEl.style.display = 'none';
    }
  };

  private readonly onOrientation = (event: DeviceOrientationEvent): void => {
    if (event.beta === null || event.gamma === null) return;
    this.lastTilt.beta = THREE.MathUtils.degToRad(event.beta);
    this.lastTilt.gamma = THREE.MathUtils.degToRad(event.gamma);
    this.lastTilt.at = performance.now();
  };

  /**
   * Which way does the motion sensor point? The spec says a phone lying face up reads +9.8 on
   * Z (the push of the table, upwards); iOS has long read -9.8 (the pull of gravity, down), and
   * a guess by platform turns the tank upside down on any phone that does the other thing. The
   * orientation sensor's tilt (beta, front to back, and gamma, side to side) means the same on
   * every phone, so the down it implies is compared with each still reading, and once enough
   * readings agree the sign is settled for good.
   */
  private checkSign(x: number, y: number, z: number): void {
    if (performance.now() - this.lastTilt.at > SIGN_FRESH_MS) return;
    const length = Math.hypot(x, y, z);
    if (Math.abs(length / STANDARD_GRAVITY - 1) > SIGN_STILL) return;
    // Down, in the phone's own frame, for this tilt (from the spec's order of turns: alpha about
    // Z, then beta about X, then gamma about Y): (0, -1, 0) held upright, (0, 0, -1) face up.
    const { beta, gamma } = this.lastTilt;
    const downX = Math.cos(beta) * Math.sin(gamma);
    const downY = -Math.sin(beta);
    const downZ = -Math.cos(beta) * Math.cos(gamma);
    // +1: the reading points down (as on iOS); -1: it points up (as the spec says).
    const agreement = (x * downX + y * downY + z * downZ) / length;
    if (Math.abs(agreement) < SIGN_CLEAR) return;
    this.signVotes += Math.sign(agreement);
    if (Math.abs(this.signVotes) < SIGN_VOTES) return;
    this.signKnown = true;
    this.flipSensor = this.signVotes > 0;
  }

  private bindJoystick(): void {
    const el = this.joystickEl;

    const move = (event: PointerEvent): void => {
      const rect = el.getBoundingClientRect();
      const radius = rect.width / 2;
      this.knob.set(
        (event.clientX - rect.left - radius) / radius,
        -(event.clientY - rect.top - radius) / radius,
      ).clampLength(0, 1);
      this.drawKnob();
    };

    el.addEventListener('pointerdown', (event) => {
      el.setPointerCapture(event.pointerId);
      move(event);
    });
    el.addEventListener('pointermove', (event) => {
      if (el.hasPointerCapture(event.pointerId)) move(event);
    });
    el.addEventListener('dblclick', () => {
      this.knob.set(0, 0);
      this.drawKnob();
    });
  }

  private bindKeys(): void {
    window.addEventListener('keydown', (event) => {
      const key = event.key.toLowerCase();
      if (key === 'r') {
        this.knob.set(0, -0.45);
        this.drawKnob();
        return;
      }
      if (key.startsWith('arrow')) event.preventDefault();
      this.keys.add(key);
    });
    window.addEventListener('keyup', (event) => this.keys.delete(event.key.toLowerCase()));
    window.addEventListener('blur', () => this.keys.clear());
  }

  private drawKnob(): void {
    // Percentages of the joystick base; the CSS centres the knob on that point.
    this.knobEl.style.left = `${50 + this.knob.x * 38}%`;
    this.knobEl.style.top = `${50 - this.knob.y * 38}%`;
  }
}

const ORIGIN = new THREE.Vector2(0, 0);
const TARGET = new THREE.Vector3();
const FROM_DIR = new THREE.Vector3();
const TO_DIR = new THREE.Vector3();
const AXIS = new THREE.Vector3();
/** Out of the screen, towards the viewer. */
const SCREEN_NORMAL = new THREE.Vector3(0, 0, 1);
