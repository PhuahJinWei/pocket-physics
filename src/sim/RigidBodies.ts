// Solid bodies that float in, sink into and get pushed around by the material.
//
// A body is a cloud of particles filling its shape. On the GPU those particles are simulated
// exactly like water, on the same grid, so water pushes the body and the body pushes water
// with no special cases: buoyancy, drag, splashes and being shoved by a finger all fall out
// of the one solver. Left alone the cloud would flow apart like a liquid, so once per frame
// this class reads the particles back, finds the rigid position, rotation and motion that
// best matches where they have gone, and writes them back snapped into shape.
//
// Bodies float because gravity pulls their particles less than it pulls water (gravityScale).

import * as THREE from 'three/webgpu';
import { BODY_AFLOAT, FLOATS_PER_PARTICLE, PACKING_OFFSET, STEP_SECONDS, WALL, type FluidSolver } from './FluidSolver';

export interface BodyShape {
  /** Points filling the body, relative to its centre of mass, in cells (x, y, z per point). */
  points: Float32Array;
  /** Gravity pull on each point relative to water. Under 1 floats; uneven values set which side rides low. */
  gravityScales: Float32Array;
  /** False for a thing with no face: it is not turned towards the glass while it floats. (Figures are.) */
  turnsToFace?: boolean;
  /** True for a hard thing that tips over onto its broadest side when it lands on its end or edge (a stone). See TOPPLE. */
  liesDown?: boolean;
}

export interface BodyPlacement {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  /** False for a body that starts out of the tank (see setActive). True if left out. */
  active?: boolean;
}

export interface Body {
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly velocity: THREE.Vector3;
  readonly angularVelocity: THREE.Vector3;
  /** Radius of a ball with the body's volume, in cells: how close another body (or a finger) may come. */
  readonly radius: number;
  /** False while the body is out of the tank (see setActive). */
  readonly active: boolean;
  /** Share of the body's points that lie in water (0 to 1), as last measured. */
  readonly inWater: number;
}

interface BodyState extends Body {
  first: number; // index of its first particle
  count: number;
  active: boolean;
  /** Its points' own gravity scales (written as -1 while it is out of the tank). */
  gravityScales: Float32Array;
  /** Just put into the tank: what the GPU holds for it is from before, and is not read back until it has been written. */
  placed: boolean;
  rest: Float32Array;
  /** Inverse of the inertia tensor in the body's own frame (unit particle masses). */
  inertiaInverse: THREE.Matrix3;
  /** Average pull of gravity on the body's points, relative to water (its weight per point). */
  weightScale: number;
  /** Whether it turns its face to the glass when afloat. */
  turnsToFace: boolean;
  /** Whether it tips over onto its broadest side (see TOPPLE). */
  liesDown: boolean;
  /**
   * Its shape as a solid ellipsoid, in its own frame: five times the spread (covariance) of its
   * points, so that the ellipsoid's surface point furthest along a direction u is
   * shapeSpread u / sqrt(u . shapeSpread u). See TOPPLE.
   */
  shapeSpread: THREE.Matrix3;
  /** How far its ellipsoid reaches from the centre at least (lying on its broadest side) and at most (stood on its longest end). */
  reachLeast: number;
  reachMost: number;
  /** True while it stands up on an end or edge on open ground (see TOPPLE_UPRIGHT): not put to rest, and tipped. */
  balanced: boolean;
  /** Share of the body's points that lie in sand (0 to 1), as last measured. */
  inSand: number;
  /** True while water is carrying the body's weight. */
  afloat: boolean;
  /** Seconds since any point of the body last touched a wall or sand. */
  sinceContact: number;
  /** Seconds the body has been grounded and nearly still. */
  stillFor: number;
  /** While at rest: the pose it is held in, and which way was down when it came to rest. */
  atRest: boolean;
  restPosition: THREE.Vector3;
  restQuaternion: THREE.Quaternion;
  restDown: THREE.Vector3;
  /** Its motion averaged over the last moments (see CALM_SECONDS), which the rest rule goes by. */
  meanVelocity: THREE.Vector3;
  meanSpin: THREE.Vector3;
  /** Seconds since it last came into sand (0 while out of it): see IMPACT_SECONDS. */
  sandFor: number;
  /** True if a finger touched it this frame. */
  touched: boolean;
  /** True while a finger has hold of it (see hold). */
  held: boolean;
  /** Share of the body's points that lie in water (0 to 1), as last measured. */
  inWater: number;
  /** Which way was down when the box last turned (more than BEARING_TURN degrees), and the seconds since: see BEARING_DRAG. */
  steadyDown: THREE.Vector3;
  steadyFor: number;
}

/** Keep particles this far inside the walls, so a body never rests with particles pinned on them. */
const WALL_MARGIN = 0.35;

/** A point this close to a wall (cells) is touching it. */
const WALL_TOUCH = 0.9;
/** A point with at least this much sand around it (share of resting density) is resting in sand. */
const SAND_TOUCH = 0.35;
/** Friction of a body against a bare wall, and against sand, as a fraction of the weight pressing on it. */
const WALL_FRICTION = 0.45;
const SAND_FRICTION = 0.6;
/**
 * How much of a body has to be under water for the water to carry all of its weight. With less
 * than this the body is grounded, and presses on what it touches with the rest of its weight.
 */
const FLOATING_SHARE = 0.4;
/** How quickly water slows a fully submerged body's drift and spin (per second). */
// (2.2 let a figure rising from the bottom of an upturned box leap twenty cells out of the water.)
const WATER_DRAG = 6;
const WATER_SPIN_DRAG = 4;
/**
 * How quickly sand slows a body lying in it (per second, for a body wholly buried; in
 * proportion for one partly in). Moving through sand means shoving sand aside, which plain
 * sliding friction does not account for: without this a half-buried figure could be flicked
 * about as if it lay on a table.
 */
const SAND_DRAG = 16;
const SAND_SPIN_DRAG = 12;
/** How much of a finger's push is lost on a body lying in sand: none with less than the first share of it buried, this much (the third value) from the second. */
const SAND_HOLDS = [0.12, 0.5, 0.65];
/**
 * Coming to rest. In the solver a body is never quite still: the forces holding it up do not
 * cancel exactly, and left alone a figure lying on sand creeps and slowly rolls over. So a
 * grounded body that has been slower than REST_SPEED (cells per second) and REST_SPIN (radians
 * per second) for REST_AFTER seconds is held exactly where it is. It is let go again when
 * something really moves it (the solver gives it more than WAKE_SPEED or WAKE_SPIN in one
 * frame), when a finger touches it, when water lifts it, or when the box is turned more than
 * WAKE_TURN degrees from how it stood.
 */
const REST_SPEED = 1.2;
const REST_SPIN = 0.5;
const REST_AFTER = 0.5;
const WAKE_SPEED = 1.5;
/** Downward speed (cells per second) up to which sinking is held back by the ground and sand drags (see touch). */
const SINK_RESISTED = 12;
/** For this long after a body comes into sand, its fall is stopped hard (per second, times the share of it in sand). */
const IMPACT_SECONDS = 0.4;
const IMPACT_DRAG = 90;
/**
 * Bearing. Sand that is lying still carries a thing resting on it: a stone on a dry bed sinks
 * in a little and stops. The solver's sand gives way like a thick liquid, so stones and the
 * figure slowly sank to half their depth and more, and a stone lifted out sank back within a
 * second. So while the box is held steady (turned less than BEARING_TURN degrees for
 * BEARING_AFTER seconds), a grounded body's sinking is damped this hard (per second), the more
 * the more of it is in sand: from none below the first share to full from the second. (Not
 * while the box is turning, when the sand under it may be falling away with it.)
 */
const BEARING_DRAG = 40;
/** How hard (per second, times how grounded it is) a body on the floor has its motion away from the floor damped: see "Floor" in touch. */
const FLOOR_REBOUND_DRAG = 60;
const BEARING_TURN = 3;
const BEARING_AFTER = 0.3;
const BEARING_IN_SAND = [0.05, 0.25];
/** A body falling faster than this (cells per second) is never put to rest. */
const REST_FALL = 6;
/** Over how long (seconds) the rest rule averages a body's motion. */
const CALM_SECONDS = 0.4;
const WAKE_SPIN = 0.8;
const WAKE_TURN = 4;
/**
 * How quickly a grounded body loses speed on top of plain friction (per second): the give of
 * sand under it and of its own soft shape. It is what stops a pushed figure dead when the
 * finger lets go, instead of coasting on.
 */
const GROUND_DRAG = 2;
/**
 * A body resting on a hard wall touches it at only a few points, and as it rocks there are
 * moments when none is quite close enough to count. It still counts as on the ground for this
 * long (seconds) after the last contact; otherwise its drag came and went, it never came to
 * rest, and a figure nudged on bare tile rolled on and on.
 */
const CONTACT_LINGERS = 0.3;
/**
 * Rolling resistance: how quickly a body on the ground loses its spin (per second), on top of
 * GROUND_DRAG. A soft toy does not roll like a marble.
 */
const ROLL_DRAG = 3.5;
/**
 * A floating figure slowly turns its face to the glass, like a bath toy with a keel (radians
 * per second squared at a right angle). Otherwise they mostly float showing their blank backs.
 */
const FACE_FORWARD = 2.2;
/**
 * Toppling. A stone that lands on its end or its edge tips over onto its broadest side. In the
 * solver a stone is a soft blob of points, pushed up by the floor through the grid wherever its
 * points are low, and that gives it next to no turn: stones stood on end like eggs and flat
 * stones stood on edge like coins, and water nudging them could even stand a lying one back up.
 * So the turn the ground's push gives about the stone's lowest point is added here: the push
 * of the weight on the ground, at the point of the stone (taken as a smooth ellipsoid of its
 * shape) furthest into the ground. Lying on its broadest side that point is right under the
 * centre and there is no turn; stood on end, the slightest lean grows into a fall. This much
 * of that turn (1 = all of it). A body sunk in sand is held by it instead: the turn fades out
 * from the first share of it buried to the second.
 */
const TOPPLE = 1;
const TOPPLE_IN_SAND = [0.3, 0.7];
/**
 * ...but only while it is clearly up on an end or an edge: from nothing at the first value to
 * all of it at the second, measured from lying on its broadest side (0) to standing on its
 * longest end (1). Near lying flat the turn is a spring pulling it level, and with the pose
 * read back from the solver a frame late that spring overshot: lying stones rocked to and fro
 * and never came to rest. There the solver and the rest rule settle it as before.
 */
const TOPPLE_FROM = [0.08, 0.3];
/**
 * Up on an end. The turn alone did not always do it: a stone stood (nearly) balanced has no
 * turn to grow from, and one standing on a flat face of its points (they are laid out on an
 * even grid, and a broken stone has flat fracture faces) is held up by the solver against it;
 * the rest rule then froze it like that within a moment. So a stone further up on an end than
 * this, on open ground (one flat surface under it, not propped against a second wall or
 * another body, and not sunk in sand), is not put to rest, and is tipped (radians per second,
 * each second) the way it leans, or a way of its own, until it falls.
 */
const TOPPLE_UPRIGHT = 0.6;
const TOPPLE_TIP = 6;
/** Another body closer than this (cells, between their surfaces as balls) props a stone up. */
const TOPPLE_PROPPED = 0.6;
/** Passes over the contact points when working out friction. */
const FRICTION_PASSES = 4;

/** Body points per cell of volume (the same as the water's resting density). */
const POINTS_PER_CELL = 1.5;
/** The figures are squat, not round: wider than a ball of the same volume by about this much. */
const BODY_GIRTH = 1.22;
/** How quickly a finger moving against a body brings it up to the finger's own speed (per second). */
const FINGER_PUSH = 40;
/** How quickly a fingertip resting on a body stops it sliding out from under the finger (per second). */
const FINGER_GRIP = 60;
/** How quickly a gripped body is drawn back under the middle of the fingertip (per second). */
const FINGER_RECENTRE = 8;
/** How springy a knock between two bodies is: 0 = they stop dead against each other, 1 = full bounce. */
const BODY_BOUNCE = 0.2;
/**
 * A thing a finger has hold of closes this share of the gap to the finger every second (as a
 * rate: 30 closes about 40% of it in a frame), and moves no faster than HOLD_FASTEST cells a
 * second. Water cuts both to HOLD_IN_WATER of that, and sand to GRAB_IN_SAND (for a thing well
 * buried): the thing lags behind the finger, which is what makes dragging it through water,
 * and more so through sand, feel like work.
 */
const HOLD_FOLLOW = 30;
const HOLD_FASTEST = 200;
const HOLD_IN_WATER = 0.7;
const GRAB_IN_SAND = 0.45;
/** The fastest a thing can be thrown, in cells per second. */
const THROW_FASTEST = 260;

const O_POSITION = 0;
/** Written by the solver for body points: how much sand, and how much water, surrounds the point (0 to 1). */
const O_SAND = 7;
const O_WATER = 21;
const O_GRAVITY = 3;
const O_VELOCITY = 4;
const O_C = 8;

export class RigidBodies {
  /** Initial particle data, in the layout the solver expects. Pass to FluidSolver's `bodyParticles`. */
  readonly particleData: Float32Array;
  readonly bodies: readonly Body[];

  private readonly states: BodyState[] = [];
  private readonly lower = new THREE.Vector3();
  private readonly upper = new THREE.Vector3();

  /** Which figure each finger has hold of, if any (the Fingers object's own list). */
  grabs: readonly ({ body: { position: THREE.Vector3 }; target: THREE.Vector3 } | null)[] = [];
  /** Things just let go of, with their throw (the Fingers object's own list; emptied here as they are taken up). */
  throws: { body: { position: THREE.Vector3 }; velocity: THREE.Vector3 }[] = [];

  private solver: FluidSolver | null = null;
  private readback: THREE.ReadbackBuffer | null = null;
  private pending = false;
  private fresh: Float32Array | null = null;
  private freshStep = 0;
  private fittedStep = 0;
  /** Contact points found this frame: offset from the centre (3), surface normal (3), share of the load, friction. */
  private contacts = new Float32Array(8 * 256);
  private readonly dv = new THREE.Vector3();
  private readonly dL = new THREE.Vector3();
  private readonly down = new THREE.Vector3();

  // Scratch objects, reused every frame.
  private readonly rotation = new THREE.Matrix3();
  private readonly spin = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3();
  private readonly momentum = new THREE.Vector3();
  private readonly point = new THREE.Vector3();
  private readonly toppleNormal = new THREE.Vector3();
  private readonly toppleLow = new THREE.Vector3();
  private readonly toppleSpread = new THREE.Vector3();

  constructor(shapes: readonly BodyShape[], placements: readonly BodyPlacement[], grid: THREE.Vector3) {
    this.lower.setScalar(WALL + WALL_MARGIN);
    this.upper.copy(grid).subScalar(WALL + WALL_MARGIN);

    const total = shapes.reduce((sum, shape) => sum + shape.points.length / 3, 0);
    this.particleData = new Float32Array(total * FLOATS_PER_PARTICLE);

    let first = 0;
    shapes.forEach((shape, index) => {
      const count = shape.points.length / 3;

      // Inertia tensor about the centre of mass: sum of (|r|^2 I - r r^T).
      const e = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (let i = 0; i < count; i++) {
        const x = shape.points[i * 3], y = shape.points[i * 3 + 1], z = shape.points[i * 3 + 2];
        const rr = x * x + y * y + z * z;
        e[0] += rr - x * x; e[1] -= x * y; e[2] -= x * z;
        e[3] -= y * x; e[4] += rr - y * y; e[5] -= y * z;
        e[6] -= z * x; e[7] -= z * y; e[8] += rr - z * z;
      }
      const inertiaInverse = new THREE.Matrix3().set(e[0], e[1], e[2], e[3], e[4], e[5], e[6], e[7], e[8]).invert();
      // Its spread: (1/count) sum of r r^T, times 5 (a solid ellipsoid of half-sides a spreads a^2 / 5).
      const c = [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < count; i++) {
        const x = shape.points[i * 3], y = shape.points[i * 3 + 1], z = shape.points[i * 3 + 2];
        c[0] += x * x; c[1] += x * y; c[2] += x * z; c[3] += y * y; c[4] += y * z; c[5] += z * z;
      }
      const k = 5 / Math.max(1, count);
      const shapeSpread = new THREE.Matrix3().set(c[0], c[1], c[2], c[1], c[3], c[4], c[2], c[4], c[5]).multiplyScalar(k);
      // Its least and most reach, over directions spread evenly round a sphere.
      let reachLeast = Infinity, reachMost = 0;
      const u = new THREE.Vector3(), su = new THREE.Vector3();
      for (let i = 0; i < 2000; i++) {
        const y = 1 - (2 * i + 1) / 2000, ring = Math.sqrt(1 - y * y), turn = i * 2.39996323;
        u.set(Math.cos(turn) * ring, y, Math.sin(turn) * ring);
        const reach = Math.sqrt(u.dot(su.copy(u).applyMatrix3(shapeSpread)));
        reachLeast = Math.min(reachLeast, reach);
        reachMost = Math.max(reachMost, reach);
      }

      const state: BodyState = {
        first,
        count,
        rest: shape.points,
        inertiaInverse,
        weightScale: shape.gravityScales.reduce((sum, value) => sum + value, 0) / Math.max(1, count),
        radius: Math.cbrt((3 * count) / (4 * Math.PI * POINTS_PER_CELL)) * BODY_GIRTH,
        position: placements[index].position.clone(),
        quaternion: placements[index].quaternion.clone(),
        velocity: new THREE.Vector3(),
        angularVelocity: new THREE.Vector3(),
        turnsToFace: shape.turnsToFace ?? true,
        liesDown: shape.liesDown ?? false,
        shapeSpread,
        reachLeast,
        reachMost,
        balanced: false,
        active: placements[index].active ?? true,
        gravityScales: shape.gravityScales,
        placed: false,
        inSand: 0,
        afloat: false,
        sinceContact: 1,
        stillFor: 0,
        atRest: false,
        restPosition: new THREE.Vector3(),
        restQuaternion: new THREE.Quaternion(),
        restDown: new THREE.Vector3(),
        meanVelocity: new THREE.Vector3(),
        meanSpin: new THREE.Vector3(),
        sandFor: 0,
        touched: false,
        held: false,
        inWater: 0,
        steadyDown: new THREE.Vector3(),
        steadyFor: 0,
      };
      this.states.push(state);

      for (let i = 0; i < count; i++) {
        this.particleData[(first + i) * FLOATS_PER_PARTICLE + O_GRAVITY] = shape.gravityScales[i];
        this.particleData[(first + i) * FLOATS_PER_PARTICLE + PACKING_OFFSET] = 1;
      }
      this.writeBody(state, this.particleData);
      first += count;
    });

    this.bodies = this.states;
  }

  attach(solver: FluidSolver): void {
    this.solver = solver;
    this.readback = new THREE.ReadbackBuffer(this.particleData.byteLength);
  }

  /**
   * Call every frame, before beforeStep: moves each thing a finger has hold of towards that
   * finger. A held thing is moved here and only here; what the solver does to it is ignored
   * until it is let go, so it cannot be knocked about while held.
   *
   * (It used to be pushed towards the finger, moved by the solver, and read back the next frame
   * to be pushed again. Pressed against something it could not get into, such as the sand bed,
   * the push and the solver's push back took turns every frame, and the held thing shook up
   * and down. Placed directly, it follows the finger on a smooth path and ploughs through
   * whatever is in the way, as a thing held in a hand does.)
   *
   * @param seconds Time passed, in the box's own time.
   */
  hold(seconds: number): void {
    for (const state of this.states) state.held = false;
    for (const grab of this.grabs) {
      if (!grab) continue;
      const state = this.states.find((candidate) => candidate === grab.body);
      if (!state || !state.active) continue;
      state.held = true;
      state.atRest = false;
      state.stillFor = 0;
      if (seconds <= 0) continue;

      const sand = THREE.MathUtils.lerp(1, GRAB_IN_SAND, THREE.MathUtils.smoothstep(state.inSand, SAND_HOLDS[0], SAND_HOLDS[1]));
      const water = THREE.MathUtils.lerp(1, HOLD_IN_WATER, THREE.MathUtils.clamp(state.inWater, 0, 1));
      const resist = sand * water;
      const share = 1 - Math.exp(-HOLD_FOLLOW * resist * seconds);
      const step = this.dv.copy(grab.target).sub(state.position).multiplyScalar(share).clampLength(0, HOLD_FASTEST * resist * seconds);
      state.position.add(step);
      // (Its speed is what it moved, so the water and sand it pushes through are pushed at that
      // speed. It does not turn while held.)
      state.velocity.copy(step).divideScalar(seconds);
      state.angularVelocity.set(0, 0, 0);
      this.keepInside(state);
    }
  }

  /**
   * Puts a body into the tank, at `place` and still, or takes it out. A body out of the tank
   * keeps its particles, switched off: the solver skips them and nothing else sees it. (The
   * solver's buffers are a fixed size, set when the page starts, so every body that may ever
   * be in the tank is made then, and these switch them in and out.)
   */
  setActive(index: number, active: boolean, place?: BodyPlacement): void {
    const state = this.states[index];
    if (!state || state.active === active) return;
    state.active = active;
    state.held = false;
    state.atRest = false;
    state.stillFor = 0;
    state.velocity.set(0, 0, 0);
    state.angularVelocity.set(0, 0, 0);
    if (active && place) {
      state.position.copy(place.position);
      state.quaternion.copy(place.quaternion);
      this.keepInside(state);
    }
    state.placed = active;
  }

  /** Call before the solver steps: snaps the bodies back into shape using the latest readback. */
  beforeStep(): void {
    const solver = this.solver;
    if (!solver?.bodyBuffer || !this.fresh) return;

    const attribute = solver.bodyBuffer.value as THREE.BufferAttribute;
    const target = attribute.array as Float32Array;
    // Normally the readback is of the state the GPU is still in. If it took longer to arrive,
    // the GPU has moved on by this much, and the fitted pose is carried forward to match.
    const elapsed = (solver.stepCount - this.freshStep) * STEP_SECONDS;
    // Time the readback covers: what has passed since the one before it.
    const covered = Math.min(0.05, Math.max(STEP_SECONDS, (this.freshStep - this.fittedStep) * STEP_SECONDS));
    this.fittedStep = this.freshStep;

    for (const state of this.states) {
      // (Out of the tank, or only just put in: nothing to read back yet.)
      if (!state.active || state.placed) continue;
      // (A held thing goes where hold puts it: what the solver did to it is not read back.)
      if (!state.held) this.fit(state, this.fresh);
      this.touch(state, this.fresh, covered, solver.gravity.value as THREE.Vector3);
    }
    this.keepApart();
    for (const state of this.states) state.touched = false;
    this.followFingers(solver, covered);
    this.throwLetGo();
    for (const state of this.states) {
      if (state.active) {
        this.settle(state, covered, solver.gravity.value as THREE.Vector3);
        if (!state.held && !state.placed) this.advance(state, elapsed);
        this.keepInside(state);
      }
      this.writeBody(state, target);
      state.placed = false;
    }

    attribute.needsUpdate = true;
    this.fresh = null;
  }

  /** Call after the solver steps: asks the GPU for where the body particles ended up. */
  afterStep(renderer: THREE.WebGPURenderer): void {
    const solver = this.solver;
    if (!solver?.bodyBuffer || !this.readback || this.pending) return;

    this.pending = true;
    const step = solver.stepCount;
    const readback = this.readback;

    renderer.getArrayBufferAsync(solver.bodyBuffer.value, readback).then(
      () => {
        if (readback.buffer) {
          this.fresh = new Float32Array(readback.buffer as ArrayBuffer).slice();
          this.freshStep = step;
        }
        readback.release();
        this.pending = false;
      },
      () => {
        this.pending = false;
      },
    );
  }

  /** Find the rigid pose and motion that best match where this body's particles are now. */
  private fit(state: BodyState, data: Float32Array): void {
    const { first, count, rest } = state;

    // Centre of mass and mean velocity.
    let cx = 0, cy = 0, cz = 0, vx = 0, vy = 0, vz = 0;
    for (let i = 0; i < count; i++) {
      const o = (first + i) * FLOATS_PER_PARTICLE;
      cx += data[o + O_POSITION]; cy += data[o + O_POSITION + 1]; cz += data[o + O_POSITION + 2];
      vx += data[o + O_VELOCITY]; vy += data[o + O_VELOCITY + 1]; vz += data[o + O_VELOCITY + 2];
    }
    cx /= count; cy /= count; cz /= count; vx /= count; vy /= count; vz /= count;
    if (!Number.isFinite(cx + cy + cz + vx + vy + vz)) return; // keep the last good pose

    // A = sum of (current offset)(rest offset)^T, stored by columns a0, a1, a2.
    let a00 = 0, a01 = 0, a02 = 0, a10 = 0, a11 = 0, a12 = 0, a20 = 0, a21 = 0, a22 = 0;
    for (let i = 0; i < count; i++) {
      const o = (first + i) * FLOATS_PER_PARTICLE;
      const dx = data[o + O_POSITION] - cx, dy = data[o + O_POSITION + 1] - cy, dz = data[o + O_POSITION + 2] - cz;
      const rx = rest[i * 3], ry = rest[i * 3 + 1], rz = rest[i * 3 + 2];
      a00 += dx * rx; a10 += dy * rx; a20 += dz * rx;
      a01 += dx * ry; a11 += dy * ry; a21 += dz * ry;
      a02 += dx * rz; a12 += dy * rz; a22 += dz * rz;
    }

    // Rotation closest to A (Mueller et al. 2016), starting from the previous rotation.
    const q = state.quaternion;
    const R = this.rotation;
    for (let iteration = 0; iteration < 10; iteration++) {
      R.setFromMatrix4(SCRATCH_M4.makeRotationFromQuaternion(q));
      const m = R.elements; // column-major: r0 = (m0, m1, m2), r1 = (m3, m4, m5), r2 = (m6, m7, m8)
      const ox = (m[1] * a20 - m[2] * a10) + (m[4] * a21 - m[5] * a11) + (m[7] * a22 - m[8] * a12);
      const oy = (m[2] * a00 - m[0] * a20) + (m[5] * a01 - m[3] * a21) + (m[8] * a02 - m[6] * a22);
      const oz = (m[0] * a10 - m[1] * a00) + (m[3] * a11 - m[4] * a01) + (m[6] * a12 - m[7] * a02);
      const scale = 1 / (Math.abs(m[0] * a00 + m[1] * a10 + m[2] * a20 + m[3] * a01 + m[4] * a11 + m[5] * a21
        + m[6] * a02 + m[7] * a12 + m[8] * a22) + 1e-9);
      const angle = Math.hypot(ox, oy, oz) * scale;
      if (angle < 1e-7) break;
      this.axis.set(ox, oy, oz).normalize();
      q.premultiply(this.spin.setFromAxisAngle(this.axis, angle)).normalize();
    }
    R.setFromMatrix4(SCRATCH_M4.makeRotationFromQuaternion(q));

    // Spin: angular momentum about the centre, through the inertia of the rigid shape.
    const L = this.momentum.set(0, 0, 0);
    const p = this.point;
    for (let i = 0; i < count; i++) {
      const o = (first + i) * FLOATS_PER_PARTICLE;
      p.set(rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]).applyMatrix3(R);
      const ux = data[o + O_VELOCITY] - vx, uy = data[o + O_VELOCITY + 1] - vy, uz = data[o + O_VELOCITY + 2] - vz;
      L.x += p.y * uz - p.z * uy;
      L.y += p.z * ux - p.x * uz;
      L.z += p.x * uy - p.y * ux;
    }
    // omega = R I0^-1 R^T L
    const Rt = SCRATCH_M3.copy(R).transpose();
    L.applyMatrix3(Rt).applyMatrix3(state.inertiaInverse).applyMatrix3(R);

    state.position.set(cx, cy, cz);
    state.velocity.set(vx, vy, vz);
    state.angularVelocity.copy(L);
  }

  /**
   * Friction against whatever the body is resting on, and the water's drag.
   *
   * In the solver a body is a blob of liquid, and liquid has no grip: left at that, a figure
   * glides over a dry floor or a sand bank like a puck on ice, turning lazily, and never rolls.
   * Here every point of the body that touches a wall or lies in sand becomes a contact. The
   * body's weight (less whatever the water is carrying) is shared between them, and each one
   * resists sliding with up to its share times the friction. Because that push acts at the
   * contact, low down, not at the centre, it also turns the body: it rolls and tumbles
   * instead of sliding, and stays put on a slope gentle enough for the friction to hold.
   */
  private touch(state: BodyState, data: Float32Array, seconds: number, gravity: THREE.Vector3): void {
    const pull = gravity.length();
    if (pull < 1) return;
    const down = this.down.copy(gravity).divideScalar(pull);
    const R = this.rotation.setFromMatrix4(SCRATCH_M4.makeRotationFromQuaternion(state.quaternion));
    const p = this.point;
    const { count, first, rest } = state;
    if (this.contacts.length < count * 8 * 2) this.contacts = new Float32Array(count * 8 * 2);
    const contacts = this.contacts;

    let found = 0;
    let loadShares = 0;
    let wet = 0;
    let weightSum = 0;
    let buried = 0;
    // Points touching a wall that gravity presses the body against (not sand): see Floor below.
    let onWall = 0;
    const add = (nx: number, ny: number, nz: number, share: number, friction: number): void => {
      const c = found * 8;
      contacts[c] = p.x; contacts[c + 1] = p.y; contacts[c + 2] = p.z;
      contacts[c + 3] = nx; contacts[c + 4] = ny; contacts[c + 5] = nz;
      contacts[c + 6] = share; contacts[c + 7] = friction;
      loadShares += share;
      found++;
    };

    for (let i = 0; i < count; i++) {
      const o = (first + i) * FLOATS_PER_PARTICLE;
      wet += data[o + O_WATER];
      // The same rule as the solver: full weight in air, the floating weight in water.
      const afloat = Math.min(1, data[o + O_WATER] / BODY_AFLOAT);
      weightSum += 1 + (data[o + O_GRAVITY] - 1) * afloat;
      p.set(rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]).applyMatrix3(R);
      const x = state.position.x + p.x, y = state.position.y + p.y, z = state.position.z + p.z;

      // Walls that gravity presses the body against.
      const walls = found;
      if (down.x < -0.1 && x < this.lower.x + WALL_TOUCH) add(1, 0, 0, -down.x, WALL_FRICTION);
      else if (down.x > 0.1 && x > this.upper.x - WALL_TOUCH) add(-1, 0, 0, down.x, WALL_FRICTION);
      if (down.y < -0.1 && y < this.lower.y + WALL_TOUCH) add(0, 1, 0, -down.y, WALL_FRICTION);
      else if (down.y > 0.1 && y > this.upper.y - WALL_TOUCH) add(0, -1, 0, down.y, WALL_FRICTION);
      if (down.z < -0.1 && z < this.lower.z + WALL_TOUCH) add(0, 0, 1, -down.z, WALL_FRICTION);
      else if (down.z > 0.1 && z > this.upper.z - WALL_TOUCH) add(0, 0, -1, down.z, WALL_FRICTION);
      if (found > walls) onWall++;

      // Sand it is lying on or in.
      const sand = data[o + O_SAND];
      if (sand > SAND_TOUCH) {
        add(-down.x, -down.y, -down.z, sand, SAND_FRICTION);
        buried++;
      }
    }
    state.inSand = buried / count;
    state.sandFor = state.inSand > 0.05 ? state.sandFor + seconds : 0;

    // Water: slows drifting and spinning, and carries some or all of the weight.
    const submerged = wet / count;
    state.inWater = submerged;
    // (A held thing is only measured here: its motion is set by hold.)
    if (state.held) return;
    state.velocity.multiplyScalar(Math.exp(-WATER_DRAG * submerged * seconds));
    state.angularVelocity.multiplyScalar(Math.exp(-WATER_SPIN_DRAG * submerged * seconds));
    // (How much of its weight the water carries. Something lighter than water is carried
    // altogether once enough of it is under; something heavier, a rock, only by the share that
    // water weighs of it, however deep it lies.)
    const carried = state.weightScale < 1 ? submerged / FLOATING_SHARE : submerged / state.weightScale;
    const grounded = THREE.MathUtils.clamp(1 - carried, 0, 1);
    state.afloat = grounded <= 0.5;
    state.sinceContact = found > 0 ? 0 : state.sinceContact + seconds;
    const onGround = !state.afloat && state.sinceContact < CONTACT_LINGERS;
    // Both drags below slow the body towards standing still, not towards the sand around it,
    // which falls too when the box is turned over: a buried figure or stone was held back and
    // hung in mid-air with a hole under it while the sand fell away. So whatever part of its
    // motion goes with gravity beyond a slow sinking speed is left alone. (Below it the drags
    // act, so a figure or a stone does not sink into a resting bed of sand like quicksand,
    // which it did with all its downward motion left alone; they also act sideways and up.)
    const falling = Math.max(0, state.velocity.dot(down) - SINK_RESISTED);
    state.velocity.addScaledVector(down, -falling);
    // ...except just after it lands in sand. A stone thrown or dropped onto a bed of dry sand
    // kept its fall and went straight under within a quarter of a second, as if into water.
    // Real sand stops it within about its own size. (One already buried, falling with the
    // sand as the box turns over, has been in sand longer than this.)
    const impact = state.sandFor > 0 && state.sandFor < IMPACT_SECONDS ? state.inSand : 0;
    const keptFall = falling * Math.exp(-IMPACT_DRAG * impact * seconds);
    if (onGround) {
      const settle = Math.exp(-GROUND_DRAG * grounded * seconds);
      state.velocity.multiplyScalar(settle);
      state.angularVelocity.multiplyScalar(settle * Math.exp(-ROLL_DRAG * grounded * seconds));
    }
    // Sand: shoving through it takes effort, the more of the body is in it.
    state.velocity.multiplyScalar(Math.exp(-SAND_DRAG * state.inSand * seconds));
    state.angularVelocity.multiplyScalar(Math.exp(-SAND_SPIN_DRAG * state.inSand * seconds));
    state.velocity.addScaledVector(down, keptFall);
    // Bearing (see BEARING_DRAG).
    if (THREE.MathUtils.radToDeg(down.angleTo(state.steadyDown)) > BEARING_TURN || state.steadyDown.lengthSq() === 0) {
      state.steadyDown.copy(down);
      state.steadyFor = 0;
    } else {
      state.steadyFor += seconds;
    }
    if (!state.afloat && state.steadyFor > BEARING_AFTER) {
      const bearing = THREE.MathUtils.smoothstep(state.inSand, BEARING_IN_SAND[0], BEARING_IN_SAND[1]);
      const sinking = Math.max(0, state.velocity.dot(down));
      state.velocity.addScaledVector(down, -sinking * (1 - Math.exp(-BEARING_DRAG * bearing * seconds)));
    }

    // Floor. A body lying on the floor (or a wall it is pressed against) under water was kicked
    // back up off it, a few cells a second every few frames, by its own push and the water
    // squeezed under it: a stone on the bottom hovered and bobbed up to a cell off the floor and
    // never came to rest. A stone does not bounce on the bottom, so a grounded body touching the
    // floor has its motion away from it damped. (Not sand, which may really lift a stone: shaken
    // stones work their way up. Not a body the water carries, which is not grounded.)
    if (onGround && onWall > 0) {
      const rising = Math.max(0, -state.velocity.dot(down));
      state.velocity.addScaledVector(down, rising * (1 - Math.exp(-FLOOR_REBOUND_DRAG * grounded * seconds)));
    }

    // Afloat: turn the face (the body's own +z) towards the glass (the box's +z).
    if (state.turnsToFace && submerged > 0.15) {
      const face = this.dv.set(0, 0, 1).applyMatrix3(R);
      // face x glass is the turn that brings one onto the other.
      state.angularVelocity.x += -face.y * FACE_FORWARD * seconds * Math.min(1, submerged * 3);
      state.angularVelocity.y += face.x * FACE_FORWARD * seconds * Math.min(1, submerged * 3);
    }
    if (found === 0 || grounded <= 0 || loadShares <= 0) return;
    state.balanced = false;
    if (state.liesDown && onGround) this.topple(state, R, contacts, found, weightSum * pull * grounded, down, seconds);

    // Impulse (in point masses times cells per second) the whole body's weight can give in this time.
    const weight = weightSum * pull * grounded * seconds;
    const v = state.velocity;
    const w = state.angularVelocity;
    const Rt = SCRATCH_M3.copy(R).transpose();

    for (let pass = 0; pass < FRICTION_PASSES; pass++) {
      const dv = this.dv.set(0, 0, 0);
      const dL = this.dL.set(0, 0, 0);
      for (let k = 0; k < found; k++) {
        const c = k * 8;
        const rx = contacts[c], ry = contacts[c + 1], rz = contacts[c + 2];
        const nx = contacts[c + 3], ny = contacts[c + 4], nz = contacts[c + 5];
        // How fast this point is sliding along the surface.
        let sx = v.x + (w.y * rz - w.z * ry);
        let sy = v.y + (w.z * rx - w.x * rz);
        let sz = v.z + (w.x * ry - w.y * rx);
        const into = sx * nx + sy * ny + sz * nz;
        sx -= nx * into; sy -= ny * into; sz -= nz * into;
        const speed = Math.hypot(sx, sy, sz);
        if (speed < 1e-4) continue;
        const most = (contacts[c + 7] * weight * contacts[c + 6]) / loadShares / FRICTION_PASSES;
        // No more than it takes to stop the point (roughly: its share of the body's mass).
        const enough = (speed * count * 0.25) / found;
        const j = -Math.min(most, enough) / speed;
        const jx = sx * j, jy = sy * j, jz = sz * j;
        dv.x += jx; dv.y += jy; dv.z += jz;
        dL.x += ry * jz - rz * jy;
        dL.y += rz * jx - rx * jz;
        dL.z += rx * jy - ry * jx;
      }
      v.addScaledVector(dv, 1 / count);
      w.add(dL.applyMatrix3(Rt).applyMatrix3(state.inertiaInverse).applyMatrix3(R));
    }
  }

  /** Tips a stone standing on its end or edge over onto its broadest side: see TOPPLE. */
  private topple(state: BodyState, R: THREE.Matrix3, contacts: Float32Array, found: number, weight: number, down: THREE.Vector3, seconds: number): void {
    const hold = 1 - THREE.MathUtils.smoothstep(state.inSand, TOPPLE_IN_SAND[0], TOPPLE_IN_SAND[1]);
    if (hold <= 0) return;
    // Which way the ground pushes: the contacts' surfaces, each by the weight it carries.
    const n = this.toppleNormal.set(0, 0, 0);
    let shares = 0;
    for (let k = 0; k < found; k++) {
      const c = k * 8;
      n.x += contacts[c + 3] * contacts[c + 6];
      n.y += contacts[c + 4] * contacts[c + 6];
      n.z += contacts[c + 5] * contacts[c + 6];
      shares += contacts[c + 6];
    }
    if (n.lengthSq() < 1e-8) return;
    // (The contacts' surfaces all face one way: it stands on one flat surface, not in a corner.)
    const flat = n.length() > 0.97 * shares;
    n.normalize();
    const pressing = -down.dot(n); // share of the weight pressing into the ground
    if (pressing <= 0) return;
    // The stone's point furthest into the ground (direction -n), worked out in its own frame.
    const Rt = SCRATCH_M3.copy(R).transpose();
    const u = this.toppleLow.copy(n).negate().applyMatrix3(Rt);
    const reach = Math.sqrt(Math.max(1e-6, u.dot(this.toppleSpread.copy(u).applyMatrix3(state.shapeSpread))));
    const standing = (reach - state.reachLeast) / Math.max(1e-6, state.reachMost - state.reachLeast);
    const share = THREE.MathUtils.smoothstep(standing, TOPPLE_FROM[0], TOPPLE_FROM[1]) * hold;
    if (share <= 0) return;
    const low = this.toppleSpread.applyMatrix3(R).divideScalar(reach); // (the spread times u, back in the box's frame)
    // Turn = low x (the ground's push there), into spin through the stone's inertia.
    const turn = low.cross(n);
    // (Up on an end on open ground: tip it, the way it leans or else a way of its own. See TOPPLE_UPRIGHT.)
    if (standing > TOPPLE_UPRIGHT && flat && hold > 0.5 && !this.propped(state)) {
      state.balanced = true;
      const tip = turn.lengthSq() > 0.0025 ? this.toppleLow.copy(turn) : this.toppleLow.set(0.6, 0, 0.8).applyMatrix3(R);
      tip.addScaledVector(n, -tip.dot(n));
      if (tip.lengthSq() < 1e-6) tip.set(1, 0, 0).addScaledVector(n, -n.x);
      state.angularVelocity.addScaledVector(tip.normalize(), TOPPLE_TIP * seconds);
    }
    turn.multiplyScalar(weight * pressing * seconds * TOPPLE * share);
    state.angularVelocity.add(turn.applyMatrix3(Rt).applyMatrix3(state.inertiaInverse).applyMatrix3(R));
  }

  /** Whether another body is close enough to prop this one up (see TOPPLE_PROPPED). */
  private propped(state: BodyState): boolean {
    for (const other of this.states) {
      if (other === state || !other.active) continue;
      if (other.position.distanceTo(state.position) < other.radius + state.radius + TOPPLE_PROPPED) return true;
    }
    return false;
  }

  /**
   * Stops bodies passing through each other. The solver only pushes them apart softly, the
   * way two blobs of liquid resist merging, so pressed together they would sink into one
   * another. Each body is treated as a ball of its own volume: two that overlap are moved
   * apart, and stop moving towards each other.
   */
  private keepApart(): void {
    const states = this.states;
    const between = this.point;
    for (let a = 0; a < states.length; a++) {
      for (let b = a + 1; b < states.length; b++) {
        const A = states[a], B = states[b];
        if (!A.active || !B.active) continue;
        between.copy(B.position).sub(A.position);
        const distance = between.length();
        const overlap = A.radius + B.radius - distance;
        if (overlap <= 0) continue;
        if (distance < 1e-4) between.set(1, 0, 0); else between.divideScalar(distance);

        // The lighter one moves more; a held one does not move at all (the hand holding it wins).
        const shareA = A.held === B.held ? B.count / (A.count + B.count) : A.held ? 0 : 1;
        A.position.addScaledVector(between, -overlap * shareA);
        B.position.addScaledVector(between, overlap * (1 - shareA));

        const closing = (A.velocity.dot(between) - B.velocity.dot(between)) * (1 + BODY_BOUNCE);
        if (closing > 0) {
          A.velocity.addScaledVector(between, -closing * shareA);
          B.velocity.addScaledVector(between, closing * (1 - shareA));
        }
      }
    }
  }

  /**
   * A finger moving against a body carries it along. The solver alone only brushes it (the
   * finger stops on top of a figure rather than going through it), so a swipe would slide over
   * a figure and leave it almost where it was.
   */
  private followFingers(solver: FluidSolver, seconds: number): void {
    const share = Math.min(1, FINGER_PUSH * seconds);
    const offset = this.point;
    solver.fingers.forEach((finger, slot) => {
      const radius = finger.radius.value as number;
      if (radius <= 0) return;
      const holding = this.grabs[slot]?.body ?? null;
      const base = finger.base.value as THREE.Vector3;
      const tip = finger.tip.value as THREE.Vector3;
      const speed = finger.velocity.value as THREE.Vector3;
      const axis = this.dv.copy(tip).sub(base);
      const lengthSq = Math.max(axis.lengthSq(), 1e-4);
      for (const state of this.states) {
        if (!state.active || state === holding) continue; // (held ones are carried, not pushed: see hold)
        const along = THREE.MathUtils.clamp(offset.copy(state.position).sub(base).dot(axis) / lengthSq, 0, 1);
        offset.copy(state.position).sub(base).addScaledVector(axis, -along); // from the finger to the body
        const gap = offset.length() - radius - state.radius;
        if (gap > 0) continue;
        state.touched = true;
        const free = 1 - SAND_HOLDS[2] * THREE.MathUtils.smoothstep(state.inSand, SAND_HOLDS[0], SAND_HOLDS[1]);
        // Only the finger's motion towards the body counts: it pushes, it does not pull.
        const towards = offset.lengthSq() > 1e-6 ? this.dL.copy(offset).normalize() : this.dL.set(0, 0, 0);
        const closing = speed.dot(towards) - state.velocity.dot(towards);
        if (closing > 0) state.velocity.addScaledVector(towards, closing * share * free);

        // A fingertip resting squarely on a figure also grips it: the figure stays under the
        // finger and goes where the finger goes, instead of squirting out sideways. (A glancing
        // touch does not grip; that still pushes the figure aside.)
        const squarely = 1 - THREE.MathUtils.smoothstep(Math.sqrt(offset.lengthSq() - Math.min(offset.lengthSq(), (offset.dot(axis) ** 2) / lengthSq)) / state.radius, 0.5, 0.9);
        if (along >= 1 && squarely > 0) {
          const hold = Math.min(1, FINGER_GRIP * seconds) * squarely;
          const slide = this.dL.copy(state.velocity).sub(speed);
          // (Plus a pull back under the fingertip, or a figure that lags a little behind a
          // moving finger would slip out from under it and be left behind.)
          slide.addScaledVector(offset, FINGER_RECENTRE);
          slide.addScaledVector(axis, -slide.dot(axis) / lengthSq); // only the sideways part
          state.velocity.addScaledVector(slide, -hold);
        }
      }
    });
  }

  /** Sends off anything a finger has just let go of, at the speed it was thrown (see Fingers). */
  private throwLetGo(): void {
    for (const thrown of this.throws) {
      const state = this.states.find((candidate) => candidate === thrown.body);
      if (!state || !state.active) continue;
      // (Something buried in sand comes out of it slower.)
      const ease = THREE.MathUtils.lerp(1, GRAB_IN_SAND, THREE.MathUtils.smoothstep(state.inSand, SAND_HOLDS[0], SAND_HOLDS[1]));
      state.velocity.copy(thrown.velocity).multiplyScalar(ease).clampLength(0, THROW_FASTEST);
      state.atRest = false;
      state.stillFor = 0;
    }
    this.throws.length = 0;
  }

  /** Brings a grounded, nearly still body to rest, and lets it go again when something moves it (see REST_SPEED). */
  private settle(state: BodyState, seconds: number, gravity: THREE.Vector3): void {
    if (state.held) {
      state.atRest = false;
      state.stillFor = 0;
      return;
    }
    const pull = gravity.length();
    const down = this.down.copy(gravity).divideScalar(Math.max(pull, 1e-6));
    // The motion the rule goes by is averaged over a moment. The motion read back each frame
    // is noisy: a stone lying still on the bottom under water read as moving at 1 to 7 cells a
    // second and turning, in every direction by turns, and never came to rest. Averaged, that
    // noise cancels out; real rolling or sliding does not.
    const blend = 1 - Math.exp(-seconds / CALM_SECONDS);
    state.meanVelocity.lerp(state.velocity, blend);
    state.meanSpin.lerp(state.angularVelocity, blend);
    // Speed across the ground only. On a hard floor the solver hands back, every frame, the
    // fall that the floor is about to stop (a few cells per second straight down), and that
    // is not the body moving.
    const falling = Math.max(0, state.meanVelocity.dot(down));
    const speed = this.dv.copy(state.meanVelocity).addScaledVector(down, -falling).length();
    const turning = state.meanSpin.length();

    if (state.atRest) {
      // (It went to rest touching something. If it no longer is, what it rested on has gone.)
      const moved = state.touched || state.afloat || pull < 1 || state.sinceContact > CONTACT_LINGERS
        || speed > WAKE_SPEED || turning > WAKE_SPIN
        || THREE.MathUtils.radToDeg(down.angleTo(state.restDown)) > WAKE_TURN || state.balanced;
      if (moved) {
        state.atRest = false;
        state.stillFor = 0;
        return;
      }
      state.position.copy(state.restPosition);
      state.quaternion.copy(state.restQuaternion);
      state.velocity.set(0, 0, 0);
      state.angularVelocity.set(0, 0, 0);
      return;
    }

    const still = !state.afloat && state.sinceContact < CONTACT_LINGERS && !state.touched && pull >= 1 && !state.balanced
      && speed < REST_SPEED && turning < REST_SPIN
      // (The fall a floor hands back is a few cells a second. Faster, it is really falling: a
      // stone buried in sand that fell away when the box was turned over counted as touching,
      // its sideways speed was nothing, and it was put to rest in mid-air.)
      && falling < REST_FALL;
    state.stillFor = still ? state.stillFor + seconds : 0;
    // (Only on a frame when it is actually touching: held in that pose, it then stays touching.)
    if (state.stillFor >= REST_AFTER && state.sinceContact === 0) {
      state.atRest = true;
      state.restPosition.copy(state.position);
      state.restQuaternion.copy(state.quaternion);
      state.restDown.copy(down);
    }
  }

  /** Carry a pose forward by `seconds` at its current motion. */
  private advance(state: BodyState, seconds: number): void {
    if (seconds <= 0) return;
    state.position.addScaledVector(state.velocity, seconds);
    const angle = state.angularVelocity.length() * seconds;
    if (angle > 1e-7) {
      this.axis.copy(state.angularVelocity).normalize();
      state.quaternion.premultiply(this.spin.setFromAxisAngle(this.axis, angle)).normalize();
    }
  }

  /** Push a body back inside the container if any of it has gone through a wall. */
  private keepInside(state: BodyState): void {
    const R = this.rotation.setFromMatrix4(SCRATCH_M4.makeRotationFromQuaternion(state.quaternion));
    const p = this.point;
    const min = SCRATCH_MIN.setScalar(Infinity);
    const max = SCRATCH_MAX.setScalar(-Infinity);
    for (let i = 0; i < state.count; i++) {
      p.set(state.rest[i * 3], state.rest[i * 3 + 1], state.rest[i * 3 + 2]).applyMatrix3(R);
      min.min(p);
      max.max(p);
    }

    for (const axis of ['x', 'y', 'z'] as const) {
      const low = this.lower[axis] - (state.position[axis] + min[axis]);
      const high = state.position[axis] + max[axis] - this.upper[axis];
      if (low > 0) {
        state.position[axis] += low;
        if (state.velocity[axis] < 0) state.velocity[axis] = 0;
      } else if (high > 0) {
        state.position[axis] -= high;
        if (state.velocity[axis] > 0) state.velocity[axis] = 0;
      }
    }
  }

  /** Write a body's particles in their exact rigid positions, with the body's motion. */
  private writeBody(state: BodyState, target: Float32Array): void {
    const R = this.rotation.setFromMatrix4(SCRATCH_M4.makeRotationFromQuaternion(state.quaternion));
    const { x: cx, y: cy, z: cz } = state.position;
    const { x: vx, y: vy, z: vz } = state.velocity;
    const { x: wx, y: wy, z: wz } = state.angularVelocity;
    const p = this.point;

    for (let i = 0; i < state.count; i++) {
      const o = (state.first + i) * FLOATS_PER_PARTICLE;
      p.set(state.rest[i * 3], state.rest[i * 3 + 1], state.rest[i * 3 + 2]).applyMatrix3(R);

      target[o + O_POSITION] = cx + p.x;
      target[o + O_POSITION + 1] = cy + p.y;
      target[o + O_POSITION + 2] = cz + p.z;
      // (A body out of the tank is switched off: the solver skips points with no gravity.)
      target[o + O_GRAVITY] = state.active ? state.gravityScales[i] : -1;

      // Velocity of a point on a spinning body: v + omega x r.
      target[o + O_VELOCITY] = vx + (wy * p.z - wz * p.y);
      target[o + O_VELOCITY + 1] = vy + (wz * p.x - wx * p.z);
      target[o + O_VELOCITY + 2] = vz + (wx * p.y - wy * p.x);

      // C is how velocity varies around the particle; for pure spin, C d = omega x d.
      target[o + O_C] = 0; target[o + O_C + 1] = wz; target[o + O_C + 2] = -wy;
      target[o + O_C + 4] = -wz; target[o + O_C + 5] = 0; target[o + O_C + 6] = wx;
      target[o + O_C + 8] = wy; target[o + O_C + 9] = -wx; target[o + O_C + 10] = 0;
    }
  }
}

const SCRATCH_M4 = new THREE.Matrix4();
const SCRATCH_M3 = new THREE.Matrix3();
const SCRATCH_MIN = new THREE.Vector3();
const SCRATCH_MAX = new THREE.Vector3();
