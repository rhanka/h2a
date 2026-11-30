import { mountDossier } from '@sentropic/design-system-elements/dossier-mount';
import '@sentropic/design-system-elements/focus-kit/renderer/dossier.css';
import { diagramDossier } from './diagram-dossier.js';

/** Keep the DS figure and its native controls in the portable dossier shell. */
export function mountDiagram(host, dossier, section, refusal) {
  const owner = host.ownerDocument;
  const caption = owner.createElement('p');
  caption.textContent = section.alt;
  host.append(caption);

  function showRefusal(text) {
    const message = owner.createElement('p');
    message.setAttribute('role', 'alert');
    message.textContent = text;
    host.append(message);
  }
  if (refusal !== undefined) {
    showRefusal(refusal);
    return;
  }

  const view = owner.defaultView;
  let observer;
  let pending = true;
  function stopWaiting() {
    pending = false;
    observer?.disconnect();
    view?.removeEventListener('beforeprint', draw);
    host.classList.remove('focus-diagram-pending');
  }
  function draw() {
    if (!pending) return;
    stopWaiting();
    const staging = owner.createElement('div');
    const mount = mountDossier(staging);
    try {
      mount.render(diagramDossier(dossier, section));
      const figure = staging.querySelector('[data-st-diagram]');
      if (figure === null) throw new Error('The DS renderer returned no diagram');
      host.replaceChildren(figure);
    } catch (error) {
      showRefusal(error instanceof Error ? error.message : String(error));
    } finally {
      mount.destroy();
    }
  }

  if (!view?.IntersectionObserver) {
    draw();
    return;
  }
  // Keep layout of diagrams farther down the dossier off the initial paint.
  host.classList.add('focus-diagram-pending');
  observer = new view.IntersectionObserver(entries => {
    if (entries.some(entry => entry.intersectionRatio >= 0.5)) draw();
  }, { threshold: 0.5 });
  observer.observe(host);
  view.addEventListener('beforeprint', draw);
  return stopWaiting;
}
