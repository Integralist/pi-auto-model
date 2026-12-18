# Pi Auto Model

Pi Auto Model is an opt-in extension for Pi that picks a model and reasoning
effort for each task. Select Auto in Pi's model picker to use it. If a task
declares a difficulty tier, Auto uses it. Otherwise, a classifier model picks
one.

Switching models resends the conversation without the provider's prompt cache.
When the last answer had at least 15,000 input tokens and is still within its
provider's cache window (25 minutes for Copilot GPT, 5 minutes for Claude and
other providers, 4 minutes for Gemini), up to 2 consecutive smaller typed tasks
or `/skill:` commands keep the warm model (using the lowest configured tier
mapped to that model) unless a new task needs a higher tier. Changes to
mappings or presets still take effect on the next task.

## TL;DR

Pi asks Auto what to use. Auto passes the task and current model and effort to
the routing policy, which chooses the model and effort for the turn.

```mermaid
sequenceDiagram
    participant Pi
    participant Auto
    participant Policy
    Pi->>Auto: Request a route for the user turn
    Auto->>Policy: Pass the verified task and current pair
    Policy->>Policy: Use a declared tier or classify the task
    Policy-->>Auto: Return the physical pair
    Auto-->>Pi: Return model, effort, and routing state
```

Each preset defines which model classifies tasks and which model answers at
each tier. Both Copilot presets use GitHub Copilot; `bedrock-claude` uses Amazon
Bedrock, and `gemini` uses Google Vertex AI.

| Preset | Use | Model | Effort |
| --- | --- | --- | --- |
| `copilot-gpt` | Trivial | `gpt-6.1-terra` | `low` |
| `copilot-gpt` | Moderate | `gpt-6.2-sol` | `medium` |
| `copilot-gpt` | Complex | `gpt-6.2-sol` | `xhigh` |
| `copilot-gpt` | Frontier | `gpt-6.3-astra` | `high` |
| `copilot-gpt` | Classifier | `gpt-6-luna` | `low` |
| `copilot-claude` | Trivial | `claude-haiku-5.5` | `high` |
| `copilot-claude` | Moderate | `claude-sonnet-5.5` | `high` |
| `copilot-claude` | Complex | `claude-opus-5.5` | `high` |
| `copilot-claude` | Frontier | `claude-opus-5.5` | `xhigh` |
| `copilot-claude` | Classifier | `claude-haiku-5.5` | `low` |
| `bedrock-claude` | Trivial | `anthropic.claude-haiku-5-5` | `high` |
| `bedrock-claude` | Moderate | `anthropic.claude-sonnet-5-5` | `high` |
| `bedrock-claude` | Complex | `anthropic.claude-opus-5-5` | `high` |
| `bedrock-claude` | Frontier | `anthropic.claude-opus-5-5` | `xhigh` |
| `bedrock-claude` | Classifier | `anthropic.claude-haiku-5-5` | `low` |
| `gemini` | Trivial | `gemini-4-hydrogen` | `medium` |
| `gemini` | Moderate | `gemini-4-hydrogen` | `high` |
| `gemini` | Complex | `gemini-4-neon` | `high` |
| `gemini` | Frontier | `gemini-4-neon` | `xhigh` |
| `gemini` | Classifier | `gemini-4-hydrogen` | `low` |

Without a preset or custom mappings, Auto uses the `copilot-gpt` defaults.
See [provider presets](#provider-presets-persisted-and-session-only) to switch,
or [model state diagrams](docs/model-state.md) for routing and fallback rules.

## Requirements

- Pi 1.2.0. Newer host versions have not been verified.
- Node.js `>=24.6.0 <25`.

## Install from Git

```sh
pi install git:github.com/Integralist/pi-auto-model
```

Pi installs the package from this GitHub repository. The release commit must be
pushed before Pi can install it.

## Use Auto

Enter and leave Auto through Pi's model picker:

1. Run `/model` and select `pi-auto-model/auto` to enter Auto. If Auto is
   missing from `Scoped`, press Tab to switch to `All`, search `auto`, and select
   `auto [pi-auto-model]`.
2. To add Auto to `Scoped`, run `/scoped-models` and search for
   `pi-auto-model/auto`. If its row is not checked, press Enter to enable it;
   press Ctrl+S to save the scope. This adds Auto to the model cycle; it does
   not select Auto or set it as the startup default. In `/model`, Ctrl+S sets
   the selected model as the default for new sessions.
3. Run `/model` and select a physical model to leave Auto. Then use Pi's normal
   thinking control to set its effort.

`/automodel mode` chooses how Auto routes requests. It saves a preference; it
does **not** select Auto or turn routing on.

- `model-and-effort` (default) uses each task tier's configured physical model
  and effort.
- `effort-only` keeps the known physical model and uses the configured effort
  for each task tier. If no physical model is known, select one with `/model`.

The other `/automodel` options are:

- `status` shows the selected model, mode, effective mappings, active provider
  or temporary preset, and availability guidance.
- `configure` edits and saves the global four tier mappings and classifier pair.
- `provider copilot-gpt`, `provider copilot-claude`,
  `provider bedrock-claude`, or `provider gemini` persists that preset
  as the default for this and future sessions.
- `provider clear` removes the persisted provider and returns to saved/default
  mappings.
- `temp copilot-gpt`, `temp copilot-claude`, `temp bedrock-claude`, or `temp gemini` uses that preset only in the
  current session.
- `temp clear` removes the session preset and returns to the persisted provider
  or saved/default mappings.
- `gate off`, `gate model-upgrade`, `gate complex`, or `gate frontier` persists
  an opt-in interactive TUI confirmation gate before qualifying upward switches
  (default `off`). When triggered, you can upgrade normally, take a non-sticky
  one-turn spike, keep the current model at higher effort, or stay put.
  Non-interactive modes never prompt.

If Auto is already selected with `model-and-effort`, repeating that mode command
can look like a no-op: it saves the current mode but does not change selection.
Run `/automodel status` to check the result. A fresh session does not select Auto
just because a mode preference exists.

There is no `/automodel on` or `/automodel off` option. Select Auto or a physical
model with Pi's `/model` picker.

## Provider presets (persisted and session-only)

Auto has four presets: `copilot-gpt` (the built-in defaults), `copilot-claude`,
`bedrock-claude`, and `gemini`. The two Claude presets use Haiku 5.5 for classification
and trivial work, Sonnet 5.5 for moderate work, and Opus 5.5 for complex and
frontier work. Existing saved `gpt` selections load as `copilot-gpt`.

To switch permanently across new sessions (for example, to spend a week on a
different provider):

```txt
/automodel provider copilot-gpt
/automodel provider copilot-claude
/automodel provider bedrock-claude
/automodel provider gemini
/automodel provider clear
```

To override mappings only in the current session without changing shared
settings:

```txt
/automodel temp copilot-gpt
/automodel temp copilot-claude
/automodel temp bedrock-claude
/automodel temp gemini
/automodel temp clear
```

Precedence from highest to lowest:

1. Session-only `/automodel temp` preset.
2. Persisted `/automodel provider` preset.
3. Saved global policy in `pi-auto-model.json`.
4. Built-in GPT defaults.

The `bedrock-claude` preset uses provider `amazon-bedrock` with these exact pairs:

| Use        | Model                         | Effort  |
| ---------- | ----------------------------- | ------- |
| Trivial    | `anthropic.claude-haiku-5-5`  | `high`  |
| Moderate   | `anthropic.claude-sonnet-5-5` | `high`  |
| Complex    | `anthropic.claude-opus-5-5`   | `high`  |
| Frontier   | `anthropic.claude-opus-5-5`   | `xhigh` |
| Classifier | `anthropic.claude-haiku-5-5`  | `low`   |

The `gemini` preset uses provider `google-vertex` with these exact pairs:

| Use        | Model               | Effort   |
| ---------- | ------------------- | -------- |
| Trivial    | `gemini-4-hydrogen` | `medium` |
| Moderate   | `gemini-4-hydrogen` | `high`   |
| Complex    | `gemini-4-neon`     | `high`   |
| Frontier   | `gemini-4-neon`     | `xhigh`  |
| Classifier | `gemini-4-hydrogen` | `low`    |

All five pairs must be available in Pi's configured catalog before activation.
This checks configured availability, not live entitlement, and sends no model
request. Neither `provider` nor `temp` selects Auto or changes your routing
mode. In `effort-only` mode, the main conversation keeps its known physical
model and uses the active preset's tier efforts.

A persisted provider is stored in `pi-auto-model-provider.json` in Pi's agent
directory, so it survives `/reload` and applies to every new session until you
change or clear it. A temporary preset is stored in session history only: it
survives `/reload` and resuming the same session, follows the active branch,
and leaves other sessions unaffected. With `--no-session`, a temporary preset
cannot survive closing Pi.

Use `/automodel status` to check which mappings are effective. Busy-session
changes wait for a safe idle point. `/automodel configure` still edits
`pi-auto-model.json`; saving it does not clear an active persisted provider or
temporary preset.

## Configuration and removal

Files stored in Pi's agent directory:

- `pi-auto-model.json` stores the global routing policy saved by
  `/automodel configure`.
- `pi-auto-model-state.json` stores mode preferences.
- `pi-auto-model-provider.json` stores the persisted provider preset saved by
  `/automodel provider`.
- `pi-auto-model-gate.json` stores the opt-in escalation gate saved by
  `/automodel gate`.

Without these files, Auto uses its built-in defaults without creating any files.
Removing the package does not delete them. To remove the Git installation,
select a physical model, then run:

```sh
pi remove git:github.com/Integralist/pi-auto-model
```

Start a new Pi process after removal. Delete the policy, mode preferences, or
persisted provider files only if you intend to discard those settings.

## Live classifier checks

`PI_AUTO_MODEL_LIVE_EVAL=1 make test-unit` sends 26 live requests using the
default classifier and configured credentials; provider charges may apply.
