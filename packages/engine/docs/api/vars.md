# engine.vars (Vars) — engine.vars: story state, one table of named values (flags and counters; autosaved)

- `vars.get(key: string) → any` — Read a value (undefined when never set; a counter never changed too, so `get('fish') ?? 0`)
- `vars.set(key: string, value?: any)` — Write a value (true when none is given: a flag)
- `vars.change(key: string, by?: number) → number` — Add `by` (default 1) to a number value, from 0 when it was never set; returns the new value
- Properties:
  - `values: Record<string, any>` Every value: a flag is true / false / text, a counter a number
