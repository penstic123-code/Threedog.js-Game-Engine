// Entity mask bits shared by every execution target (js loops, generated C++, TSL compute).
// A system runs on an entity when (mask & (req | NEW)) === req: the required bits are all set and the entity was not born this tick.
export const ALIVE = 1;
/** Set by spawn, cleared at the start of the next step: an entity born during a tick is first run by the tick after it */
export const NEW = 2;
