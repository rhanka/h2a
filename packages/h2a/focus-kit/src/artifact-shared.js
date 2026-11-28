import { mount } from 'svelte';
import App from './App.svelte';
import { prepareDossierDiagram, renderR7Diagram } from './diagram-model.js';
import './style.css';

const payload = document.querySelector('[data-focus-document]');
// The artifact host inserts the fragment in its body. Keep the base and optional
// theme CSS before the style element that the DS ThemeProvider adds to the head.
for (const style of document.querySelectorAll('[data-focus-stylesheet], style[data-focus-theme-bridge], style[data-focus-theme]')) {
  if (style.parentNode !== document.head) document.head.append(style);
}
const dossier = JSON.parse(payload.textContent);
const diagrams = Object.create(null);
const sections = dossier.sections.map(section => {
  if (section.kind !== 'diagram') return section;
  const prepared = prepareDossierDiagram(section, { allowUnlabeledEdges: payload.hasAttribute('data-unlabeled-edges') });
  const view = renderR7Diagram(prepared.section.scene, prepared.renderOptions);
  if (view.kind !== 'rendered') throw new Error(`Cannot render Focus diagram ${section.id}`);
  diagrams[section.id] = view;
  return prepared.section;
});
mount(App, { target: document.getElementById('app'), props: { document: { ...dossier, sections }, diagrams } });
