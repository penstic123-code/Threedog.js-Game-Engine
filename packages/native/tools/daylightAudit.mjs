// A material experiment only. The scene, lights, camera and engine defaults stay intact.
export async function styleScene(scene, style) {
  if (style === 'realistic') return;
  const { MeshStandardNodeMaterial } = await import('three/webgpu');
  const { output, vec3, vec4, dot, mix, positionWorld, sin, floor, max, pow, positionViewDirection, normalView } = await import('three/tsl');
  const clones = new Map();
  function shade(m) {
    if (!m.isMeshStandardMaterial || m.transparent || m.transmission) return m;
    if (clones.has(m)) return clones.get(m);
    const n = new MeshStandardNodeMaterial();
    n.color.copy(m.color);
    for (const k of ['map','normalMap','roughness','metalness','roughnessMap','metalnessMap','side','alphaTest','aoMap','emissiveMap']) n[k] = m[k];
    n.emissive.copy(m.emissive);
    const rgb = output.rgb, l = max(dot(rgb,vec3(.213,.715,.072)),.001);
    const p = positionWorld, grain = sin(p.x.mul(93).add(p.z.mul(111)).add(sin(p.y.mul(37)).mul(3)));
    const brush = sin(p.y.mul(161).add(p.x.mul(63)).add(p.z.mul(45)).add(grain.mul(2)));
    const ink = pow(normalView.dot(positionViewDirection).abs().oneMinus(),4);
    const bands = style === 'toon' ? 6 : 15;
    const level = pow(l, .5).mul(bands);
    const q = floor(level.add(style === 'toon' ? .5 : brush.mul(.35).add(.5))).max(.35).div(bands).pow(2);
    const chroma = mix(vec3(l),rgb,style === 'toon' ? 1.45 : 1.22).max(0);
    let color = chroma.mul(q.div(l));
    if (style === 'paint') color = mix(rgb,color,.65).mul(vec3(1.08,1,.9)).mul(brush.mul(.055).add(grain.mul(.035)).add(1));
    n.outputNode = vec4(mix(color,vec3(.02,.016,.035),ink.mul(style === 'toon' ? .94 : .32)),output.a);
    clones.set(m,n);
    return n;
  }
  scene.traverse(o=>{if(o.isMesh)o.material=Array.isArray(o.material)?o.material.map(shade):shade(o.material);});
}
