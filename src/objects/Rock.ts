// Rocks: small heavy stones to pick up, drop and bury.
//
// Each is made here, with no model file, so every one comes out different:
//
//   shape  - a pebble (smooth and rounded), a broken stone (with a few flat fractured faces) or
//            a flat stone. All stay roughly round: between two bodies, contact is worked out as
//            if each were a ball, and a long or thin stone would show the difference.
//   stone  - granite (grey, speckled), basalt (near black, with small pits), sandstone (warm
//            tan, in faint layers) or quartz (milky white, with grey veins). The grain, pits and
//            layers are drawn per pixel, from noise fixed to the stone, so they move with it.
//   wet    - in water a stone turns darker and glossy, and it dries off slowly once out of it,
//            in patches.
//
// For the physics a rock is the same kind of thing as a figure: a cloud of points filling its
// shape, only heavier than water, so it sinks, and with no face to turn to the glass.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { BodyShape } from '../sim/RigidBodies';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const {
  Fn, uniform, float, vec3, positionLocal, positionView, normalView,
  abs, clamp, cross, dFdx, dFdy, dot, max, mix, normalize, pow, reflect, sign, sin, smoothstep,
  mx_noise_float, mx_fractal_noise_float, mx_worley_noise_float,
} = TSL as N;

/** A wet stone's sheen (see emissiveNode): where the broad light over the box is (view space), how tight and bright its reflection, and how bright the rim. */
const SHEEN_LIGHT = vec3(-0.25, 0.8, 0.55).normalize();
const SHEEN_TIGHT = 18;
const SHEEN_BRIGHT = 0.32;
const SHEEN_RIM = 0.12;

/** Physics points per grid cell. Matches the water's resting density, as for the figures. */
const POINTS_PER_CELL = 1.5;
/** How finely the stone's surface is made (an icosahedron cut this many times along each edge). */
const DETAIL = 14;

/** How a stone gets wet and dries: towards fully wet at this rate (per second) while in water... */
const WET_RATE = 5;
/** ...and from fully wet to dry in this many seconds once out of it. */
const DRY_SECONDS = 14;
/** The share of a stone that has to be in water for it to be getting wet. */
const IN_WATER = 0.08;

export type RockForm = 'pebble' | 'broken' | 'flat';
export type RockStone = 'granite' | 'basalt' | 'sandstone' | 'quartz';

interface StoneLook {
  /** Colours (sRGB): the stone's own, its darker and paler grains. */
  base: [number, number, number];
  dark: [number, number, number];
  light: [number, number, number];
  /** How much of each feature it has, 0 to 1. */
  speckle: number;
  layers: number;
  veins: number;
  pits: number;
  /** Size of its grain: grains per cell. */
  grain: number;
  /** Roughness when dry (wet stone is glossy whatever it is). */
  roughness: number;
  /** How much darker it gets wet: a porous stone soaks up more. */
  wetDarken: number;
  /** Weight compared with water. */
  density: number;
}

const STONES: Record<RockStone, StoneLook> = {
  granite: { base: [0.6, 0.58, 0.56], dark: [0.17, 0.17, 0.18], light: [0.9, 0.87, 0.83], speckle: 1, layers: 0, veins: 0, pits: 0, grain: 4.4, roughness: 0.8, wetDarken: 0.42, density: 2.7 },
  basalt: { base: [0.24, 0.24, 0.25], dark: [0.09, 0.09, 0.1], light: [0.36, 0.36, 0.37], speckle: 0.3, layers: 0, veins: 0, pits: 0.7, grain: 3.4, roughness: 0.72, wetDarken: 0.34, density: 3.0 },
  sandstone: { base: [0.74, 0.6, 0.44], dark: [0.55, 0.4, 0.27], light: [0.86, 0.76, 0.6], speckle: 0.45, layers: 1, veins: 0, pits: 0, grain: 5, roughness: 0.95, wetDarken: 0.5, density: 2.3 },
  quartz: { base: [0.88, 0.87, 0.84], dark: [0.55, 0.56, 0.58], light: [0.98, 0.98, 0.97], speckle: 0.12, layers: 0, veins: 1, pits: 0, grain: 2.5, roughness: 0.38, wetDarken: 0.18, density: 2.65 },
};

export interface Rock {
  /** The stone. Its origin is the centre of mass; units are grid cells. */
  object: THREE.Mesh;
  shape: BodyShape;
  /**
   * Call every frame: the stone gets wet while enough of it is in water, and dries slowly once out.
   * @param inWater Share of the stone in water, 0 to 1 (RigidBodies measures it).
   */
  update(inWater: number, seconds: number): void;
  /** Dry it at once (a stone put back into the tank comes in dry). */
  dry(): void;
  /** How wet it is now, 0 (dry) to 1. */
  readonly wetness: number;
}

/**
 * @param seed Which rock: each seed gives a different shape.
 * @param size Its size, in grid cells (about half its longest side).
 */
export function makeRock(seed: number, size: number, form: RockForm, stone: RockStone): Rock {
  const next = random(seed);
  const noise = new Noise(next);
  const look = STONES[stone];

  // ---- its shape ------------------------------------------------------------------------

  // Half-lengths of the three sides: one long, one middling, one short.
  const half = form === 'flat'
    ? new THREE.Vector3(1, 0.8 + next() * 0.08, 0.5 + next() * 0.06)
    : form === 'broken'
      ? new THREE.Vector3(1, 0.84 + next() * 0.1, 0.72 + next() * 0.1)
      : new THREE.Vector3(1, 0.76 + next() * 0.12, 0.62 + next() * 0.1);
  half.multiplyScalar(size);
  // Broad lumps (as a share of the radius), and for a broken stone a few flat faces where it
  // split: each a direction and how far out the cut is, as a share of the stone's reach there.
  // (Pebbles were 0.07, with no finer bumps and the same at both ends: testers saw smooth,
  // perfect ellipses, "a speckled egg or golf ball".)
  const lumps = form === 'broken' ? 0.11 : form === 'flat' ? 0.08 : 0.13;
  // One end fuller than the other, as worn stones are: along the long side, either way.
  const lopsided = (next() * 2 - 1) * (form === 'flat' ? 0.06 : 0.1);
  const cuts = form === 'broken'
    ? Array.from({ length: 4 + Math.floor(next() * 3) }, () => {
      const normal = new THREE.Vector3(next() * 2 - 1, next() * 2 - 1, next() * 2 - 1).normalize();
      const reach = Math.hypot(half.x * normal.x, half.y * normal.y, half.z * normal.z);
      return { normal, at: reach * (0.62 + next() * 0.2) };
    })
    : [];
  /** How far out the (uncut) surface is in direction `u` of the squashed ball, as a multiple of it. */
  const swell = (u: THREE.Vector3): number => 1
    + noise.fractal(u.x * 1.3, u.y * 1.3, u.z * 1.3) * lumps
    + noise.fractal(u.x * 3.1 + 7, u.y * 3.1 + 7, u.z * 3.1 + 7) * lumps * 0.35
    + u.x * lopsided;

  // The surface: a ball made smooth (one point per corner, so the shading is not faceted),
  // pushed out to the stone's shape, and cut flat where it split.
  let geometry: THREE.BufferGeometry = new THREE.IcosahedronGeometry(1, DETAIL);
  geometry.deleteAttribute('normal');
  geometry.deleteAttribute('uv');
  geometry = mergeVertices(geometry);
  const positions = geometry.getAttribute('position') as THREE.BufferAttribute;
  const point = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++) {
    point.fromBufferAttribute(positions, i).normalize();
    point.multiplyScalar(swell(point)).multiply(half);
    for (const cut of cuts) {
      const beyond = point.dot(cut.normal) - cut.at;
      if (beyond > 0) point.addScaledVector(cut.normal, -beyond);
    }
    positions.setXYZ(i, point.x, point.y, point.z);
  }

  // ---- physics points -------------------------------------------------------------------

  // An even grid of points, keeping those inside the stone: inside the squashed, lumpy ball,
  // and on the inner side of every cut.
  const spacing = Math.cbrt(1 / POINTS_PER_CELL);
  const inside: number[] = [];
  const direction = new THREE.Vector3();
  const reach = Math.ceil((size * (1 + lumps * 3 + Math.abs(lopsided))) / spacing);
  for (let x = -reach; x <= reach; x++) {
    for (let y = -reach; y <= reach; y++) {
      for (let z = -reach; z <= reach; z++) {
        point.set((x + 0.5) * spacing, (y + 0.5) * spacing, (z + 0.5) * spacing);
        direction.copy(point).divide(half);
        const distance = direction.length();
        if (distance > 1e-6 && distance > swell(direction.divideScalar(distance))) continue;
        if (cuts.some((cut) => point.dot(cut.normal) > cut.at)) continue;
        inside.push(point.x, point.y, point.z);
      }
    }
  }

  // Centre the points on their own middle (the centre of mass), and move the stone to match.
  const count = inside.length / 3;
  const centre = new THREE.Vector3();
  for (let i = 0; i < count; i++) centre.add(point.set(inside[i * 3], inside[i * 3 + 1], inside[i * 3 + 2]));
  centre.divideScalar(Math.max(1, count));
  const points = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    points[i * 3] = inside[i * 3] - centre.x;
    points[i * 3 + 1] = inside[i * 3 + 1] - centre.y;
    points[i * 3 + 2] = inside[i * 3 + 2] - centre.z;
  }
  geometry.translate(-centre.x, -centre.y, -centre.z);
  geometry.computeVertexNormals();

  // ---- what it looks like ---------------------------------------------------------------

  const wetness = uniform(0);
  /** How much of it is under water now (the sheen shows only out of it). */
  const submerged = uniform(0);
  const material = stoneMaterial(look, wetness, submerged, next() * 100);
  const object = new THREE.Mesh(geometry, material);

  let wet = 0;
  return {
    object,
    shape: { points, gravityScales: new Float32Array(count).fill(look.density), turnsToFace: false, liesDown: true },
    update(inWater, seconds) {
      if (seconds <= 0) return;
      wet = inWater > IN_WATER
        ? wet + (1 - wet) * (1 - Math.exp(-WET_RATE * seconds))
        : Math.max(0, wet - seconds / DRY_SECONDS);
      wetness.value = wet;
      submerged.value = THREE.MathUtils.clamp(inWater, 0, 1);
    },
    dry() {
      wet = 0;
      wetness.value = 0;
    },
    get wetness() {
      return wet;
    },
  };
}

/**
 * The stone's surface. Every stone's material is the same shader with different numbers in it,
 * so all of them together cost one shader to build.
 */
function stoneMaterial(look: StoneLook, wetness: N, submerged: N, offset: number): THREE.MeshStandardNodeMaterial {
  const colour = (rgb: [number, number, number]): N => uniform(new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace));
  const base = colour(look.base);
  const dark = colour(look.dark);
  const light = colour(look.light);
  const speckle = uniform(look.speckle);
  const layers = uniform(look.layers);
  const veins = uniform(look.veins);
  const pits = uniform(look.pits);
  const grain = uniform(look.grain);
  const roughness = uniform(look.roughness);
  const wetDarken = uniform(look.wetDarken);
  // (Each stone reads the noise from a different place, so no two have the same markings.)
  const shift = uniform(new THREE.Vector3(offset, offset * 0.7, offset * 1.3));

  const material = new THREE.MeshStandardNodeMaterial({ metalness: 0 });

  // Everything below is worked out from where on the stone a pixel is (in the stone's own
  // terms, so the markings stay put as it turns).
  const p: N = positionLocal.add(shift);
  // Broad patches of lighter and darker stone, and the grain.
  const mottle: N = mx_fractal_noise_float(p.mul(0.45), 3, 2, 0.5, 1);
  const fine: N = mx_noise_float(p.mul(grain));
  // (Pale grains from a noise of their own, so they are not just the gaps between the dark ones.)
  const fine2: N = mx_noise_float(p.mul(grain.mul(1.35)).add(13.1));
  // Small pits (basalt): close to the middle of a Worley cell.
  const pit: N = float(1).sub(smoothstep(0.1, 0.2, mx_worley_noise_float(p.mul(2.4)))).mul(pits);

  const colourNode = Fn(() => {
    const stoneColour = base.mul(float(1).add(mottle.mul(0.14))).toVar();
    // Speckles: small darker and paler grains, sharp-edged as crystals are.
    stoneColour.assign(mix(stoneColour, dark, smoothstep(0.4, 0.5, fine).mul(speckle)));
    stoneColour.assign(mix(stoneColour, light, smoothstep(0.36, 0.46, fine2).mul(speckle).mul(0.8)));
    // Layers (sandstone): faint bands across the stone, a little wavy.
    const band = sin(p.y.mul(3.2).add(mottle.mul(1.6))).mul(0.5).add(0.5);
    stoneColour.assign(mix(stoneColour, mix(dark, light, band), layers.mul(0.5)));
    // Veins (quartz): thin lines where a slow noise crosses zero.
    const vein = float(1).sub(smoothstep(0.0, 0.085, abs(mx_noise_float(p.mul(0.75)))));
    stoneColour.assign(mix(stoneColour, dark, vein.mul(veins).mul(0.7)));
    // Pits are dark.
    stoneColour.assign(mix(stoneColour, dark.mul(0.55), pit));
    // Wet: darker and richer in colour, drying off in patches (where `dry` is high first).
    const dry = mx_noise_float(p.mul(0.7)).mul(0.5).add(0.5);
    const wetHere = smoothstep(dry.mul(0.75), dry.mul(0.75).add(0.25), wetness);
    const grey = dot(stoneColour, vec3(0.2126, 0.7152, 0.0722));
    const soaked = mix(vec3(grey), stoneColour, 1.3).mul(float(1).sub(wetDarken));
    return mix(stoneColour, clamp(soaked, 0, 1), wetHere);
  });
  material.colorNode = colourNode();

  material.roughnessNode = Fn(() => {
    const dry = mx_noise_float(p.mul(0.7)).mul(0.5).add(0.5);
    const wetHere = smoothstep(dry.mul(0.75), dry.mul(0.75).add(0.25), wetness);
    // (A little rougher in the pits, a little smoother on the paler grains.)
    const own = clamp(roughness.add(pit.mul(0.15)).add(fine.mul(0.06)), 0.05, 1);
    // (Glossy only out of the water. Under water a stone hardly reflects at all, water and
    // stone bending light about alike; glossy there, it mirrored the pale room round it and a
    // grey stone looked like blue glass.)
    return mix(own, 0.14, wetHere.mul(float(1).sub(smoothstep(0.2, 0.6, submerged))));
  })();

  // A wet stone's sheen. Glossy alone is not enough: the box is lit by one sun direction, which
  // a smooth surface shows as a single small point, easily missed, and testers saw wet stones
  // lifted out of the water as dry. Real wet stone mirrors the broad light over it, as a soft
  // bright patch, and the room around it along its rim. Only where the stone is wet.
  material.emissiveNode = Fn(() => {
    const dry = mx_noise_float(p.mul(0.7)).mul(0.5).add(0.5);
    const wetHere = smoothstep(dry.mul(0.75), dry.mul(0.75).add(0.25), wetness);
    const toEye = normalize(positionView.negate());
    const mirrored = reflect(toEye.negate(), normalView);
    const overhead = pow(max(dot(mirrored, SHEEN_LIGHT), 0), SHEEN_TIGHT).mul(SHEEN_BRIGHT);
    const rim = pow(float(1).sub(max(dot(normalView, toEye), 0)), 4).mul(SHEEN_RIM);
    // (Only out of the water. Under it there is no film of water on air to shine, and with the
    // sheen there stones looked pale and glassy, "like gems".)
    return vec3(overhead.add(rim)).mul(wetHere).mul(float(1).sub(smoothstep(0.2, 0.6, submerged)));
  })();

  // Fine relief: the grain and the pits tilt the surface a little. (Worked out from how the
  // height changes from pixel to pixel; three.js's own bump helper only works on image textures.)
  material.normalNode = Fn(() => {
    const height = fine.mul(0.02).add(mottle.mul(0.03)).sub(pit.mul(0.06));
    const dpdx = dFdx(positionView);
    const dpdy = dFdy(positionView);
    const normal = normalView;
    const r1 = cross(dpdy, normal);
    const r2 = cross(normal, dpdx);
    const det = dot(dpdx, r1);
    const gradient = sign(det).mul(r1.mul(dFdx(height)).add(r2.mul(dFdy(height))));
    return normalize(abs(det).mul(normal).sub(gradient));
  })();

  return material;
}

/** A steady pseudo-random number generator, so the same seed always gives the same rock. */
function random(seed: number): () => number {
  let state = Math.imul(seed, 2654435761) >>> 0 || 1;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 4294967296;
  };
}

/** Smooth 3D noise for the shape (value noise with smooth steps, a few octaves). */
class Noise {
  private readonly table = new Float32Array(512);

  constructor(next: () => number) {
    for (let i = 0; i < this.table.length; i++) this.table[i] = next() * 2 - 1;
  }

  /** Several octaves together, about -1 to 1. */
  fractal(x: number, y: number, z: number): number {
    let total = 0;
    let amplitude = 0.6;
    let frequency = 1;
    for (let octave = 0; octave < 3; octave++) {
      total += this.value(x * frequency, y * frequency, z * frequency) * amplitude;
      frequency *= 2.1;
      amplitude *= 0.45;
    }
    return total;
  }

  private value(x: number, y: number, z: number): number {
    const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
    const fx = smooth(x - xi), fy = smooth(y - yi), fz = smooth(z - zi);
    const at = (i: number, j: number, k: number): number => this.table[((i * 73856093) ^ (j * 19349663) ^ (k * 83492791)) & 511];
    const lerp = THREE.MathUtils.lerp;
    return lerp(
      lerp(lerp(at(xi, yi, zi), at(xi + 1, yi, zi), fx), lerp(at(xi, yi + 1, zi), at(xi + 1, yi + 1, zi), fx), fy),
      lerp(lerp(at(xi, yi, zi + 1), at(xi + 1, yi, zi + 1), fx), lerp(at(xi, yi + 1, zi + 1), at(xi + 1, yi + 1, zi + 1), fx), fy),
      fz,
    );
  }
}

const smooth = (t: number): number => t * t * (3 - 2 * t);
