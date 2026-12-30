---
name: decision-dossier
description: The manual for owner decision dossiers and informational reports. Says when to make one, how to write it, which diagram to choose, how to deliver it and how to record the answer. The page itself is built and checked by the design-system module from one JSON file. Calls none of the old Focus tools.
---

# Decision dossier

## When

`present-decision` sets the effort and gives the Track commands. Follow it, do not copy its table here.

- **Decide and record**: local, easy to undo, a known pattern.
- **Quick question**: one small preference, 2 or 3 clear options. Ask it in the terminal.
- **Dossier**: costly or impossible to undo, public contract, security, access, several owners, balanced choices, or the owner asks for one.

**Role boundary:** apply **Owner-request role boundary** in the h2a skill. For an owner request, a separate max-effort analyst writes and checks the dossier. The conductor passes it on unchanged and never writes or publishes a decision page.

**Owner decisions (DEC-120):** Q1 (« A : max littéral ») — require literal `max` on a permitted model; if none is available, work waits even when an `xhigh` seat is free (never silently substitute `xhigh`). Q2 (« A : toi seul ») — only the owner selects an extract when boundaries are unclear; an instruction to send an extract never expands permission to the surrounding turn.

## The old Focus tools are retired

This skill is the manual. It no longer builds pages (owner decision, 29 December 2026).

- Call no tool whose name starts with `h2a_focus_`, even when it is still listed.
- Do not start a new page from an old Focus dossier or its diagrams. Take the facts and write the dossier again.
- Keep old dossiers readable. Leave their pages and source files as they are: do not convert, move or delete them. A page already built opens on its own.
- Never make a page or a diagram by hand, in HTML, SVG or Mermaid. If the module below is missing or fails, say so and wait.

## Build the page with the design-system module

Module: `@sentropic/decision-dossier@MODULE-VERSION-PENDING`

One JSON file goes in, one page comes out. Read the schema, the list of fields and the complete example shipped in the package before you write. It holds every visual rule: this manual checks no design.

1. Write the JSON file in the repository that owns the decision. Keep client data there.
2. `check` the file. Correct every refusal at the place it names. Never remove a fact to pass.
3. `build` the page. Never edit the page afterwards: change the file and build again.
4. `verify` the page. Exit code 0 means accepted, 1 refused, 2 wrong use or unreadable file.

`verify` finds mistakes and old pages. It does not prove who made the page and gives no right to publish.

- Use a diagram only when it helps to decide. Choose one of three kinds: **simple** for steps, **ArchiMate** for an architecture, **atlas** to explore from one part to the next with folding.
- On an architecture diagram, every card names its repository and its package.
- Prefer 1 to 3 short words for an arrow label.
- Every card and zone has a kicker (the short line above the title), a title and a short text, wherever the module provides them. None is empty.
- Keep the identifiers of the dossier, questions, options and blocks the same from one version to the next.

## Write for the owner

The structure is required and the module checks it. The lengths below are advice: a longer text is never a reason to refuse or hold back a dossier.

- **Request first.** Quote the owner's own words exactly. If there is no request, do not present the dossier: find the request first. Never invent a quotation.
- **Title.** One line, about 100 characters: the subject and what must be decided.
- **Stakes.** Say what changes for the owner: cost, disruption, access, and how to go back.
- **Length.** About 2 minutes of reading for small stakes, 8 for medium, 30 for high.
- **One decision per question.** Give the context in the question itself. Split hidden choices such as defaults, spending, permissions and rollout.
- **Options.** 2 to 4, each with its consequence for the owner in one line. Put the recommended one first and give the reason.
- **Plain words.** No internal code, build name or unexplained acronym. Explain a needed term where it first appears.
- **Short text.** About 20 words a sentence, 60 words and 3 sentences a paragraph. Put the essential point first.
- **Facts.** Give numbers, dates and units. Mark what is `unknown`, `unverified` or `partial`.
- **Language.** Use the owner's language on the page.

## Before you deliver

1. `check` and `verify` have both accepted. Keep their result.
2. Look at every page yourself at 360, 390, 412 and 1440 px, light and dark, open and folded. No text is cut, nothing leaves its frame, and every arrow label can be read.
3. Each option can be selected, the answer line can be copied, and each question and the whole dossier can be commented.
4. No publication guard checks these pages yet. A second person or agent, not the author, must read the page before it is sent to the owner. Name that reader when you deliver.
5. Publish where the owner ordered it. For Sent Tech this is pages.sent-tech.ca, through the form of the site. Send the single HTML file alone. Access stays restricted to the named readers. Check it as one of them and as a signed-out visitor, who must see nothing. Tell the owner the place before the first publication.
6. claude.ai is not open to native pages yet: publish no dossier there. If a publication guard refuses a page, stop and report it. Never go around it. Its message may still advise a Focus tool: do not follow that advice.
7. If you cannot publish there, send the file to the owner and say so. Do not go back to the old Focus tools.

## Ask, then record

1. Send the link, then ask each question with the native question tool of the terminal. Put the recommended option first. One gesture must be enough to answer.
2. A click, a selection or a copied line on the page records nothing by itself. Only the owner's explicit answer counts.
3. Give the answer and the link of the page to the single Track writer. The writer records the choice and adds the link as a `rendered-view`, with the commands of `present-decision`. Never edit `.track/` yourself.
4. Comments written on the page stay in the reader's browser. They reach you only when the owner copies the answer and pastes it. Ask for it, then answer each comment in the session.
5. After a change, publish the new version at the same link and say what changed. When the decision is recorded, publish its outcome there if the owner asks.
6. A withdrawn dossier is taken out of reach.

## Penalty log

The owner asked for this log. Its entries keep their first wording. Rules R1 to R7 are now listed in `present-decision`; R7 now means a kicker, a title and a short text, and the Focus field names no longer apply.

- **2026-12-05 — owner penalty (1 point, R1–R4).** « non conforme design system (diagrammes compris). pénalité de 1 à reporter à swarm dans la skill decision dossier. résultat : rien n'est sélectionnable, je ne peux pas répondre à ce dossier de façon fluide ». Cause: the delivered dossier left the design-system builder on the diagram and on the answer surface. Owner outcome: penalised, nothing selectable, no fluid answer. Transfer to swarm: rules R1–R4 above bind every later dossier of this skill.
- **2026-12-05 — owner penalty (+1 point, R5).** « https://claude.ai/artifact/LQBHoQ32fZ3x2jSutjDvfw c'est encore un decision dossier non conforme : 1 point additionnel de pénalité (diagramme, + non sélectionnable pour les choix, non commentables etc) ». Cause: hand-made claude.ai artifact page delivered outside the Focus publication path, without DS diagrams, selectable options, or commentable anchored blocks. Transfer to swarm: rule R5 above binds every published artifact.
- **2026-12-05 — owner penalty (10 points).** « c'est quoi cette merde ultime : 10 points de penalité sur le decision dossier… ca devrait jamais arriver une telle merde ». Analysis: conductor wrote and published a hand-made 17-decision page; rules: a conductor never writes or publishes a decision page; a withdrawn dossier is taken out of reach.
- **2026-12-06 — owner decision (R7).** Strict R7 presentation rule: every R7 card and zone must declare non-empty `kicker` and `subtitle`/`body` (`presentation.entities["entity:<zone>"].text = { kicker, title, subtitle }`); missing container text is a blocking build refusal.
- **2026-12-29 — old diagrams again.** A dossier still used the abandoned diagrams, because this skill still sent authors to h2a Focus. The design-system module now builds every page.
