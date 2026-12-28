// Metres. The slab and the bench feet meet at y=0. Lift moves the bench only.
export function makeRoom(THREE, lift = 0) {
  const room = new THREE.Group();
  const material = (color, roughness = 0.8) => new THREE.MeshStandardMaterial({ color, roughness });
  const plaster = material(0xe1ded4), oak = material(0xb88a5d, 0.56), floor = material(0xbaab96);
  const ink = material(0x344247), linen = material(0xe8e4d4), teal = material(0x447478);
  function box(name, mat, x, y, z, w, h, d, parent = room) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.name = name;
    mesh.position.set(x, y + h / 2, z);
    mesh.castShadow = mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }
  box('floor', floor, 0, -0.15, 0, 6, 0.15, 6);
  box('ceiling', plaster, 0, 3, 0, 6, 0.15, 6);
  for (const z of [-3.075, 3.075]) box('end wall', plaster, 0, 0, z, 6.3, 3, 0.15);
  box('side wall', plaster, 3.075, 0, 0, 0.15, 3, 6);
  for (const z of [-2.4, 2.4]) box('window reveal', plaster, -3.075, 0, z, 0.15, 3, 1.2);
  box('sill', plaster, -3.075, 0, 0, 0.15, 0.65, 3.6);
  box('lintel', plaster, -3.075, 2.65, 0, 0.15, 0.35, 3.6);
  const glass = new THREE.MeshPhysicalMaterial({ transmission: 1, roughness: 0.02, thickness: 0.01 });
  box('window', glass, -3.075, 0.65, 0, 0.01, 2, 3.6).castShadow = false;
  box('mullion', ink, -3, 0.65, 0, 0.08, 2, 0.05);
  box('transom', ink, -3, 1.65, 0, 0.08, 0.05, 3.6);
  box('bed frame', oak, 0.8, 0, -1.87, 1.85, 0.32, 2.14);
  box('headboard', oak, 0.8, 0.32, -2.93, 1.85, 0.74, 0.1);
  box('mattress', linen, 0.8, 0.32, -1.86, 1.8, 0.22, 2);
  box('blanket', teal, 0.8, 0.54, -1.5, 1.82, 0.08, 1.25);
  for (const x of [0.36, 1.24]) box('pillow', linen, x, 0.54, -2.54, 0.72, 0.13, 0.42);
  box('cabinet', oak, -1.45, 0, -2.67, 1.55, 0.78, 0.62);
  box('drawer', ink, -1.45, 0.51, -2.35, 1.42, 0.21, 0.03);
  box('books', teal, -1.74, 0.78, -2.67, 0.32, 0.12, 0.25);
  const bench = new THREE.Group();
  bench.name = 'bench';
  bench.position.set(0.45, lift, 0.44);
  room.add(bench);
  box('seat', oak, 0, 0.42, 0, 1.52, 0.09, 0.56, bench);
  for (const x of [-0.63, 0.63]) for (const z of [-0.19, 0.19]) {
    box('foot', ink, x, 0, z, 0.1, 0.42, 0.1, bench);
  }
  return room;
}
