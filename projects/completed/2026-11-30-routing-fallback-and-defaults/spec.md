# Turn-1 Routing Fallback, Classifier Output Cap, and Exact Trivial Model ID — Specification

- **Status:** Complete
- **Author:** Integralist
- **Created:** 2026-11-30
- **Language:** TypeScript

## Problem Statement

Fresh sessions that start directly on `pi-auto-model/auto` (with no prior
current or captured physical pair) fail with a generic physical-selection error
in two recurring situations:

1. The built-in `trivial` default targets `github-copilot/gpt-6-terra`, which
   is absent from Pi's `github-copilot` catalog (the real ID is
   `github-copilot/gpt-6.1-terra`). Any `trivial` skill or direct summary on
   turn 1 cannot step down below `trivial` and fails without naming the
   missing model.
2. The built-in `github-copilot/gpt-6-luna` classifier runs at `low` reasoning
   effort, where it can either exhaust its 256-token output cap on reasoning
   or exceed its 15,000 ms deadline. When classification fails on turn 1 with no
   prior physical pair, routing aborts instead of falling back to an available
   configured tier, and hides the classifier failure behind a generic error.

## Solution

1. Point the built-in `trivial` tier at `github-copilot/gpt-6.1-terra` with
   `low` effort.
2. Raise the built-in classifier output bound from `256` to `512` tokens while
   keeping `github-copilot/gpt-6-luna` at `low` effort so reasoning does not
   exhaust the output cap before emitting a tier word.
3. In `model-and-effort` mode, when classification returns no usable tier or
   fails (other than cancellation) and neither a current nor captured physical
   pair is known, fall back to the configured `moderate` tier (stepping down
   to `trivial` if `moderate` is unavailable). Keep existing current/captured
   evidence whenever a known physical pair exists. Only fail when no fallback
   tier pair is available either.
4. Surface the real cause:
   - Include the classifier failure reason (timeout with deadline, error,
     unavailable, or unusable output) in the error when no physical pair or
     fallback tier is available.
   - Include the unavailable tier and configured target in the error when a
     resolved or fallback tier has no available physical pair.
   - Notify interactive sessions with a brief warning when turn-1 fallback
     routes a task after a classifier failure.

## Acceptance Criteria

```gherkin
Feature: Turn-1 fallback, exact trivial target, and failure visibility

  Scenario: Built-in trivial tier targets gpt-6.1-terra at low effort
    Given Auto uses its built-in default routing configuration
    When the routing configuration is validated
    Then the trivial tier maps to "github-copilot/gpt-6.1-terra" at "low"
    And the classifier maps to "github-copilot/gpt-6-luna" at "low" with a 512-token output bound

  Scenario: Failed classification on a fresh Auto session falls back to moderate
    Given Auto uses model-and-effort mode with no current or captured physical pair
    And classification times out or returns no usable tier
    When I submit an eligible task
    Then the request falls back to the configured moderate pair
    And interactive sessions receive a warning naming the classifier failure

  Scenario: Turn-1 fallback steps down to trivial when moderate is unavailable
    Given Auto uses model-and-effort mode with no current or captured physical pair
    And the moderate pair is unavailable while the trivial pair is available
    And classification returns no usable tier
    When I submit an eligible task
    Then the request falls back to the configured trivial pair

  Scenario: Missing fallback pairs report both the classifier failure and missing tier
    Given Auto uses model-and-effort mode with no current or captured physical pair
    And neither the moderate nor trivial pair is available
    And classification times out
    When I submit an eligible task
    Then Pi reports an error naming the classifier timeout and unavailable tier
    And asks for an available physical model and effort

  Scenario: Unavailable declared tier with no known pair names the missing target
    Given Auto has no current or captured physical pair
    And a skill declares the trivial tier whose configured pair is unavailable
    When I invoke the skill
    Then Pi reports an error naming the unavailable trivial tier target
    And asks for an available physical model and effort
```

## Behavioural Delta

**Baseline:** `docs/specs/automatic-routing.md` at
`bb386798b39d6326b6b98d400d5c84f3f2e0d21a`

### MODIFIED

**Baseline:**

| Task tier  | Default physical model         | Default effort |
| ---------- | ------------------------------ | -------------- |
| `trivial`  | `github-copilot/gpt-6-luna`    | `high`         |
| `moderate` | `github-copilot/gpt-6.2-sol`   | `low`          |
| `complex`  | `github-copilot/gpt-6.2-sol`   | `xhigh`        |
| `frontier` | `github-copilot/gpt-6.2-astra` | `high`         |

Users can configure all four tier mappings and the classifier pair. The default
classifier uses `github-copilot/gpt-6-luna` at `low`, with a 12,000-character
input bound, a 256-token output bound, and a 15,000 ms deadline.

**Updated:**

| Task tier  | Default physical model          | Default effort |
| ---------- | ------------------------------- | -------------- |
| `trivial`  | `github-copilot/gpt-6.1-terra`  | `low`          |
| `moderate` | `github-copilot/gpt-6.2-sol`    | `low`          |
| `complex`  | `github-copilot/gpt-6.2-sol`    | `xhigh`        |
| `frontier` | `github-copilot/gpt-6.2-astra`  | `high`         |

Users can configure all four tier mappings and the classifier pair. The default
classifier uses `github-copilot/gpt-6-luna` at `low`, with a 12,000-character
input bound, a 512-token output bound, and a 15,000 ms deadline.

### MODIFIED

**Baseline:**

Classification is bounded and best-effort. If it returns no usable tier or
fails, keep the current physical pair. Classification does not use tools, route
through Auto, add a conversation entry, or change the main task state.

If no smaller configured pair is available, keep the known current physical
pair. If no physical pair is known, require the user to select one. Never treat
the selected virtual model as evidence of a physical dispatch.

**Updated:**

Classification is bounded and best-effort. If it returns no usable tier or
fails, keep the current or captured physical pair when one is known. In
`model-and-effort` mode, if no current or captured physical pair is known (for
example on the first turn of a session that starts on Auto) and classification
was not canceled, fall back to the configured `moderate` tier, stepping down to
`trivial` if `moderate` is unavailable, and notify interactive sessions with a
warning naming the classifier failure. Classification does not use tools, route
through Auto, add a conversation entry, or change the main task state.

If no smaller configured pair is available, keep the known current physical
pair. If no physical pair is known and no fallback tier pair is available,
require the user to select an available physical pair and include the
classifier failure or unavailable tier target in the error. Never treat the
selected virtual model as evidence of a physical dispatch.

### ADDED

```gherkin
  Scenario: Failed classification on a fresh Auto session falls back to moderate
    Given Auto uses model-and-effort mode
    And no physical pair is current or captured
    And classification fails or returns no usable tier
    When I submit a new eligible task
    Then the moderate physical pair is used
    And interactive sessions receive a warning naming the classifier failure
```

## Living Specifications

- [Automatic Model Routing](../../../docs/specs/automatic-routing.md) — owns the
  default tier mappings, classifier configuration, turn-1 fallback, and
  actionable error contract.
