// What a physical key is called on the player's keyboard layout. Bindings store KeyboardEvent.code (a place on the keyboard: KeyW is the key under the left ring finger),
// the hint shows the letter printed there (AZERTY: Z). The device layer fills it: the browser from navigator.keyboard.getLayoutMap() and, where that is missing, from the e.key
// of keys the player pressed; native from SDL's keymap (packages/native/src/input.js). No document / window here: both backends run it as is.

/** Keys whose label is the character on the cap: letters, digits and punctuation (the rest, Space / Enter / arrows, has fixed names in inputPad.js) */
export const PRINTABLE_CODE = /^(Key[A-Z]|Digit\d|Minus|Equal|Bracket(Left|Right)|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash|IntlBackslash)$/;

/** @param {() => void} [onChange] called when a key's shown character changes: the hints (they refresh on events) must re-read the table, which the browser delivers after the first render */
export function keyboardLayout(onChange) {
  /** the layout's own table (getLayoutMap, SDL) and the characters seen on presses when the table is missing */
  const table = new Map(), seen = new Map();
  const clean = v => (typeof v === 'string' && [...v].length === 1 && v.trim() ? v.toUpperCase() : null);
  return {
    /** Replace the layout table @param {Iterable<[string, string]>} entries code -> the character it types unshifted */
    set(entries) {
      const before = new Map(table); table.clear();
      for (const [code, key] of entries) { const c = clean(key); if (c && PRINTABLE_CODE.test(code)) table.set(code, c); }
      if (before.size !== table.size || [...table].some(([k, v]) => before.get(k) !== v)) onChange?.();
    },
    /** A key press told its character: the fallback for a table that never came. Only a bare press counts (Shift or AltGr change the character) @param {string} code @param {string} key */
    note(code, key) {
      const c = clean(key); if (!c || !PRINTABLE_CODE.test(code)) return;
      const was = table.get(code) ?? seen.get(code); seen.set(code, c);
      if (!table.has(code) && was !== c) onChange?.();
    },
    /** The character on this key, or undefined (use the code's own name then) @param {string} code */
    name: code => table.get(code) ?? seen.get(code),
  };
}
