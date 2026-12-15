---
format: sentropic.conductor-handover/v1
handover_id: example-handover-001
role_id: example-conductor
source_instance: example-source-instance
source_run: example-source-run
source_claim_ref: example-claim-ref
target_profile: muse
target_model: muse-ember-1.1
scope: example-workspace
created_at: 2026-01-01T00:00:00Z
cutoff_at: 2026-01-01T00:00:00Z
revision: 1
previous_handover: NONE
coverage: complete-window
---

# Conductor handover

Copy this template, replace every example value, and keep the closed front-matter fields and the body headings exactly as shown, in this order. Record the actual observed model identity after launch; a requested model is not evidence of selection.

Limits: at most 16,384 UTF-8 bytes including metadata and evidence index, and at most 120 lines. At most 320 UTF-8 bytes per substantive entry. Section maxima in entries: 1 Mandate 3; 2 Owner decisions 6; 3 Current state 6; 4 Active lanes 12; 5 Dependencies 8; 6 Open decisions and blockers 6; 7 Next actions 5; 8 Operating loop 5; 9 Ownership and recovery 5; 10 Evidence 32; 11 Coverage and omissions 5.

Each substantive entry is classified observed, owner, asserted, proposed or uncertain, and cites one to four evidence references. Permitted evidence kinds: owner-message, claim, run, lane, commit, pr, ci, test, issue, document, receipt, inbox. An empty section contains the literal NONE.

Exclude credentials, full prompts, private reasoning, raw transcripts, copied conversation histories and unrelated personal information. Never overwrite a published revision: a correction uses a new handover ID and names the prior ID in previous_handover. Keep this file in a private workspace-local directory outside Git tracking.
UTF-8, LF encoding; evidence uses immutable commit identifiers, run receipts or dated observations.
An owner entry cites the actual instruction; conductor interpretation alone is insufficient.
If over budget, reference authorized records, cut secondary detail and declare omissions.
Refuse publication if mandate, binding decisions, ownership, blockers or immediate next action cannot fit.

## 1. Mandate

NONE

## 2. Owner decisions

NONE

## 3. Current state

NONE

## 4. Active lanes

NONE

## 5. Dependencies

NONE

## 6. Open decisions and blockers

NONE

## 7. Next actions

NONE

## 8. Operating loop

NONE

## 9. Ownership and recovery

NONE

## 10. Evidence

NONE

## 11. Coverage and omissions

NONE
