// Draws the sand as one continuous surface with a fine grain, instead of one ball per particle.
//
// A simulated sand particle stands for a whole clump of real grains: on a phone it is over a
// millimetre across, about five times the size of a real grain. Drawn one ball each, the sand
// looks like gravel. So, as for the water, the particles are first melted into a smooth surface:
//
//   1. distance - every particle drawn as a ball, keeping the nearest distance per pixel, along
//                 with two values that travel with the sand: a random shade and how wet it is
//   2. amount   - every particle added up as a soft blob: how much sand each pixel looks through
//   3. smooth   - an edge-preserving blur, so the balls merge into dunes and slopes
//   4. surface  - which way each bit of that surface faces
//
// and then the surface is drawn into the ordinary scene as solid, matt sand, with a speckle a
// pixel or two across standing in for the individual grains.
//
// Where there is only a little sand (a lone particle, the fringe of a pile, sand stirred into
// water) it is not drawn as a solid patch. Only some of the grain-sized specks are drawn, fewer
// the less sand there is, so thin sand reads as a sprinkle of fine grains.
//
// Because it ends up in the ordinary scene, the water pass treats sand like the walls and the
// characters: sand under water is seen through the water, bent and tinted by it.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { depthBlurMaterial, unpackExtras } from './depthBlur';
import { DentLayer, type DentSource } from './DentLayer';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const {
  Fn, If, Discard, uniform, uv, texture, varying, instanceIndex, select,
  float, vec2, vec3, vec4,
  cameraProjectionMatrix, cameraViewMatrix, cameraNear, cameraFar, cameraPosition, positionGeometry,
  viewZToPerspectiveDepth, screenUV, screenCoordinate,
  abs, clamp, cross, dot, exp, floor, fract, length, max, min, mix, normalize, sin, smoothstep, sqrt,
} = TSL as N;

/** The sand buffers are rendered at this fraction of the canvas resolution. */
const BUFFER_SCALE = 0.5;
/** The "amount" buffer is soft by nature, so it gets half of that again. */
const AMOUNT_SCALE = 0.5;
/** Drawn radius of one particle, in cells. Larger than the spacing so neighbours overlap. */
const PARTICLE_RADIUS = 0.95;
/**
 * Depth difference (cells) up to which neighbouring pixels are blended into one surface. Much
 * larger than for water: a sand slope seen at a shallow angle would otherwise show as a
 * staircase of separate balls.
 */
const DEPTH_SIGMA = 2.5;
/** Radius (cells) and sharpness of the soft blob each particle adds to the "amount" buffer. */
const BLOB_RADIUS = 1.6;
/** Sand moving this fast (cells per second) is in flight: not at all below the first, fully from the second. */
const FLYING_SPEED = [20, 50];
/** How much less sand in flight counts towards "how much sand is here". */
// (0.45, and then 0.3, were part of what turned thrown sand to dust: see SPARSE_FLYING.)
const FLYING_THIN = 0.2;
/** How much wet sand counts as in flight, as a share (see vFlying). */
const WET_FLYING = 0.5;
/**
 * How much less sand suspended in water counts in the "amount" buffer (see the solver's
 * `loose`), while it drifts or settles. Sand flung about in the water as fast as sand in flight
 * (FLYING_SPEED) counts as sand in flight instead: counted down this far, a water and sand
 * tank shaken hard (a third of its sand suspended, all of it moving fast) drew its sand as a
 * thin speckle of grains, as if most of it had vanished. (Only fast sand: sand drifting down
 * after the shaking, what the pile is made of again, keeps the look it had.)
 */
const SUSPENDED_THIN = 0.7;
/**
 * Only suspended sand slower than this (cells per second; fully below the first value, not at
 * all above the second) clouds the water (see hazeAt). Real sand sinking through water leaves
 * hardly any haze; only stirred-up sand lingering in it does. Fed by every falling clump, the
 * haze drew pale, smooth ribbons round the sand, like milk or smoke in the water.
 */
const HAZE_BELOW_SPEED = [3, 8];
const BLOB_FALLOFF = 3.2;
/**
 * How the amount of sand turns into how many grains are drawn: none below the first value,
 * all of them from the second. One lone particle reads about 1 at its centre.
 */
const SPARSE = [0.3, 2.2];
/**
 * The same for sand in flight. A packed bed reads about 38 (a box's depth of sand), a bed
 * turned over and stretched down the whole box about 12 in the middle and 4 to 8 at its thin
 * edges, a stream raining off it a few. Drawn solid from 2.2 like resting sand, all of it was
 * one opaque sheet. But at [3, 24] a falling bed drew only two grains in five in its middle and
 * one in five elsewhere: fine dust, as if most of the sand had vanished on the way down. Real
 * grains are tiny, and a falling mass a few grains deep hides what is behind it. So the body
 * of a falling mass is solid, and only its thin edges and stray streams break into grains.
 */
// (At [5, 22] a mass of sand thrown about still went to dust; at [4, 18] or below, sand shaken
// up in the water turned into one brown sheet. Dropping grains in clumps a particle wide, to
// make the same grains read as more sand, gave stencil-like holes and lumps.)
const SPARSE_FLYING = [4.5, 20];
/** Only gaps this thoroughly ringed by sand are smoothed shut, so a finger hole stays open. */
const HOLE_FILL_ABOVE = 0.85;
/**
 * Rings (radius in cells) on which a spot is compared with the sand around it, to find hollows
 * and rises. The small ring picks out narrow things (a rim, a furrow); the large one is wider
 * than a fingertip, so the whole floor of a finger pit counts as sunken, not only its edge.
 */
const RELIEF_RADII = [1.5, 4.2];
/** A spot this many cells lower than its surroundings counts as fully sunken. */
const RELIEF_DEPTH = 2.2;
/** How much a full hollow is darkened, and how much a full rise is lightened. */
const HOLLOW_SHADE = 0.32;
/** The biggest step in distance (cells) between neighbouring points that still counts as relief (see buildExtras). */
const RELIEF_STEP_MOST = 3;
/** `?dents=0` turns the sharp dent layer off, to compare. */
const DENTS_ON = new URLSearchParams(location.search).get('dents') !== '0';
/** How steep the walls of a dent are lit as (per dent-map pixel of slope). */
// (At 13 and 0.2 a finger dragged through the sand left only a faint, blurry smudge.)
const DENT_STEEPNESS = 20;
/** How much darker the floor of a dent is. */
const DENT_SHADE = 0.32;
/** How dark the sand gets at the very edge of a body of it. */
const EDGE_SHADE = 0.78;
/** How much steeper than measured the sand's slopes are lit as. */
const RELIEF_STEEPEN = 1.6;
const RISE_SHINE = 0.4;
/**
 * Hollows and rises are only shaded where this much sand is seen (see the "amount" buffer: a
 * bed a box deep reads about 38), none below the first value, all from the second. They are
 * for dents in a bed; on sand that is partly gone (a crust peeling off the lid, a sheet thinning
 * as it falls) they came out as soft brown stains. (Finger dents have their own shading, the
 * DentLayer, which this does not touch; from 6 the stains came back.)
 */
const RELIEF_AMOUNT = [12, 24];
/**
 * Sand in flight is drawn as a shower of grains, not as a surface. Above the first share of
 * flying sand (0 to 1) the shading that belongs to a surface (which way it faces, hollows and
 * rises, the darker edge) starts to go, and is gone by the second: on a tumbling cloud of sand
 * those made soft dark blotches, like felt or smoke.
 */
const SHOWER = [0.15, 0.6];
/**
 * A falling grain is seen as a short streak along its fall, this many times longer than wide,
 * and the streaks travel with the sand (at about this many cells a second) instead of the sand
 * passing behind a speckle that stays where it is on the screen.
 */
const SHOWER_STREAK = 3.5;
const SHOWER_SPEED = 40;
/** Share of flying sand above which the streaks are used at all (above 1: never). */
const SHOWER_STREAKS_FROM = 2;
/**
 * Share of the grains drawn in the thinnest places of a falling mass, and the range of the
 * particles' shade over which it thins. (At 1 there is no thinning: with it, and with the grains
 * drawn as streaks, a falling bed was a see-through hatched veil with no dense core.)
 */
const SHOWER_THIN = 1.0;
const SHOWER_BUNCH = [0.36, 0.62];
/** `?shower=0` draws sand in flight the old way, to compare. */
const SHOWER_ON = new URLSearchParams(location.search).get('shower') !== '0';
/** Size of one drawn grain, in CSS pixels. */
const GRAIN_PIXELS = 1.4;
/**
 * Sand moving faster than this (cells per second of the box's time) has its grains carried
 * along by the particles, none below the first value, all from the second. Still sand keeps a
 * crisp speckle fixed to the screen; moving sand drawn that way slid like a cut-out over a
 * still pattern, so a pour or a slide read as one smooth lump of dough.
 */
const CARRIED_FROM = [1.5, 6];
/** How much of its surface shading (slope lighting and the darker rim) moving sand keeps. */
const CARRIED_SURFACE = 0.4;
/** Steps in which the share of carried grains is stored (see the distance pass). */
const CARRIED_STEPS = 8;

export class SandRenderer {
  /** The sand itself. Add this to the scene; call `prepare` every frame before drawing the scene. */
  readonly surface: THREE.Mesh;
  /** Inner corners of the container, in cells. Sand is never drawn outside them. */
  readonly boxMin = uniform(new THREE.Vector3(-1e6, -1e6, -1e6));
  readonly boxMax = uniform(new THREE.Vector3(1e6, 1e6, 1e6));
  /** Direction towards the light, in the container frame. */
  readonly lightDirection = uniform(new THREE.Vector3(-0.35, 0.6, 0.72).normalize());
  /** Which way things fall on the screen (x right, y down; need not be unit length). Set every frame. */
  readonly fall = uniform(new THREE.Vector2(0, 1));
  /** How far the streaks of falling sand have travelled, in drawn grains. */
  private readonly fallen = uniform(0);

  /** The sharp shape of finger dents, which the smoothed surface cannot carry. Absent with `?dents=0`. */
  readonly dents: DentLayer | null;

  private readonly distanceTarget: THREE.RenderTarget;
  private readonly amountTarget: THREE.RenderTarget;
  private readonly blurA: THREE.RenderTarget;
  private readonly blurB: THREE.RenderTarget;
  private readonly surfaceTarget: THREE.RenderTarget;
  private readonly extrasTarget: THREE.RenderTarget;

  private readonly distanceMesh: THREE.Mesh;
  private readonly amountMesh: THREE.Mesh;
  private readonly blurPasses: { material: THREE.NodeMaterial; target: THREE.RenderTarget }[];
  private readonly surfaceMaterial: THREE.NodeMaterial;
  private readonly extrasMaterial: THREE.NodeMaterial;
  private readonly quad = new THREE.QuadMesh(new THREE.NodeMaterial());

  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly tanHalfFov = uniform(1);
  private readonly aspect = uniform(1);
  /** Distance from the camera to the glass. Stored distances are measured from the glass, to keep them small. */
  private readonly glassDistance = uniform(1);
  private readonly grainSize = uniform(2);
  /** How many buffer pixels one cell covers at the glass. */
  private readonly texelsPerCell = uniform(8);
  private bufferHeight = 2;

  /**
   * @param sandBuffer TSL storage buffer of sand particles with `position` (cells) and `wet` (0 to 1).
   */
  constructor(sandBuffer: N, count: number, maxFingers = 0) {
    // Distances need full 32-bit floats: 16-bit ones are too coarse to take normals from.
    const data = { type: THREE.FloatType, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter };
    // Everything the final picture reads is 16-bit, because that can be read with smooth interpolation.
    const smooth = { type: THREE.HalfFloatType, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter, depthBuffer: false };

    this.distanceTarget = new THREE.RenderTarget(1, 1, { ...data, depthBuffer: true });
    // (The smoothed image: distance, and the shade and wetness packed into one number. See packExtras.)
    this.blurA = new THREE.RenderTarget(1, 1, { ...data, format: THREE.RGFormat, depthBuffer: false });
    this.blurB = new THREE.RenderTarget(1, 1, { ...data, format: THREE.RGFormat, depthBuffer: false });
    this.amountTarget = new THREE.RenderTarget(1, 1, smooth);
    this.surfaceTarget = new THREE.RenderTarget(1, 1, smooth);
    this.extrasTarget = new THREE.RenderTarget(1, 1, smooth);

    // ---- per-particle sprites --------------------------------------------------------------

    const particle = sandBuffer.element(instanceIndex);
    const viewCentre: N = cameraViewMatrix.mul(vec4(particle.get('position'), 1)).xyz;
    const corner: N = positionGeometry.xy;
    const vCorner: N = varying(corner);
    const vViewZ: N = varying(viewCentre.z);
    // A steady random number per particle: sand is never one even colour, and because this
    // shade is carried by the particles, the faint mottling it gives moves with the sand.
    const vShade: N = varying(fract(sin(float(instanceIndex).mul(12.9898)).mul(43758.5453)));
    const vWet: N = varying(particle.get('wet'));
    // (Wet sand counts as in flight only by half. Wet grains hold together in lumps, and a box
    // of water and sand turned over drops both at once: the sand's speed alone drew the bed,
    // still a dense lump in the water, as a thin haze of grains.)
    const vFlying: N = varying(smoothstep(FLYING_SPEED[0], FLYING_SPEED[1], length(particle.get('velocity'))).mul(mix(1.0, WET_FLYING, smoothstep(0.5, 0.9, particle.get('wet')))));
    // (Suspended sand moving as fast as sand in flight: see SUSPENDED_THIN.)
    const vLoose: N = varying(particle.get('loose').mul(float(1).sub(smoothstep(FLYING_SPEED[0], FLYING_SPEED[1], length(particle.get('velocity'))))));
    const vLingering: N = varying(particle.get('loose').mul(float(1).sub(smoothstep(HAZE_BELOW_SPEED[0], HAZE_BELOW_SPEED[1], length(particle.get('velocity'))))));
    const vCarried: N = varying(smoothstep(CARRIED_FROM[0], CARRIED_FROM[1], length(particle.get('velocity'))));

    const geometry = new THREE.PlaneGeometry(2, 2);
    /** A camera-facing square of the given radius around each particle. */
    const sprite = (radius: number): N => cameraProjectionMatrix.mul(vec4(viewCentre.add(vec3(corner.mul(radius), 0)), 1));

    // 1. distance: a ball per particle
    const distanceMaterial = new THREE.NodeMaterial();
    distanceMaterial.vertexNode = sprite(PARTICLE_RADIUS);
    const ballViewZ: N = Fn(() => {
      const r2 = dot(vCorner, vCorner);
      Discard(r2.greaterThan(1));
      // Flatten the balls against the glass, as real sand would be. (The camera never rotates,
      // so view space is the container frame shifted by the camera position.) Balls resting
      // against a side wall poke through it; that is cut away later, on the finished surface.
      return min(vViewZ.add(sqrt(float(1).sub(r2)).mul(PARTICLE_RADIUS)), this.boxMax.z.sub(cameraPosition.z));
    })();
    // Red: distance in front of the camera, in cells (zero means "no sand here").
    // Green and blue: the particle's shade and wetness.
    // Alpha: a grain pattern of the particle's own, fixed to it, so that it travels with the
    // sand (a random number per grain-sized patch of the ball, plus whole steps saying how much
    // the particle is moving: see CARRIED_FROM). Only this unsmoothed pass has it.
    const grainsAcross = this.texelsPerCell.div(this.grainSize.mul(BUFFER_SCALE)).mul(PARTICLE_RADIUS);
    const ownPatch = floor(vCorner.mul(grainsAcross)).add(vShade.mul(517));
    const ownGrain = fract(sin(dot(ownPatch, vec2(12.9898, 78.233))).mul(43758.5453)).mul(0.999);
    const carriedSteps = floor(vCarried.mul(CARRIED_STEPS - 1).add(0.5));
    distanceMaterial.fragmentNode = vec4(ballViewZ.negate(), vShade, vWet, carriedSteps.add(ownGrain));
    distanceMaterial.depthNode = viewZToPerspectiveDepth(ballViewZ, cameraNear, cameraFar);

    this.distanceMesh = new THREE.Mesh(geometry, distanceMaterial);
    (this.distanceMesh as N).count = count;
    this.distanceMesh.frustumCulled = false;

    // 2. amount: a soft blob per particle, all added together
    const amountMaterial = new THREE.NodeMaterial();
    amountMaterial.vertexNode = sprite(BLOB_RADIUS);
    amountMaterial.fragmentNode = Fn(() => {
      const r2 = dot(vCorner, vCorner);
      Discard(r2.greaterThan(1));
      // Sand in flight counts for less, so a thrown mass thins out into scattered grains
      // (the sparse rule below) instead of sailing through the air as one smooth slab.
      // (Green: how much of it is in flight, for the drawing to tell a shower from a surface.)
      const blob = exp(r2.mul(-BLOB_FALLOFF));
      // (Blue: how much of it is suspended in water. Such sand counts for less too, so it is
      // drawn as a scatter of grains, and the water takes it up as a haze: see hazeAt.)
      return vec4(blob.mul(float(1).sub(vFlying.mul(FLYING_THIN))).mul(float(1).sub(vLoose.mul(SUSPENDED_THIN))), blob.mul(vFlying), blob.mul(vLingering), 1);
    })();
    amountMaterial.blending = THREE.AdditiveBlending;
    amountMaterial.transparent = true;
    amountMaterial.depthTest = false;
    amountMaterial.depthWrite = false;

    this.amountMesh = new THREE.Mesh(geometry, amountMaterial);
    (this.amountMesh as N).count = count;
    this.amountMesh.frustumCulled = false;

    // 3. smooth: two rounds of horizontal + vertical blur, a wide one and then a fine one
    const blur = (source: THREE.RenderTarget, dx: number, dy: number, stride: number) =>
      depthBlurMaterial(source.texture, this.texel, dx, dy, stride, {
        depthSigma: DEPTH_SIGMA,
        carryExtras: source === this.distanceTarget ? 'spread' : 'packed',
        fillAbove: HOLE_FILL_ABOVE,
      });
    this.blurPasses = [
      { material: blur(this.distanceTarget, 1, 0, 2), target: this.blurA },
      { material: blur(this.blurA, 0, 1, 2), target: this.blurB },
      { material: blur(this.blurB, 1, 0, 1), target: this.blurA },
      { material: blur(this.blurA, 0, 1, 1), target: this.blurB },
    ];

    // 4. surface (and the extra values, copied into a buffer that can be read smoothly)
    this.surfaceMaterial = this.buildSurface(this.blurB.texture);
    this.extrasMaterial = this.buildExtras(this.blurB.texture);

    this.dents = maxFingers > 0 && DENTS_ON ? new DentLayer(this.surfaceTarget.texture, this.extrasTarget.texture, maxFingers) : null;
    this.surface = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.buildSand());
    this.surface.frustumCulled = false;
  }

  setSize(width: number, height: number, fovDegrees: number): void {
    const w = Math.max(2, Math.round(width * BUFFER_SCALE));
    const h = Math.max(2, Math.round(height * BUFFER_SCALE));
    for (const target of [this.distanceTarget, this.blurA, this.blurB, this.surfaceTarget, this.extrasTarget]) target.setSize(w, h);
    this.amountTarget.setSize(Math.max(2, Math.round(w * AMOUNT_SCALE)), Math.max(2, Math.round(h * AMOUNT_SCALE)));

    this.dents?.setSize(width, height);
    this.texel.value.set(1 / w, 1 / h);
    this.bufferHeight = h;
    this.aspect.value = width / height;
    this.tanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(fovDegrees / 2));
  }

  /**
   * 1 where the solid thing seen at this screen position, `distance` cells in front of the
   * camera, is the sand (and not a wall or a figure in front of it); 0 elsewhere. For the water,
   * which shows sand lying under it differently from anything else.
   */
  /**
   * Shader expression: how far in front of the sand's surface (cells; negative for behind it)
   * something `distance` cells from the camera is at `coord`. A large number where there is no sand.
   */
  aheadAt(coord: N, distance: N): N {
    const surface: N = texture(this.surfaceTarget.texture, coord);
    const sandDistance: N = surface.b.div(max(surface.a, 0.0001)).sub(1).add(this.glassDistance);
    return (TSL as N).select(surface.a.greaterThan(0.8), sandDistance.sub(distance), 1000.0);
  }

  /**
   * Shader expression: how much loose sand is seen at `coord`: the soft sum of every grain
   * along the line of sight, from the "amount" buffer (the moving part counts in full). For the
   * water, which goes cloudy where sand is stirred up in it.
   */
  hazeAt(coord: N): N {
    const amounts: N = texture(this.amountTarget.texture, coord);
    // (Only sand lingering in the water: counting all of it, the edge of a resting bed had a
    // grey-white halo, and counting sand in flight, every falling clump trailed pale ribbons.)
    return amounts.b;
  }

  maskAt(coord: N, distance: N): N {
    const surface: N = texture(this.surfaceTarget.texture, coord);
    const sandDistance: N = surface.b.div(max(surface.a, 0.0001)).sub(1).add(this.glassDistance);
    return smoothstep(0.8, 0.97, surface.a).mul(float(1).sub(smoothstep(0.2, 0.5, abs(sandDistance.sub(distance)))));
  }

  /** Work out this frame's sand surface. Must run before the scene (which contains `surface`) is drawn. */
  prepare(renderer: THREE.WebGPURenderer, camera: THREE.Camera, presses: readonly DentSource[] = [], release = 0, seconds = 0): void {
    // (Wrapped so the number stays small enough to keep its fraction.)
    const cellPixels = (renderer.domElement.height / (2 * (camera.position.z - this.boxMax.value.z) * this.tanHalfFov.value));
    this.fallen.value = (this.fallen.value + seconds * SHOWER_SPEED * cellPixels / Math.max(1, GRAIN_PIXELS * renderer.getPixelRatio())) % 4096;
    this.glassDistance.value = camera.position.z - this.boxMax.value.z;
    this.grainSize.value = Math.max(1, GRAIN_PIXELS * renderer.getPixelRatio());
    this.texelsPerCell.value = this.bufferHeight / (2 * this.glassDistance.value * this.tanHalfFov.value);

    renderer.setRenderTarget(this.distanceTarget);
    renderer.render(this.distanceMesh, camera);

    renderer.setRenderTarget(this.amountTarget);
    renderer.render(this.amountMesh, camera);

    for (const pass of this.blurPasses) {
      renderer.setRenderTarget(pass.target);
      this.quad.material = pass.material;
      this.quad.render(renderer);
    }

    renderer.setRenderTarget(this.surfaceTarget);
    this.quad.material = this.surfaceMaterial;
    this.quad.render(renderer);

    renderer.setRenderTarget(this.extrasTarget);
    this.quad.material = this.extrasMaterial;
    this.quad.render(renderer);

    this.dents?.update(renderer, presses, release);

    renderer.setRenderTarget(null);
  }

  /** View-space position of the sand surface seen at `coord`, given its distance from the camera. */
  private viewPosition(coord: N, distance: N): N {
    const ndc = vec2(coord.x.mul(2).sub(1), float(1).sub(coord.y.mul(2)));
    return vec3(ndc.mul(vec2(this.aspect, 1)).mul(this.tanHalfFov).mul(distance), distance.negate());
  }

  /**
   * Works out which way the surface faces at every buffer pixel.
   * Output: red/green = normal x/y, blue = distance behind the glass plus one, alpha = 1 where
   * there is sand. Empty pixels are all zero, so when this is read with interpolation the
   * alpha doubles as a soft-edged coverage mask.
   */
  private buildSurface(smoothed: THREE.Texture): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();

    material.fragmentNode = Fn(() => {
      const coord: N = uv();
      const distance = texture(smoothed, coord).r.toVar();
      const result = vec4(0).toVar();

      If(distance.greaterThan(0), () => {
        const P = this.viewPosition(coord, distance).toVar();

        // Neighbouring surface points. On each axis use whichever side is closer in depth, so
        // normals do not smear across the sand's outline.
        const offX = vec2(this.texel.x, 0);
        const offY = vec2(0, this.texel.y);
        const dR = texture(smoothed, coord.add(offX)).r.toVar();
        const dL = texture(smoothed, coord.sub(offX)).r.toVar();
        const dU = texture(smoothed, coord.sub(offY)).r.toVar(); // uv.y grows downwards
        const dD = texture(smoothed, coord.add(offY)).r.toVar();

        const ddx = select(
          abs(dR.sub(distance)).lessThan(abs(dL.sub(distance))),
          this.viewPosition(coord.add(offX), dR).sub(P),
          P.sub(this.viewPosition(coord.sub(offX), dL)),
        );
        const ddy = select(
          abs(dU.sub(distance)).lessThan(abs(dD.sub(distance))),
          this.viewPosition(coord.sub(offY), dU).sub(P),
          P.sub(this.viewPosition(coord.add(offY), dD)),
        );

        const normal = normalize(cross(ddx, ddy));
        result.assign(vec4(normal.xy, distance.sub(this.glassDistance).add(1), 1));
      });

      return result;
    })();

    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }

  /**
   * Red = shade, green = wetness, blue = relief, alpha = 1 where there is sand (all zero elsewhere).
   *
   * Relief says whether a spot is sunken or raised compared with the sand around it: positive
   * in a hollow (the bottom of a dent), negative on a rise (the rim round it), zero on any flat
   * or evenly sloping surface. It is what lets a dent be seen from straight above, where the
   * surface direction alone hardly changes the lighting.
   */
  private buildExtras(smoothed: THREE.Texture): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();
    material.fragmentNode = Fn(() => {
      const coord: N = uv();
      const value = texture(smoothed, coord).toVar();
      const result = vec4(0).toVar();

      If(value.r.greaterThan(0), () => {
        const here = value.r;
        // Compare with pairs of points on opposite sides. If both are nearer the viewer, this
        // spot is in a hollow; if both are further, it is on a rise; on a slope they cancel out.
        const relief = float(0).toVar();
        for (const radius of RELIEF_RADII) {
          for (let i = 0; i < 4; i++) {
            const angle = (i / 4) * Math.PI;
            const offset = this.texel.mul(this.texelsPerCell).mul(vec2(Math.cos(angle) * radius, Math.sin(angle) * radius));
            const a = texture(smoothed, coord.add(offset)).r.toVar();
            const b = texture(smoothed, coord.sub(offset)).r.toVar();
            // Where there is no sand on one side, that side says nothing either way. Nor does a
            // sudden jump in distance: that is not a dent but sand seen far behind something (a
            // stone or a figure against the glass), and counted as a hollow it put dark smudges
            // round buried things.
            const nearA = select(a.greaterThan(0).and(abs(a.sub(here)).lessThan(RELIEF_STEP_MOST)), a, here);
            const nearB = select(b.greaterThan(0).and(abs(b.sub(here)).lessThan(RELIEF_STEP_MOST)), b, here);
            relief.addAssign(here.mul(2).sub(nearA).sub(nearB));
          }
        }
        const pairs = RELIEF_RADII.length * 4;
        result.assign(vec4(unpackExtras(value.g), clamp(relief.div(2 * RELIEF_DEPTH * pairs), -1, 1), 1));
      });

      return result;
    })();
    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }

  /** The sand as it appears in the scene: a full-screen layer that only exists where there is sand. */
  private buildSand(): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();

    // Fill the screen; the fragment shader discards everything that is not sand.
    material.vertexNode = vec4(positionGeometry.xy, 0, 1);

    const surface: N = texture(this.surfaceTarget.texture, screenUV);
    // Interpolating against empty (all-zero) pixels scales everything down by the coverage, so
    // divide it back out.
    const coverage: N = max(surface.a, 0.0001);
    const viewZ: N = surface.b.div(coverage).sub(1).add(this.glassDistance).negate();

    // Writing the true depth lets characters and walls in front of the sand hide it, and lets
    // the water pass know how far away the sand is.
    material.depthNode = viewZToPerspectiveDepth(viewZ, cameraNear, cameraFar);

    material.fragmentNode = Fn(() => {
      const result = vec4(0, 0, 0, 1).toVar();
      // No sand here: leave before any of the work below. (Most of the screen is not sand, and
      // every one of those pixels used to do all of it before being thrown away.)
      If(surface.a.lessThan(0.5), () => {
        Discard();
      }).Else(() => {
        // Steady random numbers per grain-sized patch of screen. The camera is fixed to the
        // container, so this speckle stays put on sand that is not moving.
        // How much of the sand here is in flight (0 to 1).
        const amounts = texture(this.amountTarget.texture, screenUV);
        const flying = SHOWER_ON
          ? smoothstep(SHOWER[0], SHOWER[1], amounts.g.div(max(amounts.r.add(amounts.g.mul(FLYING_THIN)), 0.0001))).toVar()
          : float(0).toVar();
        // For sand in flight the patches are streaks along the fall, travelling with it.
        const down = normalize(this.fall.add(vec2(0, 0.0001)));
        const inGrains = screenCoordinate.xy.div(this.grainSize);
        const streak = vec2(dot(inGrains, vec2(down.y, down.x.negate())), dot(inGrains, down).sub(this.fallen).div(SHOWER_STREAK));
        const patch = floor(select(flying.greaterThan(SHOWER_STREAKS_FROM), streak, inGrains));
        const screenGrain = fract(sin(dot(patch, vec2(12.9898, 78.233))).mul(43758.5453));
        // On moving sand the grains are the ones carried by the particles (see the distance pass),
        // so the speckle flows with a pour or a slide, and sand shearing past sand can be seen.
        const own = texture(this.distanceTarget.texture, screenUV).a;
        const carried = floor(own).greaterThanEqual(CARRIED_STEPS / 2);
        const grain = select(carried, fract(own), screenGrain).toVar();
        const grainB = select(carried, fract(grain.mul(91.17)), fract(sin(dot(patch, vec2(39.3468, 11.1351))).mul(24634.6345))).toVar();
        const pick = select(carried, fract(grain.mul(53.71)), fract(sin(dot(patch, vec2(27.6193, 57.5831))).mul(35871.2731)));

        // How solid the sand is here: 1 in a body of sand, less where there is only a little.
        // That share of the grains is drawn and the rest are left out.
        const amount = amounts.r;
        const extras = texture(this.extrasTarget.texture, screenUV);
        const shade = extras.r.div(max(extras.a, 0.0001));
        // A mass of sand in flight is not even: it thins in some places and bunches in others.
        // The particles' own random shade, which travels with them, picks the thin places, so the
        // falling mass is ragged and seen through in patches instead of one flat sheet.
        const bunched = mix(1.0, mix(SHOWER_THIN, 1.0, smoothstep(SHOWER_BUNCH[0], SHOWER_BUNCH[1], shade)), flying);
        const solidity = smoothstep(mix(SPARSE[0], SPARSE_FLYING[0], flying), mix(SPARSE[1], SPARSE_FLYING[1], flying), amount).mul(bunched).toVar();
        Discard(pick.greaterThanEqual(solidity));

        // Cut the sand off at the side walls. Doing it here, on the smoothed surface, gives a
        // clean line where sand meets a wall; cutting each ball separately left a staircase.
        const at = this.viewPosition(screenUV, viewZ.negate()).xy.add(cameraPosition.xy);
        Discard(at.x.lessThan(this.boxMin.x).or(at.x.greaterThan(this.boxMax.x))
          .or(at.y.lessThan(this.boxMin.y)).or(at.y.greaterThan(this.boxMax.y)));

        const wet = extras.g.div(max(extras.a, 0.0001));
        const relief = extras.b.div(max(extras.a, 0.0001));

        // The smooth surface direction, trusted less where the sand is sparse (a lone clump
        // should not be lit like a ball). Then each grain faces a slightly different way, which
        // is what makes sand look matt.
        const slope = surface.rg.div(coverage);
        // (The slopes are drawn steeper than they are. The surface is smoothed, which flattens
        // every edge: at face value the wall of a dent was lit almost like level sand, and a
        // dent read as a stain. Steepened, its far wall catches the light and its near wall is
        // in shade.)
        // On top of that goes the sharp shape of any finger dent here (see DentLayer): a surface
        // rising to the right leans its normal to the left.
        // (Dry sand takes a shallow bowl; damp sand holds a steep-sided pit.)
        const damp = smoothstep(0.2, 0.7, wet);
        const dentSlope = this.dents ? this.dents.slope(screenUV, damp).mul(DENT_STEEPNESS) : vec2(0);
        const steep = slope.mul(RELIEF_STEEPEN).sub(dentSlope);
        const smoothNormal = normalize(vec3(steep, sqrt(max(float(1).sub(dot(slope, slope)), 0.0001))));
        // The floor of a dent sits in its own shade; and the sand is a little darker towards the
        // edge of a body of it, where it thins out, which is what gives it some thickness to the
        // eye (a patch of sand lying on the wall looked like a paper cut-out).
        const dentShade = this.dents ? float(1).sub(this.dents.pit(screenUV, damp).mul(DENT_SHADE)) : float(1);
        const edgeShade = mix(EDGE_SHADE, 1.0, smoothstep(0.5, 0.92, surface.a));
        // Even in solid sand the surface direction is only partly trusted: it comes from a few
        // coarse particles, and taken at face value loose or falling sand looks lumpy.
        // (Moving sand trusts it less again: on a tumbling mass the smoothed surface, and the darker
        // rim where it thins, came and went as soft dark blotches and streaks, read as stains.)
        const surfaceLike = float(1).sub(flying).mul(select(carried, CARRIED_SURFACE, 1.0));
        const facing = mix(vec3(0, 0, 1), smoothNormal, solidity.mul(0.85).mul(surfaceLike));
        const normal = normalize(facing.add(vec3(grain.sub(0.5), grainB.sub(0.5), 0).mul(0.35)));
        // Soft light: sand is matt and lit from all round, so even faces turned away stay fairly bright.
        const light = max(dot(normal, this.lightDirection), 0).mul(0.62).add(0.52);

        // Mostly tan, with the odd dark grain and the odd pale one.
        const tan = mix(vec3(0.60, 0.46, 0.28), vec3(0.78, 0.64, 0.43), grain);
        const withDark = mix(tan, vec3(0.30, 0.22, 0.14), grainB.greaterThan(0.94).select(0.75, 0.0));
        const dry = mix(withDark, vec3(0.95, 0.90, 0.78), grainB.lessThan(0.03).select(0.7, 0.0));

        // Wet sand is much darker and browner: the one thing that tells it from dry at a glance.
        // (Deeper than it was, 0.38 0.34 0.27: testers took sand under water, and sand just out of it,
        // for dry.)
        const colour = mix(dry, dry.mul(vec3(0.24, 0.2, 0.14)), smoothstep(0.1, 0.9, wet));
        // Faint patches of lighter and darker sand, carried along by the particles.
        // (Half as strong on wet sand: on its deep brown the patches read as dark marbling, like a stain.)
        const mottleRange = mix(0.22, 0.11, smoothstep(0.3, 0.9, wet));
        const mottle = shade.sub(0.5).mul(mottleRange).add(1);

        // Hollows sit in their own shadow; rises catch a little more light.
        // (Never darker than half: at the rim of a body of sand the hollow reading runs away, and unchecked it painted black bands there.)
        const depthShade = max(float(1).sub(max(relief, 0).mul(HOLLOW_SHADE)), 0.5).add(min(max(relief.negate(), 0).mul(RISE_SHINE), 0.3));

        // (Nor on moving sand, where the measured hollows come and go from frame to frame and read
        // as dark stains passing through the sand.)
        const reliefShown = smoothstep(RELIEF_AMOUNT[0], RELIEF_AMOUNT[1], amount).mul(select(carried, 0.0, 1.0));
        const shaped = mix(float(1), mix(float(1), depthShade, reliefShown).mul(edgeShade), surfaceLike);
        result.assign(vec4(colour.mul(light).mul(mottle).mul(shaped).mul(dentShade), 1));
      });
      return result;
    })();

    return material;
  }
}
