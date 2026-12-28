// Offline creation choices. Availability and fallback reasons require an adapter.
export const UPSCALER_CHAIN = ['dlss', 'fsr3'];
export const UPSCALERS = ['auto', 'off', ...UPSCALER_CHAIN];
export const defaultRays = () => false;
