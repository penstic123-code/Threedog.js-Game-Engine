// Check ownership in the continuation that writes, never one await before it.
// A revoked request cannot publish either a result or an error. Release shared
// caches at their owner, not here. Callers own cancellation and final cleanup.
export function ownedResult(work, current, publish) {
  return Promise.resolve(work).then(
    value => current() ? publish(value) : undefined,
    error => { if (current()) throw error; },
  );
}
