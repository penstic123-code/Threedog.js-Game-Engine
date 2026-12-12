// Sky fog band (helper of Sky.js): the dome's imitation of a fog the game wrote itself (engine.scene.fog / scene.fogNode, read by render/fogLook.js). With the fog module installed the dome reads engine.gfx.fog.toEnd instead and the band is off.

/** Per frame: the band is on exactly when the fog's color is not the horizon the dome draws. One rule for every fog, because it reads the fog
 * object itself; no fog object = nothing to hide = off; an exp2 density of 0 draws nothing = also off, or the dome would show a band no ground has. */
export const fogBand = (fog, horizon) => (fog?.color && !(fog.isFogExp2 && fog.density <= 0) && !fog.color.equals(horizon) ? 1 : 0);
