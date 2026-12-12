// The generator kinds a game without the threedog tools plugin has: none. The gen worker imports '#gen-kinds'; the plugin (vite) and the native module hook answer it with
// virtual:threedog-gen, the kinds of picture/gen. Without them a plain `vite build` of the engine alone still resolves the worker's import instead of failing on a virtual id nobody provides.
export default {};
