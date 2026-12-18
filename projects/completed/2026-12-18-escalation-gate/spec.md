# Opt-In Escalation Gate and One-Turn Spike — Specification

| Field | Value |
| --- | --- |
| Status | Complete |
| Author | Integralist |
| Created | 2026-12-18 |
| Language | TypeScript |
| Baseline | `docs/specs/automatic-routing.md` at `5f3b82bb1c87` |

## Problem Statement

When Auto resolves a fresh task to a pricier physical model or high tier, it
switches immediately and breaks any warm prompt cache on the current model.
Cost-conscious users have no way to approve an upward jump, bump reasoning
effort on the warm model instead, or run a single high-tier turn without
ratcheting the session's warm tier upward.

## Solution

Add an opt-in, persisted escalation gate controlled by `/automodel gate`:

1. **Persistence and default:** Store `{ version: 1, gate }` in
   `pi-auto-model-gate.json` inside Pi's agent directory. Default to `off` when
   absent without creating a file. Valid values are `off`, `model-upgrade`,
   `complex`, and `frontier`. Setting a gate waits for a safe idle point and
   never selects Auto or changes routing mode.
2. **Trigger boundary:** Prompt only in interactive terminal mode
   (`ctx.mode === "tui"` with UI) on a fresh eligible typed task or `/skill:`
   slash command whose resolved route is an unheld tier change (`source ===
   "tier"` and not warm-held) that actually changes the physical pair upward:
   - `model-upgrade`: upward tier step to a different physical model (no-op in
     `effort-only` mode).
   - `complex`: upward step into `complex` or `frontier`.
   - `frontier`: upward step into `frontier`.
   Never prompt in `print`, `json`, or `rpc` modes, or on retries, tool
   continuations, confirmations, warm holds, or direct summaries.
3. **Interactive choices:** Present a selector before dispatch showing the
   target pair (and noting when a warm cache of at least 15,000 input tokens
   would be broken):
   - **Upgrade:** dispatch the resolved pair and update the saved tier.
   - **One-turn spike:** dispatch the resolved pair for this turn without
     ratcheting the saved tier upward (`spike: true` in branch state), so
     confirmations and tool continuations finish on the spiked model while the
     next fresh task skips warm-cache holding and routes normally.
   - **Keep model, bump effort** (shown when switching models and the current
     model supports a higher automatic effort): stay on the current physical
     model at the next higher supported effort.
   - **Stay put** (or **Use `moderate`** when no current pair is known): keep
     the current physical pair (or moderate fallback). Pressing Escape chooses
     this conservative option so dismissing never upgrades.

## Acceptance Criteria

```gherkin
Feature: Opt-in escalation gate
  Cost-conscious users can opt into a terminal confirmation before Auto
  switches upward to a pricier model or tier, choosing to upgrade, spike for
  one turn, bump effort on the warm model, or stay put.

  Rule: Gate preferences persist independently without selecting Auto
    Scenario: Setting a gate persists across sessions without changing selection
      Given Auto is not selected and a fresh conversation is on physical Sol
      When I run "/automodel gate model-upgrade"
      Then "pi-auto-model-gate.json" records gate "model-upgrade"
      And physical Sol remains selected
      And "/automodel status" reports gate "model-upgrade"

    Scenario: Corrupt gate preferences block routing with an actionable error
      Given "pi-auto-model-gate.json" contains invalid JSON or an unknown gate
      When the session starts
      Then Pi reports an actionable error naming "pi-auto-model-gate.json"
      And no automatic request is dispatched

  Rule: Interactive escalations offer upgrade, one-turn spike, effort bump, or stay
    Scenario: Choosing stay or dismissing keeps the current physical pair
      Given Auto is selected in TUI mode with gate "model-upgrade"
      And the current physical pair is Terra at low
      When I submit a fresh task that classifies as complex and dismiss the gate
      Then the request remains on Terra at low

    Scenario: Choosing bump effort stays on the current model at higher effort
      Given Auto is selected in TUI mode with gate "model-upgrade"
      And the current physical pair is Sol at medium
      When I submit a fresh task that classifies as frontier and choose bump effort
      Then the request uses Sol at a higher supported effort without switching to Astra

    Scenario: Choosing one-turn spike uses the higher pair without warm-holding the next task
      Given Auto is selected in TUI mode with gate "complex"
      And the current physical pair is Sol at medium
      When I submit a fresh task that classifies as frontier with a large context and choose one-turn spike
      Then that request uses Astra at high
      And a confirmation still uses Astra at high
      And the next fresh moderate task steps back to Sol at medium instead of holding Astra

    Scenario: Non-interactive modes never block on the escalation gate
      Given Auto is selected in print mode with gate "complex"
      When I submit a fresh task that classifies as frontier
      Then the request dispatches Astra at high without opening a selector
```

## Behavioural Delta

The baseline dispatches every upward tier switch automatically with no opt-in
confirmation or one-turn spike option. This change adds the opt-in
`/automodel gate` preference (`off` by default, persisted in
`pi-auto-model-gate.json`) and an interactive TUI selector on qualifying upward
switches that lets the user upgrade, take a non-sticky one-turn spike, bump
effort on the current model, or stay put. Default behaviour when the gate is
`off` and all non-interactive routing remain unchanged.

- **Baseline:** `docs/specs/automatic-routing.md` at
  `5f3b82bb1c87dd6a557ed7fae1e1a842ee660dcc`

### ADDED

```gherkin
Feature: Native Auto routing (added: opt-in escalation gate)

  Scenario: Opt-in escalation gate intercepts upward model switches in TUI mode
    Given Auto uses model-and-effort mode in interactive terminal mode
    And the escalation gate is set to "model-upgrade"
    And the current physical pair is Terra at low
    When I submit a fresh task that classifies as complex
    Then Pi prompts to upgrade, take a one-turn spike, bump effort on Terra, or stay on Terra
    And dismissing the prompt keeps Terra at low

  Scenario: One-turn spike does not warm-hold the following fresh task
    Given Auto uses model-and-effort mode in interactive terminal mode
    And the escalation gate is set to "complex"
    When I approve a frontier escalation as a one-turn spike on a large conversation
    And I submit a confirmation and then a fresh moderate task
    Then the confirmation keeps the frontier pair
    And the fresh moderate task uses the moderate physical pair

  Scenario: Escalation gate does not prompt in non-interactive mode
    Given Auto uses model-and-effort mode in print, JSON, or RPC mode
    And the escalation gate is set to "complex"
    When I submit a fresh task that classifies as complex
    Then the complex physical pair is used without opening a dialog
```

## Living Specifications

- [Automatic Model Routing](../../../docs/specs/automatic-routing.md) — owns the
  tier routing, prompt-cache retention, escalation gate, and control surface
  contract.
