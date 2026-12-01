// Rocks: small heavy things to pick up, drop and bury.
//
// Each is a lumpy ball made here (no model file): a sphere pushed in and out by a few broad
// bumps and squashed a little, drawn as plain matt stone. For the physics it is the same kind
// of thing as a figure, a cloud of points filling its shape, only far heavier than water, so
// it sinks, and with no face to turn to the glass.

import * as THREE from 'three/webgpu';
import type { BodyShape } from '../sim/RigidBodies';

/** Physics points per grid cell. Matches the water's resting density, as for the figures. */
const POINTS_PER_CELL = 1.5;
/** Weight compared with water. Sand is 1.8; stone is heavier still. */
const DENSITY = 2.6;
/** How far the bumps push the surface in or out, as a share of the radius. */
const LUMPINESS = 0.22;

export interface Rock {
  /** The stone. Its origin is the centre of mass; units are grid cells. */
  object: THREE.Mesh;
  shape: BodyShape;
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

/**
 * @param seed Which rock: each seed gives a different shape and shade.
 * @param radius Its size, in grid cells (about half its longest side).
 */
export function makeRock(seed: number, radius: number): Rock {
  const next = random(seed);

  // Half-lengths of the three sides: one long, one middling, one short, like a river pebble.
  const half = new THREE.Vector3(radius, radius * (0.72 + next() * 0.18), radius * (0.55 + next() * 0.15));
  // A few broad bumps, each a direction and a strength.
  const bumps = Array.from({ length: 6 }, () => ({
    direction: new THREE.Vector3(next() * 2 - 1, next() * 2 - 1, next() * 2 - 1).normalize(),
    strength: (next() * 2 - 1) * LUMPINESS,
    sharpness: 1.5 + next() * 2.5,
  }));
  /** How far out the surface is in a given direction, as a multiple of the plain squashed ball. */
  const swell = (direction: THREE.Vector3): number => {
    let total = 1;
    for (const bump of bumps) total += bump.strength * Math.max(0, direction.dot(bump.direction)) ** bump.sharpness;
    return total;
  };

  // ---- what is seen ---------------------------------------------------------------------

  const geometry = new THREE.IcosahedronGeometry(1, 3);
  const positions = geometry.getAttribute('position') as THREE.BufferAttribute;
  const point = new THREE.Vector3();
  for (let i = 0; i < positions.count; i++) {
    point.fromBufferAttribute(positions, i).normalize();
    point.multiplyScalar(swell(point)).multiply(half);
    positions.setXYZ(i, point.x, point.y, point.z);
  }
  geometry.computeVertexNormals();

  // Dark grey to brownish grey, some lighter and some darker, and never one even colour: each
  // corner of the surface gets a slightly different shade, with the odd pale fleck, which reads
  // as the grain of stone. (Pale and even, they looked like eggs.)
  const shade = 0.17 + next() * 0.15;
  const warmth = next() * 0.05;
  const colours = new Float32Array(positions.count * 3);
  for (let i = 0; i < positions.count; i++) {
    const fleck = next();
    const tone = shade * (0.78 + next() * 0.44) + (fleck > 0.93 ? 0.16 : 0);
    colours[i * 3] = tone + warmth;
    colours[i * 3 + 1] = tone + warmth * 0.45;
    colours[i * 3 + 2] = tone - warmth * 0.3;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colours, 3));
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0 });
  const object = new THREE.Mesh(geometry, material);

  // ---- physics points -------------------------------------------------------------------

  // An even grid of points, keeping those inside the stone. (Inside: nearer the middle than
  // the surface is in that direction.)
  const spacing = Math.cbrt(1 / POINTS_PER_CELL);
  const inside: number[] = [];
  const direction = new THREE.Vector3();
  const reach = Math.ceil((radius * (1 + LUMPINESS * 2)) / spacing);
  for (let x = -reach; x <= reach; x++) {
    for (let y = -reach; y <= reach; y++) {
      for (let z = -reach; z <= reach; z++) {
        point.set((x + 0.5) * spacing, (y + 0.5) * spacing, (z + 0.5) * spacing);
        // Undo the squash, so the test is against a plain bumpy ball.
        direction.copy(point).divide(half);
        const distance = direction.length();
        if (distance < 1e-6 || distance <= swell(direction.divideScalar(distance))) inside.push(point.x, point.y, point.z);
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

  return { object, shape: { points, gravityScales: new Float32Array(count).fill(DENSITY), turnsToFace: false } };
}
