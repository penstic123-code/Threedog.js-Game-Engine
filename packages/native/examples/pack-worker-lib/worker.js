import { answer } from './workerDep.js';
if (answer !== 42) throw new Error('worker dependency not loaded');
