# Model state transitions

Auto has two separate kinds of state: the model selected in Pi's picker, and
the physical model and effort used for a request. Routing changes the second
without replacing the `pi-auto-model/auto` selection.

A **pair** means a physical model plus its effort. The **current pair** comes
from the active branch's latest usable physical evidence. The **captured
pair** is the known physical selection retained for fallback and effort-only
routing.

## Entering and leaving Auto

```mermaid
stateDiagram-v2
    state Selection <<choice>>
    state "Physical model selected" as Manual
    state "Auto selected" as Auto

    [*] --> Selection
    Selection --> Manual: Physical selection restored
    Selection --> Auto: Auto selection restored
    Manual --> Auto: Select Auto with /model
    Auto --> Manual: Select a physical model with /model
```

Pi owns startup and resumed selection. Installing the extension or saving an
Auto preference does not select Auto. There is no `/automodel on` or `off`.

| Setting                                                   | Effect while Auto is selected                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `model-and-effort`                                        | A tier supplies both the physical model and effort.                                               |
| `effort-only`                                             | Keep the captured physical model, and choose a tier's effort. A known physical model is required. |
| `configure`                                               | Save global mappings without changing selection or mode.                                          |
| `provider gpt`, `provider bedrock`, `provider gemini`, `provider clear` | Persist or clear the default provider preset across sessions without changing selection or mode. |
| `temp gpt`, `temp bedrock`, `temp gemini`, `temp clear` | Replace or restore the session's effective mappings without changing selection or mode.           |
| `gate off`, `gate model-upgrade`, `gate complex`, `gate frontier` | Persist an opt-in TUI escalation gate across sessions without changing selection or mode. |

Control changes wait for a safe idle point when the session is busy. Persisted
provider presets apply across new sessions until changed or cleared. Temporary
presets override a persisted provider for the active branch, survive reload or
resume of that session, and do not become global defaults. Saving global
mappings leaves an active persisted provider or temporary preset in place.

## Routing one request

This diagram applies only while Auto is selected. Each terminal state ends
this routing decision, not the Auto session.

```mermaid
stateDiagram-v2
    state "Inspect request" as Request
    state "Classify task" as Classify
    state "Task tier known" as Tier
    state "Check warm-cache rule" as Cache
    state "Use warm-tier pair" as Warm
    state "Try tier, then smaller tiers" as Candidate
    state "Find known pair" as Retain
    state "Dispatch physical pair" as Dispatch
    state "Stop with guidance" as Blocked
    state "Discard pending route" as Canceled

    [*] --> Request
    Request --> Dispatch: Retry or continuation
    Request --> Candidate: Direct summary
    Request --> Tier: Declared skill tier
    Request --> Classify: Fresh task without tier
    Request --> Retain: No eligible task
    Request --> Blocked: Policy or fixed-model error
    Classify --> Tier: Usable tier
    Classify --> Retain: No tier
    Classify --> Canceled: Canceled
    Tier --> Cache
    Cache --> Warm: Retention applies
    Warm --> Dispatch
    Cache --> Candidate: Allow change
    Candidate --> Dispatch: Usable exact pair
    Candidate --> Retain: All unusable
    Retain --> Dispatch: Current, else captured
    Retain --> Blocked: Neither pair usable
    Dispatch --> [*]
    Blocked --> [*]
    Canceled --> [*]
```

### Which inputs can choose a new tier?

| Input or request                                                                             | Routing rule                                                                                                                                                         |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fresh typed task                                                                             | Classify its text (plus bounded `previousTurn`, `recentStruggle` when 2+ consecutive recent turns had failed tools, and `attachedImages` when inline images are attached) only when Auto is idle and has no pending messages. |
| Explicit, loaded `/skill:name`                                                               | Use valid `metadata.model-tier`, otherwise classify its name and description. Slash arguments do not affect the tier.                                                |
| Confirmation, number-only reply, or empty text                                               | Do not classify. Retain known physical evidence. There is no general fewer-than-four-words exemption.                                                                |
| Other slash command, extension input, steering, queued input, or unverified/transformed task | Do not treat it as a new tier-selection task.                                                                                                                        |
| Tool continuation                                                                            | Reuse the known current pair without classification.                                                                                                                 |
| Retry with a known failed pair                                                               | Retry that same pair. A live provider failure does not trigger tier escalation.                                                                                      |
| Direct request, such as a summary                                                            | Use the mapped `summaryTier` pair, even in effort-only mode, without classification or the warm-cache rule. This does not replace the saved main-conversation route. |

Skill metadata is trusted only for the loaded resource behind the explicit
slash command. Pasted skill blocks do not count. The accepted task must still
match the finalized user message, session, and branch before it can route.

### Tier and cache rules

Tier order is `trivial < moderate < complex < frontier`. A tier increase need
not change models: mappings may reuse a model with different efforts. The
classifier judges the immediate action, not the broader project mentioned as
background:

| Tier       | Typical task                                                                                        |
| ---------- | --------------------------------------------------------------------------------------------------- |
| `trivial`  | Mechanical work, short writing, factual answers, direct lookups.                                    |
| `moderate` | Hands-on code changes, debugging, tests, multi-file work, research, code explanation or comparison. |
| `complex`  | Specs, plans, architecture, code or security review.                                                |
| `frontier` | Whole-system redesign or planning a very large migration.                                           |

The cache is treated as **warm** after the active branch's last successful
assistant message (following any compaction, `context_edit`, or `pi-shake`
rewrite) only when all of the following hold:

- A saved tier exists and fewer than 2 consecutive lower-tier tasks have been
  held on a warm model.
- The last answer had at least 15,000 total input tokens
  (`input + cacheRead + cacheWrite`).
- The elapsed time since that answer is shorter than the provider's prompt
  cache window: **25 minutes** for GitHub Copilot GPT models, **5 minutes** for
  Claude models (`amazon-bedrock`, `anthropic`, and GitHub Copilot Claude) and
  other providers, and **4 minutes** for Gemini (`google-vertex` or Gemini
  models).

While warm, a smaller task tier whose configured model differs from the warm
model keeps the warm model using the lowest configured tier (at or below the
warm tier) mapped to that same model with a supported effort. That turn counts
toward the 2-turn consecutive hold cap; confirmations preserve the hold count,
and any task routed at its own tier resets it to 0. A larger tier proceeds to
candidate selection.

A changed model mapping for the warm tier bypasses that retention check. The
new task then routes normally, even while warm. In effort-only mode, the model
comparison uses the fixed model, not the tier's mapped model. Once the
provider's cache window expires, the context is under 15,000 tokens, or 2
consecutive lower-tier tasks have already been held, the task may move either
up or down.

When `/automodel gate` is enabled (`model-upgrade`, `complex`, or `frontier`)
in interactive TUI mode, qualifying unheld upward switches prompt before
dispatch to upgrade normally, take a non-sticky one-turn spike (`spike: true`
skips warm holding on the next fresh task while keeping the spiked pair for
confirmations and tool continuations), keep the current model at the next
higher supported effort (when switching models), or stay put (also chosen if
the dialog is dismissed). Non-interactive modes never prompt.

### Candidate selection and failure

1. Try the selected tier, then each smaller tier. Never search larger tiers
   to compensate for an unavailable target.
2. In model-and-effort mode, use the candidate's exact pair. In effort-only
   mode, test the candidate's effort against the captured fixed model.
3. A candidate needs a physical catalog entry, configured authentication,
   inclusion in the available catalog, and support for the exact effort.
   Unsupported effort is not silently clamped.
4. If classification yields no tier, or every candidate fails, retain a usable
   current pair, then a usable captured pair. In effort-only mode, retained
   evidence must match the fixed model. This retention validates identity and
   effort, not fresh authentication or live entitlement.
5. In model-and-effort mode, when classification fails or returns no usable
   tier (other than cancellation) and neither a current nor captured pair is
   known, fall back to the configured `moderate` tier, stepping down to
   `trivial` if `moderate` is unavailable, and warn interactive sessions.
6. If no pair or fallback tier is usable, stop with physical-selection guidance
   that includes the classifier failure or unavailable tier target. Routes that
   evaluate policy also stop on invalid configuration rather than inventing
   a pair. Sticky retries and continuations bypass policy evaluation.

Classifier errors, timeout, unavailable access, or invalid output yield no
tier. There is **no keyword guess**; only fresh `model-and-effort` turns with
no known physical pair fall back to `moderate` (stepping down to `trivial`).
The classifier's configured bounds default to 12,000 input characters, 512
output tokens, and 15 seconds, with no tools or retries.

Cancellation, model selection, session replacement, or branch navigation
invalidates pending task intent. A late classifier result cannot dispatch into
another session or branch. Saved physical evidence is restored from the active
branch rather than borrowed from another branch.

## Sources and behavioral checks

- [Routing policy and classifier](../src/policy.ts).
- [Request ownership, retry, continuation, and cache timing](../extensions/auto-model.ts).
- [Mode, preset, and idle-boundary controls](../src/controls.ts).
- [Policy tests](../test/policy.test.ts), [routing tests](../test/tier-routing.test.ts),
  and [request-ownership tests](../test/request-ownership.test.ts).
