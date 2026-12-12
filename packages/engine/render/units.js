// Light units, declared once for 3.x and 3dog.native (design: docs/plans/native/2026-12-08-light-environment-design.md §2).
//
// Scene unit: scene value 1.0 = UNIT physical units (1000 lux of illuminance, 1000 cd/m2 of luminance, 1000 cd of intensity).
// Why 1000: half floats top out at 65504; a clear sky is about 5-10 thousand cd/m2 (5-10 here), a sun about 1e5 lux (100 here),
// a 800 lm lamp is about 64 cd (0.064 here, far above half-float precision). three's lights are already physical since r155
// (DirectionalLight = lux, Point/SpotLight = cd), so a light's `intensity` is written in scene units through these functions.
//
// Exposure is expressed as EV100 (Filament's formula, Lagarde & de Rousiers 2014 "Moving Frostbite to PBR"):
//   exposure = 1 / (1.2 * 2^EV100)   applied to luminance in cd/m2; with scene units the multiplier is UNIT / (1.2 * 2^EV100).
// The auto exposure (exposureCore.js) stays the default; EV100 is the way to ask for a fixed one.

import { codedError } from '../core/base/errorHints.js';

/** Physical units per scene unit (lux, cd/m2 and cd alike). */
export const UNIT = 1000;

/** Illuminance in lux -> scene units (what a DirectionalLight's intensity takes). */
export const lux = x => x / UNIT;
/** Luminous intensity in candela -> scene units (what Point/SpotLight's intensity takes). */
export const cd = x => x / UNIT;
/** Luminous flux of an isotropic point light in lumen -> scene units (cd = lm / 4pi). */
export const lm = x => x / (4 * Math.PI) / UNIT;

/** Scene units -> physical units (the inverse of lux / cd). */
export const toPhysical = x => x * UNIT;

/** Reflected-light calibration constant of Filament's exposure: the sensor sees 1/1.2 of the luminance that gives mid-range. */
const EXPOSURE_K = 1.2;

/** EV100 (ISO 100) -> multiplier for a luminance in scene units. EV 15 (clear sun) = 0.0254. */
export const ev100ToExposure = ev => UNIT / (EXPOSURE_K * 2 ** ev);
/** Inverse of ev100ToExposure. */
export const exposureToEv100 = exposure => Math.log2(UNIT / (EXPOSURE_K * exposure));

/**
 * Colour of a black body at `K` kelvin as linear sRGB (Rec.709 primaries, D65), scaled so its luminance Y is 1: the colour of a flame or a lamp, whose
 * brightness is written separately in lumens (`color` x `lm`). Range 1667-25000 K, the span of Kim et al.'s fit; a flame is 1850-2000 K, a tungsten
 * bulb 2700 K, daylight 6500 K.
 * Source: Kim, Kim, Choi, Kim, Kim 2002, "Design of Advanced Color Temperature Control System for HDTV Applications" (J. Korean Phys. Soc. 41), cubic
 * fit of the Planckian locus x(T) and y(x) in CIE 1931 (the formulas of Wikipedia "Planckian locus", Approximation); checked against the CIE table in
 * tests/specs/light-kelvin.mjs. xy -> XYZ with Y = 1 -> linear sRGB by the standard matrix. A negative channel (a colour outside sRGB) is clamped to 0.
 * @param {number} K
 * @returns {[number, number, number]}
 */
export function kelvin(K) {
  if (!(K >= 1667 && K <= 25000)) throw codedError('units-kelvin', `units.kelvin(${K}): the black-body fit covers 1667 to 25000 K`, RangeError);
  const t = 1 / K;
  const x = K <= 4000 ? -0.2661239e9 * t ** 3 - 0.2343589e6 * t ** 2 + 0.8776956e3 * t + 0.179910
    : -3.0258469e9 * t ** 3 + 2.1070379e6 * t ** 2 + 0.2226347e3 * t + 0.240390;
  const y = K <= 2222 ? -1.1063814 * x ** 3 - 1.34811020 * x ** 2 + 2.18555832 * x - 0.20219683
    : K <= 4000 ? -0.9549476 * x ** 3 - 1.37418593 * x ** 2 + 2.09137015 * x - 0.16748867
      : 3.0817580 * x ** 3 - 5.87338670 * x ** 2 + 3.75112997 * x - 0.37001483;
  const X = x / y, Z = (1 - x - y) / y;   // Y = 1
  return /** @type {[number, number, number]} */ ([3.2404542 * X - 1.5371385 - 0.4985314 * Z, -0.9692660 * X + 1.8760108 + 0.0415560 * Z, 0.0556434 * X - 0.2040259 + 1.0572252 * Z].map(c => Math.max(0, c)));
}
