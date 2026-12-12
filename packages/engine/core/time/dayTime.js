// 'HH:MM' <-> day fraction, and where the sun is at a time of day. Pure functions.
// Clock-time conversion (pure functions): the calendar's time of day `timeOfDay` is the fraction of a day, 0-1, and 'HH:MM' is just another way to write it. engine.calendar timers, npc schedules and music conditions all use it.
import { codedError } from '../base/errorHints.js';
const DEG = Math.PI / 180;
/** 'HH:MM' or 0-1 (a number, or text such as '0.25' from a URL) -> fraction of a day, 0-1 (hoursPerDay = hours in a day, default 24) */
export function parseClock(v, hoursPerDay = 24) {
  let t;
  if (typeof v === 'number' || !String(v).includes(':')) t = typeof v === 'string' && !v.trim() ? NaN : +v;
  else { const [h, m = 0] = String(v).split(':').map(Number); t = (h + m / 60) / hoursPerDay; }
  // every clock time passes here (URL ?time=, calendar / sky options, schedules, timers): a NaN let through blacked out the sun and the frame
  if (!Number.isFinite(t) || t < 0) throw codedError('clock-time', `clock time ${JSON.stringify(v)} is not a time of day: write 'HH:MM' ('18:30') or a fraction of the day 0-1 (0.75)`);
  return t;
}
/** Is time t (0-1) inside the window [from, to)? (from and to are 'HH:MM' or 0-1; from > to wraps past midnight). calendar.add({ between }) and the audio rule condition { time: [from, to] } both use it */
export function inRange(t, from, to, hoursPerDay = 24) { return inFrac(t, parseClock(from, hoursPerDay), parseClock(to, hoursPerDay)); }
export const inFrac = (t, a, b) => (a <= b ? t >= a && t < b : t >= a || t < b);
/** Where the sun is on its circle at time t (0-1), radians: 0 at 06:00, PI / 2 at noon */
export const sunAngle = t => (t - 0.25) * Math.PI * 2;
/**
 * The one sun height: sine of the sun's elevation at time of day t (0-1): -1 at midnight, 0 on the horizon, 1 at noon (the sun is due south / north at t = 0.5).
 * The calendar's daylight and isDay (gameplay) and the sky's sun both read it, so what is drawn and what the game rules see never disagree.
 * latitude: degrees, -90 to 90 (0 = the equator); axisTilt: degrees, how far the sun's declination swings over the year (0 = no seasons in the sun);
 * year: the fraction of the year, 0-1, from the equinox that starts the first season (the summer solstice of the northern hemisphere is at 0.25, the winter one at 0.75).
 * The defaults (the equator at the equinox, 06:00 sunrise and 18:00 sunset on every day) give exactly the old sine of the day, bit for bit.
 */
export function sunHeightAt(t, latitude = 0, axisTilt = 0, year = 0) {
  const lat = latitude * DEG, dec = axisTilt * DEG * Math.sin(year * Math.PI * 2);
  return Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.sin(sunAngle(t));
}
/** Fraction of a day 0-1 -> 'HH:MM' */
export function formatClock(t, hoursPerDay = 24) {
  // whole minutes with a hair of slack: 0.3 * 24 * 60 is 431.99999999999994 in floats, and flooring that showed 07:11 for 07:12
  const all = Math.floor(t * hoursPerDay * 60 + 1e-6), h = Math.floor(all / 60), m = all % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
}
