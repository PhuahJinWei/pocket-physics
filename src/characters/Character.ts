// Loads one of the character models and prepares it for the tank: a drawable object in the
// flat, ink-outlined look of the original models, and a cloud of points filling its body for
// the physics.
//
// The models come from the Chiikawa RPG project. Each .glb carries its settings (outline
// colour, second colour, face layers) as JSON in the mesh's glTF "extras", plus a few custom
// vertex attributes. That project draws them with a GLSL shader that cannot run on the WebGPU
// renderer, so the parts of its look that matter here are rebuilt below in TSL.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import type { BodyShape } from '../sim/RigidBodies';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const {
  Fn, If, attribute, uv, texture, positionLocal, normalLocal,
  float, vec3, vec4, abs, fwidth, max, mix, pow, smoothstep, step,
} = TSL as N;

export type CharacterId = 'chiikawa' | 'hachiware' | 'usagi';

export interface Character {
  id: CharacterId;
  /** Body and outline. Its origin is the body's centre of mass; units are grid cells. */
  object: THREE.Group;
  shape: BodyShape;
}

interface FaceLayerRect { x: number; y: number; w: number; h: number; ax: number; ay: number }

/** The settings each model carries (only the parts used here). */
interface Rig {
  outline: string;
  maskColor?: string | null;
  maskTexture?: string | null;
  faceAtlas?: {
    url: string;
    size: number;
    layers: Record<string, FaceLayerRect>;
    expressions?: Record<string, string[]>;
  } | null;
}

/** The models' custom vertex attributes, renamed to plain identifiers the shader can use. */
const RENAME: Record<string, string> = {
  _paint: 'aPaint',
  _outline: 'aOutline',
  _mask: 'aMask',
  color: 'aColor',
  uv1: 'aMaskUv',
};

/** How many physics points per grid cell fill a body. Matches the water's resting density. */
const POINTS_PER_CELL = 1.5;
/** Overall weight compared with water. Lower rides higher. */
// (0.35 when water was squashed to three times its density at rest; with water at its true
// density that sank the figure four fifths under.)
const DENSITY = 0.2;
/** How much heavier the back is than the front, so characters settle floating face up. */
const BACK_HEAVY = 0.85;
/** Ink outline thickness, in model units (the models are about 0.8 wide). */
const OUTLINE_WIDTH = 0.022;
/** Face layers drawn under every expression, and the stacking order of each layer group. */
const ALWAYS_LAYERS = ['skin', 'scar', 'cheeks'];
const LAYER_ORDER: Record<string, number> = { skin: 0, scar: 0.5, cheeks: 1, tears: 2, eyes: 3, brows: 4, mouth: 5 };

const gltfLoader = new GLTFLoader();
let draco: DRACOLoader | null = null;

/**
 * @param cellsPerUnit Size of the character: grid cells per model unit.
 */
export async function loadCharacter(id: CharacterId, cellsPerUnit: number): Promise<Character> {
  if (!draco) {
    // The models are Draco-compressed; the decoder lives in public/draco/.
    draco = new DRACOLoader().setDecoderPath('draco/');
    gltfLoader.setDRACOLoader(draco);
  }

  const gltf = await gltfLoader.loadAsync(`models/${id}.glb`);
  let source: THREE.Mesh | null = null;
  gltf.scene.traverse((object) => {
    if (!source && (object as THREE.Mesh).isMesh) source = object as THREE.Mesh;
  });
  if (!source) throw new Error(`No mesh in models/${id}.glb`);
  const mesh = source as THREE.Mesh;

  const rawRig = mesh.userData.rig ?? mesh.parent?.userData.rig;
  if (typeof rawRig !== 'string') throw new Error(`models/${id}.glb has no rig data`);
  const rig = JSON.parse(rawRig) as Rig;

  const geometry = mesh.geometry;
  for (const [from, to] of Object.entries(RENAME)) {
    const data = geometry.getAttribute(from);
    if (data) {
      geometry.setAttribute(to, data);
      geometry.deleteAttribute(from);
    }
  }

  // ---- physics points --------------------------------------------------------------------

  const filled = fillWithPoints(geometry, Math.cbrt(1 / POINTS_PER_CELL) / cellsPerUnit);
  const count = filled.length / 3;
  const centre = new THREE.Vector3();
  for (let i = 0; i < count; i++) centre.x += filled[i * 3], centre.y += filled[i * 3 + 1], centre.z += filled[i * 3 + 2];
  centre.divideScalar(count);

  geometry.computeBoundingBox();
  const halfDepth = Math.max(1e-3, (geometry.boundingBox!.max.z - geometry.boundingBox!.min.z) / 2);

  const points = new Float32Array(count * 3);
  const gravityScales = new Float32Array(count);
  let scaleSum = 0;
  for (let i = 0; i < count; i++) {
    const z = filled[i * 3 + 2] - centre.z;
    points[i * 3] = (filled[i * 3] - centre.x) * cellsPerUnit;
    points[i * 3 + 1] = (filled[i * 3 + 1] - centre.y) * cellsPerUnit;
    points[i * 3 + 2] = z * cellsPerUnit;
    // The face is on +z. Making the back heavier turns the body face up in the water.
    gravityScales[i] = 1 - BACK_HEAVY * THREE.MathUtils.clamp(z / halfDepth, -1, 1);
    scaleSum += gravityScales[i];
  }
  for (let i = 0; i < count; i++) gravityScales[i] *= (DENSITY * count) / scaleSum;

  // ---- drawing ---------------------------------------------------------------------------

  // Put the centre of mass at the origin and size the model in grid cells, so the object can
  // simply be given the physics body's position and rotation.
  geometry.translate(-centre.x, -centre.y, -centre.z);
  geometry.scale(cellsPerUnit, cellsPerUnit, cellsPerUnit);
  geometry.computeBoundingSphere();

  const [face, mask] = await Promise.all([
    rig.faceAtlas ? faceTexture(rig.faceAtlas) : null,
    rig.maskTexture ? maskTexture(rig.maskTexture) : null,
  ]);

  const body = new THREE.Mesh(geometry, bodyMaterial(rig, face, mask, centre.z * cellsPerUnit));
  const outline = new THREE.Mesh(geometry, outlineMaterial(rig, OUTLINE_WIDTH * cellsPerUnit));

  const object = new THREE.Group();
  object.add(body, outline);
  object.name = id;

  return { id, object, shape: { points, gravityScales } };
}

/**
 * Fill a model with evenly spaced points. A point is inside if a ray from it leaves through
 * more surfaces than it enters, which stays correct where the model is built from several
 * overlapping closed parts (body, ears, arms).
 */
function fillWithPoints(geometry: THREE.BufferGeometry, spacing: number): Float32Array {
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const probe = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
  const raycaster = new THREE.Raycaster();
  // Slightly off-axis, so rays do not run exactly along edges of the mesh.
  const direction = new THREE.Vector3(0.131, 1, 0.073).normalize();
  const origin = new THREE.Vector3();
  const inside: number[] = [];

  for (let x = box.min.x + spacing / 2; x < box.max.x; x += spacing) {
    for (let y = box.min.y + spacing / 2; y < box.max.y; y += spacing) {
      for (let z = box.min.z + spacing / 2; z < box.max.z; z += spacing) {
        raycaster.set(origin.set(x, y, z), direction);
        let winding = 0;
        for (const hit of raycaster.intersectObject(probe, false)) {
          if (hit.face) winding += hit.face.normal.dot(direction) > 0 ? 1 : -1;
        }
        if (winding > 0) inside.push(x, y, z);
      }
    }
  }

  if (inside.length < 30) {
    // The mesh is not closed enough to tell inside from outside: fall back to its bounding ellipsoid.
    const centre = box.getCenter(new THREE.Vector3());
    const half = box.getSize(new THREE.Vector3()).multiplyScalar(0.45);
    for (let x = box.min.x; x < box.max.x; x += spacing) {
      for (let y = box.min.y; y < box.max.y; y += spacing) {
        for (let z = box.min.z; z < box.max.z; z += spacing) {
          const e = ((x - centre.x) / half.x) ** 2 + ((y - centre.y) / half.y) ** 2 + ((z - centre.z) / half.z) ** 2;
          if (e < 1) inside.push(x, y, z);
        }
      }
    }
  }

  return new Float32Array(inside);
}

/** Paint the neutral expression from the model's face layers onto one texture. */
async function faceTexture(atlas: NonNullable<Rig['faceAtlas']>): Promise<THREE.Texture> {
  const image = await loadImage(atlas.url);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = atlas.size;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('2D canvas unavailable');

  const names = ALWAYS_LAYERS.filter((name) => atlas.layers[name]);
  for (const name of atlas.expressions?.neutral ?? []) if (!names.includes(name)) names.push(name);
  names.sort((a, b) => (LAYER_ORDER[a.split(' ')[0]] ?? 6) - (LAYER_ORDER[b.split(' ')[0]] ?? 6));

  for (const name of names) {
    const rect = atlas.layers[name];
    if (rect) context.drawImage(image, rect.ax, rect.ay, rect.w, rect.h, rect.x, rect.y, rect.w, rect.h);
  }

  const result = new THREE.CanvasTexture(canvas);
  result.colorSpace = THREE.SRGBColorSpace;
  result.anisotropy = 4;
  return result;
}

async function maskTexture(url: string): Promise<THREE.Texture> {
  const result = new THREE.Texture(await loadImage(url));
  result.flipY = false; // glTF UVs start at the image's top-left
  result.colorSpace = THREE.NoColorSpace;
  result.needsUpdate = true;
  return result;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`Could not load ${url}`));
    image.src = url;
  });
}

/**
 * A fixed colour for use in a shader. Colours in the models' settings are display (sRGB) values,
 * while shading works in linear light, so it is converted. The three channels are passed one by
 * one: handing a THREE.Color straight to vec3() silently gives black.
 */
function shaderColour(hex: string): N {
  const colour = new THREE.Color().setStyle(hex, THREE.SRGBColorSpace);
  return vec3(colour.r, colour.g, colour.b);
}

/**
 * Flat colour from the vertex colours, with the second colour (Hachiware's cap, Usagi's inner
 * ears) and the painted face on top. No lighting, as in the original look.
 */
function bodyMaterial(rig: Rig, face: THREE.Texture | null, mask: THREE.Texture | null, centreZ: number): THREE.NodeMaterial {
  const material = new THREE.NodeMaterial();
  const lineColour = shaderColour(rig.outline);

  material.fragmentNode = Fn(() => {
    const colour = pow(attribute('aColor', 'vec4').rgb, vec3(2.2)).toVar();

    if (rig.maskColor) {
      const perVertex = attribute('aMask', 'float');
      // With a painted mask, the per-vertex value only says where it applies.
      const amount = mask ? texture(mask, attribute('aMaskUv', 'vec2')).r.mul(step(0.5, perVertex)) : perVertex;
      const edge = amount.sub(0.5).toVar();
      const width = max(fwidth(amount), 0.0001).toVar();
      colour.assign(mix(colour, shaderColour(rig.maskColor), smoothstep(width.negate(), width, edge)));
      // An ink line along the edge of the second colour, about a pixel and a half each side.
      const line = float(1).sub(smoothstep(width.mul(1.5), width.mul(2.5), abs(edge)));
      colour.assign(mix(colour, lineColour, line));
    }

    if (face) {
      const coord = uv();
      const paint = attribute('aPaint', 'float');
      // The face is painted on the front of the head only (paint value 1, front half of the model).
      const onFace = paint.greaterThan(0.5).and(paint.lessThan(1.5))
        .and(positionLocal.z.add(centreZ).greaterThan(0))
        .and(coord.x.greaterThanEqual(0)).and(coord.x.lessThanEqual(1))
        .and(coord.y.greaterThanEqual(0)).and(coord.y.lessThanEqual(1));
      If(onFace, () => {
        const paintColour = texture(face, coord);
        colour.assign(mix(colour, paintColour.rgb, paintColour.a));
      });
    }

    return vec4(colour, 1);
  })();

  return material;
}

/** The ink outline: the same model pushed out along its normals and drawn inside-out. */
function outlineMaterial(rig: Rig, width: number): THREE.NodeMaterial {
  const material = new THREE.NodeMaterial();
  material.side = THREE.BackSide;
  // aOutline is 0 where the original art has no line.
  material.positionNode = positionLocal.add(normalLocal.mul(attribute('aOutline', 'float').mul(width)));
  material.fragmentNode = vec4(shaderColour(rig.outline), 1);
  return material;
}
