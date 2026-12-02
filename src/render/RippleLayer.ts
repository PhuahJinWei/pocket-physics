// Fine surface ripples: the rings a tap sends out.
//
// The particles are about a millimetre across, far too coarse to carry delicate rings, so the
// rings live in their own small 2D simulation laid over the screen. Each pixel stores a ripple
// height and how fast it is changing; every step each pixel is pulled towards the average of
// its neighbours, which is all it takes for disturbances to travel outwards as waves.
//
// The water renderer then tilts the surface by the slope of this height map, so the rings bend
// the view of the bottom and catch the light. They only exist where there is water: on dry
// pixels the ripple is damped away, so rings die at the water's edge.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const { Fn, uniform, uv, texture, vec2, vec4, dot, exp } = TSL as N;

/**
 * This long (seconds) after the last touch the rings are gone: the steepest slope left in the
 * map is then about a hundred-thousandth of what a finger made (measured: a ten-thousandth by
 * 28 seconds, falling tenfold every ten). The map is laid flat and left alone until the next
 * touch, since most of the time nobody is touching the water at all.
 */
const GONE_AFTER = 45;

/** Ripple map resolution along the short edge of the screen. Also sets how fast rings travel. */
const SHORT_SIDE_PIXELS = 128;
/** Wave stiffness per pass; must stay below 2 for the simulation to remain stable. */
const STIFFNESS = 1.6;
/** Fraction of the ripple kept per pass. Lower makes rings fade sooner. */
const KEEP = 0.9985;
/** Size of the disturbance a finger makes, in ripple-map pixels. */
const SOURCE_RADIUS = 3.2;
/** The simulation runs in pairs of passes at this rate, whatever the screen refresh rate. */
const PAIRS_PER_SECOND = 60;

export interface RippleSource {
  /** Position on screen: x from 0 (left) to 1 (right), y from 0 (top) to 1 (bottom). */
  position: THREE.Vector2;
  /** Push for this frame. Negative presses the surface down, positive lifts it. */
  strength: number;
}

export class RippleLayer {
  /** The current ripple map: red = height, green = rate of change. */
  readonly target: THREE.RenderTarget;

  private readonly scratch: THREE.RenderTarget;
  private readonly firstPass: THREE.NodeMaterial;
  private readonly secondPass: THREE.NodeMaterial;
  private readonly quad = new THREE.QuadMesh(new THREE.NodeMaterial());

  /** Size of one ripple-map pixel, as a fraction of the screen. */
  private readonly texel = uniform(new THREE.Vector2(1, 1));
  private readonly sources: { position: N; strength: N }[];
  private pendingSeconds = 0;
  /** Seconds since a finger last disturbed the water, and whether the map has been laid flat since (see GONE_AFTER). */
  private quietFor = Infinity;
  private flat = false;
  private readonly flatten: THREE.NodeMaterial;

  /**
   * @param waterDepth Smoothed water-distance buffer; zero wherever there is no water.
   * @param maxSources How many fingers can disturb the surface at once.
   */
  constructor(waterDepth: THREE.Texture, maxSources: number) {
    const options = {
      type: THREE.HalfFloatType,
      magFilter: THREE.LinearFilter,
      minFilter: THREE.LinearFilter,
      depthBuffer: false,
    };
    this.target = new THREE.RenderTarget(1, 1, options);
    this.scratch = new THREE.RenderTarget(1, 1, options);

    this.sources = Array.from({ length: maxSources }, () => ({
      position: uniform(new THREE.Vector2()),
      strength: uniform(0),
    }));

    // Two passes per update, target -> scratch -> target, so `target` is always the latest.
    this.firstPass = this.stepMaterial(this.target.texture, waterDepth, true);
    this.secondPass = this.stepMaterial(this.scratch.texture, waterDepth, false);
    this.flatten = new THREE.NodeMaterial();
    this.flatten.fragmentNode = vec4(0, 0, 0, 1);
    this.flatten.depthTest = false;
    this.flatten.depthWrite = false;
  }

  setSize(width: number, height: number): void {
    const scale = SHORT_SIDE_PIXELS / Math.min(width, height);
    const w = Math.max(2, Math.round(width * scale));
    const h = Math.max(2, Math.round(height * scale));
    this.target.setSize(w, h);
    this.scratch.setSize(w, h);
    this.texel.value.set(1 / w, 1 / h);
  }

  /** Advance the ripples. `sources` are this frame's finger disturbances. */
  update(renderer: THREE.WebGPURenderer, dt: number, sources: readonly RippleSource[]): void {
    const touched = sources.some((source) => source !== undefined && source.strength !== 0);
    this.quietFor = touched ? 0 : this.quietFor + dt;
    if (this.quietFor > GONE_AFTER) {
      if (!this.flat) {
        for (const target of [this.scratch, this.target]) {
          renderer.setRenderTarget(target);
          this.quad.material = this.flatten;
          this.quad.render(renderer);
        }
        this.flat = true;
      }
      this.pendingSeconds = 0;
      return;
    }
    this.flat = false;

    this.pendingSeconds = Math.min(this.pendingSeconds + dt, 2 / PAIRS_PER_SECOND);
    const pairs = Math.floor(this.pendingSeconds * PAIRS_PER_SECOND + 0.05);
    this.pendingSeconds = Math.max(0, this.pendingSeconds - pairs / PAIRS_PER_SECOND);

    this.sources.forEach((source, index) => {
      const input = sources[index];
      source.strength.value = input ? input.strength : 0;
      if (input) source.position.value.copy(input.position);
    });

    for (let i = 0; i < pairs; i++) {
      renderer.setRenderTarget(this.scratch);
      this.quad.material = this.firstPass;
      this.quad.render(renderer);

      renderer.setRenderTarget(this.target);
      this.quad.material = this.secondPass;
      this.quad.render(renderer);

      // A finger's push for this frame is applied once, not once per pass pair.
      for (const source of this.sources) source.strength.value = 0;
    }
  }

  /**
   * Shader expression for how much the ripples tilt the surface at screen position `coord`:
   * the slope of the height map, as (towards screen-right, towards screen-up).
   */
  slope(coord: N): N {
    const map = this.target.texture;
    const dx = vec2(this.texel.x, 0);
    const dy = vec2(0, this.texel.y);
    return vec2(
      texture(map, coord.add(dx)).r.sub(texture(map, coord.sub(dx)).r),
      // Texture y runs downwards, so "up" is towards smaller y.
      texture(map, coord.sub(dy)).r.sub(texture(map, coord.add(dy)).r),
    );
  }

  private stepMaterial(source: THREE.Texture, waterDepth: THREE.Texture, addSources: boolean): THREE.NodeMaterial {
    const material = new THREE.NodeMaterial();

    material.fragmentNode = Fn(() => {
      const coord: N = uv();
      const here = texture(source, coord);
      const height = here.r.toVar();
      const rate = here.g.toVar();

      const dx = vec2(this.texel.x, 0);
      const dy = vec2(0, this.texel.y);
      const average = texture(source, coord.add(dx)).r
        .add(texture(source, coord.sub(dx)).r)
        .add(texture(source, coord.add(dy)).r)
        .add(texture(source, coord.sub(dy)).r)
        .mul(0.25);

      rate.addAssign(average.sub(height).mul(STIFFNESS));
      rate.mulAssign(KEEP);

      if (addSources) {
        for (const finger of this.sources) {
          const offset = coord.sub(finger.position).div(this.texel);
          rate.addAssign(finger.strength.mul(exp(dot(offset, offset).mul(-1 / SOURCE_RADIUS ** 2))));
        }
      }

      height.addAssign(rate);
      // A very slow pull back to level, so the map cannot drift away from zero over time.
      height.mulAssign(0.999);

      // No water here: let the ripple die out instead of travelling across dry glass.
      const wet = texture(waterDepth, coord).r.greaterThan(0).select(1.0, 0.8);
      return vec4(height.mul(wet), rate.mul(wet), 0, 1);
    })();

    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }
}
