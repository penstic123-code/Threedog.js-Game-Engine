// 太阳高度：一个函数（core/time/dayTime.js sunHeightAt），日历的 daylight/isDay 和天空的太阳都读它。
// 默认（赤道、轴倾角 0）必须和原来的"6 点升 18 点落的正弦"逐位相同；纬度 60 度冬至白天短。
import { sunHeightAt, sunAngle } from '../../core/time/dayTime.js';

/** Hours of the day with the sun up, sampled each minute */
const dayHours = (lat, tilt, year) => { let n = 0; for (let m = 0; m < 1440; m++) if (sunHeightAt(m / 1440, lat, tilt, year) > 0) n++; return n / 60; };

export const specs = [
  {
    name: '[guard] sun height: the defaults give the old sine of the day bit for bit, whatever the year',
    url: '/tests/threads/',
    async run({ check }) {
      let bad = 0;
      for (let i = 0; i <= 2000; i++) { const t = i / 2000; if (!Object.is(sunHeightAt(t), Math.sin(sunAngle(t))) || !Object.is(sunHeightAt(t, 0, 0, i / 2000), Math.sin(sunAngle(t)))) bad++; }
      check('2001 times of day: defaults equal Math.sin(sunAngle(t)) exactly', bad === 0, `${bad} differ`);
    },
  },
  {
    name: 'sun height: at latitude 60 the winter day is under 7 hours and the summer day over 17; the equator stays at 12; the southern hemisphere is the other way round',
    url: '/tests/threads/',
    async run({ check }) {
      const tilt = 23.44, winter = dayHours(60, tilt, 0.75), summer = dayHours(60, tilt, 0.25), equator = dayHours(0, tilt, 0.75), equinox = dayHours(60, tilt, 0);
      check('latitude 60, winter solstice: under 7 hours of sun', winter < 7, String(winter));
      check('latitude 60, summer solstice: over 17 hours', summer > 17, String(summer));
      check('the equator has 12 hours in winter, and 60 degrees has 12 at the equinox', Math.abs(equator - 12) < 0.1 && Math.abs(equinox - 12) < 0.1, `${equator} ${equinox}`);
      check('latitude -60 at the northern winter has the long day', dayHours(-60, tilt, 0.75) > 17, String(dayHours(-60, tilt, 0.75)));
      check('noon is the highest point: 90 - lat + declination above the horizon', Math.abs(Math.asin(sunHeightAt(0.5, 60, tilt, 0.25)) * 180 / Math.PI - (90 - 60 + tilt)) < 1e-9, '');
    },
  },
  {
    name: 'sun height: the calendar reads it (latitude, axisTilt, season) and the sky draws the same height',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.timeline.skip(); engine.dev.halt();
        const cal = engine.calendar, hours = () => { let n = 0; for (let m = 0; m < 96; m++) { cal.timeOfDay = m / 96; if (cal.isDay) n += 0.25; } return n; };
        const out = {};
        cal.day = 22; cal.timeOfDay = 0.1; engine.dev.step(0.05, { render: false });
        out.seasonDays = cal._ends.at(-1);
        out.defHours = hours();   // no latitude, no tilt: 12 h
        cal.latitude = 60; cal.axisTilt = 23.44;
        cal.day = 22;   // 4 seasons x 7 days: day 22 is the middle of the winter
        out.winter = hours();
        cal.day = 8;
        out.summer = hours();
        cal.day = 22; cal.timeOfDay = 0.5; engine.dev.step(0.05, { render: false });
        out.same = engine.sky ? Math.abs(engine.sky.sunHeight - cal.sunHeight) < 1e-12 : null;
        out.daylight = cal.daylight === Math.max(0, cal.sunHeight);
        return out;
      });
      check('default calendar: 12 hours of sun', r.defHours === 12, JSON.stringify(r));
      check('latitude 60 with a tilt: winter under 7 hours, summer over 17', r.winter < 7 && r.summer > 17, JSON.stringify(r));
      check('the sky draws the calendar\'s sun height; daylight is its positive part', r.same !== false && r.daylight, JSON.stringify(r));
    },
  },
];
