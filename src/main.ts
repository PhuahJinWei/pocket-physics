import * as THREE from 'three/webgpu';
import { uniform } from 'three/tsl';
import { FLOATS_PER_PARTICLE, FluidSolver, MAX_FINGERS, STEP_SECONDS, WALL } from './sim/FluidSolver';
import { Tilt } from './input/Tilt';
import { Fingers, type GlassView } from './input/Fingers';
import { DebugHud } from './ui/DebugHud';
import { WaterRenderer, WALL_LOOKS, tiledWallMaterial } from './render/WaterRenderer';
import { SandRenderer } from './render/SandRenderer';
import { RigidBodies } from './sim/RigidBodies';
import { loadCharacter, type CharacterId } from './characters/Character';
import { makeRock } from './objects/Rock';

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
// How full the container is with each material. Both squash under their own weight, so they
// look like less than this. `?water=` and `?sand=` in the URL override them (0 leaves one out).
const WATER_FILL = 0.36;
const SAND_FILL = 0.2;
const GRAVITY_CELLS = 220; // strength of 1 g, in cells per second squared
/**
 * How much faster than real time the box runs. Its gravity is far weaker than real gravity for
 * a box this small (the solver cannot follow anything faster per step), so at true speed things
 * fall as if the box were a metre tall. Running its clock fast is the same as stronger gravity,
 * and costs that many more steps per frame. `?speed=1` gives true time.
 */
/** How fast (per second) finger marks in sand fade once pressed sand has let go. */
const DENT_FADE = 3;
/** How long (seconds) the box runs behind the "Tap to start" screen before it waits there. */
const START_SETTLE = 5;
/** Test hook: scales the frame clock (0 freezes the box so a moment can be looked at). */
const devClock = { speed: 1 };
const fixedSpeed = Number(new URLSearchParams(location.search).get('speed')) || 0;
const TIME_SCALE = fixedSpeed ? Math.min(3, Math.max(0.5, fixedSpeed)) : 1;
/** What the clock drops to on a device that cannot keep up at full speed (see "keeping up"). */
const SLOWER_TIME_SCALE = 1;
const CAMERA_FOV = 28; // degrees; smaller = flatter, larger = deeper-looking box
/** The figures in the box: Chiikawa on its own. (`?characters=all` brings in all three.) */
const CHARACTERS: CharacterId[] = new URLSearchParams(location.search).get('characters') === 'all'
  ? ['chiikawa', 'hachiware', 'usagi']
  : ['chiikawa'];
/** The rocks' sizes (about half the longest side, in cells), one entry per rock. */
const ROCKS = LITE ? [2.2, 1.6] : [2.6, 1.8];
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
  const particleCount = Math.round(perUnitFill * fill('water', WATER_FILL));
  const sandCount = Math.round(perUnitFill * fill('sand', SAND_FILL));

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

  // The characters: loaded first, because their physics points go into the solver's buffers.
  // `?characters=0` leaves them out.
  const characters = query.get('characters') === '0'
    ? []
    : await Promise.all(CHARACTERS.map((id) => loadCharacter(id, CHARACTER_CELLS)));
  // Rocks: a few stones of different sizes to pick up and drop. `?rocks=0` leaves them out,
  // `?rocks=6` asks for six.
  const rockCount = query.get('rocks') === null ? ROCKS.length : THREE.MathUtils.clamp(Math.round(Number(query.get('rocks')) || 0), 0, 8);
  const rocks = Array.from({ length: rockCount }, (_, index) => makeRock(index + 1, ROCKS[index % ROCKS.length]));
  // Everything solid, figures first: each has a physics shape and something to draw.
  const things = [...characters, ...rocks];
  const bodies = new RigidBodies(
    things.map((thing) => thing.shape),
    [
      // Figures: spread across the width, high up, facing the glass; they drop into the water from there.
      ...characters.map((_, index) => ({
        position: new THREE.Vector3(
          WALL + (innerX * (index + 1)) / (characters.length + 1),
          WALL + innerY * 0.8,
          WALL + DEPTH_CELLS * 0.5,
        ),
        quaternion: new THREE.Quaternion(),
      })),
      // Rocks: in the gaps between and beside the figures, a little lower, each turned differently.
      ...rocks.map((_, index) => ({
        position: new THREE.Vector3(
          WALL + (innerX * (index + 0.5)) / Math.max(1, rocks.length),
          WALL + innerY * 0.62,
          WALL + DEPTH_CELLS * (0.35 + 0.3 * ((index * 0.618) % 1)),
        ),
        quaternion: new THREE.Quaternion().setFromEuler(new THREE.Euler(index * 1.3, index * 2.1, index * 0.7)),
      })),
    ],
    grid,
  );

  const solver = new FluidSolver({ grid, particleCount, sandCount, bodyParticles: bodies.particleData });
  bodies.attach(solver);
  for (const thing of things) scene.add(thing.object);
  // `?view=balls` shows the raw particles instead of the water surface.
  const showBalls = query.get('view') === 'balls';
  if (showBalls) scene.add(solver.mesh);
  const sand = solver.sandBuffer ? new SandRenderer(solver.sandBuffer, solver.sandCount, MAX_FINGERS) : null;
  const water = new WaterRenderer({
    particleBuffer: solver.particleBuffer,
    particleCount: solver.particleCount,
    maxRippleSources: MAX_FINGERS,
    sandMask: sand ? (coord, distance) => sand.maskAt(coord, distance) : undefined,
    sandAhead: sand ? (coord, distance) => sand.aheadAt(coord, distance) : undefined,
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
  // The contents start as neat blocks and take a moment to fall into place; keep that out of sight.
  canvas.style.opacity = '0';
  const reveal = (): void => {
    canvas.style.transition = 'opacity 0.5s';
    canvas.style.opacity = '1';
  };
  // (Behind "Tap to start" the picture waits until the contents have settled and stopped, so
  // nothing is seen dropping into place there.)
  setTimeout(() => {
    const waiting = !(document.getElementById('start') as HTMLElement).hidden;
    setTimeout(reveal, waiting ? START_SETTLE * 1000 - 1200 : 0);
  }, 1700);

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
  const hint = document.getElementById('hint') as HTMLElement;
  const fingers = new Fingers(canvas, solver, () => glassView, () => bodies.bodies);
  bodies.grabs = fingers.grabs;
  bodies.throws = fingers.throws;
  let timeScale = TIME_SCALE;
  fingers.timeScale = timeScale;
  // The hint has done its job once anything has been touched, or after a while.
  const dropHint = (): void => hint.classList.add('gone');
  window.addEventListener('pointerdown', dropHint, { once: true });
  window.addEventListener('keydown', dropHint, { once: true });
  setTimeout(dropHint, 8000);

  const start = document.getElementById('start') as HTMLElement;
  if (tilt.needsPermission && isHandheld) {
    start.hidden = false;
    (document.getElementById('start-button') as HTMLElement).addEventListener('click', async () => {
      // The permission request has to be the first thing in the tap handler.
      const result = await tilt.enableSensors();
      start.hidden = true;
      if (result !== 'granted') hud.notice(`Motion sensors ${result}. Using the on-screen joystick instead.`);
    });
  }

  // ---- go ---------------------------------------------------------------------------------

  await renderer.compileComputeAsync(solver.computeNodes);
  await renderer.compileAsync(scene, camera);

  const info = backend.device.adapterInfo;
  hud.set('gpu', [info?.vendor, info?.architecture].filter(Boolean).join(' ') || 'unknown');
  hud.set('grid', `${grid.x} x ${grid.y} x ${grid.z}${LITE ? '  (lite)' : ''}`);
  hud.set('particles', `${particleCount} water + ${sandCount} sand + ${bodies.particleData.length / FLOATS_PER_PARTICLE} body  (${Math.round(1 / STEP_SECONDS)} steps/s)`);

  const up = new THREE.Vector3();
  const side = new THREE.Vector3();
  const SUN_REFERENCE = new THREE.Vector3(0.5, 0.8, 0.3).normalize();

  // Development only: lets the browser console inspect the running simulation.
  // Development only: lets the browser console inspect the running simulation, and `magnify`
  // shows part of the picture enlarged pixel for pixel, for checking fine detail.
  let drawLens: (() => void) | null = null;
  if (import.meta.env.DEV || DEV_MODE) {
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

    (window as unknown as Record<string, unknown>).__tank = { renderer, solver, tilt, fingers, water, sand, scene, camera, bodies, characters, magnify, floatsPerParticle: FLOATS_PER_PARTICLE, clock: devClock };
  }

  // ---- keeping up --------------------------------------------------------------------------
  // Phones differ enormously in speed and this cannot be tried on all of them, so the page
  // watches its own frame rate. If it falls behind it draws at a lower sharpness (the cheapest
  // thing to give up, and the least visible on a small screen), then runs the box's clock a
  // little less fast (a sixth fewer steps per frame), then lowers sharpness further; if it is
  // still behind at the lowest, it restarts once with a lighter simulation. It never steps
  // back up, so it cannot flicker between settings.
  let watched = 0;
  let watchedSeconds = 0;
  let settleFrames = 180; // ignore start-up, and the moment after each change
  let slowSpells = 0;
  const watchFrameRate = (dt: number): void => {
    if (fixedSharpness || dt <= 0 || dt > 0.1 || document.hidden) return; // paused or in the background: not a measurement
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
    if (!fixedSpeed && timeScale > SLOWER_TIME_SCALE && sharpness <= SHARPNESS[1] + 0.01) {
      timeScale = SLOWER_TIME_SCALE;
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

  let ranSeconds = 0;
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
    // Behind "Tap to start" the box lets its contents settle, then waits: nothing should be
    // going on in there before the person has started it.
    ranSeconds += dt;
    if (!start.hidden && ranSeconds > START_SETTLE) dt = 0;

    tilt.frameTurn = frameTurn;
    tilt.update(dt);
    fingers.update(dt);
    solver.gravity.value.copy(tilt.gravity).multiplyScalar(GRAVITY_CELLS);
    bodies.hold(dt * timeScale);
    bodies.beforeStep();
    solver.step(renderer, dt * timeScale);
    bodies.afterStep(renderer);
    things.forEach((thing, index) => {
      thing.object.position.copy(bodies.bodies[index].position);
      thing.object.quaternion.copy(bodies.bodies[index].quaternion);
      casters[index].position.value.copy(bodies.bodies[index].position);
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
    if (showBalls) {
      renderer.render(scene, camera);
    } else {
      // Keep the reflected sky level with the real world, and the sun a fixed way off overhead.
      up.copy(tilt.gravity).negate().normalize();
      side.copy(SUN_REFERENCE).addScaledVector(up, -SUN_REFERENCE.dot(up)).normalize();
      water.up.value.copy(up);
      water.sunDirection.value.copy(up).multiplyScalar(0.8).addScaledVector(side, 0.6).normalize();
      water.render(renderer, scene, camera, dt, fingers.ripples);
    }

    if (tilt.source === 'sensor') hint.hidden = true;
    const g = tilt.gravity;
    hud.set('down', `${g.x.toFixed(2)} ${g.y.toFixed(2)} ${g.z.toFixed(2)}  (${tilt.source})`);
    drawLens?.();
    hud.frame(dt);
    watchFrameRate(dt);
  });
}

boot().catch((error: unknown) => {
  hud.error(error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error));
});
