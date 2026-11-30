/** Project one validated section into the DS mount without copying the dossier's evidence. */
export function diagramDossier(dossier, { kind, id, syntax, source, sourceRef, renderComponent, alt, scene }) {
  return {
    ref: dossier.ref,
    subject: dossier.subject,
    title: dossier.title,
    hash: dossier.hash,
    cursor: dossier.cursor,
    provenance: dossier.provenance,
    amendmentTrace: [],
    interactions: [],
    sections: [{
      kind, id, targetRef: id, alt,
      ...(sourceRef !== undefined ? { sourceRef, renderComponent } : { syntax, source }),
      ...(scene !== undefined ? { scene } : {}),
    }],
  };
}
