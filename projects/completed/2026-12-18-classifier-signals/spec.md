# Classifier Signals and Calibration — Specification

| Field | Value |
| --- | --- |
| Status | Complete |
| Author | Integralist |
| Created | 2026-12-18 |
| Language | TypeScript |
| Baseline | `docs/specs/automatic-routing.md` at `deae525` |

## Problem Statement

Local session data across 2,066 classified turns shows three recurring
classification gaps:

1. **Multi-turn struggle is invisible:** 36 of 41 follow-up turns after 2 or
   more consecutive turns with failed tool calls stayed on `trivial` or
   `moderate`, because the classifier only saw 1 prior turn (and dropped it on
   long prompts).
2. **Inline image attachments are invisible:** `Candidate.imageMimes` is
   captured on user turns but never included in the classifier payload, making
   short prompts like "fix this" with an attached screenshot look trivial.
3. **Unreachable `frontier` tier and unguided borderline cases:** `frontier`
   was chosen 0 times out of 2,066 calls because the prompt had no `frontier`
   examples, and ambiguous boundary prompts had no explicit cost-conservative
   tie-breaker.

## Solution

Keep the strict single-word lowercase classifier output contract (preserving
prompt-injection safety and low output token usage) while adding two compact,
bounded signals and sharpening the classifier prompt:

1. **`recentStruggle` signal:** Scan up to the 3 most recent user turns before
   the current turn (bounded by compaction) and include
   `recentStruggle: { failedToolTurns, totalFailedTools }` on typed task
   payloads whenever `failedToolTurns >= 2`. Retain `recentStruggle` even when
   `previousTurn` prose is shed on long prompts.
2. **`attachedImages` signal:** Include `attachedImages: <count>` on typed task
   payloads whenever the accepted user turn includes one or more inline images.
3. **Prompt calibration:** Add explicit instructions to bias borderline prompts
   toward the lower tier unless `recentStruggle` indicates repeated failures,
   treat `recentStruggle` (`failedToolTurns >= 2`) as an escalation signal,
   treat image-assisted troubleshooting as at least `moderate`, and include
   concrete `frontier` examples.
4. **Expanded live calibration suite:** Add `frontier`, multi-turn struggle,
   and image-attachment cases to `test/classifier-live.test.ts`.

## Acceptance Criteria

```gherkin
Feature: Classifier signals and calibration
  Auto gives the classifier compact session signals so repeated failures and
  inline screenshots are not under-routed, while keeping borderline prompts
  cost-conservative and making the frontier tier reachable.

  Rule: Typed-task classification includes bounded struggle and image signals
    Scenario: Two or more consecutive tool-error turns add recentStruggle to the payload
      Given a session has two consecutive prior turns with failed tool calls since the last compaction
      When I submit a fresh typed task
      Then the classifier payload includes "recentStruggle" with failedToolTurns 2
      And "recentStruggle" is retained even when previousTurn text is shed for a long prompt

    Scenario: Compaction clears multi-turn struggle history
      Given two consecutive prior turns had failed tool calls followed by a compaction
      When I submit a fresh typed task
      Then the classifier payload omits "recentStruggle"

    Scenario: Inline image attachments add attachedImages to the payload
      Given I submit a fresh typed task with 2 attached images
      When Auto classifies the task
      Then the classifier payload includes "attachedImages" equal to 2

    Scenario: Text-only turns without repeated failures keep the payload minimal
      Given the previous turns had fewer than 2 consecutive failed-tool turns
      And the typed task has no attached images
      Then the classifier payload omits "recentStruggle" and "attachedImages"
```

## Behavioural Delta

The baseline typed-task classifier payload includes only the prompt text and an
optional single `previousTurn` summary, and the classifier prompt contains no
`frontier` examples or borderline tie-breaker. This change adds optional
`recentStruggle` (for `>= 2` consecutive recent turns with tool errors,
preserved across long prompts) and `attachedImages` (when inline images are
present), and updates the classifier prompt with borderline downward bias,
struggle/image guidance, and `frontier` examples. The strict single-word output
format, skill-classification isolation (name and description only), and input
character cap remain unchanged.

- **Baseline:** `docs/specs/automatic-routing.md` at `deae525`

### ADDED

```gherkin
Feature: Native Auto routing (added: classifier struggle and image signals)

  Scenario: Multi-turn tool failures and inline images inform typed classification
    Given two consecutive recent turns had failed tool calls
    When I submit a fresh typed task with an attached image
    Then classification receives bounded "recentStruggle" and "attachedImages" metadata within the input cap
```

## Living Specifications

- [Automatic Model Routing](../../../docs/specs/automatic-routing.md) — owns the
  classification bounds, payload isolation, and tier-routing contract.
