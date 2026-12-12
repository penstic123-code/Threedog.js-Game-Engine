// Showcase inn readout expectations (examples/showcase-inn/expect.mjs): each formula against a value worked out by hand, in Node (the page is only the runner's door).
import { inverseSquare, beer, fogTransmittance, fresnel, aerial, sunShadeRatio, skyOnSurface, henyeyGreenstein, lightAt, expected } from '../../examples/showcase-inn/expect.mjs';

const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.abs(b);

export const specs = [{
  name: '展示客栈期望值：平方反比、Beer、菲涅耳、墙面天光各对手算例；M1 和 M7 的结构',
  url: '/showcase-inn.html',
  async run({ check }) {
    // inverse square: a 100 cd lamp, 2 m away, surface turned 60 degrees from the ray: 100 * 0.5 / 4 = 12.5; twice as far is a quarter
    check('平方反比 100 cd、2 m、cos60 = 12.5', near(inverseSquare(100, 2, 0.5), 12.5, 1e-12), `${inverseSquare(100, 2, 0.5)}`);
    check('平方反比 距离加倍变四分之一', near(inverseSquare(100, 4, 0.5) / inverseSquare(100, 2, 0.5), 0.25, 1e-12));
    // Beer: sigma 0.002 /m over 500 m is an optical depth of 1, so T = e^-1 = 0.367879; the same through fogTransmittance with no height fall-off
    check('Beer sigma 0.002 /m、500 m：T = e^-1 = 0.36788', near(beer(0.002, 500), 0.367879441, 1e-8), `${beer(0.002, 500)}`);
    check('雾积分在没有高度衰减时等于 Beer', near(fogTransmittance(500, 0, 0, { density: 0.002, falloff: 0 }), Math.exp(-1), 1e-12));
    // a level path at the ground with the inn's density 0.00196 over 1000 m: tau = 1.96, T = e^-1.96 = 0.14086
    check('地面水平 1000 m、密度 0.00196：T = e^-1.96 = 0.14086', near(fogTransmittance(1000, 0, 0, { density: 0.00196, falloff: 0.004 }), 0.140858, 1e-5), `${fogTransmittance(1000, 0, 0, { density: 0.00196, falloff: 0.004 })}`);
    // a path that climbs: tau = density d (e^{-k h0} - e^{-k h1}) / (k dh): h 0 -> 250, d 1000, k 0.004: 0.00196 * 1000 * (1 - e^-1) / (0.004 * 250) = 1.2389 -> T = 0.2895
    check('爬升路径的光学厚度（手算 1.2389）', near(fogTransmittance(1000, 0, 250, { density: 0.00196, falloff: 0.004 }), Math.exp(-1.96 * (1 - Math.exp(-1)) / 1), 1e-9));
    check('大气透视：T = 0.25 的一层 L = 0.25 L0 + 0.75 Linf', near(aerial(8, 2, 0.25), 3.5, 1e-12));
    // Fresnel, glass n = 1.5: normal incidence ((1.5 - 1) / (1.5 + 1))^2 = 0.04; 60 degrees: Rs = 0.17656, Rp = 0.001802, mean 0.08918
    check('菲涅耳 法向 n=1.5：0.04', near(fresnel(0, 1.5), 0.04, 1e-12), `${fresnel(0, 1.5)}`);
    check('菲涅耳 60 度 n=1.5：0.0892（手算 Rs 0.17656、Rp 0.0018）', near(fresnel(Math.PI / 3, 1.5), 0.08918, 5e-4), `${fresnel(Math.PI / 3, 1.5)}`);
    check('菲涅耳 掠射 89 度明显大于 60 度', fresnel(89 * Math.PI / 180, 1.5) > 0.5);
    check('受光 / 背光：太阳 100、cos 0.5、受光处天光照度 10、背光处 5：(50 + 10) / 5 = 12', near(sunShadeRatio(100, 0.5, 10, 5), 12, 1e-12));
    // sky on a surface, an even sky of radiance 2 (the integral of L cos over a hemisphere is pi L): facing up and open, E = 2 pi; a wall sees half of it above the horizon, E = pi;
    // a wall whose upper half is blocked (visible only below 45 degrees of elevation) gets the cosine-weighted share of that band
    const even = { skyRadiance: () => [2, 2, 2] }, sun = [1, 0, 0], open = () => true;
    check('均匀天空 L = 2：朝上的面 E = 2 pi', near(skyOnSurface(even, [0, 1, 0], sun, open)[0], 2 * Math.PI, 1e-9), `${skyOnSurface(even, [0, 1, 0], sun, open)[0]}`);
    check('均匀天空 L = 2：竖墙只看见地平线以上一半，E = pi', near(skyOnSurface(even, [1, 0, 0], sun, open)[0], Math.PI, 1e-9), `${skyOnSurface(even, [1, 0, 0], sun, open)[0]}`);
    check('全被挡住的面没有天光', skyOnSurface(even, [1, 0, 0], sun, () => false)[0] === 0);
    // golden hour from the CPU atmosphere: the open wall facing the sun gets more sky than half the horizontal irradiance (the bright low sky), the wall facing away less than the one facing it
    const G = lightAt(8), toward = skyOnSurface(G, [-1, 0, 0], [-1, 0.14, 0], open), away = skyOnSurface(G, [1, 0, 0], [-1, 0.14, 0], open), half = G.skyRgb.map(v => v / 2);
    check('8 度太阳：朝太阳的竖墙天光大于水平天光的一半、大于背向的墙', toward[1] > half[1] && toward[1] > away[1], `toward ${toward} away ${away} half ${half}`);
    check('HG 相函数 g = 0 是各向同性 1 / 4 pi', near(henyeyGreenstein(0.3, 0), 1 / (4 * Math.PI), 1e-12));
    // the CPU atmosphere: the sun is warmer than the sky it shines through, at 35 degrees
    const L = lightAt(35);
    check('35 度太阳比天光暖（红 / 蓝更大），水平照度 = 正对照度 x sin(35 度)', L.sunRgb[0] / L.sunRgb[2] > L.skyRgb[0] / L.skyRgb[2] && near(L.sunHorizontal, L.sunY * Math.sin(35 * Math.PI / 180), 1e-3), `${L.sunRgb} ${L.skyRgb}`);
    const e = expected('golden', { cosTheta: 0.6, skyLit: [2, 3, 5], skyShade: [1, 1.5, 2.5], glassIncidence: 1.2 });
    check('expected() 给出 M1、M2、M9，M2 受光处比背光处偏红', e.M1.value > 1 && e.M2.value.litRB > e.M2.value.shadeRB && e.M9.value > 0.04, JSON.stringify(e));
  },
}];
