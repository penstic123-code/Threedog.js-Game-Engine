// needsDepth is gone from the post effect shape: nothing read it (the scene pass always keeps its depth), so the shipped effects do not declare it.
import { outline } from '../../../post-effects/outline.js';
import { dof } from '../../../post-effects/dof.js';

const url = '/tests/threads/';

export const specs = [{
  name: 'post effect shape: needsDepth is not a key any more (outline and dof do not declare it)',
  url,
  async run({ check }) {
    check('outline() does not declare needsDepth', !('needsDepth' in outline()));
    check('dof() does not declare needsDepth', !('needsDepth' in dof()));
  },
}];
