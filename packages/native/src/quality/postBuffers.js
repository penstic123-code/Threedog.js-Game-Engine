// Keep this dependency-free. The CLI reads the same list without loading D3D12.
export const POST_BYTE_BUFFERS = Object.freeze(['diffuse', 'metalRough']);

// Both pre-boot validation and the live pipeline must use the same setting.
export function resolvePostBuffers(option, env = process.env.THREEDOG_NATIVE_POST_BUFFERS) {
  return option === undefined ? env !== '0' && env !== 'false' : !!option;
}
export const POST_BUFFER_NAMES = Object.freeze(['normal', 'diffuse', 'velocity', 'metalRough']);
