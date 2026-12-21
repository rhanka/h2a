<script>
  import { onMount } from 'svelte';
  import { ThemeProvider, Button, Badge, Card, Container } from '@sentropic/design-system-svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { lightTheme, darkTheme } from './themes.js';
  import Canvas from './Canvas.svelte';
  import Evidence from './Evidence.svelte';
  import ReportProse from './ReportProse.svelte';
  import Citation from './Citation.svelte';
  import { decisionCodes, decisionsYaml, localIsoTimestamp, optionCode, responseLine } from '../../../focus-interactive/src/response-line.ts';
  import { preparePresentation } from '../../../focus/src/render/presentation.ts';
  import { isEvidenceDossier } from '../../../focus/src/model.ts';
  import { diagramFigures } from '../../../focus/src/render/evidence-figures.ts';
  import InlineProse from './InlineProse.svelte';
  let { document: dossier, diagrams = {}, target = 'document', proseLimits, labels = {} } = $props();
  let dark = $state(matchMedia('(prefers-color-scheme: dark)').matches);
  const selections = new SvelteMap();
  let report = $derived(dossier.kind === 'report');
  let requestHeading = $derived(labels?.requestHeading ?? 'Ta demande');
  const comments = new SvelteMap();
  let response = $derived(responseLine(questions, optionSets, selections, comments));
  let responseText = $state(null), copyStatus = $state('');
  let yamlAnsweredAt = $state(''), yamlStatus = $state(''), yamlTextEl = $state(null);
  let decisionsText = $derived(decisionsYaml(dossier.ref, yamlAnsweredAt, questions, selections, comments));
  $effect(() => { response; copyStatus = ''; yamlAnsweredAt = localIsoTimestamp(); });
  async function copyResponse() {
    try {
      await navigator.clipboard.writeText(response);
      copyStatus = 'Copié.';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(responseText);
      const selection = window.getSelection();
      selection.removeAllRanges(); selection.addRange(range);
      responseText.focus();
      copyStatus = 'Texte sélectionné. Appuyez sur Ctrl+C ou ⌘C pour copier.';
    }
  }
  async function copyYaml() {
    yamlAnsweredAt = localIsoTimestamp();
    const text = decisionsYaml(dossier.ref, yamlAnsweredAt, questions, selections, comments);
    try {
      await navigator.clipboard.writeText(text);
      yamlStatus = 'YAML copié.';
    } catch {
      yamlTextEl?.focus();
      yamlTextEl?.select();
      yamlStatus = 'Texte sélectionné. Appuyez sur Ctrl+C ou ⌘C pour copier.';
    }
  }
  let questions = $derived(dossier.sections.filter(s => s.kind === 'question'));
  let codes = $derived(decisionCodes(questions));
  let sections = $derived(preparePresentation(dossier, proseLimits).sections);
  let figuresBySection = $derived(diagramFigures(dossier));
  let optionSets = $derived(sections.filter(s => s.kind === 'optionSet'));
  const optionLabel = (questionId, optionId) => optionSets.filter(s => s.questionId === questionId)
    .flatMap(s => s.options).find(o => o.id === optionId)?.label;
  const recommended = (set, option) => questions.find(q => q.id === set.questionId)?.recommendedOptionId === option.id;
  let steps = $derived([...dossier.amendmentTrace, ...dossier.sections.filter(s => s.kind === 'amendmentTrace').flatMap(s => s.steps)]);
  let glossary = $state(null);
  onMount(() => {
    const revealTerm = () => {
      let id;
      try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
      const term = document.getElementById(id);
      if (term && glossary?.contains(term)) {
        glossary.open = true;
        term.scrollIntoView();
      }
    };
    revealTerm();
    window.addEventListener('hashchange', revealTerm);
    return () => window.removeEventListener('hashchange', revealTerm);
  });
</script>

<ThemeProvider theme={dark ? darkTheme : lightTheme}>
  <div class="focus-page" data-mode={dark ? 'dark' : 'light'}>
    <header class="title-band"><h1>{dossier.title}</h1>
      <Button variant="ghost" size="sm" aria-pressed={dark} onclick={() => dark = !dark}>Thème {dark ? 'clair' : 'sombre'}</Button>
    </header>
    <Container size="lg">
      <main>
        <div class="reading-meta"><Badge tone="info">Focus</Badge> {#if report}Rapport{:else}{questions.length} question(s){/if} · {dossier.readability.readingBudgetMinutes} minutes</div>
        <Card><h2>{requestHeading}</h2><blockquote>{dossier.readability.ownerRequestQuote}</blockquote><ReportProse markdown={dossier.readability.stakes} /></Card>
        {#if dossier.readability.glossary?.length}
          <aside aria-label="Glossaire"><details class="focus-glossary" bind:this={glossary}>
            <summary>Glossaire ({dossier.readability.glossary.length} {dossier.readability.glossary.length === 1 ? 'terme' : 'termes'})</summary>
            <dl>{#each dossier.readability.glossary as entry}<dt id={`glossary-${encodeURIComponent(entry.term)}`}>{entry.term}</dt><dd>{entry.definition}</dd>{/each}</dl>
          </details></aside>
        {/if}
        {#each sections as section}
          <section id={section.id} data-anchor-id={section.id} class="dossier-section">
            {#if section.kind === 'prose'}
              <ReportProse markdown={section.markdown} />
            {:else if section.kind === 'question'}
              {@const code = codes[questions.findIndex(q => q.id === section.id)]}
              <h2>{#if !section.question.startsWith(`${code} · `)}{code} · {/if}{section.question}</h2><ReportProse markdown={section.context} />
              <p class="recommendation"><Badge tone="success">Recommandation</Badge> <InlineProse text={section.recommendedAnswer} /></p>
              <p class="muted">{section.readingTimeMinutes} minute(s) · {section.state === 'open' ? 'Question ouverte' : section.state === 'answered' ? 'Réponse reçue' : 'Décision validée'}</p>
              {#if section.answer}<p>Réponse enregistrée : <InlineProse text={section.answer} /></p>{/if}
              {#if !optionSets.some(s => s.questionId === section.id)}
                <label class="response-comment">Note pour {code} (facultatif)
                  <textarea id={`comment-${section.id}`} data-focus-note={section.id} rows="2" maxlength="600"
                    value={comments.get(section.id) ?? ''}
                    oninput={event => comments.set(section.id, event.currentTarget.value)}></textarea>
                </label>
              {/if}
            {:else if section.kind === 'optionSet'}
              {#if section.title}<h3>{section.title}</h3>{/if}
              <div class="options" role="group" aria-label={section.title ?? 'Options'}>
                {#each section.options as option}
                  <button id={option.id} data-anchor-id={option.id} class="option-card" class:selected={selections.get(section.questionId) === option.id}
                    aria-pressed={selections.get(section.questionId) === option.id} onclick={() => selections.set(section.questionId, option.id)}>
                    <Card><strong>{optionCode(optionSets.filter(s => s.questionId === section.questionId).flatMap(s => s.options).findIndex(o => o.id === option.id))} · {option.label}</strong>
                      {#if recommended(section, option)}<Badge tone="success">Recommandée</Badge>{/if}
                      <p><InlineProse text={option.consequence} links={false} /></p>{#if option.body}<p><InlineProse text={option.body} links={false} /></p>{/if}
                      {#if option.annotation !== 'none'}<p>Annotation source : {option.annotation}</p>{/if}
                      {#if option.annotationComment}<p><InlineProse text={option.annotationComment} links={false} /></p>{/if}
                    </Card>
                  </button>
                {/each}
              </div>
              <p class="selection" aria-live="polite">{selections.get(section.questionId) ? `Sélection locale : ${optionLabel(section.questionId, selections.get(section.questionId))}. Communique ce choix au présentateur pour l’enregistrer.` : 'Sélectionne une option pour préparer ta réponse.'}</p>
              {#if optionSets.findLast(s => s.questionId === section.questionId)?.id === section.id}
                {@const pendingComment = comments.get(section.questionId)?.trim() && !selections.get(section.questionId)}
                <label class="response-comment">Commentaire pour {codes[questions.findIndex(q => q.id === section.questionId)]} (facultatif)
                  <textarea id={`comment-${section.questionId}`} data-focus-note={section.questionId} rows="2" maxlength="600" value={comments.get(section.questionId) ?? ''}
                    aria-describedby={pendingComment ? `comment-${section.questionId}-pending` : undefined}
                    placeholder="Précise ta réponse en une phrase."
                    oninput={event => comments.set(section.questionId, event.currentTarget.value)}></textarea>
                </label>
                {#if pendingComment}
                  <p class="comment-pending" id={`comment-${section.questionId}-pending`}>Sélectionne une option pour inclure ce commentaire dans la ligne copiée.</p>
                {/if}
              {/if}
            {:else if section.kind === 'diagram'}
              <Canvas {dossier} {section} figures={figuresBySection.get(section.id) ?? []} drawing={Object.hasOwn(diagrams, section.id) ? diagrams[section.id] : undefined} />
            {:else if section.kind === 'outcome'}
              <Card><h3>Conclusion proposée</h3><ReportProse markdown={section.statement} /></Card>
            {/if}
            {#each section.citationRefs ?? [] as id}<Citation {dossier} {id} />{/each}
            {#if section.kind === 'optionSet'}{#each section.options as option}
              {#each option.citationRefs ?? [] as id}<p>{option.label} : <Citation {dossier} {id} /></p>{/each}
            {/each}{/if}
          </section>
        {/each}
        {#if isEvidenceDossier(dossier)}<Evidence {dossier} {target} />{/if}
        {#if steps.length}<details><summary>Historique</summary><ul>{#each steps as step}<li>{step.at} · {step.author} : {step.summary}</li>{/each}</ul></details>{/if}
        {#if questions.length}
          <section class="response-summary" aria-label="Récapitulatif des décisions">
            <h2>Votre réponse</h2>
            <p>Les choix sans réponse sont indiqués par —.</p>
            <output class="response-line" tabindex="-1" bind:this={responseText} aria-label="Ligne de réponse">{response}</output>
            <Button variant="secondary" size="sm" onclick={copyResponse}>Copier</Button>
            <p role="status">{copyStatus}</p>
            {#if !report}
              <p><strong>Décisions — copie globale (YAML)</strong></p>
              <textarea data-focus-decisions-yaml readonly rows="6" style="width:100%;font-family:monospace" aria-label="Décisions au format YAML" bind:this={yamlTextEl} value={decisionsText}></textarea>
              <button type="button" data-focus-yaml-copy onclick={copyYaml}>Copier le YAML</button>
              <p data-focus-yaml-status aria-live="polite">{yamlStatus}</p>
            {/if}
          </section>
        {/if}
        <footer>{#if !report}<p>Vos sélections restent dans cette page jusqu’à sa fermeture. Elles ne valent pas décision enregistrée.</p>{/if}
          <details><summary>Source et version</summary><p>{dossier.provenance.source} · {dossier.provenance.readAt}</p><p>{dossier.ref} · {dossier.cursor} · {dossier.hash}</p></details>
        </footer>
      </main>
    </Container>
  </div>
</ThemeProvider>
