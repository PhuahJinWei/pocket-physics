// MLS-MPM water solver running in WebGPU compute shaders (written in three.js TSL).
//
// Adapted from the official three.js example `webgpu_compute_particles_fluid` (r187),
// which in turn follows https://github.com/matsuoka-601/WebGPU-Ocean.
// Differences from the example:
//   - the grid is a box shaped like the screen, not a cube;
//   - everything is in grid units (1 unit = 1 cell), so positions index the grid directly;
//   - gravity is an arbitrary vector set every frame from the device tilt;
//   - the walls are flat (hard clamp + zeroed grid velocity), not a rounded box;
//   - it runs fixed-length steps, several per frame, submitted to the GPU in one batch.

import * as THREE from 'three/webgpu';
import {
  Fn, If, Return, Loop,
  instancedArray, instanceIndex, uniform, attribute, struct, array,
  float, int, ivec3, vec3, vec4, mat3,
  atomicStore, atomicAdd, atomicLoad,
  abs, max, min, pow, clamp, mix, select, smoothstep, step, exp, dot, fract, sin, floor,
  vec2,
} from 'three/tsl';

// TSL node types are deliberately loose here: the node graph is checked by the
// shader compiler at start-up, and the TypeScript node typings add little on top.
/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;

/** Cells of solid wall around the box. Particles live in [WALL, size - WALL]. */
export const WALL = 2;

// WebGPU only has integer atomics, so grid sums are accumulated as fixed-point ints.
// 1e6 gives a range of about +/-2147 with 1e-6 precision.
const FIXED_POINT = 1e6;
const WORKGROUP = 64;

/** Length of one simulation step. Shorter is stiffer and more stable, and costs more GPU time. */
export const STEP_SECONDS = 1 / 120;
// Enough for the sped-up clock (see TIME_SCALE in main.ts) at 60 frames a second, and for one and
// a half times real time at 30. Past that the box runs slower rather than the page stuttering.
const MAX_STEPS_PER_FRAME = 6;

/**
 * How far past a finger's surface its pressing is felt by the sand, in cells. Within this
 * distance sand packs down to make room for what the finger displaces, and firms up.
 */
const FINGER_REACH = 4;
/** The tightest sand can be packed: this many times its loose density. */
const PACK_MAX = 1.35;
/** How quickly sand next to a finger packs down: the share of the remaining way taken each step. */
const PACK_RATE = 0.5;
/** Packing stops a little short of fully relieving the pressure, so jitter alone packs nothing. */
const PACK_SLACK = 0.97;
/** How quickly a grain's sense of its normal pressure follows the real pressure (about 0.3 s). */
const SETTLED_RATE = 1 / (0.3 * 120);
/** How firmly pressed sand holds its shape, as a multiple of its own weight. */
const FIRM_HOLD = 2;
/**
 * Sand firms up within this distance of a finger's surface (cells): fully out to the first
 * value, fading to nothing at the second (which is FINGER_REACH).
 */
const FIRM_WITHIN = 2;
/** How quickly sand against a finger firms up: the share of the remaining way taken each step. */
const FIRM_RATE = 0.3;
/** Pressed sand loosens again once it is flowing: not at all below the first speed, fully from the second. */
const LOOSEN_SPEED = [4, 10];
/** How quickly flowing sand loosens: the share of its packing and firmness lost each step. */
const LOOSEN_RATE = 0.04;
/**
 * Pressed sand holds only where something is holding it up. This is how much sand has to lie
 * right underneath a grain, as a share of resting density: no hold below the first value, all
 * of it from the second. The underside of an overhang reads under 0.3, the side of a hole
 * about 0.7, the inside of a bed 1 or more.
 */
const HELD_UP = [0.28, 0.45];
/**
 * Pressed sand keeps its hold only while the box stays roughly the way up it was when the
 * finger pressed: fully within the first angle (degrees), not at all beyond the second. Turn
 * the box further and the sand is shaken loose, and is ordinary sand again.
 */
const HOLD_TURN = [30, 50];
/**
 * ...and only where the finger pressed down into the sand, making a pit, not sideways through
 * it, making a tunnel (which no dry sand would keep). This is how closely the finger has to
 * point along gravity (cosine of the angle between them): no hold below the first, all from the second.
 */
const HOLD_PIT = [0.35, 0.6];
/** The share of its packing and firmness that sand loses each step once it has no hold left (most of it within a second). */
const RELEASE_RATE = 0.02;
/** Gravity weaker than this (cells per second squared) is free fall: there is no "down" to compare with. */
const MIN_PULL_FOR_DOWN = 40;

/** How many fingers can push the material at once. */
export const MAX_FINGERS = 2;
/** Speed (cells per second) at which material trapped deep inside a finger is pushed out. */
const FINGER_EJECT_SPEED = 25;
/** Speed (cells per second) at which material inside a finger wells upwards, against gravity. */
const FINGER_LIFT_SPEED = 22;
/** The finger's speed into the box (cells per second) at which that welling-up is at full strength. */
const FINGER_PLUNGE_FULL = 30;
/** 0 = material slides freely along a finger, 1 = it sticks to it. */
const FINGER_GRIP = 0.35;
/**
 * Floats per particle in the GPU buffers. Layout (WGSL alignment pads every vec3 to 4 floats):
 *   0-2 position, 3 gravityScale, 4-6 velocity, 7 wet, 8-10 / 12-14 / 16-18 the three columns of C,
 *   20 packing, 21 settled, 22 firm (23 is unused padding).
 */
export const FLOATS_PER_PARTICLE = 24;
/** Where `packing` sits in a particle. It must start at 1 for every particle. */
export const PACKING_OFFSET = 20;
/** A body point counts as fully in water once this much water surrounds it (share of resting density). */
export const BODY_AFLOAT = 0.5;
/** Sand lying against a bare wall grips this much less than sand lying on sand: glazed tile is slippery. */
const WALL_SLIP = 0.75;
/**
 * A grain whose surroundings are this much water rather than sand (by share) is not resting on
 * anything, unless it lies on the floor: none below the first value, fully from the second.
 * Without this a raft of sand could sit on the water's surface, each grain "resting" on the
 * ones under it. It has to be a share, not an amount: a heap of wet sand holds plenty of water
 * in its gaps and must keep all of its friction.
 */
const SAND_AWASH = [0.5, 0.75];
/** A water particle with less water than this around it (share of resting density) is a loose drop, never put to sleep. */
const DROP_BELOW = [0.25, 0.6];
/** Water thinner than this (share of resting density) and faster than SPRAY_SPEED (cells per second) is spray. */
// ([0.3, 0.55] took a whole body of water falling in an upturned box, a little thinned out by
// the fall, for spray: it came down as rain.)
const SPRAY_BELOW = [0.15, 0.32];
const SPRAY_SPEED = [15, 40];
/** A lone drop counts as flying (and is drawn as spray) once it moves this fast, in cells per second. */
const DROP_MOVING = [2, 6];
/** Sand is pulled down harder than water, so it sinks through it and water rests on top. */
const SAND_GRAVITY_SCALE = 1.8;
/** The fastest sand suspended in water sinks (cells per second, besides the slip), and how quickly (per second) faster sinking is brought back to it. */
// (Sand settling onto still sand is not held to it, which is what once made 6 leave a landed bed
// swollen for seconds; 14 let a whole bed cross the water in half a second.)
const SAND_SINKS_AT_MOST = 7;
/**
 * How much grains differ from one another in a moving mass (as a share, either way): in
 * friction, and in how fast they sink in water. With every grain alike, an upturned bed fell
 * through the water as one crisp slab and dry sand slid and fell like dough.
 */
const GRAINS_DIFFER = 0.4;
/** ...which comes in for grains moving faster than this (cells per second), fully from the second. */
const GRAINS_DIFFER_FROM = [4, 15];
/**
 * Hanging (see the kernel): a wall counts as overhead when "up" points at it this much (the
 * cosine of the angle from straight up); sand within HANG_REACH cells of it clings for up to
 * HANG_SECONDS (of the box's time) after it came overhead, the time differing between patches
 * HANG_CHUNK cells across. (Longer, testers saw a crust stuck to the lid and a stone hanging
 * in mid-air with it.)
 */
const HANG_OVERHEAD = 0.7;
const HANG_REACH = 40;
const HANG_SECONDS = 0;
const HANG_CHUNK = 3;
const SAND_SINK_GRIP = 30;
/** Sand underneath moving slower than the first speed (cells per second) is taken as still for friction; from the second, friction acts against its motion (see the kernel). */
const SUPPORT_MOVING = [3, 10];
/** How fast sand falling freely through water slips down through it (cells per second, besides SAND_SINKS_AT_MOST): see sandSinkSpeed. */
const SAND_SINK_FREE = 6;
/** How much of its extra pull wet sand keeps while falling with the water, on average (see heaviness): from none to twice this, column by column. */
const WET_PULL_KEPT = 0.35;
/** ...and from column to column across the fall, these many cells wide (also for SAND_SINK_FREE). */
const WET_PULL_COLUMN = 3;
/** How fast water trapped under sand works its way up through it (cells per second). */
const WATER_RISES = 35;
/** Sand in water counts as suspended only with less sand than this around it: fully below the first share of resting density, not at all above the second. */
const SUSPENDED_BELOW = [0.45, 0.8];
/** Sand's rebound damping (per second; see the kernel), and the squeeze (density over its resting density) over which it comes in. */
const SAND_REBOUND_DAMPING = 80;
const SAND_REBOUND_FROM = [1.15, 1.4];
/** Share of the pressed-sand hold that dry sand has (damp sand has all of it). */
const DRY_HOLD = 0.15;
/** Sand faster than this (cells per second) is in flight: not at all below the first, fully from the second. */
const FLYING_SPEED = [22, 50];
/** How far astray a grain in flight is nudged, as a share of its own speed. */
const SCATTER = 0.5;
/** Sand's sleep and wake speeds under water, as a share of the dry ones. */
const SAND_SLEEP_UNDER_WATER = 0.6;
/** Sand slower than the first of these (cells per second) stays put; by the second it moves freely. */
const SAND_SLEEP = [1.5, 3.5];
/**
 * The same two speeds for sand that has just been tipped. A slab of sand on the floor, with the
 * box then turned 45 degrees, only creeps at about a cell a second: with the usual speeds that
 * creep was frozen, and the slab stood as a square block for good. So once the box has turned
 * more than SAND_STIRRED_BY degrees from how it stood when the sand last settled, these lower
 * speeds apply, until it has been held steady for SAND_STIRRED_SECONDS. (Not all the time: at
 * these speeds finger dents in dry sand slowly close and the figures sink into the sand.)
 */
const SAND_SLEEP_STIRRED = [0.2, 0.8];
const SAND_STIRRED_BY = 12;
const SAND_STIRRED_SECONDS = 18;
/**
 * A grain needs this much sand around it to count as part of a body of sand: none below the
 * first value, fully from the second (as a share of resting density). A lone grain reads about 0.1.
 */
const SAND_PRESENT = [0.3, 0.6];
/** ...and this much of what lies underneath it must be sand rather than water, to count as resting on sand. */
const SAND_RESTING = [0.5, 0.75];
/** The most by which a particle stops short of a wall, in cells (each has its own share of it: see g2p). */
const WALL_STAND_OFF = 0.3;
/** Water counts as trapped under sand when the sand over it is this dense (as a share of resting density). */
const WATER_TRAPPED = [1.0, 1.67];
/** Water counts as inside sand (and is not drawn as water) when the sand around it is this dense. */
const WATER_IN_SAND = [0.5, 1.1];
/** Wetness a grain loses per simulation step: open to the air it dries in about 12 s, buried in about 90 s. */
const SAND_DRYING_OPEN = 1 / (120 * 120);
const SAND_DRYING_BURIED = 1 / (90 * 120);
/** Damp passed on from the sand around a grain is this share of theirs, so it fades with distance. */
const SAND_SEEP_REACH = 0.93;
/** The same for damp draining down from the sand above: almost nothing is lost. */
const SAND_DRAIN_REACH = 0.997;
/** The most damp can raise a grain's wetness in one step (about 0.7 s from dry to soaked). */
const SAND_SEEP_PER_STEP = 1 / (0.7 * 120);

/**
 * Rebound damping (see reboundDamping), and the squeeze (density over resting density) over
 * which it comes in. (Not from 1.25: the bottom of a body of water at rest is squeezed about
 * that much by its own weight, and the damping then took the life out of every slosh.)
 */
const REBOUND_DAMPING = 60;
const REBOUND_FROM = [1.4, 1.8];
/**
 * Damping of sloshing (see sloshDamping), and the amount of water around (in rest densities)
 * over which it comes in: none for spray, all of it in a body of water. With the box's clock at
 * twice real time, this leaves a slosh about two seconds (more, and testers called the water
 * dead within a second; none, about three).
 */
/**
 * See the solver's fastDrag. (0.015 still threw 15% of the water back; 0.03 left almost no
 * splash at all and slowed the fall. At this, a sideways slosh keeps four fifths of its swing.)
 */
const FAST_DRAG = 0.025;
const SLOSH_DAMPING = 0.5;
const SLOSH_WITHIN = [0.6, 0.9];
/** A thick liquid's drag fades in between these amounts of liquid around a particle (in rest densities): none for a lone drop, all of it inside a body of liquid. */
const DRAG_WITHIN = [0.12, 0.4];
/** How far from a side wall (cells) a thick liquid still feels it. */
const DRAG_WALL_REACH = 5;
/** How far from a finger's surface (cells) a thick liquid is free of its drag, to be pushed aside. */
const THICK_FINGER_REACH = 0.75;
/** How close to a wall (cells) a thick liquid sticks to it: fully within the first, not at all beyond the second. */
const STICK_WITHIN = [0.6, 1.3];
/** A thick liquid counts as held up (and is dragged) once this much of it lies underneath, in rest densities. */
const HELD_BY_BELOW = [0.1, 0.45];
/** A thick liquid's cohesion fades out between these amounts of liquid around a particle: all of it at the surface, none deep inside. */
const COHESION_WITHIN = [0.75, 1.05];

export interface SolverOptions {
  /** Grid size in cells, including the wall cells. */
  grid: THREE.Vector3;
  particleCount: number;
  /** Number of sand particles (0 for none). */
  sandCount?: number;
  /**
   * Particles that make up solid bodies, already laid out as in FLOATS_PER_PARTICLE. They take
   * part in the simulation exactly like water (so water and bodies push on each other), and
   * RigidBodies snaps each body back into shape after every frame.
   */
  bodyParticles?: Float32Array;
  /** True if the liquid is a thick one (honey): see drag, shearDrag and cohesion, which are then set from outside. */
  thickLiquid?: boolean;
}

export class FluidSolver {
  readonly grid: THREE.Vector3;
  readonly particleCount: number;

  /** Gravity in cells per second squared, in the container's own frame. */
  readonly gravity = uniform(new THREE.Vector3(0, -200, 0));
  /**
   * How hard water and sand push back when squeezed past their resting density. At 50 they
   * were three times as dense at rest as in motion: a bed of sand was squashed to a third of its
   * volume under its own weight and swelled back to full size whenever it moved, so a falling
   * mass ballooned, and testers saw sand swell to three times its size while moving. Real sand
   * and water hardly compress. Far stiffer than this, the solver cannot keep up with the
   * push in one step (at 3000, resting grains began to jitter).
   */
  readonly stiffness = uniform(1200);
  readonly restDensity = uniform(1.5);
  readonly viscosity = uniform(0.1);

  /** Damping rate (per second) for water moving slower than `restSpeed`. */
  readonly restDamping = uniform(6);
  /** Damping rate (per second) for water moving faster than `flowSpeed`. */
  readonly flowDamping = uniform(0.15);
  /** Speeds in cells per second between which damping fades from rest to flow. */
  readonly restSpeed = uniform(1.5);
  readonly flowSpeed = uniform(9);
  /** Particles slower than `sleepSpeed` (cells per second) stay put; by `wakeSpeed` they move freely. */
  readonly sleepSpeed = uniform(1.5);
  readonly wakeSpeed = uniform(3.5);

  // ---- a thick liquid (honey): all three are 0 / 1 for water, which they leave untouched -----
  /**
   * Drag (per second) on liquid inside a body of it. A truly thick liquid cannot be had from
   * the viscosity term above: that is worked out explicitly and blows up long before it is
   * thick enough. But the box is a thin slab between the glass and the back wall, and thick
   * liquid creeping through such a gap moves at a speed in proportion to the push on it, which
   * is exactly what a drag does. Under gravity alone it creeps at gravity / drag cells a second.
   * A drop on its own, in the air, is not held back: it falls freely, as a drop of honey does.
   */
  readonly drag = uniform(0);
  /** Damping (per second) of a thick liquid touching a wall: see "Adhesion" in the kernel. */
  readonly adhesion = uniform(0);
  /** Damping (per second) of squeezed liquid moving against gravity: see "Rebound" in the kernel. */
  readonly reboundDamping = uniform(REBOUND_DAMPING);
  /** Drag on fast liquid, per cell travelled: see "Fast water" in the kernel. */
  readonly fastDrag = uniform(FAST_DRAG);
  /** Damping (per second) of a body of liquid's sideways motion: see "Slosh" in the kernel. */
  readonly sloshDamping = uniform(SLOSH_DAMPING);
  /**
   * More drag (per second) for each unit of how fast the liquid's motion changes from place to
   * place (per second). In a thick liquid a small feature moves far more slowly than a large
   * one under the same push: a furrow a finger wide stays open for seconds, while the whole
   * mass still slumps across the box. The plain drag cannot tell the two apart; but liquid
   * closing in on a narrow furrow moves very differently from the liquid a cell or two away,
   * and a mass slumping together does not, so this holds back the one and hardly the other.
   */
  readonly shearDrag = uniform(0);
  /** The drag is this many times itself right against a side wall, and this many out in the middle of the box (see the damping). */
  readonly dragAtWall = uniform(2);
  readonly dragInMiddle = uniform(1);
  /**
   * How hard (cells per second squared) liquid at the surface, or loose, is pulled towards the
   * liquid beside it. It keeps a thick liquid in one piece: without it the slow-moving mass
   * sheds its surface as a cloud of separate blobs.
   */
  readonly cohesion = uniform(0);
  /** 1 lets thin, fast liquid be drawn as spray (water); 0 never does (a thick liquid does not splash into drops). */
  readonly sprays = uniform(1);


  /** Placeholder view: one small ball per particle (`?view=balls`). */
  readonly mesh: THREE.Mesh;
  /** GPU buffer of particles, shared with the water renderer. */
  readonly particleBuffer: N;
  /** GPU buffer of sand particles (same layout as water), or null when there is no sand. */
  readonly sandBuffer: N | null;
  readonly sandCount: number;

  /**
   * Sand's friction, as a fraction of its weight. Sand is simulated like the water, with one
   * addition: wherever grains are pressed together, friction slows them by this much of
   * gravity, and stops them dead if they are slower than that. A slope gentler than the
   * friction allows therefore does not move at all, which is what makes a pile stay a pile.
   * Together with the resting rule below (sandSleepSpeed), 0.5 lets a pile start to slide at
   * about 33 degrees and settle at about 35, as dry sand does.
   */
  readonly sandFriction = uniform(0.5);
  /** How fast a loose grain sinks through water (and trapped water rises through sand), in cells per second. */
  // (At 12, sand that landed in water after a flip lay swollen to twice its depth, half water,
  // for about 3 seconds before it packed down; at 50 it packs within half a second of landing,
  // as real sand does, and resting beds are no less steady.)
  readonly sandSinkSpeed = uniform(50);
  /** See HANG_SECONDS. */
  readonly hangSeconds = uniform(HANG_SECONDS);
  /** Damping rate (per second) for fast-moving sand. Sand loses energy far quicker than water. */
  readonly sandFlowDamping = uniform(2.5);
  /**
   * Sand slower than `sandSleepSpeed` (cells per second) stays put; by `sandWakeSpeed` it moves
   * freely. A pile that has slid to rest sits right at the steepest slope friction allows, where
   * the solver's faint jitter would otherwise keep shaking grains loose and the pile would creep
   * for minutes. A real slide is far faster than this and is not affected.
   */
  /** How much of its weight on the sand below a grain loses under water (see the friction rule). */
  readonly sandBuoyed = uniform(0.9);
  readonly sandSleepUnderWater = uniform(SAND_SLEEP_UNDER_WATER);
  /** How sharply friction falls off where a grain has water round it (see `ownShare`); 1 is in plain proportion (which still left 45-degree faces). */
  readonly sandFaceSoftness = uniform(3);
  readonly sandSleepSpeed = uniform(SAND_SLEEP[0]);
  readonly sandWakeSpeed = uniform(SAND_SLEEP[1]);

  /** GPU buffer of solid-body particles, or null when there are no bodies. */
  readonly bodyBuffer: N | null;
  /** Simulation steps run so far. */
  stepCount = 0;

  /** Finger colliders, in cells. A radius of 0 switches one off. */
  readonly fingers = Array.from({ length: MAX_FINGERS }, () => ({
    base: uniform(new THREE.Vector3()),
    tip: uniform(new THREE.Vector3()),
    velocity: uniform(new THREE.Vector3()),
    radius: uniform(0),
  }));

  private readonly dt = uniform(STEP_SECONDS);
  /** Counts frames, so that anything random differs from one frame to the next. */
  private readonly tick = uniform(0);
  /** How much of its hold pressed sand has at the moment, 0 to 1 (see updateHold). */
  private readonly holdShare = uniform(1);
  /** The share of its packing and firmness that sand loses per step at the moment. */
  private readonly releaseRate = uniform(0);
  /** Which way was down when a finger last pressed, and whether that press went down into the sand (0 to 1). */
  private readonly pressedDown = new THREE.Vector3();
  private readonly sleepDown = new THREE.Vector3();
  private readonly settledDown = new THREE.Vector3();
  private hasSettled = false;
  private stirredFor = 0;
  /**
   * How long (seconds of the box's time) each wall has been overhead: the walls at the low end
   * of x, y and z, then those at the high end. 0 for a wall that is not overhead. (See "Hanging".)
   */
  private readonly overheadLow = uniform(new THREE.Vector3());
  private readonly overheadHigh = uniform(new THREE.Vector3());
  private pressedAsPit = 1;
  private hasPressed = false;
  private readonly down = new THREE.Vector3();
  private readonly poke = new THREE.Vector3();
  private readonly kernels: N[];
  private readonly batches = new Map<number, N[]>();
  private pendingSeconds = 0;

  constructor(options: SolverOptions) {
    this.grid = options.grid.clone();
    this.particleCount = options.particleCount;

    const { x: gx, y: gy, z: gz } = this.grid;
    const cellCount = gx * gy * gz;
    const count = this.particleCount;
    const gridMax = vec3(gx - WALL, gy - WALL, gz - WALL);
    const gridMin = vec3(WALL, WALL, WALL);

    // ---- buffers -------------------------------------------------------------------------

    const particleStruct = struct({
      position: { type: 'vec3' },
      // How strongly gravity pulls this particle: 1 for water, less for bodies that float.
      gravityScale: { type: 'float' },
      velocity: { type: 'vec3' },
      // Sand: how wet the grain is, 0 to 1. Rises at once in water, then dries slowly.
      // Water: how far inside sand it is, 0 to 1 (water in the gaps of sand is not drawn).
      wet: { type: 'float' },
      C: { type: 'mat3' },
      // Sand only. How tightly the grain is packed: 1 is loose sand, higher is sand a finger has
      // pressed down. Each packed grain takes up less room, so it pushes back less.
      packing: { type: 'float' },
      // Sand only. The pressure the grain has settled at, followed slowly: what "normal" feels
      // like for it, to compare against when a finger starts pressing.
      settled: { type: 'float' },
      // Sand only. How firmly the grain holds its place, 0 to 1: 0 is loose sand, 1 is sand a
      // finger has pressed against, which keeps its shape the way damp sand does.
      firm: { type: 'float' },
      // Sand only. How much the grain is suspended in water, 0 to 1: in water and resting on
      // nothing (sinking, or stirred up). The drawing shows such sand as a thin scatter and a
      // haze in the water rather than as a bed. (It fills the struct's last free float.)
      loose: { type: 'float' },
    });

    // Sand goes in first, against the -Y end; the water starts on top of it.
    this.sandCount = options.sandCount ?? 0;
    const sandBlock = this.block(this.sandCount, WALL + 0.5, FLOATS_PER_PARTICLE, SAND_GRAVITY_SCALE);
    // With no water at all, the buffer still has to exist, so it holds one particle that is
    // never simulated and never drawn.
    const waterBlock = this.block(Math.max(count, 1), sandBlock.top, FLOATS_PER_PARTICLE, 1);

    const particleBuffer: N = instancedArray(waterBlock.data, particleStruct as N);

    this.sandBuffer = this.sandCount > 0 ? instancedArray(sandBlock.data, particleStruct as N) : null;
    this.particleBuffer = particleBuffer;

    const bodyData = options.bodyParticles;
    const bodyCount = bodyData ? bodyData.length / FLOATS_PER_PARTICLE : 0;
    this.bodyBuffer = bodyData && bodyCount > 0 ? instancedArray(bodyData, particleStruct as N) : null;

    const cellStruct = struct({
      x: { type: 'int', atomic: true },
      y: { type: 'int', atomic: true },
      z: { type: 'int', atomic: true },
      mass: { type: 'int', atomic: true },
      // Sand alone and water alone, so a grain can tell packed sand from sand hanging in water.
      sand: { type: 'int', atomic: true },
      water: { type: 'int', atomic: true },
      // Wetness carried by the sand here, so damp can spread from grain to grain.
      damp: { type: 'int', atomic: true },
    });

    const cellBuffer: N = instancedArray(cellCount, cellStruct as N);
    const cellBufferFloat: N = instancedArray(cellCount, 'vec4');

    // ---- helpers -------------------------------------------------------------------------

    const encode = (f: N): N => int(f.mul(FIXED_POINT));
    const decode = (i: N): N => float(i).div(FIXED_POINT);
    const cellPointer = (c: N): N => c.x.mul(int(gy * gz)).add(c.y.mul(int(gz))).add(c.z).toConst();

    /** Quadratic B-spline weights for the 3x3x3 cells around a particle. */
    const splineWeights = (cellDiff: N): N => {
      const w0 = float(0.5).mul(float(0.5).sub(cellDiff)).mul(float(0.5).sub(cellDiff));
      const w1 = float(0.75).sub(cellDiff.mul(cellDiff));
      const w2 = float(0.5).mul(float(0.5).add(cellDiff)).mul(float(0.5).add(cellDiff));
      return array([w0, w1, w2]).toConst('weights');
    };

    const forEachNeighbour = (body: (g: { gx: N; gy: N; gz: N }) => void): void => {
      Loop({ start: 0, end: 3, type: 'int', name: 'gx', condition: '<' } as N, ({ gx }: N) => {
        Loop({ start: 0, end: 3, type: 'int', name: 'gy', condition: '<' } as N, ({ gy }: N) => {
          Loop({ start: 0, end: 3, type: 'int', name: 'gz', condition: '<' } as N, ({ gz }: N) => {
            body({ gx, gy, gz });
          });
        });
      });
    };

    /** How strongly a point feels a finger pressing: 1 against a finger, fading to 0 `reach` cells away. */
    const fingerPress = (point: N, reach = FINGER_REACH): N => {
      let press: N = float(0);
      for (const finger of this.fingers) {
        const axis = finger.tip.sub(finger.base);
        const along = clamp(dot(point.sub(finger.base), axis).div(max(dot(axis, axis), 1e-4)), 0, 1);
        const distance = point.sub(finger.base.add(axis.mul(along))).length();
        const near = float(1).sub(smoothstep(finger.radius, finger.radius.add(reach), distance));
        // A finger that is switched off has radius 0.
        press = max(press, near.mul(step(0.01, finger.radius)));
      }
      return press;
    };

    // ---- 1. clear the grid ---------------------------------------------------------------

    const clearGrid = Fn(() => {
      const cell = cellBuffer.element(instanceIndex);
      atomicStore(cell.get('x'), 0);
      atomicStore(cell.get('y'), 0);
      atomicStore(cell.get('z'), 0);
      atomicStore(cell.get('mass'), 0);
      atomicStore(cell.get('sand'), 0);
      atomicStore(cell.get('water'), 0);
      atomicStore(cell.get('damp'), 0);
    })().compute(cellCount).setName('clearGrid');

    // ---- 2. grid update: momentum -> velocity, walls -------------------------------------

    const updateGrid = Fn(() => {
      const cell = cellBuffer.element(instanceIndex);
      const mass = decode(atomicLoad(cell.get('mass'))).toConst();
      If(mass.lessThanEqual(0), () => {
        // Empty cells must still be written, or last step's velocity would linger.
        cellBufferFloat.element(instanceIndex).assign(vec4(0));
        Return();
      });

      const vx = decode(atomicLoad(cell.get('x'))).div(mass).toVar();
      const vy = decode(atomicLoad(cell.get('y'))).div(mass).toVar();
      const vz = decode(atomicLoad(cell.get('z'))).div(mass).toVar();

      const x = int(instanceIndex).div(int(gy * gz));
      const y = int(instanceIndex).div(int(gz)).mod(int(gy));
      const z = int(instanceIndex).mod(int(gz));

      // Fingers. Each is a capsule (a rod with round ends) poking in from the glass. Water may
      // slide along it and move away from it, but not into it; water caught inside is pushed out.
      const nodePosition = vec3(float(x), float(y), float(z)).add(0.5).toConst('nodePosition');
      const upward = this.gravity.div(max(this.gravity.length(), 0.001)).negate().toConst('upward');
      const v = vec3(vx, vy, vz).toVar('v');
      for (const finger of this.fingers) {
        const axis = finger.tip.sub(finger.base).toConst();
        const along = clamp(dot(nodePosition.sub(finger.base), axis).div(max(dot(axis, axis), 1e-4)), 0, 1);
        const offset = nodePosition.sub(finger.base.add(axis.mul(along))).toConst();
        const distance = offset.length().toConst();

        If(distance.lessThan(finger.radius), () => {
          const outward = offset.div(max(distance, 1e-3)).toConst();
          const depthInside = float(1).sub(smoothstep(finger.radius.sub(1.5), finger.radius, distance)).toConst();
          const relative = v.sub(finger.velocity).toVar();
          const normalSpeed = dot(relative, outward).toConst();
          const allowed = max(normalSpeed, depthInside.mul(FINGER_EJECT_SPEED));
          relative.addAssign(outward.mul(allowed.sub(normalSpeed)));
          // A little grip, so a moving finger drags water with it rather than only parting it.
          const normalPart = outward.mul(dot(relative, outward)).toConst();
          relative.assign(normalPart.add(relative.sub(normalPart).mul(float(1).sub(depthInside.mul(FINGER_GRIP)))));
          v.assign(finger.velocity.add(relative));
          // What the finger displaces also wells up (against gravity) as it leaves, the way
          // material squeezes up around anything pushed into it. Dug-out sand so ends up heaped
          // round the hole as a rim, instead of all being forced sideways into the sand beside it.
          // Only while the finger is pushing in: one that is held still or dragged displaces
          // nothing new, and lifting then pumped sand up into a peak under (or a spire over) it.
          const plunging = clamp(dot(finger.velocity, axis).div(max(axis.length(), 1e-3)).div(FINGER_PLUNGE_FULL), 0, 1);
          v.addAssign(upward.mul(max(depthInside.mul(plunging).mul(FINGER_LIFT_SPEED).sub(dot(v, upward)), 0)));
        });
      }
      vx.assign(v.x);
      vy.assign(v.y);
      vz.assign(v.z);

      // Cells inside the walls carry no velocity into the wall. Away from it they may: zeroing
      // that too held anything lying against a wall back from leaving it, so the side of an
      // upturned bed that had lain on the floor came away last and the bed fell stretched out.
      If(x.lessThan(int(WALL)), () => { vx.assign(max(vx, 0)); });
      If(x.greaterThan(int(gx - WALL - 1)), () => { vx.assign(min(vx, 0)); });
      If(y.lessThan(int(WALL)), () => { vy.assign(max(vy, 0)); });
      If(y.greaterThan(int(gy - WALL - 1)), () => { vy.assign(min(vy, 0)); });
      If(z.lessThan(int(WALL)), () => { vz.assign(max(vz, 0)); });
      If(z.greaterThan(int(gz - WALL - 1)), () => { vz.assign(min(vz, 0)); });

      // The fourth value is how much sand is in the cell, which sand and water both need below.
      cellBufferFloat.element(instanceIndex).assign(vec4(vx, vy, vz, decode(atomicLoad(cell.get('sand')))));
    })().compute(cellCount).setName('updateGrid');

    // The three particle kernels, built once for the water and once for the solid bodies.
    const particleKernels = (particleBuffer: N, count: number, tag: 'water' | 'sand' | 'bodies') => {
      const solid = tag === 'bodies';
      const granular = tag === 'sand';

      // ---- 3. particles -> grid: mass and momentum -----------------------------------------

      const p2g1 = Fn(() => {
        const particle = particleBuffer.element(instanceIndex);
        // (A body that is out of the tank for now, switched off with a gravity scale of -1, takes
        // no part at all: see RigidBodies.setActive.)
        if (solid) If(particle.get('gravityScale').lessThanEqual(0), () => { Return(); });
        const position = particle.get('position').toConst('position');
        const velocity = particle.get('velocity').toConst('velocity');
        const C = particle.get('C').toConst('C');
        const wetness = particle.get('wet').toConst('wetness');

        const cellIndex = ivec3(position).sub(1).toConst('cellIndex');
        const weights = splineWeights(position.fract().sub(0.5).toConst('cellDiff'));

        forEachNeighbour(({ gx, gy, gz }) => {
          const weight = weights.element(gx).x.mul(weights.element(gy).y).mul(weights.element(gz).z);
          const cellX = cellIndex.add(ivec3(gx, gy, gz)).toConst();
          const cellDist = vec3(cellX).add(0.5).sub(position).toConst('cellDist');
          const Q = C.mul(cellDist);

          const massContrib = weight; // particle mass is 1
          const velContrib = massContrib.mul(velocity.add(Q)).toConst('velContrib');
          const cell = cellBuffer.element(cellPointer(cellX));

          atomicAdd(cell.get('x'), encode(velContrib.x));
          atomicAdd(cell.get('y'), encode(velContrib.y));
          atomicAdd(cell.get('z'), encode(velContrib.z));
          atomicAdd(cell.get('mass'), encode(massContrib));
          if (granular) {
            atomicAdd(cell.get('sand'), encode(massContrib));
            atomicAdd(cell.get('damp'), encode(massContrib.mul(wetness)));
          }
          if (tag === 'water') atomicAdd(cell.get('water'), encode(massContrib));
        });
      })().compute(count, [WORKGROUP, 1, 1]).setName(`p2g1_${tag}`);

      // ---- 4. particles -> grid: pressure and viscosity ------------------------------------

      const p2g2 = Fn(() => {
        const particle = particleBuffer.element(instanceIndex);
        // (A body that is out of the tank for now, switched off with a gravity scale of -1, takes
        // no part at all: see RigidBodies.setActive.)
        if (solid) If(particle.get('gravityScale').lessThanEqual(0), () => { Return(); });
        const position = particle.get('position').toConst('position');

        const cellIndex = ivec3(position).sub(1).toConst('cellIndex');
        const weights = splineWeights(position.fract().sub(0.5).toConst('cellDiff'));

        const density = float(0).toVar('density');
        forEachNeighbour(({ gx, gy, gz }) => {
          const weight = weights.element(gx).x.mul(weights.element(gy).y).mul(weights.element(gz).z);
          const cellX = cellIndex.add(ivec3(gx, gy, gz)).toConst();
          const cell = cellBuffer.element(cellPointer(cellX));
          density.addAssign(decode(atomicLoad(cell.get('mass'))).mul(weight));
        });

        const volume = float(1).div(density);
        // Packed sand takes up less room, so the density at which it starts to push back is higher.
        const packing: N = (granular ? particle.get('packing') : float(1)).toConst('packing');
        // Stiff equation of state: pressure rises steeply once the material is squeezed past rest density.
        // (A settled bed of sand is squeezed to about 1.6 times its resting density by its own
        // weight, and springs out to twice its depth when that weight comes off. Dropping its
        // push once its pressure fell below the settled one did not stop that, and without the
        // rebound damping below to hide it, it made resting beds churn.)
        const pressure: N = max(0.0, pow(density.div(this.restDensity.mul(packing)), 5.0).sub(1).mul(this.stiffness)).toConst('pressure');

        if (granular) {
          // Sand pressed by a finger packs down. The solver's sand is springy: on its own it would
          // absorb the push by squashing, and bounce back into the hole the moment the finger
          // lifted. So, near a finger, each grain's packing is raised until its pressure is back
          // to what it had settled at before. The squash becomes permanent packing, with nothing
          // left over to spring back.
          const press = fingerPress(position).toConst('press');
          const settled = particle.get('settled').toConst('settled');
          // The density this grain would need, at its current packing of 1, to feel its settled pressure...
          const settledSqueeze = pow(settled.div(this.stiffness).add(1), 0.2);
          // ...so this much packing brings the pressure back down to it.
          const wanted = density.div(this.restDensity.mul(settledSqueeze)).mul(PACK_SLACK);
          particle.get('packing').assign(clamp(max(packing, mix(packing, wanted, press.mul(PACK_RATE))), 1, PACK_MAX));
          // The settled pressure follows the real one slowly, and not at all while a finger presses nearby.
          particle.get('settled').assign(mix(settled, pressure, float(1).sub(press).mul(SETTLED_RATE)));
          // Sand the finger presses against also firms up, squashed or not. Sand at the surface is
          // under no pressure, so it never packs; if only packed sand held, the loose top layer
          // would slide straight back into the dent whenever the bed lay on a slope.
          const firm = particle.get('firm').toConst('firm');
          const firmHere = clamp(press.mul(FINGER_REACH / (FINGER_REACH - FIRM_WITHIN)), 0, 1);
          particle.get('firm').assign(max(firm, mix(firm, firmHere, FIRM_RATE)));
        }
        const stress = mat3(pressure.negate(), 0, 0, 0, pressure.negate(), 0, 0, 0, pressure.negate()).toVar('stress');
        const dudv = particle.get('C').toConst('C');
        stress.addAssign(dudv.add(dudv.transpose()).mul(this.viscosity));
        const eq16Term0 = volume.mul(-4).mul(stress).mul(this.dt);

        forEachNeighbour(({ gx, gy, gz }) => {
          const weight = weights.element(gx).x.mul(weights.element(gy).y).mul(weights.element(gz).z);
          const cellX = cellIndex.add(ivec3(gx, gy, gz)).toConst();
          const cellDist = vec3(cellX).add(0.5).sub(position).toConst('cellDist');
          const momentum = eq16Term0.mul(weight).mul(cellDist).toConst('momentum');
          const cell = cellBuffer.element(cellPointer(cellX));

          atomicAdd(cell.get('x'), encode(momentum.x));
          atomicAdd(cell.get('y'), encode(momentum.y));
          atomicAdd(cell.get('z'), encode(momentum.z));
        });
      })().compute(count, [WORKGROUP, 1, 1]).setName(`p2g2_${tag}`);

      // ---- 5. grid -> particles: velocity, gravity, move -----------------------------------

      const g2p = Fn(() => {
        const particle = particleBuffer.element(instanceIndex);
        // (A body that is out of the tank for now, switched off with a gravity scale of -1, takes
        // no part at all: see RigidBodies.setActive.)
        if (solid) If(particle.get('gravityScale').lessThanEqual(0), () => { Return(); });
        const position = particle.get('position').toVar('position');
        const velocity = vec3(0).toVar('velocity');

        const cellIndex = ivec3(position).sub(1).toConst('cellIndex');
        const weights = splineWeights(position.fract().sub(0.5).toConst('cellDiff'));

        const pull = this.gravity.length().toConst('pull');
        const up = this.gravity.div(max(pull, 0.001)).negate().toConst('up');
        // Sinking and rising only make sense while there is a "down" (not in free fall).
        const weighted = clamp(pull.div(100), 0, 1).toConst('weighted');

        const B = (mat3 as N)(0).toVar('B');
        // What is resting around the particle, in particles per cell. `Above` and `Below` count
        // only the half of the surroundings lying against / along gravity.
        const sandNear = float(0).toVar('sandNear');
        const sandAbove = float(0).toVar('sandAbove');
        const sandBelow = float(0).toVar('sandBelow');
        const waterNear = float(0).toVar('waterNear');
        // (Liquid only.) Points towards where there is more liquid: see cohesion.
        const waterPull = vec3(0).toVar('waterPull');
        const waterBelow = float(0).toVar('waterBelow');
        const dampNear = float(0).toVar('dampNear');
        const dampAbove = float(0).toVar('dampAbove');
        const reachAbove = float(0).toVar('reachAbove');
        const reachBelow = float(0).toVar('reachBelow');
        // (Sand only.) The velocity of the sand underneath, weighted by how much of it there is.
        const supportVel = vec3(0).toVar('supportVel');
        // (Sand only.) The same for the water underneath.
        const waterBelowVel = vec3(0).toVar('waterBelowVel');

        forEachNeighbour(({ gx, gy, gz }) => {
          const weight = weights.element(gx).x.mul(weights.element(gy).y).mul(weights.element(gz).z);
          const cellX = cellIndex.add(ivec3(gx, gy, gz)).toConst();
          const cellDist = vec3(cellX).add(0.5).sub(position).toConst('cellDist');
          const gridValue = cellBufferFloat.element(cellPointer(cellX)).toConst('gridValue');
          const weightedVelocity = gridValue.xyz.mul(weight).toConst('weightedVelocity');

          B.addAssign(mat3(
            weightedVelocity.mul(cellDist.x),
            weightedVelocity.mul(cellDist.y),
            weightedVelocity.mul(cellDist.z),
          ));
          velocity.addAssign(weightedVelocity);

          if (solid) {
            // A body only needs to know what it is touching: sand to rest on, water to float in.
            const cell = cellBuffer.element(cellPointer(cellX));
            sandNear.addAssign(gridValue.w.mul(weight));
            waterNear.addAssign(decode(atomicLoad(cell.get('water'))).mul(weight));
          } else {
            const height = dot(cellDist, up).toConst('height');
            const above = max(height, 0).mul(weight).toConst('above');
            const sandHere = gridValue.w.toConst('sandHere');
            sandNear.addAssign(sandHere.mul(weight));
            sandAbove.addAssign(sandHere.mul(above));
            reachAbove.addAssign(above);
            if (!granular) {
              const waterHere = decode(atomicLoad(cellBuffer.element(cellPointer(cellX)).get('water'))).mul(weight).toConst('waterHere');
              waterNear.addAssign(waterHere);
              waterPull.addAssign(cellDist.mul(waterHere));
              if (options.thickLiquid) {
                // (How much liquid lies underneath, for honey's drag.)
                const below = max(height.negate(), 0).toConst('below');
                waterBelow.addAssign(waterHere.mul(below));
                reachBelow.addAssign(below.mul(weight));
              }
            }

            if (granular) {
              const below = max(height.negate(), 0).mul(weight).toConst('below');
              const cell = cellBuffer.element(cellPointer(cellX));
              const waterHere = decode(atomicLoad(cell.get('water'))).toConst('waterHere');
              const dampHere = decode(atomicLoad(cell.get('damp'))).toConst('dampHere');
              sandBelow.addAssign(sandHere.mul(below));
              supportVel.addAssign(gridValue.xyz.mul(sandHere.mul(below)));
              waterBelowVel.addAssign(gridValue.xyz.mul(waterHere.mul(below)));
              reachBelow.addAssign(below);
              waterNear.addAssign(waterHere.mul(weight));
              waterBelow.addAssign(waterHere.mul(below));
              dampNear.addAssign(dampHere.mul(weight));
              dampAbove.addAssign(dampHere.mul(above));
            }
          }
        });

        // A body's low gravity is what makes it float, so it only applies in water. In air it
        // falls and slides as fast as anything else (it used to drift down as if on the moon).
        // Sand with water round it falls with the water: its extra weight (what makes it sink and
        // press down under water) is only felt once it rests on still sand or the floor (see the
        // friction below), and it sinks through still water by its own slip. Pulled 1.8 times as
        // hard as the water all the time, sand turned over with the water overtook it in mid
        // fall and dived through it, the whole bed in under a second.
        // (Wet sand, not sand with water right round it: inside a lump of wet sand there is hardly
        // any water, and taken by that the lump dropped through the water as if it were dry.)
        const gravityUp: N = this.gravity.div(max(this.gravity.length(), 0.001)).negate();
        // (Sand only.) A steady random number for the column of the box (across the fall) this
        // grain is in, so neighbouring columns of falling sand can go at different paces.
        const columnShare: N = fract(sin(dot((floor as N)(position.sub(gravityUp.mul(dot(position, gravityUp))).div(WET_PULL_COLUMN)), vec3(12.9898, 78.233, 37.719))).mul(43758.5453)).toConst('columnShare');
        const sandInWater: N = granular ? smoothstep(0.3, 0.8, particle.get('wet')).toConst('sandInWater') : float(0);
        const heaviness: N = solid
          ? mix(1.0, particle.get('gravityScale'), clamp(waterNear.div(this.restDensity.mul(BODY_AFLOAT)), 0, 1))
          : granular
            // (Not all of it, and not alike from column to column across the fall: pulled exactly
            // like the water, a turned-over bed fell with it as one brick, and its front stayed one
            // straight edge; this way it draws out into fingers. Varied grain by grain instead, it
            // spread into an even cloud, like smoke.)
            ? mix(particle.get('gravityScale'), float(1).add(particle.get('gravityScale').sub(1).mul(WET_PULL_KEPT)
              .mul(mix(0.0, 2.0, columnShare))), sandInWater)
            : particle.get('gravityScale');
        velocity.addAssign(this.gravity.mul(this.dt).mul(heaviness));
        if (!solid && !granular && options.thickLiquid) {
          // Cohesion (thick liquid only): the surface and anything loose is drawn to the liquid beside it.
          const atSurface = float(1).sub(smoothstep(this.restDensity.mul(COHESION_WITHIN[0]), this.restDensity.mul(COHESION_WITHIN[1]), waterNear));
          velocity.addAssign(waterPull.div(max(waterPull.length(), 0.05)).mul(this.cohesion).mul(atSurface).mul(this.dt));
        }

        // Settling. The solver itself loses almost no energy, so without this the water simmers
        // forever. Slow motion is damped hard (still water comes to rest); fast motion is barely
        // touched (sloshes and splashes stay lively). This has to come after gravity: in resting
        // water the grid velocity holds the pressure push that cancels this step's gravity, so
        // only the sum of the two is the water's real motion.
        const speed = velocity.length();
        const damping: N = mix(this.restDamping, granular ? this.sandFlowDamping : this.flowDamping, smoothstep(this.restSpeed, this.flowSpeed, speed)).toVar('damping');
        if (!solid && !granular && options.thickLiquid) {
          // A thick liquid is held back wherever it is part of a body of liquid (see drag).
          // (More so against the side walls, which it clings to, than out in the middle. With
          // the same drag everywhere, honey in a box turned over slid across it as one slab,
          // like a block of butter. Now the middle sags and runs first, and the walls are left
          // coated with what drains off them slowly.)
          const toSide = min(min(position.x.sub(gridMin.x), gridMax.x.sub(position.x)), min(position.y.sub(gridMin.y), gridMax.y.sub(position.y)));
          const clinging = mix(this.dragAtWall, this.dragInMiddle, smoothstep(0.0, DRAG_WALL_REACH, toSide));
          const shear = pow(dot(B.element(int(0)), B.element(int(0))).add(dot(B.element(int(1)), B.element(int(1)))).add(dot(B.element(int(2)), B.element(int(2)))), 0.5).mul(4);
          // (Not right at a fingertip. The drag holds liquid back against the box, and held it
          // back against a moving finger too: the finger went through thick honey and left no
          // furrow at all. What the finger pushes moves with it; the drag only slows how the
          // furrow closes behind. Only right against the finger: free for the sand's full reach
          // of four cells, the liquid closed in behind a moving finger as fast as water does,
          // and a drag left a round hole following the finger and no furrow.)
          const free: N = options.thickLiquid ? float(1).sub(fingerPress(position, THICK_FINGER_REACH)) : float(1);
          // And only where the liquid is held up: by more of it underneath, or by the floor. The
          // drag stands for its rub against the glass and the back wall as it creeps between
          // them; a lump thrown into the air, or the underside of a mass hanging from the
          // ceiling, rubs against nothing and falls freely. (Held back like the rest, thrown
          // drops hung in the air, and a mass turned upside down came down as one slab instead
          // of drooping and dripping.)
          let heldUp: N = float(1);
          if (options.thickLiquid) {
            const down = up.negate();
            const reachTo = (axis: 'x' | 'y' | 'z'): N => {
              const gap = select(down[axis].greaterThan(0), gridMax[axis].sub(position[axis]), position[axis].sub(gridMin[axis]));
              return select(abs(down[axis]).greaterThan(0.3), gap.div(abs(down[axis])), 1000.0);
            };
            const onFloor = float(1).sub(smoothstep(1.0, 2.0, min(reachTo('x'), min(reachTo('y'), reachTo('z')))));
            const under = waterBelow.div(max(reachBelow, 0.0001)).div(this.restDensity);
            heldUp = max(smoothstep(HELD_BY_BELOW[0], HELD_BY_BELOW[1], under), onFloor);
          }
          // Adhesion: honey touching any wall, the glass included, sticks to it, held up or not.
          // Without it honey drained off the walls and the glass and left them perfectly clean;
          // real honey leaves a film that creeps down slowly.
          const toWall = min(min(min(position.x.sub(gridMin.x), gridMax.x.sub(position.x)), min(position.y.sub(gridMin.y), gridMax.y.sub(position.y))),
            min(position.z.sub(gridMin.z), gridMax.z.sub(position.z)));
          damping.addAssign(this.adhesion.mul(float(1).sub(smoothstep(STICK_WITHIN[0], STICK_WITHIN[1], toWall))).mul(free));
          damping.addAssign(this.drag.mul(clinging).add(this.shearDrag.mul(shear)).mul(free).mul(heldUp).mul(smoothstep(this.restDensity.mul(DRAG_WITHIN[0]), this.restDensity.mul(DRAG_WITHIN[1]), waterNear)));
        }
        const keep = exp(damping.mul(this.dt).negate()).toConst('keep');
        velocity.mulAssign(keep);
        if (!solid && !granular) {
          // Slosh. Water in a box this small loses a slosh within a swing or two (the walls are
          // close all round); left to the damping above it swung back and forth for eight
          // seconds. Damping it all harder slows falls too, and they already look slow, so only
          // the sideways motion of a body of water is damped: a slosh is mostly sideways, a
          // fall is along gravity, and loose drops are left alone.
          const bulk = smoothstep(this.restDensity.mul(SLOSH_WITHIN[0]), this.restDensity.mul(SLOSH_WITHIN[1]), waterNear);
          const sideways = velocity.sub(up.mul(dot(velocity, up)));
          velocity.subAssign(sideways.mul(float(1).sub(exp(this.sloshDamping.mul(this.dt).negate()))).mul(bulk));

          // Rebound. Water striking the floor (or the lid of an upturned box) is squeezed for a
          // moment, and the solver hands all of that back: one second after the box was turned
          // over, the whole body of water was flying back the way it came, and came down as rain.
          // Real water loses nearly all of it. So water squeezed well past its resting density
          // that is moving against gravity is slowed. (Water at rest is squeezed by its own
          // weight too, but it is not moving.)
          const squeezed = smoothstep(REBOUND_FROM[0], REBOUND_FROM[1], waterNear.add(sandNear).div(this.restDensity));
          const rising = max(dot(velocity, up), 0);
          velocity.subAssign(up.mul(rising.mul(squeezed).mul(float(1).sub(exp(this.reboundDamping.mul(this.dt).negate())))));

          // Fast water is held back, the harder the faster it goes (by the square of its speed,
          // like the drag of the air and the walls). Without it, water in an upturned box hit the
          // far end at full speed and a quarter of it was thrown back, some of it right across
          // the box at 370 cells a second: a splash far beyond what a pocket box of water makes.
          // A slosh, at a few tens of cells a second, hardly feels it.
          velocity.divAssign(float(1).add(velocity.length().mul(this.fastDrag).mul(this.dt)));
        }
        // How much friction lets through (sand only), and a slip added to the position alone:
        // loose sand sinking through water, or water working its way up out of sand.
        const held = float(1).toVar('held');
        const slip = vec3(0).toVar('slip');

        if (granular) {
          // Is this grain resting on other sand? It is if there is a fair amount of sand around
          // it, and what lies underneath it is mostly sand, not water. (With nothing at all
          // underneath, it is on the floor, which counts.) Sand merely hanging in water is not
          // resting: no friction acts on it, and it keeps sinking until it lands.
          const underneath = sandBelow.add(waterBelow);
          // With nothing underneath, the grain is resting only if it is on the floor: the wall
          // that gravity points at. (Otherwise it is at the underside of an overhang, and falls.)
          const down = up.negate().toConst('down');
          const reachTo = (axis: 'x' | 'y' | 'z'): N => {
            const gap = select(down[axis].greaterThan(0), gridMax[axis].sub(position[axis]), position[axis].sub(gridMin[axis]));
            return select(abs(down[axis]).greaterThan(0.3), gap.div(abs(down[axis])), 1000.0);
          };
          const floorDistance = min(reachTo('x'), min(reachTo('y'), reachTo('z')));
          const onFloor = float(1).sub(smoothstep(1.0, 2.0, floorDistance));
          const sandShareBelow = max(underneath.greaterThan(0.02).select(sandBelow.div(max(underneath, 0.0001)), onFloor), onFloor);
          // A grain lying on the floor is resting too, however little sand is around it and
          // whatever is over it. Without this a thin scatter of sand has no friction at all: it
          // slides about on a dry floor in round patches, and drifts for ever under still water.
          const resting = max(smoothstep(this.restDensity.mul(SAND_PRESENT[0]), this.restDensity.mul(SAND_PRESENT[1]), sandNear), onFloor)
            .mul(smoothstep(SAND_RESTING[0], SAND_RESTING[1], sandShareBelow))
            // How much water surrounds the grain: 0 in air or in solid sand, 1 in open water.
            .mul(mix(float(1).sub(smoothstep(SAND_AWASH[0], SAND_AWASH[1], waterNear.div(max(waterNear.add(sandNear), 0.0001)))), 1.0, onFloor))
            .toConst('resting');
          const wet = clamp(waterNear.div(this.restDensity), 0, 1).toConst('wet');

          // Friction (see sandFriction). `grip` is the speed it can remove in one step; anything
          // slower than that is stopped outright. Under water sand is buoyed up, so it presses
          // down less and has less friction to offer.
          // (Water lifts it about as much as it lifts the push down the slope, so sand slides at
          // nearly the same angle wet or dry. Taking off less than this left under-water beds
          // standing at 60 degrees and more.)
          const pressing = max(particle.get('gravityScale').sub(wet.mul(this.sandBuoyed)), 0.1);
          // Pressed sand also holds together: it takes a far harder push to shift it than loose
          // sand. That is what lets a dent keep steep sides. It does not apply while a finger is
          // still pressing nearby, when the sand has to be free to move out of its way.
          const packing = particle.get('packing').toConst('packing');
          const firm = particle.get('firm').toConst('firm');
          // The hold is far stronger than gravity, so it must only act where the grain is truly
          // held up: by plenty of sand right underneath it, or by the floor. Otherwise a pressed
          // lump would hang in the air, and the roof of a hollow would never fall in.
          const sandUnder = sandBelow.div(max(reachBelow, 0.0001)).div(this.restDensity);
          // (The floor only counts under a real depth of sand: a thin film of pressed sand must
          // not glue itself to a sloping wall.)
          const heldUp = max(smoothstep(HELD_UP[0], HELD_UP[1], sandUnder),
            onFloor.mul(smoothstep(this.restDensity.mul(0.5), this.restDensity, sandNear)));
          // Under water pressed sand soon slumps: the grains on its face, with water all round
          // them, have almost no hold, so a cliff left by a finger wears back to a slope.
          const drowned = smoothstep(0.2, 0.5, waterNear.div(max(waterNear.add(sandNear), 0.0001)));
          const holding = particle.get('gravityScale').mul(FIRM_HOLD).mul(firm)
            .mul(float(1).sub(fingerPress(position))).mul(heldUp).mul(this.holdShare).mul(float(1).sub(drowned.mul(0.85)))
            // Dry sand cannot stand in a wall or an arch the way damp sand can: pressed dry, it
            // keeps only a fraction of this hold, and its dent slumps to a bowl (which stays,
            // because the squashed sand under it takes up less room).
            .mul(mix(DRY_HOLD, 1.0, smoothstep(0.2, 0.7, particle.get('wet'))));
          // Real grains differ in size and shape, so in a moving mass some drag and some run
          // ahead. Each grain has a share of its own (steady, 0 to 1), which sets how much more or
          // less friction it feels while it is moving. Alike, they kept a slide or a fall in one
          // even slab, like dough; this way it draws out into streams. (Not at rest, where it
          // would only change the slopes sand stands at.)
          const ownSize = fract(sin(float(instanceIndex).mul(78.233)).mul(24634.6345)).toConst('ownSize');
          const unlike = ownSize.sub(0.5).mul(2).mul(smoothstep(GRAINS_DIFFER_FROM[0], GRAINS_DIFFER_FROM[1], velocity.length()));
          const friction = this.sandFriction.mul(mix(1.0, WALL_SLIP, onFloor)).mul(float(1).add(unlike.mul(GRAINS_DIFFER)));
          // Sand and water in the same cell move as one, so where a grain has water round it (the
          // face of an under-water heap) the push that should start it sliding is shared out
          // with that water and arrives diluted. Friction has to be diluted by the same share,
          // or such a face never slides at all and under-water sand stands in cliffs.
          const sandWeight = sandNear.mul(particle.get('gravityScale'));
          const ownShare = pow(sandWeight.div(max(sandWeight.add(waterNear), 0.0001)), this.sandFaceSoftness);
          const grip = pull.mul(pressing.mul(friction).mul(ownShare).add(holding)).mul(resting).mul(this.dt);
          // Friction is between grains: it slows a grain towards the sand it rests on, not towards
          // standing still. Taken against standing still, every grain in a falling mass "rested"
          // on the one in front and was braked, while the front fell freely, so an upturned bed
          // stretched out like dough as it fell. (The sand underneath is taken as it will move
          // this step, gravity included; a resting bed then counts as still. Only sand underneath
          // that is clearly falling counts, so a resting bed's faint jitter does not make it creep.
          // And only its fall: taken whole, it also let sand landing in a heap spring back off it,
          // and the whole bed bounced like rubber.)
          const supportFall = max(dot(supportVel.div(max(sandBelow, 0.0001)).add(this.gravity.mul(this.dt).mul(particle.get('gravityScale'))), up.negate()), 0);
          // (The extra weight held back above, given back to sand under water that rests on still sand.)
          const restsOnStill = max(smoothstep(0.2, 0.5, sandUnder), onFloor).mul(float(1).sub(smoothstep(SUPPORT_MOVING[0], SUPPORT_MOVING[1], supportFall)));
          velocity.addAssign(this.gravity.mul(this.dt).mul(particle.get('gravityScale').sub(heaviness)).mul(restsOnStill));
          const carriedBy = smoothstep(0.2, 0.5, sandUnder).mul(float(1).sub(onFloor)).mul(smoothstep(SUPPORT_MOVING[0], SUPPORT_MOVING[1], supportFall));
          const support = up.negate().mul(supportFall.mul(carriedBy)).toConst('support');
          const relative = velocity.sub(support).toConst('relative');
          held.assign(max(float(0), float(1).sub(grip.div(max(relative.length(), 0.0001)))));
          velocity.assign(support.add(relative.mul(held)));

          // Rebound. Sand landing in a heap is squeezed for a moment, and the solver sprang the
          // whole bed back off the lid of an upturned box, half its depth, like rubber. Real sand
          // keeps none of the blow (the grains rub it away), so squeezed sand has its motion
          // along gravity damped, both ways. (Only the rebound, the way water does it, worked
          // as a pump: the bed ended crushed to two and a half times its density and churned
          // inside. Damped against the sand underneath instead of standing still, which would
          // let a squeezed bed fall faster, it churned at rest: slow convection, unchecked.)
          const squeezed = smoothstep(SAND_REBOUND_FROM[0], SAND_REBOUND_FROM[1], waterNear.add(sandNear).div(this.restDensity.mul(packing)));
          const along = dot(velocity, up);
          velocity.subAssign(up.mul(along.mul(squeezed).mul(float(1).sub(exp(float(-SAND_REBOUND_DAMPING).mul(this.dt))))));



          // Once pressed sand is flowing it shakes loose again, like any disturbed sand. So does
          // all of it when the box is turned well away from how it stood when it was pressed.
          const flowing = smoothstep(LOOSEN_SPEED[0], LOOSEN_SPEED[1], velocity.length());
          const loosening = max(flowing.mul(LOOSEN_RATE), this.releaseRate).toConst('loosening');
          particle.get('packing').assign(mix(packing, 1, loosening));
          particle.get('firm').assign(mix(firm, 0, loosening));

          // Loose grains in water sink. The grid moves sand and water as one mixture, so without
          // this, sand stirred into the water would hang there almost indefinitely. It is a slip
          // of the grain's position only (not its momentum), so the grain passes down through
          // the water instead of dragging the water down with it.
          // Hanging. Sand packed against a wall that has just come to be overhead (the box turned
          // over quickly) clings to it for a moment, and lets go unevenly: in chunks, the sand
          // furthest from the wall first and the sand right against it last, so it comes away
          // in lumps and then rains off in streams. Every grain let go at once and the whole bed
          // fell as one even slab. (Turned slowly, sand slides off a wall long before the wall is
          // overhead, so this does not hold up sand that should have slid.)
          // Each patch of the wall (HANG_CHUNK cells across) lets go at a time of its own, and the
          // whole depth of sand below that patch goes with it, so the bed comes away in lumps.
          // (Letting go by distance from the wall, the far side first, stretched the bed out like
          // dough the moment it was turned over.)
          const chunk: N = (floor as N)(position.div(HANG_CHUNK));
          const packedHere = smoothstep(this.restDensity.mul(0.6), this.restDensity.mul(0.9), sandNear);
          const hanging = float(0).toVar('hanging');
          const across = { x: ['y', 'z'], y: ['x', 'z'], z: ['x', 'y'] } as const;
          for (const axis of ['x', 'y', 'z'] as const) {
            const toLow = position[axis].sub(gridMin[axis]);
            const toHigh = gridMax[axis].sub(position[axis]);
            const gap = select(up[axis].greaterThan(0), toHigh, toLow);
            const since = select(up[axis].greaterThan(0), this.overheadHigh[axis], this.overheadLow[axis]);
            const [a, b] = across[axis];
            const patchShare = fract(sin(dot(vec2(chunk[a], chunk[b]), vec2(12.9898, 78.233))).mul(43758.5453));
            const near = float(1).sub(smoothstep(HANG_REACH * 0.7, HANG_REACH, gap));
            const holdFor = near.mul(this.hangSeconds).mul(mix(0.6, 1.0, patchShare)).mul(mix(0.9, 1.0, ownSize));
            hanging.assign(max(hanging, float(1).sub(smoothstep(holdFor.mul(0.7), holdFor, since)).mul(since.greaterThan(0).select(1.0, 0.0)).mul(near.greaterThan(0).select(1.0, 0.0))));
          }
          // (Dry sand only. Sand under water hung there while the water fell away from it.)
          const dryHere = float(1).sub(smoothstep(0.15, 0.4, waterNear.div(this.restDensity)));
          velocity.mulAssign(float(1).sub(hanging.mul(packedHere).mul(dryHere)));

          // (Larger grains sink faster: see ownSize.)
          const sinksAtMost = mix(SAND_SINKS_AT_MOST * (1 - GRAINS_DIFFER), SAND_SINKS_AT_MOST * (1 + GRAINS_DIFFER), ownSize);
          // Fast only where the grain is settling onto still sand (a freshly landed layer packing
          // down, the water squeezed out of it); sand falling freely through water sinks at its
          // own slow pace. (Fast everywhere, a whole bed dropped through the water in under a
          // second, as if through air.)
          const settlingOnto = max(smoothstep(0.2, 0.5, sandUnder), onFloor).mul(float(1).sub(smoothstep(SUPPORT_MOVING[0], SUPPORT_MOVING[1], supportFall)));
          const sinkSpeed = mix(float(SAND_SINK_FREE).mul(mix(0.25, 1.75, columnShare)), this.sandSinkSpeed, settlingOnto);
          slip.assign(up.negate().mul(sinkSpeed).mul(mix(1 - GRAINS_DIFFER, 1 + GRAINS_DIFFER, ownSize)).mul(wet).mul(float(1).sub(resting)).mul(weighted));

          // ...and no faster than sand sinks in water. Sand and water share one velocity here,
          // so a bed of sand in an upturned box dropped through the water as one slab, as fast
          // as through air. Real grains in water soon reach a slow sinking speed and rain down
          // over a second or two. So sand in water that rests on nothing has its downward speed
          // brought back towards that (sideways it is still carried by the water). This goes for
          // any sand with water round it, resting or not: within a falling slab every grain
          // "rests" on the one in front, and only the slab's front was slowed. (A bed lying
          // under water is not sinking at all, so it is not touched.)
          const inWater = clamp(waterNear.div(this.restDensity.mul(0.5)), 0, 1).mul(weighted).toConst('inWater');
          // (Against the water underneath, not against standing still: sand turned over with the
          // water falls with it, and held to the sinking speed outright it hung back while the
          // water fell away, then crept down as one brick.)
          const waterFall = dot(waterBelowVel.div(max(waterBelow, 0.0001)), up.negate()).mul(smoothstep(0.05, 0.3, waterBelow.div(max(reachBelow, 0.0001)).div(this.restDensity)));
          const sinking = dot(velocity, up.negate()).sub(max(waterFall, 0));
          const excess = max(sinking.sub(sinksAtMost), 0);
          // (Not for sand settling onto still sand: held to the sinking speed, a freshly landed
          // layer took seconds to pack down and lay swollen meanwhile.)
          velocity.subAssign(up.negate().mul(excess.mul(inWater).mul(float(1).sub(settlingOnto)).mul(float(1).sub(exp(float(-SAND_SINK_GRIP).mul(this.dt))))));
          // (Only thinly spread sand is suspended. A dense lump falling through the water, a bed
          // the box was just turned off, is still a lump: counted in, it was drawn as a thin haze.)
          const sparse = float(1).sub(smoothstep(this.restDensity.mul(SUSPENDED_BELOW[0]), this.restDensity.mul(SUSPENDED_BELOW[1]), sandNear));
          const suspended = float(1).sub(resting).mul(inWater).mul(sparse).toConst('suspended');

          // Sand in flight scatters. Nothing in the solver pulls a thrown mass of sand apart, so
          // it sailed through the air in one piece, like a lump of clay. Each fast grain is
          // nudged a little in a direction of its own, afresh every frame (its position only,
          // not its momentum), and over a fraction of a second the mass spreads into a spray.
          const flying = smoothstep(FLYING_SPEED[0], FLYING_SPEED[1], velocity.length());
          const seed = float(instanceIndex).mul(0.618).add(this.tick.mul(1.37));
          const astray = vec3(
            fract(sin(seed.mul(12.9898)).mul(43758.5453)),
            fract(sin(seed.mul(78.233)).mul(24634.6345)),
            fract(sin(seed.mul(39.3468)).mul(35871.2731)),
          ).sub(0.5);
          slip.addAssign(astray.mul(velocity.length()).mul(SCATTER).mul(flying));

          // How wet the grain looks, remembered from step to step. Three things move it:
          //  - touching water wets it at once (even a little water soaks a grain completely);
          //  - damp seeps in from wetter sand around it, a little at a time. Sideways and upwards
          //    it loses strength with distance, so a damp fringe creeps a few cells out from the
          //    water's edge. Downwards it drains with hardly any loss, so sand lying under water
          //    is wet all the way through;
          //  - it dries, quickly where it is open to the air and very slowly where it is buried.
          const before = particle.get('wet').toConst('before');
          // (Right against a wall or the glass half the surroundings are wall, which reads as
          // empty: that is not open air, and sand pressed to the glass must not dry out.)
          const toWall = min(min(min(position.x.sub(gridMin.x), gridMax.x.sub(position.x)), min(position.y.sub(gridMin.y), gridMax.y.sub(position.y))),
            min(position.z.sub(gridMin.z), gridMax.z.sub(position.z)));
          const open = float(1).sub(smoothstep(this.restDensity.mul(0.8), this.restDensity.mul(1.6), sandNear.add(waterNear)))
            .mul(smoothstep(1.0, 2.5, toWall));
          const dried = before.sub(mix(SAND_DRYING_BURIED, SAND_DRYING_OPEN, open));
          const around = dampNear.div(max(sandNear, 0.0001)).mul(SAND_SEEP_REACH);
          const fromAbove = dampAbove.div(max(sandAbove, 0.0001)).mul(SAND_DRAIN_REACH);
          const seeped = min(max(around, fromAbove), before.add(SAND_SEEP_PER_STEP));
          const soaked = clamp(waterNear.div(this.restDensity.mul(0.35)), 0, 1);
          particle.get('wet').assign(clamp(max(max(dried, seeped), soaked), 0, 1));
          // Suspended in water (see `loose`). Sand sinking through water spreads out through it,
          // and drawn like a bed it filled most of an upturned box as one solid mass.
          particle.get('loose').assign(suspended);
        } else if (solid) {
          // Bodies are kept rigid on the CPU (see RigidBodies), which reads these two back to
          // work out friction: how much sand each point is resting in, and how much water.
          particle.get('wet').assign(clamp(sandNear.div(this.restDensity), 0, 1));
          particle.get('settled').assign(clamp(waterNear.div(this.restDensity), 0, 1));
        } else {
          // Water with sand lying over it is trapped in the sand, and works its way up and out,
          // the counterpart of sand sinking. Without this a settled bed of sand stays shot
          // through with water, and looks like murky water instead of sand.
          const sandOverhead = sandAbove.div(max(reachAbove, 0.0001));
          const trapped = smoothstep(this.restDensity.mul(WATER_TRAPPED[0]), this.restDensity.mul(WATER_TRAPPED[1]), sandOverhead);
          // (Slower than sand settles: at that pace water caught under a lump of sand burst up
          // through it and sprayed out as drops.)
          slip.assign(up.mul(WATER_RISES).mul(trapped).mul(weighted));

          // For water the `wet` value means something else: how far inside sand it is, 0 to 1.
          // Water in the gaps of wet sand is part of the sand as far as the eye is concerned, so
          // the water renderer uses this to leave it out.
          particle.get('wet').assign(smoothstep(this.restDensity.mul(WATER_IN_SAND[0]), this.restDensity.mul(WATER_IN_SAND[1]), sandNear));
          // And `firm` (unused by water otherwise) says how much on its own it is: 1 for a drop
          // in the air, 0 inside a body of water. The renderer draws loose water as small drops.
          // (A splash is mostly not lone drops but a thin, fast sheet of water, half as dense as
          // a body of it. That counts as loose too, but only while it is moving fast: the still
          // surface of resting water is just as thin, and must stay smooth.)
          // (Sand around counts as company too: water mixed with sand that is falling through it
          // has little water near it, and was drawn as a snow of white spray inside the water.)
          const company = waterNear.add(sandNear);
          const alone = float(1).sub(smoothstep(this.restDensity.mul(DROP_BELOW[0]), this.restDensity.mul(DROP_BELOW[1]), company));
          const thin = float(1).sub(smoothstep(this.restDensity.mul(SPRAY_BELOW[0]), this.restDensity.mul(SPRAY_BELOW[1]), company));
          const fast = smoothstep(SPRAY_SPEED[0], SPRAY_SPEED[1], velocity.length());
          // (A lone drop lying still, on the glass or a wall, is not spray: drawn as flying drops,
          // the thin edge of water lying on the back wall was a band of white specks. Left in
          // the surface, it is drawn with the rest of the thin water, as beads on the glass.)
          const moving = smoothstep(DROP_MOVING[0], DROP_MOVING[1], velocity.length());
          particle.get('firm').assign(max(alone.mul(moving), thin.mul(fast)).mul(this.sprays));
        }

        particle.get('C').assign(B.mul(4).mul(keep).mul(held));

        // Even damped, this kind of solver never quite stops: its pressure forces leave a faint,
        // random creep. Below sleepSpeed a particle simply is not moved, so resting water is
        // truly still; the velocity itself is kept, so a real push still builds up and wakes it.
        // Sand has the same rule with its own, much lower, speeds. (Not bodies, which are kept
        // in shape from outside.)
        const awake = (solid
          ? float(1)
          : granular
            // (Under water the thresholds are far lower. Water shares its stillness with the sand
            // it touches, so a sand face that ought to be slumping only creeps, at a fraction of
            // a cell per second: with the dry thresholds that creep was frozen, and under-water
            // sand stood in cliffs of 45 degrees and more.)
            ? smoothstep(this.sandSleepSpeed, this.sandWakeSpeed,
              velocity.length().div(mix(1.0, this.sandSleepUnderWater, clamp(waterNear.div(this.restDensity.mul(0.5)), 0, 1))))
            // (A loose drop clinging to a wall or lying on the floor is never put to sleep: it runs down.)
            : max(smoothstep(this.sleepSpeed, this.wakeSpeed, velocity.length()),
              float(1).sub(smoothstep(this.restDensity.mul(DROP_BELOW[0]), this.restDensity.mul(DROP_BELOW[1]), waterNear)))
        ).toConst('awake');

        // Move, stopping dead at the walls: whatever part of the motion would leave the box is removed.
        // Each particle stops at a wall a little short of it, by a distance of its own. Stopped
        // all at the same place, a mass of water slammed into the floor (turned over and back)
        // was pressed flat into one sheet lying exactly on it; particles in one place always
        // get the same velocity, so the sheet never came apart again, and its crushed water
        // kept the whole tank boiling. (Not bodies, which are kept in shape from outside.)
        const standOff = solid ? float(0) : fract(sin(float(instanceIndex).mul(91.3458)).mul(47453.5453)).mul(WALL_STAND_OFF).toConst('standOff');
        const low = gridMin.add(standOff).toConst('low');
        const high = gridMax.sub(standOff).toConst('high');
        const next = clamp(position.add(velocity.mul(this.dt)), low, high).toConst('next');
        velocity.assign(next.sub(position).div(this.dt));
        const moved = clamp(mix(position, next, awake).add(slip.mul(this.dt)), low, high).toConst('moved');

        particle.get('position').assign(moved);
        particle.get('velocity').assign(velocity);
      })().compute(count, [WORKGROUP, 1, 1]).setName(`g2p_${tag}`);

      return { p2g1, p2g2, g2p };
    };

    const water = count > 0 ? particleKernels(particleBuffer, count, 'water') : null;
    const sand = this.sandBuffer ? particleKernels(this.sandBuffer, this.sandCount, 'sand') : null;
    const bodies = this.bodyBuffer ? particleKernels(this.bodyBuffer, bodyCount, 'bodies') : null;

    // Order matters: everything is spread to the grid, the grid is resolved, then everything reads it back.
    this.kernels = [
      clearGrid,
      ...[water?.p2g1, sand?.p2g1, bodies?.p2g1].filter(Boolean),
      ...[water?.p2g2, sand?.p2g2, bodies?.p2g2].filter(Boolean),
      updateGrid,
      ...[water?.g2p, sand?.g2p, bodies?.g2p].filter(Boolean),
    ];

    // ---- particle rendering (placeholder: one small ball per particle) --------------------

    const geometry = new THREE.IcosahedronGeometry(0.62, 1).deleteAttribute('uv');
    const material = new THREE.MeshStandardNodeMaterial({ roughness: 0.25, metalness: 0 });

    material.positionNode = Fn(() => {
      return (attribute('position') as N).add(particleBuffer.element(instanceIndex).get('position'));
    })();

    material.colorNode = Fn(() => {
      const speed = particleBuffer.element(instanceIndex).get('velocity').length();
      return mix(vec3(0.02, 0.22, 0.62), vec3(0.55, 0.85, 1.0), smoothstep(4.0, 60.0, speed));
    })();

    this.mesh = new THREE.Mesh(geometry, material);
    (this.mesh as N).count = Math.max(count, 1);
    this.mesh.visible = count > 0;
    this.mesh.frustumCulled = false;
  }

  /** All compute nodes, for pre-compiling before the first frame. */
  get computeNodes(): N[] {
    return this.kernels;
  }

  /** Advance the simulation by one rendered frame. */
  step(renderer: THREE.WebGPURenderer, frameSeconds: number): void {
    // Fixed time step. A step that varies with the frame time keeps nudging water that
    // should be at rest, because gravity and pressure are balanced for one particular step.
    this.dt.value = STEP_SECONDS;
    this.updateHold();
    this.updateSleep(frameSeconds);

    // Run however many whole steps fit in the time that has passed: 2 on a 60 Hz screen,
    // 1 on a 120 Hz one. The cap stops a slow frame from snowballing into slower ones.
    this.pendingSeconds = Math.min(this.pendingSeconds + frameSeconds, STEP_SECONDS * MAX_STEPS_PER_FRAME);
    const steps = Math.floor(this.pendingSeconds / STEP_SECONDS + 0.05);
    if (steps === 0) return;
    this.stepCount += steps;
    this.tick.value = (this.tick.value + 1) % 4096;
    this.pendingSeconds = Math.max(0, this.pendingSeconds - steps * STEP_SECONDS);

    let batch = this.batches.get(steps);
    if (!batch) {
      batch = [];
      for (let i = 0; i < steps; i++) batch.push(...this.kernels);
      this.batches.set(steps, batch);
    }

    // One submission for every step: WebKit advises few, large command buffers on iOS.
    renderer.compute(batch);
  }

  /** Lets sand creep for a while after the box has been turned to a new angle (see SAND_SLEEP_STIRRED). */
  private updateSleep(seconds: number): void {
    const pull = this.gravity.value.length();
    if (pull < MIN_PULL_FOR_DOWN) return;
    this.sleepDown.copy(this.gravity.value).divideScalar(pull);
    // How long each wall has been overhead (see HANG_OVERHEAD).
    const low = this.overheadLow.value;
    const high = this.overheadHigh.value;
    for (const axis of ['x', 'y', 'z'] as const) {
      const upward = -this.sleepDown[axis];
      low[axis] = upward < -HANG_OVERHEAD ? low[axis] + seconds : 0;
      high[axis] = upward > HANG_OVERHEAD ? high[axis] + seconds : 0;
    }
    if (!this.hasSettled) {
      this.settledDown.copy(this.sleepDown);
      this.hasSettled = true;
    }
    if (THREE.MathUtils.radToDeg(this.sleepDown.angleTo(this.settledDown)) > SAND_STIRRED_BY) {
      // Turned: the sand is stirred, and "how it stood" is how it stands now.
      this.settledDown.copy(this.sleepDown);
      this.stirredFor = SAND_STIRRED_SECONDS;
    } else {
      this.stirredFor = Math.max(0, this.stirredFor - seconds);
    }
    const speeds = this.stirredFor > 0 ? SAND_SLEEP_STIRRED : SAND_SLEEP;
    this.sandSleepSpeed.value = speeds[0];
    this.sandWakeSpeed.value = speeds[1];
  }

  /** How much of its hold pressed sand has right now, 0 to 1 (see updateHold). */
  get dentHold(): number {
    return this.holdShare.value as number;
  }

  /**
   * Decides how much of its hold pressed sand has right now.
   *
   * Sand a finger has pressed holds its shape like damp sand, far more firmly than loose sand
   * could. That is what keeps a dent open, but it would also leave odd things behind: stand
   * the box on end after denting the sand and the dents would stay as caves in a wall of sand.
   * So the hold lasts only while the box stays roughly the way up it was when the finger
   * pressed, and only for a press that went down into the sand. Otherwise the sand lets go,
   * loosens, and slumps the way dry sand does.
   */
  private updateHold(): void {
    const pull = this.gravity.value.length();
    if (pull < MIN_PULL_FOR_DOWN) return;
    this.down.copy(this.gravity.value).divideScalar(pull);

    // While a finger is in, "how it stood when pressed" is how it stands now.
    let pit = -1;
    for (const finger of this.fingers) {
      if (finger.radius.value <= 0) continue;
      this.poke.copy(finger.tip.value).sub(finger.base.value);
      const reach = this.poke.length();
      if (reach < 0.5) continue; // only just touching the glass
      pit = Math.max(pit, this.poke.dot(this.down) / reach);
    }
    if (pit > -1) {
      this.pressedDown.copy(this.down);
      this.pressedAsPit = THREE.MathUtils.smoothstep(pit, HOLD_PIT[0], HOLD_PIT[1]);
      this.hasPressed = true;
    }
    if (!this.hasPressed) return;

    const turned = THREE.MathUtils.radToDeg(this.down.angleTo(this.pressedDown));
    const steady = 1 - THREE.MathUtils.smoothstep(turned, HOLD_TURN[0], HOLD_TURN[1]);
    const hold = steady * this.pressedAsPit;
    this.holdShare.value = hold;
    this.releaseRate.value = (1 - hold) * RELEASE_RATE;
  }

  /**
   * `count` particles filling the box from `bottom` upwards (along +Y) at resting density.
   * Returns the data and the height the block reaches, so the next block can sit on top.
   */
  private block(count: number, bottom: number, floatsPerParticle: number, gravityScale: number): { data: Float32Array; top: number } {
    const { x: gx, y: gy, z: gz } = this.grid;
    const data = new Float32Array(count * floatsPerParticle);

    const innerX = gx - 2 * WALL - 1;
    const innerZ = gz - 2 * WALL - 1;
    const ceiling = gy - WALL - 0.5;
    const height = Math.min(ceiling - bottom, count / (innerX * innerZ * this.restDensity.value));

    for (let i = 0; i < count; i++) {
      const o = i * floatsPerParticle;
      data[o] = WALL + 0.5 + Math.random() * innerX;
      data[o + 1] = bottom + Math.random() * height;
      data[o + 2] = WALL + 0.5 + Math.random() * innerZ;
      data[o + 3] = gravityScale;
      data[o + PACKING_OFFSET] = 1;
    }

    return { data, top: bottom + height };
  }
}
