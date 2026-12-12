// The data world's gpu target with 40 components (tests/data-words): the systems on mask word 0, word 1 and both give the js result on the gpu.
// The js and native targets of the same scenario: tests/specs/data-core.mjs and packages/native/examples/data-words.mjs.
const J = JSON.stringify;
export const specs = [
  {
    name: '[guard] data-words: 40 components on the gpu target, systems on mask word 0, word 1 and both match js column by column',
    url: '/tests/data-words/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.dataWordsCheck());
      console.log('  data words:', J(r));
      check('js matches the hand-worked result', /match/.test(r.hand), r.hand);
      check('gpu matches js (int columns bit-exact)', /match/.test(r.gpu), r.gpu);
    },
  },
];
