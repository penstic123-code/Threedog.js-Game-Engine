import { Jobs } from '../threads/Jobs.js';
import { Threads } from '../threads/Threads.js';

// Streaming uses the scheduler, but a scheduler owns no scene, camera source or stream cells.
export function installTasks(e, { threads }) {
  e.jobs = new Jobs(e);
  e.threads = new Threads(threads, e.host.cores());
}
