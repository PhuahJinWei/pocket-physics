import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import { FLOATS_PER_PARTICLE, FluidSolver, MAX_FINGERS, STEP_SECONDS, WALL } from './sim/FluidSolver';
import { Tilt } from './input/Tilt';
import { Fingers, type GlassView } from './input/Fingers';
import { DebugHud } from './ui/DebugHud';
import { Screens } from './ui/Screens';
import { Controls } from './ui/Controls';
import { WaterRenderer, WALL_LOOKS, LIQUID_LOOKS, tiledWallMaterial } from './render/WaterRenderer';
import { SandRenderer } from './render/SandRenderer';
import { RigidBodies, type BodyPlacement } from './sim/RigidBodies';
import { loadCharacter, type CharacterId } from './characters/Character';
import { makeRock, type RockForm, type RockStone } from './objects/Rock';

// ---- tuning -------------------------------------------------------------------------------

// A device that cannot keep up even at the lowest picture sharpness is restarted once in a
// lighter form: a coarser grid with about half the particles (see the frame-rate watch below).
// `?lite=1` or `?lite=0` in the address forces it either way.
/**
 * Dev mode: `?dev=1` in the address. One switch for everything used to test the box: the
 * readout, the plain white tiles (on which nothing hides), and the `__tank` handle that tests
 * drive the page through. Without it a visitor gets the finished look and none of that.
 * (The single-purpose switches, `?thin=0`, `?water=0` and the rest, work in either mode.)
 */
const DEV_MODE = new URLSearchParams(location.search).get('dev') === '1';
/**
 * `?test=1`: the `__tank` handle alone, with the visitor's look and no readout and no hint
 * messages, for testers who must not be told what is in the tank.
 */
const TEST_HANDLE = new URLSearchParams(location.search).get('test') === '1';
/** The walls' finish for visitors (a name from WALL_LOOKS); dev mode uses white. `?wall=` overrides both. */
const WALL_LOOK = 'teal';
const LITE_KEY = 'pocket-tank-lite';
const forcedLite = new URLSearchParams(location.search).get('lite');
const LITE = forcedLite !== null ? forcedLite === '1' : sessionStorage.getItem(LITE_KEY) === '1';
/**
 * The lighter simulation is chosen at once, before anything is shown, if the full one takes
 * longer than this many milliseconds of graphics time per frame on this device (`?slow=` sets
 * another figure, to try it). The simulation is about half of every frame and drawing less
 * sharply does not make it any quicker, so a device that is slow at it would otherwise stutter
 * through every sharpness step before reaching the one change that helps. 9 ms is a little
 * over half of the 16.7 ms a frame has at 60 a second.
 */
const SIM_TOO_SLOW_MS = Number(new URLSearchParams(location.search).get('slow')) || 9;
/**
 * A phone-sized screen (in either orientation). The box there has fewer cells across, so that
 * everything in it, the figure, the rocks and every ripple, is drawn larger: across a phone's
 * width, the full count made the contents look tiny. (It also has fewer particles to move.)
 */
const SMALL_SCREEN = Math.min(window.innerWidth, window.innerHeight) < 600;
/** Grid cells across the short edge of the screen (plus walls). */
const SHORT_SIDE_CELLS = SMALL_SCREEN ? (LITE ? 24 : 28) : (LITE ? 32 : 40);
/** How deep the container is behind the glass (plus walls). Kept in step with the width, so the box does not look like a deep shaft. */
const DEPTH_CELLS = SMALL_SCREEN ? (LITE ? 10 : 12) : (LITE ? 13 : 16);
/** Picture sharpness steps (pixels drawn per screen point), tried from the top down. */
const SHARPNESS = [2, 1.5, 1.25, 1];
/** Below this many frames a second, for a couple of seconds running, the picture is made cheaper. */
const SLOW_FPS = 48;
const MAX_LONG_SIDE_CELLS = 100;
/**
 * The scenes, picked on the controls panel, with how full the container is with each material
 * (both squash under their own weight, so they look like less than this). Changing scene
 * starts the tank again, because the solver's buffers are sized once at start-up: a scene
 * pays only for what is in it. A scene with one material has more of it than the mixed tank
 * and still moves fewer particles, since the mixed tank's two together are the heaviest load.
 * `?scene=` in the address picks one; `?water=` and `?sand=` override its amounts (0 leaves one out).
 */
const SCENES = {
  mixed: { name: 'Water and sand', water: 0.36, sand: 0.2, liquid: 'water' },
  sand: { name: 'Sand only', water: 0, sand: 0.5, liquid: 'water' },
  water: { name: 'Water only', water: 0.54, sand: 0, liquid: 'water' },
  // (`water` is how much liquid; `liquid` says which one it is.)
  honey: { name: 'Honey', water: 0.5, sand: 0, liquid: 'honey' },
} as const;
/**
 * How honey moves, as settings of the solver's liquid (see FluidSolver.drag and cohesion). It
 * creeps where water runs, holds together in one mass, and is still moved at speeds far below
 * those at which water is left to lie. (Not moved below 0.15 cells a second, an arch of honey
 * sagging more slowly than that under its drag froze in place for over a minute.)
 */
const HONEY = { viscosity: 2, drag: 14, shearDrag: 16, cohesion: 25, sleepSpeed: 0.02, wakeSpeed: 0.06, stiffness: 500, adhesion: 30 };
type SceneId = keyof typeof SCENES;
const SCENE_IDS = Object.keys(SCENES) as SceneId[];
/** Where the scene picked in this tab is kept (like THINGS_KEY). */
const SCENE_KEY = 'pocket-tank-scene';
const SCENE = pickScene();
const GRAVITY_CELLS = 220; // strength of 1 g, in cells per second squared
/** How fast (per second) finger marks in sand fade once pressed sand has let go. */
const DENT_FADE = 3;
/**
 * Behind the loading screen the box runs this many times faster than real time while its
 * contents settle (nobody is watching, and there is less to wait for).
 */
const SETTLE_SPEED = 3;
/** How long (seconds of the box's own time) the box settles behind the loading screen before it starts. */
const START_SETTLE = 5;
/**
 * When (seconds of the box's own time) the figures and rocks that start in the tank are dropped
 * in, behind the loading screen. Not at once: sand starts as a loose block that packs down over
 * the first second or two, and anything dropped into it then was swallowed (in a tank of sand
 * alone, buried several cells deep). This leaves them time to land and come to rest.
 */
const THINGS_DROP_AT = 2.5;
/** Test hook: scales the frame clock (0 freezes the box so a moment can be looked at). */
const devClock = { speed: 1 };
/**
 * How much faster than real time the box runs. Its gravity is far weaker than real gravity for
 * a box this small (the solver cannot follow anything faster per step), so at true speed things
 * fall as if the box were a metre tall: every blind tester called it slow motion, and in a blind
 * side-by-side twice true time won over 1.5 and 1 (falls of about half a second across the box,
 * still slower than a real one). Running its clock fast is the same as stronger gravity, and
 * costs that many more simulation steps per frame (at twice: about three tenths more per frame
 * on the phone shape, since drawing costs more than simulating). Honey keeps true time: it is
 * slow by nature, and faster it closes a finger's trail too soon. `?speed=` sets it (1 gives
 * true time).
 */
const SCENE_SPEED: Record<SceneId, number> = { mixed: 2, sand: 2, water: 2, honey: 1 };
const fixedSpeed = Number(new URLSearchParams(location.search).get('speed')) || 0;
const TIME_SCALE = fixedSpeed ? Math.min(3, Math.max(0.5, fixedSpeed)) : SCENE_SPEED[SCENE];
/** How much the clock slows, each time, on a device that cannot keep up (see "keeping up"); never below true time. */
const SLOWER_BY = 0.5;
/** Roughly how much brighter the lights make a wall than its tile colour (see WaterRenderer.interior). */
const WALL_LIT = 3.5;
const CAMERA_FOV = 28; // degrees; smaller = flatter, larger = deeper-looking box
/**
 * Every character there can be in the tank, with its name on the controls. Chiikawa is in at
 * the start (`?characters=all` puts all three in, `?characters=0` leaves them out altogether).
 */
const CHARACTERS: CharacterId[] = ['chiikawa', 'hachiware', 'usagi'];
const CHARACTER_NAMES: Record<CharacterId, string> = { chiikawa: 'Chiikawa', hachiware: 'Hachiware', usagi: 'Usagi' };
/**
 * The rocks there can be: size (about half the longest side, in cells), shape and kind of
 * stone. The first ROCKS_AT_START are in at the start (`?rocks=` sets another number). Their
 * exact shapes and markings come out different every time the page is opened (the same every
 * time in dev mode, for testing).
 */
const ROCK_KINDS: readonly { size: number; form: RockForm; stone: RockStone }[] = [
  { size: 2.6, form: 'pebble', stone: 'granite' },
  { size: 1.8, form: 'pebble', stone: 'basalt' },
  { size: 2.2, form: 'broken', stone: 'sandstone' },
  { size: 1.6, form: 'pebble', stone: 'quartz' },
  { size: 3.0, form: 'broken', stone: 'granite' },
  { size: 2.0, form: 'flat', stone: 'basalt' },
];
/** Rocks are this much smaller in the lighter simulation (its cells are bigger). */
const LITE_ROCK_SCALE = 0.85;
const ROCKS_AT_START = 2;
/** Where the choice of what is in the tank is kept, so that Start over (or any reload) keeps it. */
const THINGS_KEY = 'pocket-tank-things';
/** Something out of the tank casts its wall shadow here, out of sight. */
const FAR_AWAY = new THREE.Vector3(1e5, 1e5, 1e5);
const CHARACTER_CELLS = LITE ? 6.4 : 8; // grid cells per model unit: the characters are about 0.8 units wide

// -------------------------------------------------------------------------------------------

const canvas = document.getElementById('view') as HTMLCanvasElement;
const hud = new DebugHud(document.body);
const query = new URLSearchParams(location.search);

/** Phones and tablets: the container is glued to the physical device, so it is always portrait. */
const isHandheld = matchMedia('(pointer: coarse)').matches;

interface ViewSize {
  width: number;
  height: number;
  /** Degrees to rotate the canvas so it stays fixed to the device when the page rotates. */
  rotation: number;
}

function viewSize(): ViewSize {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (isHandheld && w > h) {
    // The page has rotated to landscape. Keep rendering in the device's portrait frame.
    const angle = screen.orientation?.angle ?? 90;
    return { width: h, height: w, rotation: -angle };
  }
  return { width: w, height: h, rotation: 0 };
}

function fatal(message: string): void {
  (document.getElementById('fatal-text') as HTMLElement).textContent = message;
  (document.getElementById('fatal') as HTMLElement).hidden = false;
  (document.getElementById('loading') as HTMLElement).hidden = true;
}

async function boot(): Promise<void> {
  if (!('gpu' in navigator)) {
    fatal('This needs WebGPU. On iPhone that means iOS 26 or later (26.4+ recommended); on desktop use a current Chrome, Edge or Safari.');
    return;
  }

  // ---- container shape, from the screen ---------------------------------------------------

  // A page opened in a background tab can report a 0 x 0 window; the container shape
  // is fixed at start-up, so wait for a real size first.
  while (window.innerWidth < 2 || window.innerHeight < 2) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  const initial = viewSize();
  const aspect = initial.width / initial.height;
  const long = (ratio: number) => Math.min(MAX_LONG_SIDE_CELLS, Math.round(SHORT_SIDE_CELLS * ratio));
  const innerX = aspect <= 1 ? SHORT_SIDE_CELLS : long(aspect);
  const innerY = aspect <= 1 ? long(1 / aspect) : SHORT_SIDE_CELLS;
  const grid = new THREE.Vector3(innerX + 2 * WALL, innerY + 2 * WALL, DEPTH_CELLS + 2 * WALL);

  const fill = (name: string, fallback: number): number => {
    const value = query.get(name);
    return value === null || value === '' || Number.isNaN(Number(value)) ? fallback : THREE.MathUtils.clamp(Number(value), 0, 0.9);
  };
  const perUnitFill = innerX * innerY * DEPTH_CELLS * 1.5; // particles for a completely full container
  const particleCount = Math.round(perUnitFill * fill('water', SCENES[SCENE].water));
  const sandCount = Math.round(perUnitFill * fill('sand', SCENES[SCENE].sand));

  // ---- renderer ---------------------------------------------------------------------------

  const renderer = new THREE.WebGPURenderer({
    canvas,
    antialias: true,
    requiredLimits: { maxStorageBuffersInVertexStage: 1 },
  });
  // `?dpr=` forces the pixel density, to check a phone-like density on a desktop screen.
  const fixedSharpness = Number(query.get('dpr')) || 0;
  let sharpness = fixedSharpness || Math.min(window.devicePixelRatio, SHARPNESS[0]);
  renderer.setPixelRatio(sharpness);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  await renderer.init();

  const backend = renderer.backend as unknown as { isWebGPUBackend?: boolean; device?: GPUDevice };
  if (!backend.isWebGPUBackend || !backend.device) {
    fatal('WebGPU could not start on this device, so the simulation cannot run.');
    return;
  }
  backend.device.addEventListener('uncapturederror', (event) => {
    hud.error(`GPU: ${(event as GPUUncapturedErrorEvent).error.message}`);
  });

  // ---- scene ------------------------------------------------------------------------------

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b0d10);

  // Everything solid: the characters and the rocks. All of them are made now, in or out of the
  // tank, because every body that may ever be in the tank has its points in the solver's
  // buffers from the start; the controls switch them in and out (see RigidBodies.setActive).
  const characters = query.get('characters') === '0'
    ? []
    : await Promise.all(CHARACTERS.map((id) => loadCharacter(id, CHARACTER_CELLS)));
  const rockSeed = DEV_MODE ? 1 : 1 + Math.floor(Math.random() * 1e6);
  const rocks = ROCK_KINDS.map((kind, index) => makeRock(rockSeed + index, kind.size * (LITE ? LITE_ROCK_SCALE : 1), kind.form, kind.stone));
  const things = [...characters, ...rocks];

  // What is in the tank at the start: Chiikawa and two rocks, or what was chosen last time in
  // this tab (kept for Start over).
  const saved = readThings();
  const characterIn = characters.map((character) => (query.get('characters') === 'all'
    ? true
    : saved ? saved.characters.includes(character.id) : character.id === 'chiikawa'));
  const rocksIn = THREE.MathUtils.clamp(
    query.get('rocks') !== null ? Math.round(Number(query.get('rocks')) || 0) : saved ? saved.rocks : ROCKS_AT_START,
    0,
    rocks.length,
  );
  const charactersInCount = characterIn.filter(Boolean).length;
  let nextCharacter = 0;
  // Where each thing starts, high up; those in the tank are dropped from there once the
  // contents have packed down (THINGS_DROP_AT). Until then every body is out of the tank.
  const startPlaces: (BodyPlacement & { active: boolean })[] = [
      // Characters: spread across the width, high up, facing the glass; they drop into the water from there.
      ...characters.map((_, index) => {
        const slot = characterIn[index] ? nextCharacter++ : 0;
        return {
          position: new THREE.Vector3(
            WALL + (innerX * (slot + 1)) / (charactersInCount + 1),
            WALL + innerY * 0.8,
            WALL + DEPTH_CELLS * 0.5,
          ),
          quaternion: new THREE.Quaternion(),
          active: characterIn[index],
        };
      }),
      // Rocks: in the gaps between and beside the characters, a little lower, each turned differently.
      ...rocks.map((_, index) => ({
        position: new THREE.Vector3(
          WALL + (innerX * (Math.min(index, Math.max(rocksIn - 1, 0)) + 0.5)) / Math.max(1, rocksIn),
          WALL + innerY * 0.62,
          WALL + DEPTH_CELLS * (0.35 + 0.3 * ((index * 0.618) % 1)),
        ),
        quaternion: new THREE.Quaternion().setFromEuler(new THREE.Euler(index * 1.3, index * 2.1, index * 0.7)),
        active: index < rocksIn,
      })),
  ];
  const bodies = new RigidBodies(
    things.map((thing) => thing.shape),
    startPlaces.map((place) => ({ ...place, active: false })),
    grid,
  );
  let thingsDropped = false;

  const solver = new FluidSolver({ grid, particleCount, sandCount, bodyParticles: bodies.particleData, thickLiquid: SCENES[SCENE].liquid === 'honey' });
  bodies.attach(solver);
  const liquid = SCENES[SCENE].liquid;
  if (liquid === 'honey') {
    solver.viscosity.value = HONEY.viscosity;
    solver.drag.value = HONEY.drag;
    solver.shearDrag.value = HONEY.shearDrag;
    solver.cohesion.value = HONEY.cohesion;
    solver.adhesion.value = HONEY.adhesion;
    // (Softer than water and sand. Honey moves too slowly to show it squashing, and at their
    // stiffness, gaps it trapped as it poured stayed open as a spongy swelling for twenty
    // seconds, and a pour broke into an even curtain of bead columns. A stronger pull at the
    // surface, 60, made the beads too.)
    solver.stiffness.value = HONEY.stiffness;
    solver.sleepSpeed.value = HONEY.sleepSpeed;
    solver.wakeSpeed.value = HONEY.wakeSpeed;
    solver.sprays.value = 0;
    bodies.thickLiquid = true;
  }
  for (const thing of things) scene.add(thing.object);
  // `?view=balls` shows the raw particles instead of the water surface.
  const showBalls = query.get('view') === 'balls';
  if (showBalls) scene.add(solver.mesh);
  const sand = solver.sandBuffer ? new SandRenderer(solver.sandBuffer, solver.sandCount, MAX_FINGERS) : null;
  const water = new WaterRenderer({
    particleBuffer: solver.particleBuffer,
    particleCount: solver.particleCount,
    look: LIQUID_LOOKS[liquid],
    maxRippleSources: MAX_FINGERS,
    sandMask: sand ? (coord, distance) => sand.maskAt(coord, distance) : undefined,
    sandAhead: sand ? (coord, distance) => sand.aheadAt(coord, distance) : undefined,
    sandHaze: sand ? (coord) => sand.hazeAt(coord) : undefined,
  });
  scene.add(water.spray);
  water.boxMin.value.set(WALL, WALL, WALL);
  water.boxMax.value.copy(grid).subScalar(WALL);

  if (sand) {
    sand.boxMin.value.copy(water.boxMin.value);
    sand.boxMax.value.copy(water.boxMax.value);
    scene.add(sand.surface);
  }

  // The inside of the container. Only inner faces are drawn, so the face towards the
  // viewer (the glass) is see-through.
  const wallUp = uniform(new THREE.Vector3(0, 1, 0));
  const wallLook = WALL_LOOKS[query.get('wall') ?? ''] ?? WALL_LOOKS[DEV_MODE ? 'white' : WALL_LOOK];
  // What the water's surface mirrors: the walls, as lit. (The lights below make a wall about
  // this many times brighter than its tile colour.)
  water.interior.value.setRGB(...wallLook.tile).multiplyScalar(WALL_LIT);
  // (The page behind the canvas takes the same colour, so loading and resizing do not flash.)
  document.body.style.background = wallLook.page;
  const casters = things.map((thing) => ({
    position: uniform(new THREE.Vector3()),
    radius: Math.cbrt((3 * thing.shape.points.length) / 3 / (4 * Math.PI * 1.5)),
  }));
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(innerX, innerY, DEPTH_CELLS),
    tiledWallMaterial({
      centre: grid.clone().multiplyScalar(0.5),
      half: new THREE.Vector3(innerX / 2, innerY / 2, DEPTH_CELLS / 2),
      up: wallUp,
      casters,
      look: wallLook,
    }),
  );
  box.position.copy(grid).multiplyScalar(0.5);
  scene.add(box);

  scene.add(new THREE.HemisphereLight(0xffffff, 0xd4d8de, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2);
  sun.position.set(-0.4, 0.7, 1);
  scene.add(sun);

  // The camera sits in front of the glass and frames it exactly, like an eye above the phone.
  const camera = new THREE.PerspectiveCamera(CAMERA_FOV, aspect, 1, 2000);
  const glassZ = grid.z - WALL;
  const glassView: GlassView = {
    centre: new THREE.Vector3(grid.x / 2, grid.y / 2, glassZ),
    halfHeight: innerY / 2,
    aspect,
    camera: camera.position,
    depth: DEPTH_CELLS,
  };

  function layout(): void {
    const size = viewSize();
    renderer.setSize(size.width, size.height, false);
    const buffer = renderer.getDrawingBufferSize(new THREE.Vector2());
    water.setSize(buffer.x, buffer.y, CAMERA_FOV, camera.near, camera.far);
    sand?.setSize(buffer.x, buffer.y, CAMERA_FOV);
    canvas.style.width = `${size.width}px`;
    canvas.style.height = `${size.height}px`;
    canvas.style.transform = `translate(-50%, -50%) rotate(${size.rotation}deg)`;

    camera.aspect = size.width / size.height;
    // Fit the whole glass in view even if the window no longer matches the container shape.
    const halfHeight = Math.max(innerY / 2, innerX / 2 / camera.aspect);
    const distance = halfHeight / Math.tan(THREE.MathUtils.degToRad(CAMERA_FOV / 2));
    camera.position.set(grid.x / 2, grid.y / 2, glassZ + distance);
    camera.lookAt(grid.x / 2, grid.y / 2, glassZ);
    camera.updateProjectionMatrix();

    glassView.halfHeight = halfHeight;
    glassView.aspect = camera.aspect;
    frameTurn = THREE.MathUtils.degToRad(size.rotation);
  }
  let frameTurn = 0;

  layout();
  window.addEventListener('resize', layout);
  // The contents start as neat blocks and take a moment to fall into place; keep that out of
  // sight. (Behind the start card the picture waits until they have settled: see the loop.)
  canvas.style.opacity = '0';
  const reveal = (): void => {
    canvas.style.transition = 'opacity 0.5s';
    canvas.style.opacity = '1';
  };

  // The container is built to the shape of the screen it started on. If the screen itself
  // becomes a different shape (a foldable opened or closed, a window dragged to a new shape),
  // start again in the new shape rather than leave the box letterboxed in the middle. Small
  // changes (a phone's address bar sliding away) are left alone, and so are passing ones.
  let reshape = 0;
  window.addEventListener('resize', () => {
    clearTimeout(reshape);
    reshape = window.setTimeout(() => {
      const now = viewSize();
      const change = now.width / now.height / aspect;
      if (change > 1.06 || change < 1 / 1.06) location.reload();
    }, 700);
  });
  screen.orientation?.addEventListener('change', layout);

  // ---- input ------------------------------------------------------------------------------

  const tilt = new Tilt(document.body);
  const fingers = new Fingers(canvas, solver, () => glassView, () => bodies.bodies.filter((body) => body.active));
  bodies.grabs = fingers.grabs;
  bodies.throws = fingers.throws;
  let timeScale = TIME_SCALE;
  fingers.timeScale = timeScale;
  const screens = new Screens(isHandheld);

  // On iOS the page may only ask for the motion sensors from a tap, so the first tap anywhere
  // asks (a note says so once the tank is showing). Until then the dial tilts the tank.
  const asksForSensors = tilt.needsPermission && isHandheld;
  let sensorsAsked = false;
  if (asksForSensors) {
    const ask = (): void => {
      if (sensorsAsked) return;
      sensorsAsked = true;
      window.removeEventListener('pointerup', ask);
      window.removeEventListener('touchend', ask);
      screens.hideToast();
      // (The request has to be made right inside the tap, before anything is waited for.)
      void tilt.enableSensors().then((result) => {
        if (result !== 'granted') screens.toast('Motion sensors are off, so use the dial to tilt the tank.');
      });
    };
    window.addEventListener('pointerup', ask);
    window.addEventListener('touchend', ask);
  }

  // ---- what is in the tank: the controls panel ---------------------------------------------

  const rockBody = (rock: number): number => characters.length + rock;
  // The rocks in the tank, in the order they went in: "one fewer" takes out the newest.
  const rocksInOrder = rocks.map((_, rock) => rock).filter((rock) => startPlaces[rockBody(rock)].active);
  const saveThings = (): void => {
    sessionStorage.setItem(THINGS_KEY, JSON.stringify({
      characters: characters.filter((_, index) => bodies.bodies[index].active).map((character) => character.id),
      rocks: rocksInOrder.length,
    }));
  };
  // Something put into the tank drops in from the top (against gravity), somewhere across it.
  const dropPlace = (radius: number, upright: boolean): BodyPlacement => {
    const up = tilt.gravity.clone().negate();
    if (up.lengthSq() < 1e-6) up.set(0, 1, 0);
    up.normalize();
    const low = new THREE.Vector3().setScalar(WALL + radius + 0.5);
    const high = grid.clone().subScalar(WALL + radius + 0.5).max(low);
    const position = new THREE.Vector3(
      THREE.MathUtils.lerp(low.x, high.x, Math.random()),
      THREE.MathUtils.lerp(low.y, high.y, Math.random()),
      THREE.MathUtils.lerp(low.z, high.z, Math.random()),
    ).addScaledVector(up, 1000).clamp(low, high);
    const quaternion = upright
      ? new THREE.Quaternion()
      : new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.random() * 6.3, Math.random() * 6.3, Math.random() * 6.3));
    return { position, quaternion };
  };
  const controls = new Controls({
    characters: characters.map((character, index) => ({ name: CHARACTER_NAMES[character.id], inTank: startPlaces[index].active })),
    rocks: rocksInOrder.length,
    maxRocks: rocks.length,
    scenes: SCENE_IDS.map((id) => ({ id, name: SCENES[id].name })),
    scene: SCENE,
    onScene: (id) => {
      saveThings();
      sessionStorage.setItem(SCENE_KEY, id);
      // (An address that names a scene would override the new choice, so it goes.)
      const address = new URL(location.href);
      address.searchParams.delete('scene');
      location.replace(address);
    },
    onCharacter: (index, inTank) => {
      bodies.setActive(index, inTank, inTank ? dropPlace(bodies.bodies[index].radius, true) : undefined);
      saveThings();
    },
    onRocks: (change) => {
      if (change > 0) {
        const rock = rocks.findIndex((_, candidate) => !bodies.bodies[rockBody(candidate)].active);
        if (rock >= 0) {
          rocks[rock].dry();
          bodies.setActive(rockBody(rock), true, dropPlace(bodies.bodies[rockBody(rock)].radius, false));
          rocksInOrder.push(rock);
        }
      } else {
        const rock = rocksInOrder.pop();
        if (rock !== undefined) bodies.setActive(rockBody(rock), false);
      }
      saveThings();
    },
    onRestart: () => {
      saveThings();
      location.reload();
    },
  });

  // ---- go ---------------------------------------------------------------------------------

  await renderer.compileComputeAsync(solver.computeNodes);
  await renderer.compileAsync(scene, camera);

  const info = backend.device.adapterInfo;
  hud.set('gpu', [info?.vendor, info?.architecture].filter(Boolean).join(' ') || 'unknown');
  hud.set('grid', `${grid.x} x ${grid.y} x ${grid.z}${LITE ? '  (lite)' : ''}  scene ${SCENE}`);
  hud.set('particles', `${particleCount} water + ${sandCount} sand + ${bodies.particleData.length / FLOATS_PER_PARTICLE} body  (${Math.round(1 / STEP_SECONDS)} steps/s)`);

  const up = new THREE.Vector3();
  const side = new THREE.Vector3();
  const SUN_REFERENCE = new THREE.Vector3(0.5, 0.8, 0.3).normalize();

  // Development only: lets the browser console inspect the running simulation.
  // Development only: lets the browser console inspect the running simulation, and `magnify`
  // shows part of the picture enlarged pixel for pixel, for checking fine detail.
  let drawLens: (() => void) | null = null;
  if (import.meta.env.DEV || DEV_MODE || TEST_HANDLE) {
    const lens = document.createElement('canvas');
    lens.style.cssText = 'position:fixed;left:0;top:0;z-index:10;image-rendering:pixelated;display:none';
    document.body.appendChild(lens);
    const lensContext = lens.getContext('2d');

    /** Enlarge the region (x, y, width, height), in CSS pixels of the view, by `scale`. Pass null to stop. */
    const magnify = (region: [number, number, number, number] | null, scale = 3): void => {
      if (!region || !lensContext) {
        lens.style.display = 'none';
        drawLens = null;
        return;
      }
      const density = canvas.width / canvas.clientWidth;
      const [x, y, width, height] = region.map((value) => Math.round(value * density));
      lens.width = width * scale;
      lens.height = height * scale;
      lens.style.width = `${lens.width / window.devicePixelRatio}px`;
      lens.style.height = `${lens.height / window.devicePixelRatio}px`;
      lens.style.display = 'block';
      lensContext.imageSmoothingEnabled = false;
      // Copied straight after each frame is drawn, while the frame is still readable.
      drawLens = () => lensContext.drawImage(canvas, x, y, width, height, 0, 0, lens.width, lens.height);
    };

    (window as unknown as Record<string, unknown>).__tank = { renderer, solver, tilt, fingers, water, sand, scene, camera, bodies, characters, rocks, screens, controls, magnify, floatsPerParticle: FLOATS_PER_PARTICLE, clock: devClock };
  }

  // ---- keeping up --------------------------------------------------------------------------
  // Phones differ enormously in speed and this cannot be tried on all of them, so the page
  // watches its own frame rate. If it falls behind it draws at a lower sharpness (the cheapest
  // thing to give up, and the least visible on a small screen), then runs the box's clock less
  // fast (a step at a time down to true time, each a quarter or a third fewer simulation steps
  // per frame), then lowers sharpness further; if it is still behind at the lowest, it
  // restarts once with a lighter simulation. It never steps
  // back up, so it cannot flicker between settings.
  let watched = 0;
  let watchedSeconds = 0;
  let settleFrames = 180; // ignore start-up, and the moment after each change
  let slowSpells = 0;
  const watchFrameRate = (dt: number): void => {
    // (Paused, in the background, or behind the loading screen, where the box is settling at
    // several times its normal speed: none of that is a measurement.)
    if (fixedSharpness || dt <= 0 || dt > 0.1 || document.hidden || screens.loadingShown) return;
    if (settleFrames > 0) {
      settleFrames--;
      return;
    }
    watched++;
    watchedSeconds += dt;
    if (watched < 120) return;
    const fps = watched / watchedSeconds;
    watched = 0;
    watchedSeconds = 0;
    // One slow spell is not enough to act on: a browser stalls for its own reasons (a tab
    // in the background, a busy moment), and giving up quality for good over that is wrong.
    slowSpells = fps >= SLOW_FPS ? 0 : slowSpells + 1;
    if (slowSpells < 2) return;
    slowSpells = 0;

    const next = SHARPNESS.find((step) => step < sharpness - 0.01);
    if (!fixedSpeed && timeScale > 1 && sharpness <= SHARPNESS[1] + 0.01) {
      timeScale = Math.max(1, timeScale - SLOWER_BY);
      fingers.timeScale = timeScale;
      hud.set('quality', `sharpness ${sharpness}, speed ${timeScale} (was ${fps.toFixed(0)} fps)`);
      settleFrames = 90;
    } else if (next !== undefined) {
      sharpness = next;
      renderer.setPixelRatio(sharpness);
      layout();
      hud.set('quality', `sharpness ${sharpness}, speed ${timeScale} (was ${fps.toFixed(0)} fps)`);
      settleFrames = 90;
    } else if (!LITE && forcedLite === null && fps < 40 && Math.abs(fps - 30) > 1.5) {
      // (A steady 30 is the device holding the page to half rate, as phones do to save power:
      // nothing is gained by simulating less.)
      sessionStorage.setItem(LITE_KEY, '1');
      location.reload();
    }
  };

  const presses = Array.from({ length: MAX_FINGERS }, () => ({ position: new THREE.Vector2(), previous: new THREE.Vector2(), radius: 0, reach: 0 }));
  const timer = new THREE.Timer();
  timer.connect(document);

  // ---- is this device quick enough for the full simulation? ---------------------------------
  // Timed here, behind "Tap to start": a few frames' worth of simulation steps, and how long
  // the graphics chip takes to finish them. (The best of three goes, after a warm-up, so one
  // hiccup does not decide it; and not at all in a background tab, which is slowed on purpose.)
  if (!LITE && forcedLite === null && !document.hidden) {
    const device = backend.device;
    const timeFrames = async (frames: number): Promise<number> => {
      const began = performance.now();
      for (let i = 0; i < frames; i++) solver.step(renderer, 2 * STEP_SECONDS);
      await device.queue.onSubmittedWorkDone();
      return (performance.now() - began) / frames;
    };
    await timeFrames(4);
    const perFrame = Math.min(await timeFrames(10), await timeFrames(10), await timeFrames(10));
    hud.set('sim', `${perFrame.toFixed(1)} ms a frame (lighter above ${SIM_TOO_SLOW_MS})`);
    if (perFrame > SIM_TOO_SLOW_MS && !document.hidden) {
      sessionStorage.setItem(LITE_KEY, '1');
      location.reload();
      return;
    }
  }

  renderer.setAnimationLoop(() => {
    timer.update();
    let dt = timer.getDelta() * devClock.speed; // (devClock: tests freeze the picture to look at it)
    // Behind the loading screen the box lets its contents settle, quickly, and then starts by
    // itself. (Settled means that much of the box's time has really been run: a slow device
    // cannot always fit the faster pace into each frame.)
    const settled = solver.stepCount * STEP_SECONDS >= START_SETTLE;
    const settleBoost = screens.loadingShown && !settled ? SETTLE_SPEED : 1;
    if (!thingsDropped && solver.stepCount * STEP_SECONDS >= THINGS_DROP_AT) {
      thingsDropped = true;
      startPlaces.forEach((place, index) => {
        if (place.active) bodies.setActive(index, true, place);
      });
    }
    if (screens.loadingShown && settled) {
      screens.hideLoading();
      reveal();
      controls.show();
      if (asksForSensors && !sensorsAsked && !TEST_HANDLE) screens.toast(`Tap the screen to let the ${particleCount === 0 && sandCount > 0 ? 'sand' : liquid} follow your phone.`, 0);
    }

    tilt.frameTurn = frameTurn;
    tilt.update(dt);
    fingers.update(dt);
    solver.gravity.value.copy(tilt.gravity).multiplyScalar(GRAVITY_CELLS);
    bodies.hold(dt * timeScale);
    bodies.beforeStep();
    solver.step(renderer, dt * timeScale * settleBoost);
    bodies.afterStep(renderer);
    things.forEach((thing, index) => {
      const body = bodies.bodies[index];
      thing.object.visible = body.active;
      thing.object.position.copy(body.position);
      thing.object.quaternion.copy(body.quaternion);
      casters[index].position.value.copy(body.active ? body.position : FAR_AWAY);
    });
    // Rocks get wet in water and dry off slowly out of it.
    rocks.forEach((rock, index) => {
      const body = bodies.bodies[characters.length + index];
      if (body.active) rock.update(body.inWater, dt);
    });
    if (tilt.gravity.lengthSq() > 1e-6) wallUp.value.copy(tilt.gravity).negate().normalize();
    // The sand's surface has to be worked out before the scene that contains it is drawn.
    if (sand) {
      // Where each fingertip is and how far in it has pushed, for the sharp dents in the sand.
      const toGlass = glassView.camera.z - glassView.centre.z;
      solver.fingers.forEach((finger, index) => {
        const press = presses[index];
        const radius = finger.radius.value as number;
        const depth = (finger.tip.value as THREE.Vector3).distanceTo(finger.base.value as THREE.Vector3);
        // (Things further behind the glass are drawn smaller.)
        const was = press.radius;
        press.radius = radius > 0 ? (radius * toGlass / (toGlass + depth)) / (2 * glassView.halfHeight) : 0;
        press.reach = depth + radius;
        // (A finger that has only just touched has no "before".)
        press.previous.copy(was > 0 ? press.position : fingers.ripples[index].position);
        press.position.copy(fingers.ripples[index].position);
      });
      // Marks fade once the box is turned so that pressed sand lets go.
      // (Which way sand falls on the screen: the screen's y runs downwards.)
      sand.fall.value.set(tilt.gravity.x, -tilt.gravity.y);
      sand.prepare(renderer, camera, presses, 1 - Math.exp(-dt * DENT_FADE * (1 - solver.dentHold)), dt);
    }
    // (With no liquid in the tank there is nothing for the liquid's passes to draw: about 4 ms
    // of a phone-shaped frame went on them in a tank of sand alone.)
    if (showBalls || particleCount === 0) {
      renderer.render(scene, camera);
    } else {
      // Keep the reflected sky level with the real world, and the sun a fixed way off overhead.
      up.copy(tilt.gravity).negate().normalize();
      side.copy(SUN_REFERENCE).addScaledVector(up, -SUN_REFERENCE.dot(up)).normalize();
      water.up.value.copy(up);
      water.sunDirection.value.copy(up).multiplyScalar(0.8).addScaledVector(side, 0.6).normalize();
      water.render(renderer, scene, camera, dt, fingers.ripples);
    }

    const g = tilt.gravity;
    hud.set('down', `${g.x.toFixed(2)} ${g.y.toFixed(2)} ${g.z.toFixed(2)}  (${tilt.source})`);
    drawLens?.();
    hud.frame(dt);
    watchFrameRate(dt);
  });
}

/** The scene for this start: the address's, else the one picked last in this tab, else the mixed tank. */
function pickScene(): SceneId {
  const asked = new URLSearchParams(location.search).get('scene') ?? sessionStorage.getItem(SCENE_KEY);
  return SCENE_IDS.find((id) => id === asked) ?? 'mixed';
}

/** What was in the tank last time in this tab (see THINGS_KEY), if anything was kept. */
function readThings(): { characters: string[]; rocks: number } | null {
  try {
    const kept = JSON.parse(sessionStorage.getItem(THINGS_KEY) ?? 'null');
    if (kept && Array.isArray(kept.characters) && typeof kept.rocks === 'number') return kept;
  } catch {
    // Unreadable: start as new.
  }
  return null;
}

boot().catch((error: unknown) => {
  // (Visitors get the message; the full trace is for dev mode.)
  const detail = error instanceof Error && DEV_MODE ? `\n${error.stack ?? ''}` : '';
  hud.error(error instanceof Error ? `${error.message}${detail}` : String(error));
});
