// The smoothing pass that turns a picture of separate particle-balls into one continuous
// surface. Used for both the water and the sand.
//
// It works on a "distance" image: the red channel of each pixel holds how far the nearest
// particle surface is from the camera, or zero where there is none.

import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';

/* eslint-disable @typescript-eslint/no-explicit-any */
type N = any;
const { Fn, uv, texture, select, float, vec2, vec4, exp, max } = TSL as N;

/** Blur taps on each side of the centre pixel. */
const BLUR_TAPS = 5;
/** Outline tidy-up: a covered pixel is emptied when less than this share of its neighbours is covered. */
const OUTLINE_TRIM_BELOW = 0.3;

export interface DepthBlurOptions {
  /**
   * Depth difference (cells) beyond which two pixels are treated as different surfaces and not
   * blended. Small keeps separate things crisp (water in front of water further back); large
   * melts a slope seen at a shallow angle into one surface instead of a staircase of balls.
   */
  depthSigma?: number;
  /**
   * Also smooth the green and blue channels (extra per-particle values travelling with the
   * surface), using the same weights as the distance.
   */
  carryExtras?: boolean;
  /**
   * An empty pixel is filled in when more than this share of its neighbours is covered.
   * Lower closes up ragged notches more eagerly; higher keeps real holes open.
   */
  fillAbove?: number;
}

/**
 * A full-screen material that blurs `source` along one axis, ignoring empty pixels and pixels
 * at a clearly different depth.
 *
 * It also tidies the outline. The raw outline is the ragged edge of individual particles, so a
 * pixel takes the side of the clear majority around it: an empty notch surrounded by material
 * is filled in, and a thin spike sticking out into empty space is trimmed off.
 *
 * @param texel  Uniform holding the size of one pixel of `source`, as a fraction of the image.
 * @param dx,dy  Blur direction: (1, 0) for horizontal, (0, 1) for vertical.
 * @param stride Pixels between taps: 2 gives a wide blur, 1 a fine one.
 */
export function depthBlurMaterial(
  source: THREE.Texture,
  texel: N,
  dx: number,
  dy: number,
  stride: number,
  options: DepthBlurOptions = {},
): THREE.NodeMaterial {
  const depthSigma = options.depthSigma ?? 0.9;
  const carry = options.carryExtras ?? false;
  const fillAbove = options.fillAbove ?? 0.6;

  const material = new THREE.NodeMaterial();
  const step: N = texel.mul(vec2(dx * stride, dy * stride));

  material.fragmentNode = Fn(() => {
    const coord: N = uv();
    const centreTexel = texture(source, coord).toVar();
    const centre = centreTexel.r.toVar();

    const sum = centre.toVar();
    const weightSum = float(1).toVar();
    const coveredWeight = float(0).toVar();
    const coveredSum = float(0).toVar();
    // The same two running totals for the extra channels.
    const extraSum = centreTexel.gb.toVar();
    const coveredExtra = vec2(0).toVar();
    let totalWeight = 0;

    for (let i = 1; i <= BLUR_TAPS; i++) {
      const spatial = Math.exp(-(i * i) / (2 * (BLUR_TAPS * 0.6) ** 2));
      for (const side of [-1, 1]) {
        const tap = texture(source, coord.add(step.mul(i * side))).toVar();
        const sample = tap.r;
        const isCovered = sample.greaterThan(0).select(1.0, 0.0).toVar();
        const diff = sample.sub(centre);
        const weight = exp(diff.mul(diff).mul(-1 / (2 * depthSigma ** 2))).mul(spatial).mul(isCovered).toVar();
        sum.addAssign(sample.mul(weight));
        weightSum.addAssign(weight);

        coveredWeight.addAssign(isCovered.mul(spatial));
        coveredSum.addAssign(sample.mul(isCovered).mul(spatial));

        if (carry) {
          extraSum.addAssign(tap.gb.mul(weight));
          coveredExtra.addAssign(tap.gb.mul(isCovered).mul(spatial));
        }
        totalWeight += spatial;
      }
    }

    const coveredShare = coveredWeight.div(totalWeight);
    const trimmed = coveredShare.lessThan(OUTLINE_TRIM_BELOW);
    const fillIn = coveredShare.greaterThan(fillAbove);
    const smoothed = select(trimmed, 0, sum.div(weightSum));
    const filled = select(fillIn, coveredSum.div(max(coveredWeight, 0.0001)), 0);
    const distance = select(centre.greaterThan(0), smoothed, filled);

    if (!carry) return vec4(distance, 0, 0, 1);

    const extras = select(centre.greaterThan(0), extraSum.div(weightSum), coveredExtra.div(max(coveredWeight, 0.0001)));
    return vec4(distance, extras, 1);
  })();

  material.depthTest = false;
  material.depthWrite = false;
  return material;
}
