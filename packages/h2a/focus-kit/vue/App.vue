<script setup vapor>
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue';
import { ThemeProvider, Button, Badge, Card, Container } from '@sentropic/design-system-vue/vapor';
import Prose from './Prose.vue';
import InlineProse from './InlineProse.vue';
import { lightTheme, darkTheme } from './themes.js';
import Canvas from './Canvas.vue';
import Evidence from './Evidence.vue';
import Citation from './Citation.vue';
import { preparePresentation } from '../../../focus/src/render/presentation.ts';
import { isEvidenceDossier } from '../../../focus/src/model.ts';
import { diagramFigures } from '../../../focus/src/render/evidence-figures.ts';
import { decisionCodes, decisionsYaml, localIsoTimestamp, optionCode, responseLine } from '../../../focus-interactive/src/response-line.ts';
const props = defineProps({ proseLimits: Object, labels: { type: Object, default: () => ({}) }, document: { type: Object, required: true }, mode: { type: String, default: 'decision' }, target: { type: String, default: 'document' }, diagrams: { type: Object, default: () => ({}) } });
const requestHeading = computed(() => props.labels?.requestHeading ?? 'Ta demande');
const dossier = computed(() => props.document);
const dark = ref(matchMedia('(prefers-color-scheme: dark)').matches);
const selections = reactive(new Map());
const comments = reactive(new Map());
const evidencePanel = ref(null), glossary = ref(null);
const questions = computed(() => dossier.value.sections.filter(s => s.kind === 'question'));
const sections = computed(() => preparePresentation(dossier.value, props.proseLimits).sections);
const figuresBySection = computed(() => diagramFigures(props.document));
const optionSets = computed(() => sections.value.filter(s => s.kind === 'optionSet'));
const optionLabel = (questionId, optionId) => optionSets.value.filter(s => s.questionId === questionId)
  .flatMap(s => s.options).find(o => o.id === optionId)?.label;
const recommended = (set, option) => questions.value.find(q => q.id === set.questionId)?.recommendedOptionId === option.id;
const codes = computed(() => decisionCodes(questions.value));
const questionHeading = section => { const code = codes.value[questions.value.findIndex(q => q.id === section.id)]; return section.question.startsWith(`${code} · `) ? section.question : `${code} ·${section.question}`; };
const optionIndex = (set, option) => optionSets.value.filter(s => s.questionId === set.questionId).flatMap(s => s.options).findIndex(o => o.id === option.id);
const response = computed(() => responseLine(questions.value, optionSets.value, selections, comments));
const commentCode = section => codes.value[questions.value.findIndex(q => q.id === section.questionId)];
const questionCode = section => codes.value[questions.value.findIndex(q => q.id === section.id)];
const lastOptionSet = section => optionSets.value.findLast(s => s.questionId === section.questionId)?.id === section.id;
const pendingComment = section => Boolean(comments.get(section.questionId)?.trim()) && !selections.get(section.questionId);
const responseText = ref(null), copyStatus = ref('');
const yamlAnsweredAt = ref(''), yamlStatus = ref(''), yamlTextEl = ref(null);
const decisionsText = computed(() => decisionsYaml(dossier.value.ref, yamlAnsweredAt.value, questions.value, selections, comments));
watch(response, () => { yamlAnsweredAt.value = localIsoTimestamp(); }, { immediate: true });
async function copyYaml() {
  yamlAnsweredAt.value = localIsoTimestamp();
  const text = decisionsYaml(dossier.value.ref, yamlAnsweredAt.value, questions.value, selections, comments);
  try { await navigator.clipboard.writeText(text); yamlStatus.value = 'YAML copié.'; }
  catch { yamlTextEl.value?.focus(); yamlTextEl.value?.select(); yamlStatus.value = 'Texte sélectionné. Appuyez sur Ctrl+C ou ⌘C pour copier.'; }
}
async function copyResponse() {
  try { await navigator.clipboard.writeText(response.value); copyStatus.value = 'Copié.'; }
  catch {
    const range = document.createRange(); range.selectNodeContents(responseText.value);
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    responseText.value.focus(); copyStatus.value = 'Texte sélectionné. Appuyez sur Ctrl+C ou ⌘C pour copier.';
  }
}
const steps = computed(() => [...dossier.value.amendmentTrace, ...dossier.value.sections.filter(s => s.kind === 'amendmentTrace').flatMap(s => s.steps)]);
function revealTerm() {
  let id;
  try { id = decodeURIComponent(location.hash.slice(1)); } catch { return; }
  const term = document.getElementById(id);
  if (term && glossary.value?.contains(term)) { glossary.value.open = true; term.scrollIntoView(); }
}
onMounted(() => { revealTerm(); window.addEventListener('hashchange', revealTerm); });
onUnmounted(() => window.removeEventListener('hashchange', revealTerm));
</script>

<template>
  <ThemeProvider :theme="dark ? darkTheme : lightTheme">
    <div class="focus-page" :data-mode="dark ? 'dark' : 'light'" data-renderer="vue" :data-presentation="mode">
      <header class="title-band"><h1>{{ dossier.title }}</h1>
        <Button variant="ghost" size="sm" :aria-pressed="dark" @click="dark = !dark">Thème {{ dark ? 'clair' : 'sombre' }}</Button>
      </header>
      <Container size="lg"><main>
        <div class="reading-meta"><Badge tone="info">Focus</Badge> {{ questions.length }} question(s) · {{ dossier.readability.readingBudgetMinutes }} minutes</div>
        <Card><h2>{{ requestHeading }}</h2><blockquote>{{ dossier.readability.ownerRequestQuote }}</blockquote><Prose :markdown="dossier.readability.stakes" /></Card>
        <aside v-if="dossier.readability.glossary?.length" aria-label="Glossaire"><details ref="glossary" class="focus-glossary">
          <summary>Glossaire ({{ dossier.readability.glossary.length }} {{ dossier.readability.glossary.length === 1 ? 'terme' : 'termes' }})</summary>
          <dl><template v-for="entry in dossier.readability.glossary" :key="entry.term"><dt :id="`glossary-${encodeURIComponent(entry.term)}`">{{ entry.term }}</dt><dd>{{ entry.definition }}</dd></template></dl>
        </details></aside>
        <section v-for="section in sections" :id="section.id" :data-anchor-id="section.id" :key="section.id" class="dossier-section">
          <Prose v-if="section.kind === 'prose'" :markdown="section.markdown" />
          <template v-else-if="section.kind === 'question'">
            <h2>{{ questionHeading(section) }}</h2><Prose :markdown="section.context" />
            <p class="recommendation"><Badge tone="success">Recommandation</Badge> <InlineProse :text="section.recommendedAnswer" /></p>
            <p class="muted">{{ section.readingTimeMinutes }} minute(s) · {{ section.state === 'open' ? 'Question ouverte' : section.state === 'answered' ? 'Réponse reçue' : 'Décision validée' }}</p>
            <p v-if="section.answer">Réponse enregistrée : <InlineProse :text="section.answer" /></p>
            <template v-if="mode !== 'report' && !optionSets.some(s => s.questionId === section.id)">
              <label class="response-comment">Note pour {{ questionCode(section) }} (facultatif)
                <textarea :id="`comment-${section.id}`" :data-focus-note="section.id" rows="2" maxlength="600"
                  :value="comments.get(section.id) ?? ''"
                  @input="comments.set(section.id, $event.currentTarget.value)"></textarea>
              </label>
            </template>
          </template>
          <template v-else-if="section.kind === 'optionSet'">
            <h3 v-if="section.title">{{ section.title }}</h3>
            <div class="options" role="group" :aria-label="section.title ?? 'Options'">
              <button v-for="option in section.options" :id="option.id" :data-anchor-id="option.id" :key="option.id" class="option-card"
                :class="{ selected: selections.get(section.questionId) === option.id }" :disabled="mode === 'report'"
                :aria-pressed="selections.get(section.questionId) === option.id" @click="selections.set(section.questionId, option.id)">
                <Card><strong>{{ optionCode(optionIndex(section, option)) }} · {{ option.label }}</strong><Badge v-if="recommended(section, option)" tone="success">Recommandée</Badge>
                  <p><InlineProse :text="option.consequence" :links="false" /></p><p v-if="option.body"><InlineProse :text="option.body" :links="false" /></p>
                  <p v-if="option.annotation !== 'none'">Annotation source : {{ option.annotation }}</p><p v-if="option.annotationComment"><InlineProse :text="option.annotationComment" :links="false" /></p>
                </Card>
              </button>
            </div>
            <p v-if="mode !== 'report'" class="selection" aria-live="polite">{{ selections.get(section.questionId) ? `Sélection locale : ${optionLabel(section.questionId, selections.get(section.questionId))}. Communique ce choix au présentateur pour l’enregistrer.` : 'Sélectionne une option pour préparer ta réponse.' }}</p>
            <template v-if="mode !== 'report' && lastOptionSet(section)">
              <label class="response-comment">Commentaire pour {{ commentCode(section) }} (facultatif)
                <textarea :id="`comment-${section.questionId}`" :data-focus-note="section.questionId" rows="2" maxlength="600" :value="comments.get(section.questionId) ?? ''"
                  :aria-describedby="pendingComment(section) ? `comment-${section.questionId}-pending` : undefined"
                  placeholder="Précise ta réponse en une phrase."
                  @input="comments.set(section.questionId, $event.currentTarget.value)"></textarea>
              </label>
              <p v-if="pendingComment(section)" class="comment-pending" :id="`comment-${section.questionId}-pending`">Sélectionne une option pour inclure ce commentaire dans la ligne copiée.</p>
            </template>
          </template>
          <Canvas v-else-if="section.kind === 'diagram'" :section="section" :figures="figuresBySection.get(section.id) ?? []" :drawing="Object.hasOwn(props.diagrams, section.id) ? props.diagrams[section.id] : undefined" />
          <Card v-else-if="section.kind === 'outcome'"><h3>Conclusion proposée</h3><Prose :markdown="section.statement" /></Card>
          <Citation v-for="id in section.citationRefs ?? []" :key="id" :dossier="dossier" :id="id" />
          <template v-if="section.kind === 'optionSet'"><template v-for="option in section.options" :key="option.id">
            <p v-for="id in option.citationRefs ?? []" :key="id">{{ option.label }} : <Citation :dossier="dossier" :id="id" /></p>
          </template></template>
        </section>
        <Evidence v-if="isEvidenceDossier(dossier)" ref="evidencePanel" :dossier="dossier" :mode="mode" :target="props.target" />
        <details v-if="steps.length"><summary>Historique</summary><ul><li v-for="(step, index) in steps" :key="index">{{ step.at }} · {{ step.author }} : {{ step.summary }}</li></ul></details>
        <section v-if="questions.length" class="response-summary" aria-label="Récapitulatif des décisions">
          <h2>Votre réponse</h2>
          <p>Les choix sans réponse sont indiqués par —.</p>
          <output ref="responseText" class="response-line" tabindex="-1" aria-label="Ligne de réponse">{{ response }}</output>
          <Button variant="secondary" size="sm" @click="copyResponse">Copier</Button>
          <p role="status">{{ copyStatus }}</p>
          <template v-if="mode !== 'report'">
            <p><strong>Décisions — copie globale (YAML)</strong></p>
            <textarea ref="yamlTextEl" data-focus-decisions-yaml readonly rows="6" style="width:100%;font-family:monospace" aria-label="Décisions au format YAML" :value="decisionsText"></textarea>
            <button type="button" data-focus-yaml-copy @click="copyYaml">Copier le YAML</button>
            <p data-focus-yaml-status aria-live="polite">{{ yamlStatus }}</p>
          </template>
        </section>
        <footer><p v-if="mode !== 'report'">Vos sélections restent dans cette page jusqu’à sa fermeture. Elles ne valent pas décision enregistrée.</p>
          <p v-else>Rapport en lecture seule.</p>
          <details><summary>Source et version</summary><p>{{ dossier.provenance.source }} · {{ dossier.provenance.readAt }}</p><p>{{ dossier.ref }} · {{ dossier.cursor }} · {{ dossier.hash }}</p></details>
        </footer>
      </main></Container>
    </div>
  </ThemeProvider>
</template>
