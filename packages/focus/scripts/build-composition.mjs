import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { baseDigest } from '../src/editing/digest.ts';
import { array, id, object, text } from '../src/editing/structure.ts';

const roles = ['title', 'stakes', 'question', 'diagram', 'outcome', 'trace', 'references'];
const runs = array({ anyOf: [
  object({ kind: { enum: ['plain', 'strong', 'emphasis'] }, text }),
  object({ kind: { const: 'link' }, text, href: id }),
] });
const payloads = {
  heading: { text }, paragraph: { runs }, list: { items: array(text) },
  table: { columns: array(text), rows: array(array(text)) },
  diagram: { frame: id }, references: { citationRefs: array(id) },
};
const splitPoints = array({ type: 'integer', minimum: 1 }, true);
const blocks = array({ anyOf: Object.entries(payloads).map(([kind, fields]) =>
  object({ kind: { const: kind }, sectionId: id, splitPoints, ...fields }, ['splitPoints'])) });
const schema = {
  $schema: 'https://json-schema.org/draft/2020-12/schema', $id: 'urn:sentropic:focus:focus-composition:1',
  ...object({ pages: array(object({ id, role: { enum: roles }, blocks })) }),
};
const pin = { id: 'focus-composition', version: 1, contentDigest: baseDigest(schema) };
function writeIfChanged(file, content) {
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) writeFileSync(file, content);
}
const json = JSON.stringify(schema, null, 2);
writeIfChanged(new URL('../schemas/generated/focus-composition.v1.schema.json', import.meta.url), json + '\n');
writeIfChanged(new URL('../src/composition.generated.ts', import.meta.url),
  `import type { Schema } from './editing/structure.js';\nexport const schema: Schema = ${json};\nexport const FOCUS_COMPOSITION_PIN = Object.freeze(${JSON.stringify(pin)} as const);\n`);
