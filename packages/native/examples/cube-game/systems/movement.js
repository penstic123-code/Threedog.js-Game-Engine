// Cube-game movement system module (install(engine) convention for hot reload).
// Keep mutable state in data world components or engine services, never in module-level variables.

export function install(engine) {
  engine.data.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
  engine.data.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });

  const integrate = engine.data.system(
    'integrate',
    { reads: ['Velocity'], writes: ['Position'] },
    (p, v, dt) => {
      p.x += v.x * dt * 1.0;
      p.y += v.y * dt;
      p.z += v.z * dt * 1.0;
    },
  );

  return [integrate];
}
