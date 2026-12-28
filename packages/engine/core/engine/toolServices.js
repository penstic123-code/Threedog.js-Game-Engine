import { Dev } from '../inspect/dev.js';
import { Budget } from '../inspect/Budget.js';

export function installTools(e) {
  e.dev = new Dev(e);
}

export function connectTools(e, { budget }) {
  e.dev.budget = e._runtime.budget = new Budget(e);
  if (budget) e.dev.budget.enable(budget);
  e.dev.wire();
}
