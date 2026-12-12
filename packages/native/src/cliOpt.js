// Reads `--name value` from an argv slice: opt('--out') is the value after the flag, or null when the flag is absent.
// One copy for the native tools and examples (they would otherwise each paste the same line).
/** @param {string[]} args @returns {(name: string) => string | null} */
export const optionReader = args => name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
