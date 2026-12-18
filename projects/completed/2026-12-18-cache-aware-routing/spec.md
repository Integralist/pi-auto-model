# Cache-Aware Warm Routing — Specification

| Field | Value |
| --- | --- |
| Status | Complete |
| Author | Integralist |
| Created | 2026-12-18 |
| Language | TypeScript |
| Baseline | `docs/specs/automatic-routing.md` at `99048e23f52b` |

## Problem Statement

Auto holds any lower-tier task on the current physical model for a flat 1-hour
window after the last answer. Local session data shows that Claude and Gemini
prompt caches expire after roughly 4 to 5 minutes, small contexts have little
cache value to protect, consecutive lower-tier turns stay locked on expensive
tiers indefinitely, and holding a trivial task on a warm model keeps the
higher tier's effort even when a lower tier already uses that same model.

## Solution

Replace the flat 1-hour warm-cache rule with four bounded rules:

1. **Provider-aware warm windows:** treat the prompt cache as warm for 25
   minutes on GitHub Copilot GPT models, 5 minutes on Claude models
   (`amazon-bedrock`, `anthropic`, and GitHub Copilot Claude), 4 minutes on
   Gemini (`google-vertex` or Gemini model IDs), and 5 minutes for other
   providers.
2. **Minimum context floor:** skip warm-cache retention when the branch's last
   assistant answer had fewer than 15,000 total input tokens
   (`input + cacheRead + cacheWrite`).
3. **Consecutive hold cap:** hold at most 2 consecutive lower-tier tasks on a
   warm higher model before allowing the next lower-tier task to step down.
   Confirmations preserve the hold count without incrementing or resetting it;
   any task that routes at its own tier resets the count to 0.
4. **Same-model lower-tier effort step-down:** when holding a warm model for a
   smaller tier mapped to a different model, choose the lowest configured tier
   at or below the warm tier that uses that same warm model with a supported
   effort.

## Acceptance Criteria

```gherkin
Feature: Cache-aware warm routing
  Auto protects genuine prompt caches without locking sessions onto expensive
  models after the provider's cache expires or across long chains of simpler
  follow-up work.

  Rule: Warm-cache retention respects provider TTLs and context size
    A higher tier is held only while the provider's prompt cache is likely warm
    and the conversation has at least 15,000 input tokens worth preserving.

    Scenario Outline: Provider-specific prompt cache windows expire lower-tier holds
      Given Auto uses model-and-effort mode
      And a task used "<model>" on "<provider>" with 20,000 input tokens
      And the last answer is "<elapsed>" old
      When I submit a new typed task that classifies as trivial
      Then the request "<outcome>"

      Examples:
        | provider       | model                       | elapsed    | outcome                         |
        | github-copilot | gpt-6.3-astra               | 20 minutes | keeps the warm higher model     |
        | github-copilot | gpt-6.3-astra               | 26 minutes | steps down to the trivial pair  |
        | github-copilot | claude-opus-5.5             | 4 minutes  | keeps the warm higher model     |
        | github-copilot | claude-opus-5.5             | 6 minutes  | steps down to the trivial pair  |
        | amazon-bedrock | anthropic.claude-opus-5-5   | 6 minutes  | steps down to the trivial pair  |
        | google-vertex  | gemini-4-neon               | 3 minutes  | keeps the warm higher model     |
        | google-vertex  | gemini-4-neon               | 5 minutes  | steps down to the trivial pair  |

    Scenario: Small conversations do not hold a higher tier
      Given Auto uses model-and-effort mode
      And a frontier task finished 1 minute ago with 4,000 input tokens
      When I submit a new typed task that classifies as moderate
      Then the moderate physical pair is used

  Rule: Warm-cache holds are capped and avoid unnecessary high effort
    Repeated lower-tier turns cannot pin a session to a pricier model forever,
    and holding a warm model uses the lowest configured tier sharing that model.

    Scenario: Two consecutive lower-tier tasks are held and the third steps down
      Given Auto uses model-and-effort mode
      And a frontier task finished within the warm window with 20,000 input tokens
      When I submit three consecutive typed tasks that each classify as moderate
      Then the first two requests keep the frontier physical pair
      And the third request uses the moderate physical pair

    Scenario: A confirmation preserves the consecutive hold count
      Given Auto uses model-and-effort mode
      And one lower-tier task has already been held on a warm frontier pair
      When I submit "yes" and then two consecutive typed tasks that classify as moderate
      Then the confirmation keeps the frontier pair
      And the first moderate task is held on the frontier pair
      And the second moderate task steps down to the moderate pair

    Scenario: Holding a warm model uses the lowest tier mapped to that model
      Given Auto uses model-and-effort mode
      And trivial maps to Terra at low, moderate maps to Sol at medium, and complex maps to Sol at xhigh
      And a complex task finished within the warm window with 20,000 input tokens
      When I submit a new typed task that classifies as trivial
      Then the request uses Sol at medium
      And the request counts as a held turn
```

## Behavioural Delta

The baseline holds any same-or-smaller task tier on the warm tier's pair for a
flat 1-hour window regardless of provider, context size, or hold streak, and
always uses the warm tier's effort. This change replaces that flat window with
provider-specific TTLs (25m Copilot GPT, 5m Claude/default, 4m Gemini), adds a
15,000-token context floor and a 2-turn consecutive hold cap, and steps down
effort to the lowest configured tier sharing the warm model. Stepping up to a
bigger tier, cache invalidation on compaction/`context_edit`/`pi-shake`, and
direct summary bypasses stay unchanged.

- **Baseline:** `docs/specs/automatic-routing.md` at
  `99048e23f52bd76b9632f808d6cd53154bed8fbf`

### MODIFIED

**Baseline:**

```gherkin
Feature: Native Auto routing (baseline)

  Scenario: A smaller typed task keeps the current pair while the cache is warm
    Given Auto uses model-and-effort mode
    And a skill task used the complex tier within the prompt cache window
    When I submit a new typed task that classifies as moderate
    Then the complex physical pair is kept

  Scenario: A smaller skill slash command keeps the current pair while the cache is warm
    Given Auto uses model-and-effort mode
    And a skill task used the complex tier within the prompt cache window
    When I invoke a skill that declares the trivial tier
    Then the complex physical pair is kept
```

**Updated:**

```gherkin
Feature: Native Auto routing (updated)

  Scenario: A smaller typed task keeps the warm model while the cache is warm and large
    Given Auto uses model-and-effort mode
    And a skill task used the complex tier within the provider prompt cache window with at least 15,000 input tokens
    And fewer than 2 consecutive lower-tier tasks have been held
    When I submit a new typed task that classifies as moderate on a different model
    Then the warm model is kept at the lowest configured tier using that model

  Scenario: A smaller skill slash command keeps the warm model while the cache is warm and large
    Given Auto uses model-and-effort mode
    And a skill task used the complex tier within the provider prompt cache window with at least 15,000 input tokens
    And fewer than 2 consecutive lower-tier tasks have been held
    When I invoke a skill that declares the trivial tier on a different model
    Then the warm model is kept at the lowest configured tier using that model
```

### ADDED

```gherkin
Feature: Native Auto routing (added: cache-aware warm bounds)

  Scenario: A small conversation steps down immediately
    Given Auto uses model-and-effort mode
    And a skill task used the frontier tier within the provider prompt cache window with fewer than 15,000 input tokens
    When I submit a new typed task that classifies as moderate
    Then the moderate physical pair is used

  Scenario: A third consecutive lower-tier task breaks the warm hold
    Given Auto uses model-and-effort mode
    And a skill task used the frontier tier within the provider prompt cache window with at least 15,000 input tokens
    And 2 consecutive lower-tier tasks have already been held on the frontier pair
    When I submit another typed task that classifies as moderate
    Then the moderate physical pair is used

  Scenario: Provider cache windows bound warm retention
    Given Auto uses model-and-effort mode
    And a Claude or Gemini task finished more than its provider cache window ago with at least 15,000 input tokens
    When I submit a new typed task that classifies as trivial
    Then the trivial physical pair is used
```

## Living Specifications

- [Automatic Model Routing](../../../docs/specs/automatic-routing.md) — owns the
  tier routing, prompt-cache retention, and physical-pair selection contract.
