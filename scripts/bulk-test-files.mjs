// Fixed production partition; never supplied by an environment selector.
export const BULK_FILES = ['mh-l6-package', 'mh-l6-runtime-package', 'drive-consent-index',
  'candidate-artifacts', 'mh-l1-package', 'mh-l6-components', 'mh-l6-entry',
  'mh-l6-native', 'mh-l6-native-copy'].map(name => `packages/h2a/test/${name}.test.js`);

// Two fixed halves, each run by its own job so that one slow runner stays under the unchanged
// 1200-second backstop. Balanced on measured file durations; together they are BULK_FILES exactly.
const files = (...names) => names.map(name => `packages/h2a/test/${name}.test.js`);
export const BULK_PARTS = Object.freeze({
  1: files('mh-l6-package', 'candidate-artifacts', 'mh-l6-entry', 'mh-l6-native'),
  2: files('mh-l6-runtime-package', 'drive-consent-index', 'mh-l1-package', 'mh-l6-components', 'mh-l6-native-copy'),
});
