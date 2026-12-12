// @ts-check
// The nine named camera positions (also in ../../shots.json as points) and the four times of day. Metres, plan.js axes (x east, y up, z south).
// Each view has a default time (the one it is meant to be seen at); ?time= overrides it.

/** Times of day: HH:MM that give the sun elevation in the name. The sky puts the sun at sin(angle) = sin((t - 0.25) * 2 pi) on a tilted orbit (modules/sky/frame.js,
 *  orbit tilt 0.45 / sway 0.8), so the elevation is asin(sin(angle) / |(0.8 cos(angle), sin(angle), 0.45)|): 15:44 -> 34.9 deg, 17:31 -> 7.9, 18:15 -> -4.1, 19:15 -> -20.0.
 *  describe().showcaseInn.sunElevationDeg reads the real elevation back from the sky so a change of the orbit shows up. */
export const TIMES = {
  afternoon: { clock: '15:44', elevationDeg: 35 },
  golden: { clock: '17:31', elevationDeg: 8 },
  blue: { clock: '18:15', elevationDeg: -4 },
  night: { clock: '19:15', elevationDeg: -20 },
};

/** ?time=loop: the clock runs from `from` to `to` in `seconds` of real time and starts over, so the sky, the lamps' dusk fade and the exposure can be watched changing (design 2.2) */
export const LOOP = { from: '17:00', to: '20:30', seconds: 180 };

/** The far_layers camera stands at the west window of the upper corridor and looks west through the gap between the two houses opposite.
 *  Four layers at 30, 150, 800 and 2500 m, each 13 degrees wide, side by side at these angles (degrees to the south of straight west). */
export const FAR = {
  pos: [-0.1, 5.7, 0.8],
  layers: [{ name: 'facade_d30', d: 30, deg: -21 }, { name: 'facade_d150', d: 150, deg: -7 }, { name: 'facade_d800', d: 800, deg: 7 }, { name: 'facade_d2500', d: 2500, deg: 21 }],
};

/** @type {Record<string, { position: number[], lookAt: number[], fov: number, time: keyof typeof TIMES, about: string }>} */
export const VIEWS = {
  lobby_sunpatch: { position: [12.2, 1.7, 0.2], lookAt: [4.5, 0.6, -4.6], fov: 75, time: 'golden', about: 'lobby from the south-east corner, 1.7 m, looking west-north-west across the sun patches on the floor (the low sun lands on the floor 6-12 m east of the windows) to the windows' },
  hearth: { position: [11.0, 1.5, -1.2], lookAt: [3.0, 1.0, -5.5], fov: 70, time: 'blue', about: 'fireplace corner: armchairs, floor lamp, the fire' },
  stair_gallery: { position: [17.5, 1.5, 5.5], lookAt: [14.8, 5.2, 0.8], fov: 65, time: 'golden', about: 'from the foot of the stair looking up at the gallery deck and the roof frame' },
  corridor_depth: { position: [16.2, 5.5, 0.8], lookAt: [0.4, 5.3, 0.8], fov: 60, time: 'night', about: 'east end of the upper corridor looking west along six doors to the end window' },
  room_basin: { position: [3.9, 5.5, 2.4], lookAt: [2.5, 4.7, 7.0], fov: 70, time: 'afternoon', about: 'inside the guest room: copper basin, bed, small window' },
  table_closeup: { position: [10.2, 1.65, -5.2], lookAt: [11.3, 1.1, -5.6], fov: 50, time: 'night', about: '0.6 m above the bar: pewter cups, bottles, oil lamp' },
  street_dusk: { position: [-16, 1.7, -6], lookAt: [0, 3.5, -0.5], fov: 55, time: 'blue', about: 'across the street: facade, lit windows, chimney, the layers behind' },
  courtyard_haze: { position: [31.5, 1.7, 0.0], lookAt: [26, 2.2, 5.5], fov: 55, time: 'golden', about: 'courtyard looking into the evening sun through the pergola' },
  far_layers: { position: FAR.pos, lookAt: [-100, 5.7, 0.8], fov: 70, time: 'afternoon', about: 'out of the corridor window to the four far layers (30, 150, 800, 2500 m)' },
};
export const VIEW_NAMES = Object.keys(VIEWS);
