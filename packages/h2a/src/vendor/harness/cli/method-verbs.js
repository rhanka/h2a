// Method / recorder verbs of the harness CLI.
//
// These verbs do NOT compute a pass/fail verdict — they record a neutral `WorkEvent` and print
// guidance + the `harness/*` skill pointer that carries the LLM reasoning. They stay PURE: no
// git/docker/fs side-effects (a worktree, a test run, a skills copy are make/host recipes the
// verb PRINTS, never performs). The reasoning lives in the skill; the binary only scaffolds +
// records (see SPEC_DECISION_SCOPE_OWNERSHIP_HARNESS_TRACK_STP.md).
import { toWorkEvent } from '../run/work-event.js';
import { HARNESS_SKILLS, HOST_SKILL_DIR, isHostId } from '../skills/manifest.js';
import { str } from './args.js';
const PLACEHOLDER_TS = '1970-01-01T00:00:00.000Z';
/** The recorder verbs handled here (not the `check`/`verify`/`init`/`audit` producers). */
export const METHOD_VERBS = ['brainstorm', 'debug', 'review', 'plan', 'test', 'branch', 'skills'];
export function isMethodVerb(v) {
    return v !== undefined && METHOD_VERBS.includes(v);
}
/** Pure work-event context — the caller injects commit/branch/env; the driver passes placeholders. */
export function workContext(flags) {
    return {
        runId: 'cli',
        commit: str(flags.commit) ?? 'unknown',
        branch: str(flags['current-branch']) ?? 'unknown',
        env: str(flags.env) ?? 'cli',
        runner: 'harness',
        at: PLACEHOLDER_TS,
    };
}
function num(v) {
    const s = str(v);
    if (s === undefined)
        return undefined;
    const n = Number(s);
    return Number.isFinite(n) ? n : undefined;
}
function prune(detail) {
    const out = {};
    for (const [k, v] of Object.entries(detail))
        if (v !== undefined)
            out[k] = v;
    return out;
}
function header(verb, status, skill) {
    return `harness ${verb} — ${status}${skill ? ` (skill: ${skill})` : ''}`;
}
function build(verb, positionals, flags) {
    const subject = positionals[1];
    switch (verb) {
        case 'brainstorm': {
            const detail = prune({ peers: num(flags.peers), ladder: str(flags.ladder) });
            return {
                input: { verb, status: 'opened', subject, skill: 'harness/brainstorm', detail },
                lines: [
                    header('brainstorm', 'opened', 'harness/brainstorm'),
                    '  load harness/brainstorm: spec-ladder STUDY→VOL→EVOL, one independent max-model adversarial review, batched decisions.',
                ],
                code: 0,
            };
        }
        case 'debug': {
            return {
                input: { verb, status: 'opened', subject, skill: 'harness/debug', detail: {} },
                lines: [
                    header('debug', 'opened', 'harness/debug'),
                    '  load harness/debug: reproduce → evidence → one hypothesis → one fix → re-observe → regression test.',
                ],
                code: 0,
            };
        }
        case 'review': {
            const consensus = flags.consensus === true;
            const detail = prune({ consensus, peers: num(flags.peers) ?? (consensus ? 2 : 1) });
            return {
                input: { verb, status: 'requested', subject, skill: 'harness/review', detail },
                lines: [
                    header('review', 'requested', 'harness/review'),
                    consensus
                        ? '  load harness/review: explicitly requested second leg — 2 independent peers, distinct lenses, reconcile findings.'
                        : '  load harness/review: one independent leg on another model than the author (max model for a design); --consensus only when a second leg is explicitly requested.',
                ],
                code: 0,
            };
        }
        case 'plan': {
            const detail = prune({ lots: num(flags.lots) });
            return {
                input: { verb, status: 'opened', subject, skill: 'harness/plan', detail },
                lines: [
                    header('plan', 'opened', 'harness/plan'),
                    '  load harness/plan: spec-ladder + BRANCH.md lots; harness writes BRANCH.md, then `track branch import`.',
                ],
                code: 0,
            };
        }
        case 'test': {
            const category = str(flags.category);
            if (category !== undefined && category !== 'unit' && category !== 'integration' && category !== 'e2e') {
                return { lines: ['usage: harness test [<scope>] [--category unit|integration|e2e] [--watch]'], code: 2 };
            }
            const detail = prune({ category, watch: flags.watch === true });
            return {
                input: { verb, status: 'requested', subject, skill: 'harness/test', detail },
                lines: [
                    header('test', 'requested', 'harness/test'),
                    '  load harness/test: test-pyramid + scoped loop; run `make test-<area> SCOPE=… ENV=test-<slug>`.',
                ],
                code: 0,
            };
        }
        case 'branch': {
            const sub = positionals[1];
            if (sub !== 'init' && sub !== 'close') {
                return { lines: ['usage: harness branch <init|close> [<slug>]'], code: 2 };
            }
            const slug = positionals[2];
            const status = sub === 'init' ? 'opened' : 'closed';
            const recipe = sub === 'init'
                ? '  recipe: git worktree add -b feat/<slug> tmp/worktrees/<slug> origin/main; scaffold BRANCH.md. Use repo-local ignored tmp/, never OS-global /tmp.'
                : '  recipe: run the lot-gate roll-up, scope-check staged files, then open/refresh the PR from BRANCH.md.';
            return {
                input: { verb, status, subject: slug, detail: { sub } },
                lines: [header(`branch ${sub}`, status), recipe],
                code: 0,
            };
        }
        case 'skills': {
            const sub = positionals[1];
            const host = str(flags.host);
            if (sub !== 'install' || !isHostId(host)) {
                return { lines: ['usage: harness skills install --host <claude|codex|gemini>'], code: 2 };
            }
            const dir = HOST_SKILL_DIR[host];
            const lines = [
                header('skills install', 'requested', 'harness/using-harness'),
                `  install plan → ${dir} (host: ${host}); harness/using-harness replaces legacy superpowers:`,
                ...HARNESS_SKILLS.map((s) => `    ${dir}/harness-${s.name}/SKILL.md${s.legacySuperpowers ? ` (legacy superpowers:${s.legacySuperpowers})` : ''}`),
            ];
            return {
                input: {
                    verb,
                    status: 'requested',
                    subject: 'install',
                    skill: 'harness/using-harness',
                    detail: { host, dir, skills: HARNESS_SKILLS.map((s) => s.name) },
                },
                lines,
                code: 0,
            };
        }
    }
}
/**
 * Handle a method/recorder verb. Returns the exit code; emits a `WorkEvent` (JSON with `--json`)
 * or human-readable guidance via `out`. `null` is returned when `verb` is not a method verb.
 */
export function handleMethodVerb(positionals, flags, out) {
    const verb = positionals[0];
    if (!isMethodVerb(verb))
        return null;
    const built = build(verb, positionals, flags);
    if (built.code !== 0 || !built.input) {
        for (const l of built.lines)
            out(l);
        return built.code;
    }
    if (flags.json === true) {
        out(JSON.stringify(toWorkEvent(built.input, workContext(flags)), null, 2));
    }
    else {
        for (const l of built.lines)
            out(l);
    }
    return 0;
}
