// Finger dents in sand, drawn sharp.
//
// The sand is a few thousand coarse particles, smoothed into a surface so the particles do not
// show. That smoothing also rubs out anything with an edge: a dent pressed by a finger came out
// as a soft dark smudge. So the fine shape of a dent lives here instead, in its own map laid
// over the screen (the same idea as the tap rings on water): where a fingertip has pressed into
// sand, the map records a pit with a raised rim round it, and the sand's lighting reads the map
// to give the pit a crisp lip, a shaded wall and a lit wall.
//
// The particles still move as they always did; this only adds the detail the smoothing loses.
// A mark is wiped wherever the sand under it flows or drains away, and everywhere once the box
// is turned so that pressed sand lets go (the solver's own rule for how long a dent holds).

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const { Fn, uniform, uv, texture, float, vec2, vec4, length, max, min, mix, clamp, dot, smoothstep, abs } = TSL as N;

/** Dent map resolution along the short edge of the screen. */
const SHORT_SIDE_PIXELS = 384;
/**
 * The pit as recorded: a plain cone, deepest in the middle (inside the first value, in
 * fingertip radii) and level with the sand at the second. How steep its sides are drawn is
 * decided later, by how damp the sand is (see `height`).
 */
const PIT_CONE = [0.1, 1.05];
/**
 * How the cone is drawn. Dry sand cannot stand in a wall: its dent is the cone itself, a
 * shallow bowl. Damp sand can: there the bowl is cut to a flat floor with a steep side, between
 * these two depths of the cone.
 */
const DAMP_WALL = [0.3, 0.62];
/**
 * In dry sand the mark is the cone itself, a V with sloping sides and no flat floor, drawn to
 * this share of the depth; and the sand pushed up beside it spreads out instead of standing as
 * a lip, so its rim is only this share of the damp one. (Drawn with a flattened floor and a
 * full rim, a furrow in dry sand was a crisp-lipped channel, as if cut in damp sand.)
 */
const DRY_DEPTH = 0.8;
const DRY_RIM = 0.25;
/** How much hollow the smoothed sand surface has to show (its "relief" reading) for a mark to be kept at full depth. */
const HOLLOW_FULL = 0.45;
/** The rim of pushed-up sand round the pit: it fades out between these, in fingertip radii. */
const RIM_FADE = [1.0, 1.5];
/** Height of the rim as a share of the pit's depth. */
const RIM_HEIGHT = 0.3;
/**
 * A fingertip this far (cells) past the sand's surface makes a full-depth mark; one only
 * touching it makes none. (Far enough that a quick tap, which goes in only a little way, leaves
 * a shallow dimple and not the same pit as a long press.)
 */
const FULL_PRESS = 4;
/** Sand whose surface moves this far (cells) in one frame is flowing: no wiping below the first, wiped at once from the second. */
const FLOWING = [0.06, 0.25];

export interface DentSource {
  /** Where the finger is on screen: x from 0 (left) to 1 (right), y from 0 (top) to 1 (bottom). */
  position: THREE.Vector2;
  /** Where it was a frame ago (the same place, for a finger that has only just touched). */
  previous: THREE.Vector2;
  /** The fingertip's radius as a fraction of the screen's height; 0 for no finger. */
  radius: number;
  /** How far behind the glass the fingertip reaches, in cells. */
  reach: number;
}

export class DentLayer {
  /** The current dent map: red = pit (0 to 1), green = rim (0 to 1), blue = where the sand's surface was. */
  readonly target: THREE.RenderTarget;

  private readonly scratch: THREE.RenderTarget;
  private readonly firstPass: THREE.NodeMaterial;
  private readonly copyPass: THREE.NodeMaterial;
  private readonly quad = new THREE.QuadMesh(new THREE.NodeMaterial());

  /** Size of one dent-map pixel, as a fraction of the screen. */
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly aspect = uniform(1);
  /** Share of every mark wiped this frame because pressed sand is letting go. */
  private readonly release = uniform(0);
  private readonly sources: { position: N; previous: N; radius: N; reach: N }[];
  /**
   * False until a finger first presses: the map is then still empty and nothing in it can
   * change, so it is not worked on at all. (After that it is, every frame, for good: a mark
   * lasts as long as the sand under it keeps its hollow, which only the map itself can tell.)
   */
  private pressedYet = false;

  /**
   * @param sandSurface The sand renderer's smoothed surface: blue / alpha = distance behind the
   *   glass plus one (cells), alpha = 1 where there is sand.
   * @param sandExtras The sand renderer's extras: blue / alpha = how hollow the surface is here.
   * @param maxSources How many fingers can press at once.
   */
  constructor(sandSurface: THREE.Texture, sandExtras: THREE.Texture, maxSources: number) {
    const options = { type: THREE.HalfFloatType, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, depthBuffer: false };
    this.target = new THREE.RenderTarget(1, 1, options);
    this.scratch = new THREE.RenderTarget(1, 1, options);

    this.sources = Array.from({ length: maxSources }, () => ({
      position: uniform(new THREE.Vector2()),
      previous: uniform(new THREE.Vector2()),
      radius: uniform(0),
      reach: uniform(0),
    }));

    this.firstPass = this.stepMaterial(this.target.texture, sandSurface, sandExtras);
    this.copyPass = new THREE.NodeMaterial();
    this.copyPass.fragmentNode = texture(this.scratch.texture, uv());
    this.copyPass.depthTest = false;
    this.copyPass.depthWrite = false;
  }

  setSize(width: number, height: number): void {
    const scale = SHORT_SIDE_PIXELS / Math.min(width, height);
    const w = Math.max(2, Math.round(width * scale));
    const h = Math.max(2, Math.round(height * scale));
    // (A map of a new size starts empty again.)
    if (this.target.width !== w || this.target.height !== h) this.pressedYet = false;
    this.target.setSize(w, h);
    this.scratch.setSize(w, h);
    this.texel.value.set(1 / w, 1 / h);
    this.aspect.value = width / height;
  }

  /**
   * Bring the map up to date: wipe what has flowed, add this frame's presses.
   * @param release Share (0 to 1) of every mark to wipe this frame.
   */
  update(renderer: THREE.WebGPURenderer, sources: readonly DentSource[], release: number): void {
    if (!this.pressedYet && !sources.some((source) => source !== undefined && source.radius > 0)) return;
    this.pressedYet = true;
    this.release.value = release;
    this.sources.forEach((source, index) => {
      const input = sources[index];
      source.radius.value = input ? input.radius : 0;
      if (input) {
        source.position.value.copy(input.position);
        source.previous.value.copy(input.previous);
        source.reach.value = input.reach;
      }
    });

    renderer.setRenderTarget(this.scratch);
    this.quad.material = this.firstPass;
    this.quad.render(renderer);

    renderer.setRenderTarget(this.target);
    this.quad.material = this.copyPass;
    this.quad.render(renderer);
  }

  /**
   * Shader expression for how deep in a pit `coord` is, 0 to 1.
   * @param damp 0 for dry sand (a shallow bowl), 1 for damp sand (a flat floor and a steep side).
   */
  pit(coord: N, damp: N): N {
    const cone = texture(this.target.texture, coord).r;
    return mix(cone.mul(DRY_DEPTH), smoothstep(DAMP_WALL[0], DAMP_WALL[1], cone), damp);
  }

  /** Shader expression for the dent's height at `coord`: 0 on level sand, -1 on a pit's floor, up to RIM_HEIGHT on its rim. */
  height(coord: N, damp: N): N {
    const pit = this.pit(coord, damp);
    return texture(this.target.texture, coord).g.mul(float(1).sub(pit)).mul(mix(DRY_RIM, 1.0, damp)).mul(RIM_HEIGHT).sub(pit);
  }

  /** Shader expression for the dent's slope at `coord`, as (rising towards screen-right, rising towards screen-up), per map pixel. */
  slope(coord: N, damp: N): N {
    const dx = vec2(this.texel.x, 0);
    const dy = vec2(0, this.texel.y);
    return vec2(
      this.height(coord.add(dx), damp).sub(this.height(coord.sub(dx), damp)),
      // Texture y runs downwards, so "up" is towards smaller y.
      this.height(coord.sub(dy), damp).sub(this.height(coord.add(dy), damp)),
    ).mul(0.5);
  }

  private stepMaterial(source: THREE.Texture, sandSurface: THREE.Texture, sandExtras: THREE.Texture): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();

    material.fragmentNode = Fn(() => {
      const coord: N = uv();
      const before = texture(source, coord);
      const sand = texture(sandSurface, coord);
      const present = smoothstep(0.45, 0.6, sand.a);
      const depth = sand.b.div(max(sand.a, 0.0001)).sub(1);

      // Wipe: no sand here any more, or its surface has just moved, or pressed sand is letting
      // go. But only as far as the sand itself has filled in: while its smoothed surface still
      // shows a hollow here, the mark keeps that much of its depth. (Wiped outright, a dent that
      // had only half slumped lost its lit and shaded sides and was left as a flat dark stain.)
      const extras = texture(sandExtras, coord);
      const hollow = clamp(extras.b.div(max(extras.a, 0.0001)).div(HOLLOW_FULL), 0, 1);
      const flowing = smoothstep(FLOWING[0], FLOWING[1], abs(depth.sub(before.b)));
      // (That only goes for sand letting go slowly. Where sand has actually flowed back in,
      // under water or in an avalanche, the mark goes completely: kept in part, its ragged
      // remains showed as dark scribbles and stains.)
      const still = present.mul(float(1).sub(flowing));
      const pit = max(before.r.mul(float(1).sub(this.release)), min(before.r, hollow)).mul(still).toVar();
      const rim = max(before.g.mul(float(1).sub(this.release)), min(before.g, hollow)).mul(still).toVar();

      // Press: every fingertip that has pushed past the sand's surface here.
      for (const finger of this.sources) {
        // (Distance from the line the fingertip has travelled since last frame, not only from
        // where it is now: a fast swipe otherwise left a row of separate marks.)
        const shape = vec2(this.aspect, 1);
        const from = finger.previous.mul(shape);
        const travel = finger.position.mul(shape).sub(from);
        const along = clamp(dot(coord.mul(shape).sub(from), travel).div(max(dot(travel, travel), 1e-8)), 0, 1);
        const away = length(coord.mul(shape).sub(from.add(travel.mul(along)))).div(max(finger.radius, 0.0001));
        const pressed = smoothstep(0.0, FULL_PRESS, finger.reach.sub(depth)).mul(finger.radius.greaterThan(0).select(1.0, 0.0)).mul(present);
        pit.assign(max(pit, float(1).sub(smoothstep(PIT_CONE[0], PIT_CONE[1], away)).mul(pressed)));
        rim.assign(max(rim, float(1).sub(smoothstep(RIM_FADE[0], RIM_FADE[1], away)).mul(pressed)));
      }

      return vec4(pit, rim, depth, 1);
    })();

    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }
}
