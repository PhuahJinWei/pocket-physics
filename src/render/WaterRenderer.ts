// Screen-space fluid rendering: turns the loose particles into one continuous water surface.
//
//   1. scene      - the container (and later the characters) into an HDR colour buffer
//   2. depth      - every particle drawn as a small sphere, keeping the nearest distance per pixel
//   3. thickness  - the same spheres added together, giving how much water each pixel looks through
//   4. smooth     - an edge-preserving blur of the depth, so the spheres melt into one surface
//   5. composite  - surface normals from the smoothed depth, then refraction of the scene,
//                   depth tint, sky reflection and sun glints
//
// The camera looks straight down -Z with +Y up, so view space and the container frame share
// the same axes; normals and light directions can be used in either without conversion.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { RippleLayer, type RippleSource } from './RippleLayer';
import { depthBlurMaterial } from './depthBlur';

// TSL nodes are used untyped here: the shader compiler checks the graph at start-up, and the
// strict node typings reject several valid mixed-type expressions (vec * float and the like).
/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const {
  Fn, If, Discard, uniform, uv, texture, varying, instanceIndex, select, screenUV,
  float, vec2, vec3, vec4,
  cameraProjectionMatrix, cameraViewMatrix, cameraPosition, cameraNear, cameraFar, positionGeometry,
  viewZToPerspectiveDepth, perspectiveDepthToViewZ, positionWorld, normalWorld,
  abs, clamp, cross, dot, exp, floor, fract, length, max, min, mix, normalize, pow, reflect, sin, smoothstep, sqrt,
  renderOutput,
} = TSL as N;

/** Fluid buffers are rendered at this fraction of the canvas resolution (`?scale=` overrides). */
const BUFFER_SCALE = Number(new URLSearchParams(location.search).get('scale')) || 0.5;
/** The thickness buffer is blurry by nature, so it gets half of that again. */
const THICKNESS_SCALE = 0.5;
/** Drawn radius of one particle, in cells. Larger than the spacing so neighbours overlap. */
const PARTICLE_RADIUS = 1.0;
/**
 * Water on its own (spray, a splash breaking up) is not part of the smooth surface at all: put
 * through the surface's blurring, loose particles came out as pale puffs like mist. Each is
 * drawn instead as a small sharp bead of this radius (cells), at full resolution, stretched
 * along its motion by this many seconds' worth of travel (up to DROP_STREAK cells).
 */
const DROP_RADIUS = 0.27;
const DROP_SMEAR = 0.005;
const DROP_STREAK = 0.3;
/** Share of loose particles drawn as beads. */
const DROP_SHARE = 0.4;
/** Looseness (0 to 1) over which a particle changes from surface to bead. */
const DROP_FROM = [0.35, 0.7];
/**
 * `?thin=0` goes back to the old way of drawing thin and loose water (flat-shaded edges, loose
 * water as separate beads), to compare.
 */
const THIN_ON = new URLSearchParams(location.search).get('thin') !== '0';
/**
 * Loose water, the new way: spray. One particle stands for a good deal of water, and water
 * thrown into the air does not stay in one piece that size: it breaks into many droplets of all
 * sizes. So each loose particle is drawn as a little cluster of SPRAY_DOTS droplets, scattered
 * over SPRAY_SPREAD cells to each side, with radii between the two SPRAY_DOT values (cells; most
 * of them near the small end).
 * (One round bead per particle read as bubbles; one long streak per particle as pencil strokes.)
 */
const SPRAY_DOTS = 3;
const SPRAY_SPREAD = 0.42;
const SPRAY_DOT = [0.06, 0.17];
/** Share of loose particles drawn as spray. */
// (0.75, and 0.9 opacity below: after a slosh hundreds of bright clusters read as a snow globe.)
const SPRAY_SHARE = 0.45;
/**
 * A cluster in flight is drawn out along its path by this many seconds' worth of travel (up to
 * SPRAY_DRAWN_MOST cells), and each droplet in it by SPRAY_DOT_SMEAR of that, but never to more
 * than SPRAY_DOT_LONGEST times its width: a droplet may look quick, it must not turn into a line.
 */
const SPRAY_SECONDS = 0.012;
const SPRAY_DRAWN_MOST = 0.6;
const SPRAY_DOT_SMEAR = 0.25;
const SPRAY_DOT_LONGEST = 2.2;
/**
 * A droplet is clear: it shows as a faint tint of this colour, this opaque, with a bright spot
 * on the side the light strikes. (Bright all over, droplets in front of sand were white flecks.)
 */
const SPRAY_SHADE = [0.2, 0.52, 0.8];
const SPRAY_BODY = 0.5;
const SPRAY_OPACITY = 0.65;
/**
 * A loose drop touching sand soaks in and is not drawn: `wet` (how far inside sand a water
 * particle is) over which it goes. (Left in, drops sat on a sand slope like beads on a string.)
 */
const DROP_SOAKS = [0.03, 0.2];
/**
 * Moving water is drawn stretched along its travel, as the eye (or a camera) sees it: by this
 * many seconds' worth of travel, up to SMEAR_MOST cells.
 */
const SMEAR_SECONDS = 0.01;
const SMEAR_MOST = 0.6;
/** Looseness (0 to 1) over which that stretch comes in. */
const SMEAR_FROM = [0.05, 0.3];
/**
 * The edge of thin water (a film on a wall, a lump in the air) is drawn as the rounded edge of a
 * lens. Its shape there comes from how fast the amount of water falls away towards the outline,
 * measured this far to each side (as a fraction of the screen's height) ...
 */
const LENS_REACH = 0.006;
/** ... and turned into a slope with this strength; LENS_FLOOR keeps it finite where there is next to no water. */
const LENS_STEEPNESS = 1.1;
const LENS_FLOOR = 0.5;
/** The steepest that edge is taken to be (sine of its tilt). */
const LENS_STEEPEST = 0.92;
/**
 * Water counts as thin below the first of these (thickness-buffer units) and as a body of water
 * above the second. The edge of a body of water (the waterline, where a pool meets a wall) keeps
 * its old plain shading: as a lens it was a wide, streaky, frosted band.
 */
const THIN_BELOW = [3, 7];
/** How far round (in LENS_REACHes) that looks for more water: the top of a pool, a few pixels deep, is not thin water. */
const THIN_LOOKS = 3.5;
/** The most of the sky the lens edge mirrors. (More, and a thin sheet of water, which is all edge, turned milky.) */
const LENS_EDGE_MIRROR = 0.1;
/**
 * How much of all that is left where the water lies over sand. A trickle on a sand slope is seen
 * as wet, glistening sand; drawn with its own edge it looked like a worm.
 */
const LENS_OVER_SAND = 0.15;
/**
 * How far the lens edge shifts what is seen through it, as a fraction of the screen at full
 * tilt: the bending of the tile lines at the edge of a lump tells the eye it is something clear.
 */
const LENS_BEND = 0.006;
/**
 * Where thin water ends. Not at the outline of its particles, which is a row of scallops (drawn
 * with any edge at all, a draining film looked like soap suds), but where the amount of water
 * (thickness-buffer units) falls through this value. That line is smooth, it joins neighbouring
 * drops into rounded shapes, and as a film thins it opens into separate streams and drops
 * instead of fading as one sheet. (One particle on its own reads about 0.44 at its middle, so
 * the value is set above that: the sparsest water, which lay over the wall as a veil, is left
 * to the spray.)
 */
const THIN_ENDS_AT = 0.85;
/**
 * The line is drawn crisp however gently the amount of water falls away: this many times
 * sharper than one LENS_REACH. (Faded in by the amount of water alone, the edge of sparse water
 * was a soft airbrushed band, and the whole thing read as fog.)
 */
const THIN_EDGE_SHARP = 3;
/**
 * Thin water has no colour of its own; what shows is its rim, as with a drop on a table. Just
 * inside the edge (for BEAD_WIDE LENS_REACHes) the wall behind is darker: by BEAD_SHADE where
 * the edge faces away from the light, by only BEAD_LIT where it faces the light, and there it
 * also catches the light (BEAD_BRIGHT). An edge that is the same all the way round reads as a
 * drawn outline; one that changes with the light reads as the rim of something raised.
 */
const BEAD_WIDE = 1.1;
const BEAD_SHADE = 0.34;
const BEAD_LIT = 0.1;
const BEAD_BRIGHT = 0.3;
/** A wall with thin water on it is wet: this much darker than dry. */
const WET_WALL = 0.97;
/**
 * Water this thin (thickness-buffer units, first value) has no tint at all; the blue comes in by
 * the second. (Tinted from the first drop, thin water was a pale blue wash.)
 */
const TINT_FROM = [1.5, 6];
/**
 * How strongly water takes out red, green and blue light, per unit of thickness. Weak enough
 * that the tint is still building at the full depth of the box: at the old strength it was
 * already as blue as it gets a third of the way in, so the water was one flat cyan, and a figure
 * under water was the same colour as the wall behind it and showed only as an outline.
 */
const ABSORB = THIN_ON ? [0.085, 0.017, 0.007] : [0.21, 0.042, 0.016];
/**
 * Over sand, water is only drawn where it is a body of water, and it comes in gradually from
 * its edge (over this range of the "how far inside" reading). Thin water lying on sand, and the
 * very edge of any water where it meets sand, are not drawn: wet sand is what is seen there.
 */
const INTO_WATER_OVER_SAND = [0.35, 1.0];
/** Spray this close in front of sand (cells) has landed on it and soaked in; further than the second value it is drawn in full. */
const SPRAY_OFF_SAND = [1.0, 2.5];
/** A second, wider sun glint that only the lens edge shows: its tightness and strength. */
const LENS_GLINT = [260, 1.3];
/**
 * Still water is never quite flat (it is made of particles), and every small bump bent the tile
 * lines seen through it, for good: rippled bathroom glass. So the bending goes by how far the
 * surface is from lying still (level, or flat against the glass): a departure smaller than the
 * first of these counts as none, and only one above the second counts in full. Waves bend what
 * is seen through them; a resting surface only shifts it.
 */
// ([0.1, 0.3] left the band of still water seen from just above a blotchy grey.)
const BEND_FROM = [0.18, 0.42];
/** The water's outline is this wide a band of the coverage reading: wide enough to be smooth, not stepped. */
const OUTLINE = [0.34, 0.66];
/** How strongly the fine ripples tilt the water surface. */
const RIPPLE_TILT = 3;
/** Distances (in buffer pixels) at which the surface pass looks for the water's outline. */
const RIM_RADII = [3, 7];
/**
 * How far things seen through the water are shifted, per unit of water thickness. Too high and
 * the underwater half of a floating character slides away from its dry half like a second copy.
 */
const REFRACTION_BEND = 0.005;
/** What the thickness buffer reads for one cell of solid water (the balls overlap, so it is more than 1). */
const THICKNESS_PER_CELL = 1.4;
/** The least water any wet pixel is taken to look through (in thickness-buffer units), unless something solid is closer behind it. */
const THINNEST_WATER = THIN_ON ? 0.3 : 1.6;

/** Sand seen through water: how much lighter it is than wet sand in air, and how much clearer the water over it. */
const SAND_UNDER_WATER_LIFT = 0.9;
const SAND_UNDER_WATER_CLEAR = 0.28;
/** However deep the water, sand under it is never tinted more than this much water would (it went near-black). */
const SAND_UNDER_WATER_DEEPEST = 1.3;
/** A solid thing this far (cells) in front of the back wall is seen through clear water like sand: not at all nearer the wall than the first value, fully from the second. */
const SOLID_BEFORE_BACK = [1.0, 2.5];
/** How far towards the sand's clear water such a thing goes (0 tinted like the water's full depth, 1 like the sand). */
const SOLID_CLEAR_SHARE = 0.55;

/** Cloudy water (see sandHaze): the sand amount over which haze comes in, and over which it gives way to sand drawn as a bed; its colour and the most it covers. */
// (From 0.15, a single clump made a soft beige disc of haze in the water.)
// (From 0.5, grains lifting off the surface of a bed under water gave it a pale glowing rim.)
const MURK_FROM = [1.0, 2.6];
const MURK_UNTIL = [3.2, 4.2];
const MURK_COLOUR = [0.36, 0.31, 0.22];
// (0.45 read as milk.)
const MURK_MOST = 0.3;
/** How bright the mirrored inside of the box is, as a share of its walls' colour: low down, and overhead. */
const INTERIOR_MIRRORED = [0.7, 1.15];
/** Beads of water on the glass (see beadsOnGlass): pattern cells down the screen's height. */
const BEADS_DOWN = 80;
/** Bead size, as a share of a pattern cell (radius), smallest and largest. */
const BEAD_SIZE = [0.14, 0.36];
/** The share of pattern cells holding a bead, where water is scarcest and where it is most plentiful. */
const BEAD_SHARE = [0.25, 0.7];
/** Thickness (thickness-buffer units) over which beads go from scarce to plentiful. */
const BEADS_FROM = [0.3, 3];
/** How far (screen fractions of the height) a bead's lens shifts what is seen through it, at its edge. */
const BEAD_LENS = 0.004;
/** How dark a bead's rim is on the side away from the light, and how bright its spot towards it. */
const BEAD_RIM_DARK = 0.55;
// (0.6 read as rows of white dots.)
const BEAD_SPOT = 0.1;

/** How much of the surface's bumpiness the sun glints see (1 = all of it). */
const GLINT_ROUGHNESS = 0.4;

/** The colour a deep body of water has of its own. */
const WATER_BODY = [0.01, 0.16, 0.34];

export interface WaterSource {
  /** TSL storage buffer of particles with a `position` field, in cells. */
  particleBuffer: N;
  particleCount: number;
  /** The renderer's tone mapping, which the picture is given as it is drawn to the screen (see toScreen). */
  toneMapping: THREE.ToneMapping;
  /** How many fingers can disturb the ripples at once. */
  maxRippleSources: number;
  /** Tells sand from other solid things: 1 where what lies `distance` cells away at `coord` is sand. */
  sandMask?: (coord: N, distance: N) => N;
  /** How much loose sand is seen at `coord` (see SandRenderer.hazeAt), for cloudy water. */
  sandHaze?: (coord: N) => N;
  /** How far in front of the sand (cells) something `distance` cells away at `coord` is; large where there is no sand. */
  sandAhead?: (coord: N, distance: N) => N;
}

export class WaterRenderer {
  /** Direction of "up" (opposite to gravity), for the reflected sky. */
  readonly up = uniform(new THREE.Vector3(0, 1, 0));
  /** Direction towards the sun, for glints. */
  /** Inner corners of the container, in cells. Water is never drawn outside them. */
  readonly boxMin = uniform(new THREE.Vector3(-1e6, -1e6, -1e6));
  readonly boxMax = uniform(new THREE.Vector3(1e6, 1e6, 1e6));
  readonly sunDirection = uniform(new THREE.Vector3(0.4, 0.8, 0.45).normalize());
  /**
   * The colour of the box's walls, which is what the surface mirrors (see reflectsBox). The box
   * is sealed: above the water there is no sky, only more of the box. A bright sky in the top
   * of still water, seen from just above it, made a white, streaky band that read as foam.
   */
  readonly interior = uniform(new THREE.Color(0.5, 0.5, 0.5));

  /** Fine ripples (tap rings) laid over the particle surface. */
  readonly ripples: RippleLayer;

  private readonly sceneTarget: THREE.RenderTarget;
  private readonly depthTarget: THREE.RenderTarget;
  private readonly thicknessTarget: THREE.RenderTarget;
  private readonly blurA: THREE.RenderTarget;
  private readonly blurB: THREE.RenderTarget;
  private readonly surfaceTarget: THREE.RenderTarget;

  private readonly depthMesh: THREE.Mesh;
  private readonly thicknessMesh: THREE.Mesh;
  /**
   * The loose drops. Add this to the scene: it is drawn with it, after everything solid, in the
   * same pass. (It used to get a pass of its own over the finished scene. On a phone every
   * extra full-size pass means loading and storing the whole picture once more.)
   */
  readonly spray: THREE.Mesh;
  private readonly blurPasses: { material: THREE.NodeMaterial; target: THREE.RenderTarget }[];
  private readonly surfaceMaterial: THREE.NodeMaterial;
  private readonly compositeMaterial: THREE.NodeMaterial;
  private readonly presentMaterial: THREE.NodeMaterial;
  private readonly quad = new THREE.QuadMesh(new THREE.NodeMaterial());

  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly tanHalfFov = uniform(1);
  /** 1 when looking down onto the open water surface, 0 when looking at it side-on through the glass. */
  private readonly rippleVisibility = uniform(1);
  private readonly aspect = uniform(1);
  private readonly cameraNear = uniform(1);
  private readonly cameraFar = uniform(1000);
  /** How far the back wall is from the camera (cells along the view), set every frame. */
  private readonly backDistance = uniform(100);

  constructor(private readonly source: WaterSource) {
    const hdr = { type: THREE.HalfFloatType, magFilter: THREE.LinearFilter, minFilter: THREE.LinearFilter };
    // Distances need full 32-bit floats: 16-bit ones are too coarse to take normals from.
    // (One channel of them: the distance is all these hold, and with four channels every pass
    // over them wrote and read four times the bytes for nothing.)
    const data = { type: THREE.FloatType, format: THREE.RedFormat, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter };

    // The scene's depth is kept as a texture, so the water knows what is in front of it.
    this.sceneTarget = new THREE.RenderTarget(1, 1, { ...hdr, depthBuffer: true, depthTexture: new THREE.DepthTexture(1, 1) });
    this.depthTarget = new THREE.RenderTarget(1, 1, { ...data, depthBuffer: true });
    this.thicknessTarget = new THREE.RenderTarget(1, 1, { ...hdr, depthBuffer: false });
    this.blurA = new THREE.RenderTarget(1, 1, { ...data, depthBuffer: false });
    this.blurB = new THREE.RenderTarget(1, 1, { ...data, depthBuffer: false });

    // ---- particle sprites ----------------------------------------------------------------

    const geometry = new THREE.PlaneGeometry(2, 2);
    const particle = source.particleBuffer.element(instanceIndex);
    const centre = particle.get('position');
    const viewCentre: N = (cameraViewMatrix as N).mul(vec4(centre, 1)).xyz;
    const corner: N = (positionGeometry as N).xy;

    // Water sitting in the gaps of wet sand is not drawn as water: to the eye it is just wet
    // sand. The solver marks how far inside sand each water particle is, and the particle is
    // shrunk away accordingly.
    const shown: N = float(1).sub(smoothstep(0.3, 0.8, particle.get('wet')));
    const loose: N = particle.get('firm');
    const bead: N = smoothstep(DROP_FROM[0], DROP_FROM[1], loose);
    const radius: N = shown.mul(PARTICLE_RADIUS).mul(float(1).sub(bead));
    const vRadius: N = varying(radius);

    // Which way the particle is going on screen. (A still one counts as going up, so that the
    // directions below are never undefined.)
    const motion: N = particle.get('velocity').xy;
    const speed: N = length(motion);
    const along: N = select(speed.greaterThan(0.01), motion.div(max(speed, 0.01)), vec2(0, 1));
    const across: N = vec2(along.y, along.x.negate()); // (this way round, or the sprite faces away and is culled)

    // A camera-facing square around each particle; the fragment shader carves a ball out of it.
    // The square, and so the ball, is drawn out along the particle's travel.
    // (Only water that is thin or breaking up: inside a body of water the stretch shows
    // nothing, and drawing every moving particle larger cost frames.)
    const smear: N = THIN_ON ? min(speed.mul(SMEAR_SECONDS), SMEAR_MOST).mul(shown).mul(smoothstep(SMEAR_FROM[0], SMEAR_FROM[1], loose)) : float(0);
    const spriteOffset: N = across.mul(corner.x.mul(radius)).add(along.mul(corner.y.mul(radius.add(smear))));
    const spriteVertex: N = (cameraProjectionMatrix as N).mul(vec4(viewCentre.add(vec3(spriteOffset, 0)), 1));
    const vOffset: N = varying(spriteOffset);
    const vCorner: N = varying(corner);
    const vViewZ: N = varying(viewCentre.z);
    const vViewXY: N = varying(viewCentre.xy);

    // Each particle is drawn as a ball, and a ball resting against a wall pokes through it.
    // Left alone, the water's edge at every wall is a ragged row of ball-tips. So the balls
    // are cut off at the walls, and flattened against the glass, as real water would be.
    // (The camera never rotates, so view space is just the container frame shifted by the
    // camera position.)
    const insideWalls = (viewXY: N): N => {
      const xy = viewXY.add(cameraPosition.xy);
      return xy.x.greaterThan(this.boxMin.x).and(xy.x.lessThan(this.boxMax.x))
        .and(xy.y.greaterThan(this.boxMin.y)).and(xy.y.lessThan(this.boxMax.y));
    };

    const depthMaterial = new THREE.NodeMaterial();
    depthMaterial.vertexNode = spriteVertex;
    const sphereViewZ: N = Fn(() => {
      const r2 = dot(vCorner, vCorner);
      Discard(r2.greaterThan(1));
      Discard(insideWalls(vViewXY.add(vOffset)).not());
      const glassViewZ = this.boxMax.z.sub(cameraPosition.z);
      return min(vViewZ.add(sqrt(float(1).sub(r2)).mul(vRadius)), glassViewZ);
    })();
    // Stored value: distance in front of the camera, in cells. Zero means "no water here".
    depthMaterial.fragmentNode = vec4(sphereViewZ.negate(), 0, 0, 1);
    depthMaterial.depthNode = viewZToPerspectiveDepth(sphereViewZ, cameraNear, cameraFar);

    this.depthMesh = new THREE.Mesh(geometry, depthMaterial);
    (this.depthMesh as N).count = Math.max(source.particleCount, 1);
    this.depthMesh.visible = source.particleCount > 0;
    this.depthMesh.frustumCulled = false;

    const thicknessMaterial = new THREE.NodeMaterial();
    thicknessMaterial.vertexNode = spriteVertex;
    const sceneDepth = this.sceneTarget.depthTexture as THREE.DepthTexture;
    thicknessMaterial.fragmentNode = Fn(() => {
      const r2 = dot(vCorner, vCorner);
      Discard(r2.greaterThan(1));
      Discard(insideWalls(vViewXY.add(vOffset)).not());
      // Only water in front of whatever solid thing is seen here counts. (Counting the water
      // behind a figure as well, a figure under a thin film was tinted as if under deep water.)
      if (THIN_ON) {
        const solidViewZ = perspectiveDepthToViewZ(texture(sceneDepth, screenUV).r, cameraNear, cameraFar);
        Discard(vViewZ.lessThan(solidViewZ));
      }
      // Chord length through the sphere, scaled down because neighbouring spheres overlap.
      return vec4(sqrt(float(1).sub(r2)).mul(vRadius).mul(2 * 0.22), 0, 0, 1);
    })();
    thicknessMaterial.blending = THREE.AdditiveBlending;
    thicknessMaterial.transparent = true;
    thicknessMaterial.depthTest = false;
    thicknessMaterial.depthWrite = false;

    this.thicknessMesh = new THREE.Mesh(geometry, thicknessMaterial);
    (this.thicknessMesh as N).count = Math.max(source.particleCount, 1);
    this.thicknessMesh.visible = source.particleCount > 0;
    this.thicknessMesh.frustumCulled = false;

    // ---- loose drops ---------------------------------------------------------------------

    const lot: N = fract(sin(float(instanceIndex).mul(12.9898)).mul(43758.5453));
    const sprayMaterial = new THREE.NodeMaterial();
    const vAlong: N = varying(along);

    if (THIN_ON) {
      // Spray: a cluster of droplets on one sprite, drawn out along the particle's travel.
      // (A loose drop touching sand soaks in and is not drawn.)
      const soaked: N = smoothstep(DROP_SOAKS[0], DROP_SOAKS[1], particle.get('wet'));
      const show: N = bead.mul(float(1).sub(soaked)).mul(select(lot.lessThan(SPRAY_SHARE), 1.0, 0.0));
      const there: N = smoothstep(0.0, 0.1, show); // (the sprite shrinks to nothing when there is nothing to show)
      const halfWide: N = there.mul(SPRAY_SPREAD);
      const drawnOut: N = min(speed.mul(SPRAY_SECONDS), SPRAY_DRAWN_MOST);
      const halfLong: N = there.mul(drawnOut.add(SPRAY_SPREAD));
      const sprayOffset: N = across.mul(corner.x.mul(halfWide)).add(along.mul(corner.y.mul(halfLong)));
      sprayMaterial.vertexNode = (cameraProjectionMatrix as N).mul(vec4(viewCentre.add(vec3(sprayOffset, 0)), 1));
      const vShow: N = varying(show);
      const vSprayOffset: N = varying(sprayOffset);
      const vHalf: N = varying(vec2(halfWide, halfLong));
      const vDrawnOut: N = varying(drawnOut);
      const vLot: N = varying(lot);

      sprayMaterial.fragmentNode = Fn(() => {
        Discard(vShow.lessThan(0.02));
        Discard(insideWalls(vViewXY.add(vSprayOffset)).not());

        const light = normalize(this.sunDirection.xy);
        const colourSum = vec3(0).toVar();
        const cover = float(0).toVar();
        const most = float(0).toVar();
        for (let k = 0; k < SPRAY_DOTS; k++) {
          // Where this droplet sits in the cluster and how big it is: different for every particle.
          const seed = vLot.mul(97.13).add(k * 17.31);
          const h1 = fract(sin(seed.mul(12.9898)).mul(43758.5453));
          const h2 = fract(sin(seed.mul(78.233)).mul(24634.6345));
          const h3 = fract(sin(seed.mul(39.425)).mul(31337.77));
          const centre = vec2(h1, h2).mul(2).sub(1).mul(0.6);
          const size = mix(SPRAY_DOT[0], SPRAY_DOT[1], h3.mul(h3));
          const long = size.add(min(vDrawnOut.mul(SPRAY_DOT_SMEAR), size.mul(SPRAY_DOT_LONGEST - 1)));
          // This pixel's place on the droplet: (0, 0) at its middle, length 1 at its edge.
          const on = vCorner.sub(centre).mul(vHalf).div(vec2(size, long)).toVar();
          const inside = float(1).sub(smoothstep(0.5, 1.0, length(on)));
          // The same, in screen directions (x right, y up), to tell its lit side from its far side.
          const at = vec2(vAlong.y, vAlong.x.negate()).mul(on.x).add(vAlong.mul(on.y));
          const lit = smoothstep(0.05, 0.6, dot(at, light));
          colourSum.addAssign(mix(vec3(...SPRAY_SHADE), vec3(1), lit).mul(inside));
          cover.addAssign(inside);
          most.assign(max(most, inside.mul(mix(SPRAY_BODY, 1.0, lit))));
        }
        Discard(most.lessThan(0.02));
        // (Spray that has landed on sand has soaked in. Left in, it sat there as white beads.)
        const offSand = this.source.sandAhead
          ? smoothstep(SPRAY_OFF_SAND[0], SPRAY_OFF_SAND[1], this.source.sandAhead(screenUV, vViewZ.negate()))
          : float(1);
        return vec4(colourSum.div(max(cover, 0.0001)), most.mul(vShow).mul(offSand).mul(SPRAY_OPACITY));
      })();
    } else {
      // The old way: one bead per particle, an ellipse facing the camera, its long axis along
      // the particle's motion. Only some of the loose particles are drawn, each a slightly
      // different size: all of them, all alike, made a splash look like fish scales.
      const beadRadius: N = bead.mul(shown).mul(DROP_RADIUS).mul(mix(0.5, 1.5, fract(lot.mul(7.13)))).mul(select(lot.lessThan(DROP_SHARE), 1.0, 0.0));
      const streak: N = min(speed.mul(DROP_SMEAR), DROP_STREAK).mul(bead);
      const beadOffset: N = across.mul(corner.x.mul(beadRadius)).add(along.mul(corner.y.mul(beadRadius.add(streak))));
      sprayMaterial.vertexNode = (cameraProjectionMatrix as N).mul(vec4(viewCentre.add(vec3(beadOffset, 0)), 1));
      const vBead: N = varying(bead);
      sprayMaterial.fragmentNode = Fn(() => {
        const r2 = dot(vCorner, vCorner);
        Discard(r2.greaterThan(1).or(vBead.lessThan(0.02)));
        Discard(insideWalls(vViewXY).not());

        // A drop is a little lens: clear in the middle, dark round the rim, with one bright
        // glint on the side the light comes from and a paler patch opposite, where light that
        // went through it comes out.
        const edge = smoothstep(0.35, 1.0, r2);
        // Where on the bead this is, in screen directions (x right, y up).
        const at = vec2(vAlong.y, vAlong.x.negate()).mul(vCorner.x).add(vAlong.mul(vCorner.y));
        const glint = smoothstep(0.72, 0.9, float(1).sub(length(at.sub(vec2(-0.35, 0.4)))));
        const glow = smoothstep(0.5, 1.0, float(1).sub(length(at.sub(vec2(0.3, -0.35))))).mul(0.3);
        const body = mix(vec3(0.16, 0.5, 0.86), vec3(0.02, 0.2, 0.52), edge);
        const colour = mix(body, vec3(1), max(glint, glow));
        const alpha = mix(0.5, 0.85, edge).mul(float(1).sub(smoothstep(0.9, 1.0, r2))).mul(vBead);
        return vec4(colour, max(alpha, glint.mul(vBead)));
      })();
    }
    // Drawn into the scene itself (so anything solid in front hides them), but leaving no
    // mark in its depth: the water pass must not take a drop for a wall.
    sprayMaterial.transparent = true;
    sprayMaterial.depthTest = true;
    sprayMaterial.depthWrite = false;
    this.spray = new THREE.Mesh(geometry, sprayMaterial);
    (this.spray as N).count = Math.max(source.particleCount, 1);
    this.spray.visible = source.particleCount > 0;
    this.spray.frustumCulled = false;
    this.spray.renderOrder = 10; // after everything else in the scene

    // ---- depth smoothing -----------------------------------------------------------------

    // Two rounds of horizontal + vertical blur: a wide one, then a fine one.
    this.blurPasses = [
      { material: depthBlurMaterial(this.depthTarget.texture, this.texel, 1, 0, 2), target: this.blurA },
      { material: depthBlurMaterial(this.blurA.texture, this.texel, 0, 1, 2), target: this.blurB },
      { material: depthBlurMaterial(this.blurB.texture, this.texel, 1, 0, 1), target: this.blurA },
      { material: depthBlurMaterial(this.blurA.texture, this.texel, 0, 1, 1), target: this.blurB },
    ];

    this.ripples = new RippleLayer(this.blurB.texture, source.maxRippleSources);
    // Surface normals are stored in a 16-bit buffer because, unlike the 32-bit distances,
    // it can be read with smooth interpolation between pixels.
    this.surfaceTarget = new THREE.RenderTarget(1, 1, { ...hdr, depthBuffer: false });
    this.surfaceMaterial = this.buildSurface(this.blurB);
    this.compositeMaterial = this.buildComposite(this.blurB);
    // The scene as it is, for a tank with no liquid in it (see renderScene).
    this.presentMaterial = new THREE.NodeMaterial();
    this.presentMaterial.fragmentNode = this.forScreen(vec4(texture(this.sceneTarget.texture, uv()).rgb, 1));
    this.presentMaterial.depthTest = false;
    this.presentMaterial.depthWrite = false;
  }

  setSize(width: number, height: number, fovDegrees: number, near: number, far: number): void {
    this.cameraNear.value = near;
    this.cameraFar.value = far;
    const w = Math.max(2, Math.round(width * BUFFER_SCALE));
    const h = Math.max(2, Math.round(height * BUFFER_SCALE));
    this.sceneTarget.setSize(width, height);
    this.surfaceTarget.setSize(w, h);
    this.ripples.setSize(width, height);
    this.depthTarget.setSize(w, h);
    this.thicknessTarget.setSize(Math.max(2, Math.round(w * THICKNESS_SCALE)), Math.max(2, Math.round(h * THICKNESS_SCALE)));
    this.blurA.setSize(w, h);
    this.blurB.setSize(w, h);

    this.texel.value.set(1 / w, 1 / h);
    this.aspect.value = width / height;
    this.tanHalfFov.value = Math.tan(THREE.MathUtils.degToRad(fovDegrees / 2));
  }

  render(
    renderer: THREE.WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    dt: number,
    rippleSources: readonly RippleSource[],
  ): void {
    // (The scene includes the loose drops: see `spray`.)
    this.backDistance.value = camera.position.z - this.boxMin.value.z;
    renderer.setRenderTarget(this.sceneTarget);
    renderer.render(scene, camera);

    renderer.setRenderTarget(this.depthTarget);
    renderer.render(this.depthMesh, camera);

    renderer.setRenderTarget(this.thicknessTarget);
    renderer.render(this.thicknessMesh, camera);

    for (const pass of this.blurPasses) {
      renderer.setRenderTarget(pass.target);
      this.quad.material = pass.material;
      this.quad.render(renderer);
    }

    renderer.setRenderTarget(this.surfaceTarget);
    this.quad.material = this.surfaceMaterial;
    this.quad.render(renderer);

    this.ripples.update(renderer, dt, rippleSources);
    // Rings belong on the open surface seen from above. With the phone upright, what faces
    // the viewer is water pressed against the glass, which should stay smooth.
    this.rippleVisibility.value = THREE.MathUtils.smoothstep(this.up.value.z, 0.25, 0.75);

    this.toScreen(renderer, this.compositeMaterial);
  }

  /** Draws a tank that has no liquid in it: the scene alone, with none of the liquid's passes. */
  renderScene(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    renderer.setRenderTarget(this.sceneTarget);
    renderer.render(scene, camera);
    this.toScreen(renderer, this.presentMaterial);
  }

  /**
   * The finished picture is tone mapped and turned into the screen's colours by the very
   * shader that draws it (see forScreen), and goes straight onto the screen. Left to the
   * renderer, it was first drawn into a hidden buffer the size of the screen with four samples a
   * pixel, and tone mapped from there in another pass over the whole screen: about a ninth of
   * a frame's whole cost, for a picture that is one flat sheet with no edges to smooth.
   */
  private toScreen(renderer: THREE.WebGPURenderer, material: THREE.NodeMaterial): void {
    const toneMapping = renderer.toneMapping;
    const colorSpace = renderer.outputColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.ColorManagement.workingColorSpace;
    renderer.setRenderTarget(null);
    this.quad.material = material;
    this.quad.render(renderer);
    renderer.toneMapping = toneMapping;
    renderer.outputColorSpace = colorSpace;
  }

  /** A finished colour, tone mapped and in the screen's colour space (see toScreen). */
  private forScreen(colour: N): N {
    return renderOutput(colour, this.source.toneMapping, THREE.SRGBColorSpace);
  }

  /** View-space position of the water surface seen at `coord`, given its stored distance. */
  private viewPosition(coord: N, distance: N): N {
    const ndc = vec2(coord.x.mul(2).sub(1), float(1).sub(coord.y.mul(2)));
    return vec3(ndc.mul(vec2(this.aspect, 1)).mul(this.tanHalfFov).mul(distance), distance.negate());
  }

  /**
   * Works out the surface normal at every buffer pixel from the smoothed distances.
   * Output: red/green = normal x/y, blue = how far inside the water this pixel is (0 at the
   * outline, 1 well inside), alpha = 1 where there is water.
   * Dry pixels are all zero, so when the composite reads this with interpolation the alpha
   * doubles as a soft-edged coverage mask.
   */
  private buildSurface(depth: THREE.RenderTarget): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();

    material.fragmentNode = Fn(() => {
      const coord: N = uv();
      const distance = texture(depth.texture, coord).r.toVar();
      const result = vec4(0).toVar();

      If(distance.greaterThan(0), () => {
        const P = this.viewPosition(coord, distance).toVar();

        // Neighbouring surface points. On each axis use whichever side is closer in depth,
        // so normals do not smear across the water's outline.
        const offX = vec2(this.texel.x, 0);
        const offY = vec2(0, this.texel.y);
        const dR = texture(depth.texture, coord.add(offX)).r.toVar();
        const dL = texture(depth.texture, coord.sub(offX)).r.toVar();
        const dU = texture(depth.texture, coord.sub(offY)).r.toVar(); // uv.y grows downwards
        const dD = texture(depth.texture, coord.add(offY)).r.toVar();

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

        // How far inside the water are we? Count how many points on two rings around this
        // pixel are also water. Along the outline the surface is just the rounded rim of the
        // outermost particles, and its normals are too jumpy to trust for sharp highlights.
        const wetNeighbours = float(0).toVar();
        for (const radius of RIM_RADII) {
          for (let i = 0; i < 8; i++) {
            const angle = (i / 8) * Math.PI * 2;
            const offset = this.texel.mul(vec2(Math.cos(angle) * radius, Math.sin(angle) * radius));
            wetNeighbours.addAssign(texture(depth.texture, coord.add(offset)).r.greaterThan(0).select(1.0, 0.0));
          }
        }
        const interior = wetNeighbours.div(RIM_RADII.length * 8);

        result.assign(vec4(normal.xy, interior, 1));
      });

      return result;
    })();

    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }

  private buildComposite(depth: THREE.RenderTarget): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();
    const sceneTexture = this.sceneTarget.texture;
    const thicknessTexture = this.thicknessTarget.texture;
    const surfaceTexture = this.surfaceTarget.texture;
    const sceneDepthTexture = this.sceneTarget.depthTexture as THREE.DepthTexture;

    material.fragmentNode = this.forScreen(Fn(() => {
      const coord: N = uv();
      const background = texture(sceneTexture, coord).toVar();
      // Interpolated between buffer pixels, so the surface shading has no blocky steps.
      const surface = texture(surfaceTexture, coord).toVar();
      const coverage = surface.a.toVar();

      const result = vec4(background.rgb, 1).toVar();

      If(coverage.greaterThan(0.02), () => {
        // Interpolating against empty (all-zero) pixels scales everything down by the
        // coverage, so divide it back out.
        const slopeXY = surface.rg.div(coverage);
        const interior = surface.b.div(coverage);

        // How far the water surface is in front of whatever solid thing lies behind it (a wall
        // or a character), in cells. Negative means that thing is in front of the water.
        const sceneDistance = perspectiveDepthToViewZ(texture(sceneDepthTexture, coord).r, this.cameraNear, this.cameraFar).negate();
        const waterDistance = texture(depth.texture, coord).r.toVar();
        const gap = select(waterDistance.greaterThan(0), sceneDistance.sub(waterDistance), float(1)).toVar();
        // Fades over a short distance, which gives a soft waterline where something breaks the surface.
        // (And where there is nothing at all behind it, at the very edge of the screen past the end
        // of a wall, it is not drawn: it showed there as a near-black line.)
        const inFront = smoothstep(-0.1, 0.35, gap).mul(THIN_ON ? select(sceneDistance.lessThan(this.cameraFar.mul(0.5)), 1.0, 0.0) : 1);

        // Only the direction of the line of sight matters here, so any distance will do.
        const P = this.viewPosition(coord, float(1)).toVar();

        // 1 well inside the water, 0 on its rim. The rim is only the rounded edge of the
        // outermost particles: the slopes measured there are steep and jumpy, and mirror-like
        // effects on them (bright sky reflection, sun highlights) come out as hard, blocky flecks.
        const awayFromRim = smoothstep(0.7, 1.0, interior).toVar();

        // So on the rim of a body of water those effects are simply left off. But thin or broken
        // water is nothing but rim, and shaded that flat it was a colourless haze. There the
        // surface's shape is taken from something smoother: how the amount of water falls away
        // towards the outline, which gives a film or a lump the rounded shoulder of a lens.
        // `lensShare` is how much this pixel is such an edge.
        const lensXY = vec2(0).toVar();
        const thin = float(0).toVar();
        const enough = float(1).toVar();
        const bead = float(0).toVar();
        const edgeOut = vec2(0, 1).toVar();
        // (All of this is for thin water only, and it is the costliest part of the picture:
        // eight more readings of the thickness. A body of water, most of what is on screen
        // most of the time, is told apart by one reading and skips the rest.)
        const here = texture(thicknessTexture, coord).r.toVar();
        If(here.lessThan(THIN_BELOW[1]).and(float(THIN_ON ? 1 : 0).greaterThan(0.5)), () => {
          const reach = vec2(float(LENS_REACH).div(this.aspect), LENS_REACH);
          const tR = texture(thicknessTexture, coord.add(vec2(reach.x, 0))).r.toVar();
          const tL = texture(thicknessTexture, coord.sub(vec2(reach.x, 0))).r.toVar();
          const tU = texture(thicknessTexture, coord.sub(vec2(0, reach.y))).r.toVar(); // uv.y grows downwards
          const tD = texture(thicknessTexture, coord.add(vec2(0, reach.y))).r.toVar();
          const fall = vec2(tL.sub(tR), tD.sub(tU)).div(tL.add(tR).add(tU).add(tD).mul(0.25).add(LENS_FLOOR)).mul(LENS_STEEPNESS);
          lensXY.assign(fall.mul(min(float(LENS_STEEPEST).div(max(length(fall), 0.0001)), 1.0)));
          // (The most water anywhere close by: the very edge of a deep pool is not thin water.)
          const tC = here;
          const wide = reach.mul(THIN_LOOKS);
          const further = max(
            max(texture(thicknessTexture, coord.add(vec2(wide.x, 0))).r, texture(thicknessTexture, coord.sub(vec2(wide.x, 0))).r),
            max(texture(thicknessTexture, coord.add(vec2(0, wide.y))).r, texture(thicknessTexture, coord.sub(vec2(0, wide.y))).r),
          );
          const most = max(max(max(tL, tR), max(max(tU, tD), tC)), further);
          thin.assign(float(1).sub(smoothstep(THIN_BELOW[0], THIN_BELOW[1], most)));
          // Where thin water ends, and how far inside that line this pixel is, in LENS_REACHes:
          // the amount of water above the least that counts, over how fast it is falling away.
          const downhill = vec2(tL.sub(tR), tD.sub(tU)).mul(0.5);
          const steep = max(length(downhill), 0.02);
          const inside = tC.sub(THIN_ENDS_AT).div(steep);
          enough.assign(mix(1.0, clamp(inside.mul(THIN_EDGE_SHARP).add(0.5), 0, 1), thin));
          bead.assign(float(1).sub(smoothstep(0.0, BEAD_WIDE, inside)).mul(thin));
          edgeOut.assign(downhill.div(steep));
        });
        const lensShare = float(1).sub(awayFromRim).mul(thin).toVar();
        const shapeXY = mix(slopeXY, lensXY, lensShare);
        const normal = normalize(vec3(shapeXY, sqrt(max(float(1).sub(dot(shapeXY, shapeXY)), 0.0001)))).toVar();
        // Still water is never quite flat (it is made of particles), and every small bump bent
        // the tile lines seen through it and broke up what it mirrors: rippled bathroom glass,
        // and a ragged white fringe for a surface. So the surface is taken by how far it is
        // from lying still (level, or flat against the glass): see BEND_FROM.
        if (THIN_ON) {
          const still = select(length(normal.sub(this.up)).lessThan(length(normal.sub(vec3(0, 0, 1)))), this.up, vec3(0, 0, 1));
          const departure = normal.sub(still);
          normal.assign(normalize(still.add(departure.mul(smoothstep(BEND_FROM[0], BEND_FROM[1], length(departure))))));
        }
        // Tilt the surface by the fine ripples: a slope rising to the right leans the normal left.
        const tilt = this.ripples.slope(coord).mul(this.rippleVisibility.mul(RIPPLE_TILT));
        normal.assign(normalize(normal.sub(vec3(tilt, 0))));
        const view = normalize(P.negate()).toVar();
        const facing = max(dot(normal, view), 0);
        const mirror = float(0.02).add(float(0.98).mul(pow(float(1).sub(facing), 5)));
        const fresnel = mix(mix(0.03, min(mirror, LENS_EDGE_MIRROR), thin), mirror, awayFromRim).toVar();

        // Refraction: look at the scene slightly displaced along the surface slope.
        // No more water than fits between the surface and the solid thing behind it, so the part
        // of a character just under the surface is only lightly tinted.
        // (And never less than a little: a thin sheet of water in the air has few particles
        // across it, and by their count alone it has no colour at all.)
        const thickness = min(max(texture(thicknessTexture, coord).r, THINNEST_WATER), max(gap, 0).mul(THICKNESS_PER_CELL).add(0.05)).toVar();
        // (Not on the rim of a body of water: its steep normals would pull in bright bits of
        // wall from far away. The lens edge of thin water bends by its own, smoother shape.)
        const bending = normal.xy;
        const bend = bending.mul(vec2(1, -1)).mul(min(thickness, 8).mul(REFRACTION_BEND)).mul(awayFromRim)
          .add(lensXY.mul(vec2(1, -1)).mul(LENS_BEND).mul(lensShare));
        // The bent line of sight must land on something that really is behind the water. If it
        // lands on something in front of the surface (the dry top of a floating character), that
        // would paint a ghost copy of it into the water, so look straight through instead.
        const bentDistance = perspectiveDepthToViewZ(texture(sceneDepthTexture, coord.add(bend)).r, this.cameraNear, this.cameraFar).negate();
        const landsBehind = waterDistance.lessThanEqual(0).or(bentDistance.greaterThan(waterDistance.sub(0.1)));
        const seenAt = coord.add(bend.mul(select(landsBehind, 1.0, 0.0)));
        // Sand lying under water. In air, wet sand is dark; under water it is not (the dark look
        // comes from the film of water on each grain, which is no longer there to see), and the
        // little water over it is nearly clear. Treated like everything else it came out as a
        // dark green mass that read as weed, not sand.
        const overSand: N = this.source.sandMask
          ? this.source.sandMask(seenAt, select(landsBehind, bentDistance, sceneDistance))
          : float(0);
        const behind = texture(sceneTexture, seenAt).rgb.mul(mix(1.0, SAND_UNDER_WATER_LIFT, overSand));
        // Anything else solid in the water (a stone, the figure), short of the back wall, is seen
        // through the same nearly clear water as the sand. Tinted like the water's full depth, a
        // grey stone came out pale icy blue, like glass, beside sand that was hardly tinted, and
        // turned to stone the moment a finger pushed the water off it.
        const solidInWater = smoothstep(SOLID_BEFORE_BACK[0], SOLID_BEFORE_BACK[1],
          this.backDistance.sub(select(landsBehind, bentDistance, sceneDistance)));
        // (Only part of the way: given the sand's nearly clear water outright, stones and the
        // figure under water showed no tint at all and looked pasted on top of it.)
        const seenClear = max(overSand, solidInWater.mul(SOLID_CLEAR_SHARE));

        // Water absorbs red fastest, then green: thin water is clear, deep water is blue.
        const tinting = THIN_ON ? thickness.mul(smoothstep(TINT_FROM[0], TINT_FROM[1], thickness)) : thickness;
        const transmittance = exp(vec3(...ABSORB).mul(mix(tinting, min(thickness.mul(SAND_UNDER_WATER_CLEAR), SAND_UNDER_WATER_DEEPEST), seenClear)).negate());
        const waterBody = vec3(...WATER_BODY);
        // Towards its edge a body of water curves away like a lens and passes less light.
        // (Gently: at 0.72 every hole in the water, round a finger or a carried stone, had a dark
        // ring, which testers saw as grey halos.)
        const bodyEdge = mix(0.87, 1.0, smoothstep(0.0, 0.85, interior));
        // The lens edge of thin water is shaded on the side facing away from the light only.
        const onSand = mix(1.0, LENS_OVER_SAND, overSand);
        lensShare.mulAssign(onSand);
        // Thin water: its rim (see BEAD_SHADE), and the wall behind it a touch darker for being wet.
        const light = normalize(this.sunDirection.xy);
        const facesLight = smoothstep(-0.6, 0.3, dot(edgeOut, light));
        const rim = bead.mul(mix(BEAD_SHADE, BEAD_LIT, facesLight)).mul(onSand);
        const lens = vec3(mix(bodyEdge, 1.0, thin)).mul(mix(1.0, float(WET_WALL).mul(float(1).sub(rim)), thin.mul(THIN_ON ? 1 : 0)));
        fresnel.mulAssign(mix(1.0, onSand, thin.mul(float(1).sub(awayFromRim))));
        const refracted = behind.mul(transmittance).mul(lens).add(waterBody.mul(float(1).sub(transmittance.g))).toVar();
        // Cloudy water. Sand stirred up into water clouds it: the fine part of it hangs there as
        // a haze, not only as separate grains. Testers saw water stay perfectly clear right next
        // to moving sand. Where a thin scatter of sand is seen in the water (not a solid bed,
        // which is drawn as sand), the water takes on a sandy haze.
        if (this.source.sandHaze) {
          const haze = this.source.sandHaze(coord);
          const cloudy = smoothstep(MURK_FROM[0], MURK_FROM[1], haze).mul(float(1).sub(smoothstep(MURK_UNTIL[0], MURK_UNTIL[1], haze))).mul(float(1).sub(overSand));
          refracted.assign(mix(refracted, vec3(...MURK_COLOUR), cloudy.mul(MURK_MOST)));
        }

        // Reflection of what lies around it, the inside of the box, kept level with the real world.
        const reflected = reflect(view.negate(), normal).toVar();
        const height = dot(reflected, this.up);
        const sky = mix(vec3(this.interior).mul(INTERIOR_MIRRORED[0]), vec3(this.interior).mul(INTERIOR_MIRRORED[1]), smoothstep(0.0, 1.0, height));
        const environment = mix(vec3(0.10, 0.12, 0.14), sky, smoothstep(-0.25, 0.1, height));
        // The sun: a small, very bright core with a soft glow around it, so highlights have a
        // bright centre that falls off rather than a flat white patch with a hard rim.
        // The surface is built from particles and is never quite smooth, even at rest; taken as
        // it is, every small bump caught the sun, and still water lying at an angle was covered
        // in white squiggles. So the glints see a much calmer surface: only real waves glint.
        // (The lens edge is smooth already, and is seen as it is.)
        const calm = normalize(mix(vec3(0, 0, 1), normal, mix(GLINT_ROUGHNESS, 1.0, lensShare)));
        const towardsSun = max(dot(reflect(view.negate(), calm), this.sunDirection), 0).toVar();
        const glint = pow(towardsSun, 1400).mul(14).add(pow(towardsSun, 160).mul(0.2)).mul(max(awayFromRim, lensShare))
          .add(pow(towardsSun, LENS_GLINT[0]).mul(LENS_GLINT[1]).mul(lensShare))
          .add(bead.mul(smoothstep(0.2, 0.9, dot(edgeOut, light))).mul(onSand).mul(BEAD_BRIGHT));

        const water = mix(refracted, environment, fresnel).add(glint).toVar();

        // Thin water on the glass and walls: beads, not a film. Water left behind as a slosh
        // drains away is a sparse layer of particles; drawn as a film it was a grey, smoky veil
        // with dark outlines (four rounds of shading it differently all failed). On real glass
        // that water stands in separate drops. So where water is thin, a fixed pattern of beads
        // is shown, more and larger the more water there is, each a small lens: the wall seen
        // through it flipped, a dark rim on the side away from the light, a bright spot on the
        // side towards it.
        if (THIN_ON) {
          If(thin.greaterThan(0.01), () => {
            const p = coord.mul(vec2(this.aspect, 1)).mul(BEADS_DOWN).toVar();
            // (Only the four pattern cells whose middles are nearest can reach this pixel: a bead
            // sits within 0.3 of its cell's middle and is at most 0.36 across. Nine cells, the
            // usual search, cost a frame a millisecond and a half while a slosh left the glass wet.)
            const cell = floor(p.sub(0.5)).toVar();
            const nearest = float(9).toVar();
            const local = vec2(0).toVar();
            const plenty = smoothstep(BEADS_FROM[0], BEADS_FROM[1], here).toConst('plenty');
            for (let i = 0; i <= 1; i++) {
              for (let j = 0; j <= 1; j++) {
                const c = cell.add(vec2(i, j));
                const h1 = fract(sin(dot(c, vec2(127.1, 311.7))).mul(43758.5453));
                const h2 = fract(sin(dot(c, vec2(269.5, 183.3))).mul(43758.5453));
                const h3 = fract(sin(dot(c, vec2(419.2, 371.9))).mul(43758.5453));
                const centre = c.add(vec2(h1, h2).mul(0.6).add(0.2));
                // (Fewer and smaller beads where there is little water.)
                const there = select(h3.lessThan(mix(BEAD_SHARE[0], BEAD_SHARE[1], plenty)), 1.0, 0.0);
                const radius = mix(BEAD_SIZE[0], BEAD_SIZE[1], fract(h3.mul(7.31))).mul(mix(0.6, 1.0, plenty)).mul(there).add(0.0001);
                const offset = p.sub(centre);
                const scaled = length(offset).div(radius);
                If(scaled.lessThan(nearest), () => {
                  nearest.assign(scaled);
                  local.assign(offset.div(radius));
                });
              }
            }
            const inBead = float(1).sub(smoothstep(0.8, 1.0, nearest)).toConst('inBead');
            // (On screen y runs downwards; the light's direction is given with y up.)
            const at = vec2(local.x, local.y.negate());
            const away = smoothstep(-0.2, 0.7, dot(at, light).negate());
            const edge = smoothstep(0.45, 1.0, nearest);
            const through = texture(sceneTexture, coord.sub(local.mul(BEAD_LENS).div(vec2(this.aspect, 1)))).rgb;
            const spot = smoothstep(0.7, 0.95, float(1).sub(length(at.sub(light.mul(0.42)))));
            const beadColour = through.mul(mix(1.0, BEAD_RIM_DARK, edge.mul(away))).add(spot.mul(BEAD_SPOT));
            const wetWall = texture(sceneTexture, coord).rgb.mul(WET_WALL);
            water.assign(mix(water, mix(wetWall, beadColour, inBead), thin));
          });
        }
        // Soft outline: fade between dry and wet across the edge instead of a hard step.
        const outline = THIN_ON ? smoothstep(OUTLINE[0], OUTLINE[1], coverage) : smoothstep(0.44, 0.58, coverage);
        // (Thin water lying on sand is not drawn, nor the edge of any water on sand. Drawn, they
        // were pale scales, streaks and rings on the sand.)
        const seen = THIN_ON
          ? mix(1.0, smoothstep(INTO_WATER_OVER_SAND[0], INTO_WATER_OVER_SAND[1], interior).mul(float(1).sub(thin)), overSand)
          : float(1);
        result.assign(vec4(mix(background.rgb, water, outline.mul(inFront).mul(seen).mul(enough)), 1));
      });

      return result;
    })());

    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }
}

/** How the inside of the container is finished: the colour of its tiles and of the lines between them. */
export interface WallLook {
  tile: [number, number, number];
  grout: [number, number, number];
  /** The colour the page shows while loading, to match. */
  page: string;
  /** How strongly the lines show, 0 to 1 (1 if left out). */
  lines?: number;
  /** Size of a tile, in cells (4 if left out). Larger tiles read less like a swimming pool. */
  tileSize?: number;
  /**
   * How the wall's colour changes towards the corners and edges of the box: below 1 darker
   * (as if less light reached them), above 1 lighter (as if their edges caught the light).
   * 0.72 if left out. On a dark wall lighter edges are what keep the box looking like a box.
   */
  corner?: number;
}

/**
 * The two finishes (`?wall=` in the address picks one by name).
 *
 * `teal` is what visitors see: a deep blue-green with large tiles and faint lines in nearly
 * the wall's own colour (enough for the water to bend, not enough to look like a swimming
 * pool), whose edges catch the light so the box keeps its shape. Bright things, the figure,
 * the sand, and the rims, glints and spray of the water, stand out most against it.
 *
 * `white` is the testing finish, for dev mode: nothing hides on it, so any stray tint or mark
 * shows. (Clear water reads poorly on it, its highlights being white on white.)
 */
export const WALL_LOOKS: Record<string, WallLook> = {
  teal: { tile: [0.022, 0.065, 0.078], grout: [0.05, 0.12, 0.135], page: '#0b1e22', lines: 0.5, tileSize: 8, corner: 1.6 },
  white: { tile: [0.90, 0.92, 0.93], grout: [0.62, 0.65, 0.68], page: '#d9dde2' },
};

export interface WallOptions {
  /** Centre and half-size of the inside of the box, in cells. */
  centre: THREE.Vector3;
  half: THREE.Vector3;
  /** Which way is up (unit vector, uniform), so shadows fall the right way. */
  up: N;
  /** Things that cast a soft shadow on the walls: centre (uniform vec3), radius in cells, and whether it is in the tank at all (uniform, 1 or 0). */
  casters: { position: N; radius: number; on: N }[];
  /** The finish (see WALL_LOOKS). White if left out. */
  look?: WallLook;
}

/** Tile size in cells. */
const TILE = 4;

/**
 * The inside of the container: pale glazed tiles with thin grout lines, darker towards the
 * edges and corners where less light reaches, and with a soft shadow under each figure. The
 * tile lines also make refraction through the water easy to read.
 */
export function tiledWallMaterial(options: WallOptions): THREE.MeshStandardNodeMaterial {
  const material = wallSurface();
  const centre = uniform(options.centre);
  const half = uniform(options.half);
  const look = options.look ?? WALL_LOOKS.white;

  material.colorNode = Fn(() => {
    const world: N = positionWorld;
    const normal: N = normalWorld;

    // Grout: thin darker lines every tile, on the two axes that lie in this wall.
    const size = look.tileSize ?? TILE;
    const cell = fract(world.div(size));
    const edge = min(cell, float(1).sub(cell)).mul(size); // cells to the nearest tile line, per axis
    const inWall = float(1).sub(abs(normal)); // 1 on the axes lying in the wall, 0 on the one through it
    const toLine = min(min(mix(float(10), edge.x, inWall.x), mix(float(10), edge.y, inWall.y)), mix(float(10), edge.z, inWall.z));
    const grout = float(1).sub(smoothstep(0.06, 0.16, toLine)).mul(look.lines ?? 1);
    // Each tile a touch different, as fired tiles are (in proportion to its colour, so a dark
    // tile is not speckled by the same amount as a white one).
    const tileId = floor3(world.add(normal.mul(0.05)).div(size));
    const vary = fract(sin3(tileId).mul(43758.5453)).mul(0.05).sub(0.025);
    const tile = vec3(...look.tile).mul(float(1).add(vary.mul(2)));
    const base = mix(tile, vec3(...look.grout), grout);

    // Corners and edges are shaded: distance to the nearest other wall, along this wall.
    const fromCentre = abs(world.sub(centre));
    const toWall = half.sub(fromCentre); // per axis; about 0 on the axis through this wall
    const nearest = min(min(mix(float(100), toWall.x, inWall.x), mix(float(100), toWall.y, inWall.y)), mix(float(100), toWall.z, inWall.z));
    const corner = mix(look.corner ?? 0.72, 1.0, smoothstep(0.0, 6.0, nearest));

    // A soft shadow below each figure, fading as the figure lifts away from the wall.
    let shade: N = float(1);
    for (const caster of options.casters) shade = shade.mul(shadowOf(caster, world, options.up));

    return base.mul(corner).mul(shade);
  })();
  return material;
}

/** A wall's surface, before its colour: how rough it is, and that it is seen from inside the box. */
function wallSurface(): THREE.MeshStandardNodeMaterial {
  return new THREE.MeshStandardNodeMaterial({ roughness: 0.55, side: THREE.BackSide });
}

/** How much light one figure's soft shadow leaves at `world` on a wall: 1 outside it, less inside. */
function shadowOf(caster: { position: N; radius: number }, world: N, up: N): N {
  const offset = world.sub(caster.position);
  const below = dot(offset, up).negate(); // how far under the figure this spot is
  const sideways = length(offset.add(up.mul(below)));
  const spread = float(caster.radius).mul(float(1).add(max(below, 0).mul(0.06)));
  const dark = float(1).sub(smoothstep(spread.mul(0.55), spread.mul(1.25), sideways))
    .mul(smoothstep(-0.5, 1.0, below))
    .mul(float(1).sub(smoothstep(caster.radius * 1.5, caster.radius * 6, below)));
  return float(1).sub(dark.mul(0.38));
}

/**
 * The walls, drawn the cheap way.
 *
 * The lights and the camera are fixed to the box, so a wall looks the same in every frame
 * except for the soft shadows the figures and stones cast on it. Worked out in full for every
 * pixel of every frame (tiles, grout, shaded corners and the lights), the walls were half the
 * cost of drawing the scene. So they are worked out once, into two pictures the size of the
 * screen, and each frame only reads those and lays the shadows on:
 *  - `lit`: the walls as the lights leave them, with no shadow on them;
 *  - `gleam`: the part of that which is the lights' own gleam on the glaze, which a shadow
 *    does not dim (a shadow here darkens the tile's colour, as it did when it was worked out
 *    in full).
 * The result is the same picture: `tiledWallMaterial` is still what both are made with.
 */
export class BakedWalls {
  /** What the box is drawn with. */
  readonly material: THREE.NodeMaterial;

  private readonly lit: THREE.RenderTarget;
  private readonly gleam: THREE.RenderTarget;
  private readonly litMaterial: THREE.MeshStandardNodeMaterial;
  private readonly gleamMaterial: THREE.MeshStandardNodeMaterial;
  private readonly bakeScene = new THREE.Scene();
  private readonly bakeMesh: THREE.Mesh;
  private stale = true;

  /** @param box The walls' mesh: its shape and place are what the pictures are drawn from. */
  constructor(private readonly options: WallOptions, box: { geometry: THREE.BufferGeometry; position: THREE.Vector3 }) {
    const picture = { type: THREE.HalfFloatType, magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter };
    this.lit = new THREE.RenderTarget(1, 1, picture);
    this.gleam = new THREE.RenderTarget(1, 1, picture);
    this.litMaterial = tiledWallMaterial({ ...options, casters: [] });
    this.gleamMaterial = wallSurface();
    this.gleamMaterial.colorNode = vec3(0);
    this.bakeMesh = new THREE.Mesh(box.geometry, this.litMaterial);
    this.bakeMesh.position.copy(box.position);
    this.bakeScene.add(this.bakeMesh);

    this.material = new THREE.NodeMaterial();
    this.material.side = THREE.BackSide;
    this.material.fragmentNode = Fn(() => {
      const shade = float(1).toVar();
      for (const caster of options.casters) {
        // (A thing that is not in the tank casts nothing, and costs nothing.)
        If(caster.on.greaterThan(0.5), () => {
          shade.mulAssign(shadowOf(caster, positionWorld, options.up));
        });
      }
      const lit = texture(this.lit.texture, screenUV).rgb;
      const colour = vec3(lit).toVar();
      // (The gleam is only needed inside a shadow, which is a small part of the walls.)
      If(shade.lessThan(1), () => {
        colour.assign(mix(texture(this.gleam.texture, screenUV).rgb, lit, shade));
      });
      return vec4(colour, 1);
    })();
  }

  setSize(width: number, height: number): void {
    if (this.lit.width === width && this.lit.height === height) return;
    this.lit.setSize(width, height);
    this.gleam.setSize(width, height);
    this.stale = true;
  }

  /** Draws the two pictures again if the screen has changed size. Call before the scene is drawn. */
  update(renderer: THREE.WebGPURenderer, scene: THREE.Scene, camera: THREE.Camera): void {
    if (!this.stale) return;
    this.stale = false;
    // (Under the scene's own lights, as they are now.)
    for (const child of [...this.bakeScene.children]) if (child !== this.bakeMesh) this.bakeScene.remove(child);
    scene.traverse((object) => {
      if ((object as THREE.Light).isLight) this.bakeScene.add(object.clone());
    });
    for (const [material, target] of [[this.litMaterial, this.lit], [this.gleamMaterial, this.gleam]] as const) {
      this.bakeMesh.material = material;
      renderer.setRenderTarget(target);
      renderer.render(this.bakeScene, camera);
    }
    renderer.setRenderTarget(null);
  }

  /** The walls worked out in full every frame, as they were: only for checking the cheap way against. */
  reference(): THREE.MeshStandardNodeMaterial {
    return tiledWallMaterial(this.options);
  }
}

/** floor() of each component, and a steady pseudo-random number from a tile's indices. */
const floor3 = (v: N): N => v.sub(fract(v));
const sin3 = (v: N): N => (TSL as N).sin(dot(v, vec3(12.9898, 78.233, 37.719)));
