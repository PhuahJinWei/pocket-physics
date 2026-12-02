// Touches (or the mouse) become "fingers" inside the container.
//
// A finger is a rod with a round tip that enters through the glass under the touch point and
// pushes in towards the back of the box, along the line of sight. Holding keeps it there;
// dragging moves it sideways through the material; lifting pulls it back out. A quick tap is
// a short jab: in and straight back out.

import * as THREE from 'three/webgpu';
import { MAX_FINGERS, type FluidSolver } from '../sim/FluidSolver';
import type { RippleSource } from '../render/RippleLayer';

/**
 * Finger radius in cells. The short edge of the screen is 40 cells (about 70 mm on a phone), so
 * this is a fingertip about 12 mm across.
 */
const RADIUS = 3.4;
/**
 * How fast the finger pushes in and pulls out, in cells per second. The box's gravity is far
 * gentler than real gravity for its size (the solver could not keep up otherwise), so a finger
 * moving at true speed would hurl everything to the lid. Its speeds are scaled down to match.
 */
const PLUNGE_SPEED = 48;
/** A finger landing on a figure presses it down this far (cells) and no further: it does not push through it. */
const PRESS_INTO_BODY = 0.6;
/**
 * How far (cells) the round fingertip stops short of the back wall; negative presses it flat
 * against the wall, as a real fingertip squashes. It has to, or a thin layer of sand lying on
 * the wall is never touched: this way a finger wipes a track down to the tile, and in deep
 * sand leaves a bowl whose sides slope up from a small bare patch.
 */
const FLOOR_GAP = -1.0;
/** A quick tap still pushes in at least this fraction of the full reach before pulling out. */
const MIN_TAP_DEPTH = 0.7;
/**
 * A fingertip goes in point first: it starts at this share of its full width and fills out over
 * FILL_OUT_SECONDS. A quick tap is therefore a narrow poke, which moves a quarter of the water
 * a full finger does. (At full width from the first instant, a tap in standing water raised a
 * dome a third of the box wide.)
 */
const TAP_WIDTH = 0.5;
const FILL_OUT_SECONDS = 0.4;
/**
 * A touch presses for at least this long (seconds), however quickly the finger lifts: a gentle
 * tap is a brief press of the fingertip, not a jab. As a jab (in at half width and straight back
 * out) it left no mark in sand unless the phone was tipped well back: held at a usual angle the
 * sand ran back into the narrow hole, while a press held for half a second left a clear pit.
 * (Not for a touch that has hold of a figure, which lets go at once, or a swipe. In water it
 * lifts the surface by about a fifth of a cell more than the jab did.)
 */
const MIN_PRESS = 0.3;
/**
 * Grabbing. A touch that lands on a figure (within this share of its radius, seen from the
 * front) takes hold of it: the figure then goes where the finger goes, at the distance behind
 * the glass it was picked up at, until the finger lifts.
 */
const GRAB_WITHIN = 1.0;
/**
 * While it holds a figure the fingertip reaches this far (cells) past the figure's middle, so
 * that it ploughs the sand and stirs the water the figure is dragged through, and the drag
 * leaves its furrow and its wake.
 */
const GRAB_PAST = 2.0;
/** A wake behind a dragged figure is this much stronger than behind a bare finger. */
const GRAB_WAKE = 2.2;
/**
 * Throwing. On release a held thing is given the speed its hold point had over the last
 * THROW_WINDOW seconds: a flick is short, and the hold point's speed over a whole frame or two
 * is what the hand meant. (Before, the thing kept only the speed it had itself reached while
 * catching up with the finger, which for a quick flick was under half.)
 */
const THROW_WINDOW = 0.06;
/** A touch that has moved further than this (as a fraction of half the screen) is a swipe, not a tap. */
const SWIPE_TRAVEL = 0.12;
/** Fastest sideways speed passed to the solver, in cells per second. */
const MAX_DRAG_SPEED = 90;

/** Ripple pushes: touching down presses the surface, dragging trails a wake, lifting lets it spring back. */
const RIPPLE_TOUCH = -0.9;
const RIPPLE_DRAG = -0.3;
const RIPPLE_LIFT = 0.45;

/** Something solid a finger cannot pass through: a ball, in cells. */
export interface Obstacle {
  position: THREE.Vector3;
  radius: number;
}

/** A figure a finger has hold of, and where the finger wants it. */
export interface Grab {
  body: Obstacle;
  target: THREE.Vector3;
}

/** A thing a finger has just let go of, and how fast (cells per second of the box's time) it was thrown. */
export interface Throw {
  body: Obstacle;
  velocity: THREE.Vector3;
}

/** Where the glass sits and how the camera sees it, all in cells. */
export interface GlassView {
  /** Centre of the glass. */
  centre: THREE.Vector3;
  /** Half of the visible height at the glass plane. */
  halfHeight: number;
  /** Visible width divided by visible height. */
  aspect: number;
  /** Camera position (straight in front of the glass centre). */
  camera: THREE.Vector3;
  /** Distance from the glass to the back wall. */
  depth: number;
}

interface Finger {
  pointerId: number | null; // null once lifted (the finger is pulling out)
  /** Touch position, as fractions of the canvas from -1 to 1 (x right, y up). */
  ndc: THREE.Vector2;
  depth: number;
  /** True once the finger has pushed in far enough for a tap to count. */
  deepEnough: boolean;
  /** Where the touch began, in the same units as `ndc`. */
  startedAt: THREE.Vector2;
  /** Seconds the finger has been held on the glass. */
  age: number;
  base: THREE.Vector3;
  hasBase: boolean;
  velocity: THREE.Vector3;
  /** The figure this finger has hold of (null for none), and how far behind the glass it was picked up. */
  grab: Obstacle | null;
  grabAlong: number;
  /** Where the hold point has been lately, for the speed of a throw: seconds since the touch, and position. */
  grabTrail: { t: number; p: THREE.Vector3 }[];
  /** Seconds since the touch began, counting every frame (unlike `age`). */
  clock: number;
  /** A lifted tap still presses until `clock` reaches this (see MIN_PRESS); 0 for none. */
  pressUntil: number;
  /** False until the first frame has looked for a figure under the touch. */
  looked: boolean;
  /** Ripple events not yet sent: the touch-down and the lift each fire once. */
  touchPending: boolean;
  liftPending: boolean;
}

export class Fingers {
  private readonly slots: (Finger | null)[] = Array.from({ length: MAX_FINGERS }, () => null);
  private readonly direction = new THREE.Vector3();
  private readonly newBase = new THREE.Vector3();
  private readonly sideways = new THREE.Vector3();

  /**
   * How much faster than real time the box runs. The finger moves in real time, so the speed
   * the solver is told (cells per second of the box's own time) is that much lower.
   */
  timeScale = 1;

  /** The figure each finger slot has hold of this frame, or null. Read by the figures (RigidBodies). */
  readonly grabs: (Grab | null)[] = Array.from({ length: MAX_FINGERS }, () => null);
  private readonly grabTargets = Array.from({ length: MAX_FINGERS }, () => new THREE.Vector3());
  /** Things let go of and not yet taken up by the figures (RigidBodies empties this). */
  readonly throws: Throw[] = [];

  /** This frame's disturbances for the ripple layer, one entry per finger slot. */
  readonly ripples: RippleSource[] = Array.from({ length: MAX_FINGERS }, () => ({
    position: new THREE.Vector2(),
    strength: 0,
  }));

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly solver: FluidSolver,
    private readonly view: () => GlassView,
    private readonly obstacles: () => readonly Obstacle[] = () => [],
  ) {
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointercancel', this.onUp);
    canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  /** Number of fingers currently in the material (including ones still pulling out). */
  get count(): number {
    return this.slots.filter(Boolean).length;
  }

  update(dt: number): void {
    const view = this.view();
    // How far the middle of the fingertip goes in: until its round end nearly touches the back wall.
    const reach = Math.max(1, view.depth - RADIUS - FLOOR_GAP);

    this.slots.forEach((finger, index) => {
      const target = this.solver.fingers[index];
      const ripple = this.ripples[index];
      ripple.strength = 0;
      this.grabs[index] = null;
      if (!finger) {
        target.radius.value = 0;
        return;
      }

      // Push in while held (and until a tap has gone deep enough), pull out once lifted.
      // (A quick tap counts as held for a moment after it lifts: see MIN_PRESS.)
      const held = finger.pointerId !== null || (finger.grab === null && finger.clock < finger.pressUntil);
      // (Only time spent touching counts: a tap stays narrow while it finishes its push and lifts.)
      if (held) finger.age += dt;
      const before = finger.depth;
      if (held || !finger.deepEnough) {
        finger.depth = Math.min(reach, finger.depth + PLUNGE_SPEED * dt);
        if (finger.depth >= reach * MIN_TAP_DEPTH) finger.deepEnough = true;
      } else {
        finger.depth -= PLUNGE_SPEED * dt;
        if (finger.depth <= 0) {
          this.slots[index] = null;
          target.radius.value = 0;
          return;
        }
      }

      // A figure in the way stops the finger: it presses down on the figure, as a real fingertip
      // would, instead of spearing through it (which shot the figure out sideways).
      this.newBase.set(
        view.centre.x + finger.ndc.x * view.halfHeight * view.aspect,
        view.centre.y + finger.ndc.y * view.halfHeight,
        view.centre.z,
      );
      this.direction.copy(this.newBase).sub(view.camera).normalize();
      if (!finger.looked) {
        // Does the touch land on a figure? If on several, the one nearest the glass.
        finger.looked = true;
        let nearest = Infinity;
        for (const obstacle of this.obstacles()) {
          this.sideways.copy(obstacle.position).sub(this.newBase);
          const along = this.sideways.dot(this.direction);
          const off = Math.sqrt(Math.max(0, this.sideways.lengthSq() - along * along));
          if (off < obstacle.radius * GRAB_WITHIN && along < nearest) {
            nearest = along;
            finger.grab = obstacle;
            finger.grabAlong = along;
          }
        }
      }
      finger.clock += dt;
      // (A thing taken out of the tank while held is simply let go of.)
      if (finger.grab && !this.obstacles().includes(finger.grab)) finger.grab = null;
      if (!held && finger.grab) {
        // Lifted while holding something: throw it, at the speed the hold point had lately,
        // and take the finger out of the box at once. (Left to pull out slowly, the finger sat
        // in the middle of the thing it had just let go of, and held it back.)
        const trail = finger.grabTrail;
        const first = trail[0];
        const last = trail[trail.length - 1];
        const velocity = new THREE.Vector3();
        if (first && last && last.t - first.t > 0.005) {
          velocity.copy(last.p).sub(first.p).divideScalar((last.t - first.t) * this.timeScale);
        }
        this.throws.push({ body: finger.grab, velocity });
        ripple.position.set(finger.ndc.x * 0.5 + 0.5, 0.5 - finger.ndc.y * 0.5);
        ripple.strength = RIPPLE_LIFT;
        this.slots[index] = null;
        target.radius.value = 0;
        return;
      }
      if (finger.grab) {
        // Holding a figure: the fingertip stays just past where the figure is held. (At a fixed
        // depth: following the figure's own depth, it moved in and out as the figure did, and
        // a fingertip moving in lifts the water and sand around it.)
        finger.depth = THREE.MathUtils.clamp(finger.grabAlong + GRAB_PAST, 0.2, Math.max(reach, 0.2));
        finger.depth = Math.min(finger.depth, before + PLUNGE_SPEED * dt * 2);
        finger.deepEnough = true;
        this.grabs[index] = {
          body: finger.grab,
          target: this.grabTargets[index].copy(this.newBase).addScaledVector(this.direction, finger.grabAlong),
        };
        finger.grabTrail.push({ t: finger.clock, p: this.grabTargets[index].clone() });
        while (finger.grabTrail.length > 2 && finger.clock - finger.grabTrail[0].t > THROW_WINDOW) finger.grabTrail.shift();
      }
      for (const obstacle of this.obstacles()) {
        if (obstacle === finger.grab) continue;
        this.sideways.copy(obstacle.position).sub(this.newBase);
        const along = this.sideways.dot(this.direction);
        const off = Math.sqrt(Math.max(0, this.sideways.lengthSq() - along * along));
        const touching = obstacle.radius + RADIUS;
        // Only when the fingertip lands well on the figure; a glancing touch pushes it aside.
        if (off < obstacle.radius * 0.8) {
          const stop = along - Math.sqrt(touching * touching - off * off) + PRESS_INTO_BODY;
          if (finger.depth > stop) {
            finger.depth = Math.max(0.2, stop, Math.min(before, finger.depth));
            finger.deepEnough = true; // as deep as it can go: a tap may lift again
          }
        }
      }

      const plungeRate = dt > 0 ? (finger.depth - before) / dt : 0;

      // The touch point on the glass, and the line of sight through it.
      this.newBase.set(
        view.centre.x + finger.ndc.x * view.halfHeight * view.aspect,
        view.centre.y + finger.ndc.y * view.halfHeight,
        view.centre.z,
      );
      this.direction.copy(this.newBase).sub(view.camera).normalize();

      // Sideways speed from how far the touch moved this frame, smoothed a little.
      if (finger.hasBase && dt > 0) {
        this.sideways.copy(this.newBase).sub(finger.base).divideScalar(dt).clampLength(0, MAX_DRAG_SPEED);
        finger.velocity.lerp(this.sideways, 0.5);
      }
      finger.base.copy(this.newBase);
      finger.hasBase = true;

      target.base.value.copy(finger.base);
      target.tip.value.copy(finger.base).addScaledVector(this.direction, finger.depth);
      target.velocity.value.copy(finger.velocity).addScaledVector(this.direction, plungeRate).divideScalar(this.timeScale);
      target.radius.value = RADIUS * THREE.MathUtils.lerp(TAP_WIDTH, 1, THREE.MathUtils.smoothstep(finger.age, 0, FILL_OUT_SECONDS));

      // Ripples: screen position with y running downwards, as textures do.
      ripple.position.set(finger.ndc.x * 0.5 + 0.5, 0.5 - finger.ndc.y * 0.5);
      if (finger.touchPending) {
        ripple.strength = RIPPLE_TOUCH;
        finger.touchPending = false;
      } else if (finger.liftPending) {
        ripple.strength = RIPPLE_LIFT;
        finger.liftPending = false;
      } else if (held) {
        ripple.strength = RIPPLE_DRAG * (finger.velocity.length() / MAX_DRAG_SPEED) * Math.min(dt * 60, 2) * (finger.grab ? GRAB_WAKE : 1);
      }
    });
  }

  private readonly onDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const index = this.slots.findIndex((slot) => slot === null);
    if (index < 0) return;

    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Capture is a nicety (it keeps a drag alive past the canvas edge); carry on without it.
    }
    const finger: Finger = {
      pointerId: event.pointerId,
      ndc: new THREE.Vector2(),
      depth: 0,
      base: new THREE.Vector3(),
      hasBase: false,
      deepEnough: false,
      startedAt: new THREE.Vector2(),
      age: 0,
      velocity: new THREE.Vector3(),
      grab: null,
      grabAlong: 0,
      grabTrail: [],
      clock: 0,
      pressUntil: 0,
      looked: false,
      touchPending: true,
      liftPending: false,
    };
    this.place(finger, event);
    finger.startedAt.copy(finger.ndc);
    this.slots[index] = finger;
  };

  private readonly onMove = (event: PointerEvent): void => {
    const finger = this.slots.find((slot) => slot?.pointerId === event.pointerId);
    if (finger) this.place(finger, event);
  };

  private readonly onUp = (event: PointerEvent): void => {
    const finger = this.slots.find((slot) => slot?.pointerId === event.pointerId);
    if (finger) {
      finger.pointerId = null;
      finger.liftPending = true;
      // The rule that a quick touch still pushes in a fair way is for taps. A finger that has
      // travelled is a swipe: it lifts from wherever it has got to. (It used to finish its
      // push after lifting, and left a deep pit at the end of every fast swipe.)
      if (finger.ndc.distanceTo(finger.startedAt) > SWIPE_TRAVEL) finger.deepEnough = true;
      else finger.pressUntil = MIN_PRESS;
    }
  };

  private place(finger: Finger, event: PointerEvent): void {
    // offsetX/Y are in the canvas's own coordinates, so this stays right even when the
    // canvas has been counter-rotated against the page.
    finger.ndc.set(
      (event.offsetX / this.canvas.clientWidth) * 2 - 1,
      1 - (event.offsetY / this.canvas.clientHeight) * 2,
    );
  }
}
