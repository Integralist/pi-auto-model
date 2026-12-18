import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { registerControls } from "../src/controls.ts";
import { registerPopups } from "../src/popup.ts";
import { getSupportedThinkingLevels, type Model, type Api, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
  stripFrontmatter,
  VIRTUAL_MODEL_STATE_ENTRY,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  MAX_WARM_HOLD_TURNS,
  WARM_MIN_CONTEXT_TOKENS,
  describeClassificationFailure,
  planEscalationGate,
  resolveRoute,
  resolveTaskRoute,
  warmWindowMs,
  type AutomaticEffort,
  type PhysicalPair,
  type PreviousTurn,
  type RecentStruggle,
  type TaskInput,
  type Tier,
} from "../src/policy.ts";
import { formatPair } from "../src/settings.ts";

type State = { version: 1; current: PhysicalPair; captured?: PhysicalPair; tier?: Tier; heldTurns?: number; spike?: boolean };
type Candidate = {
  expected: string;
  task?: TaskInput["task"];
  path?: string;
  sessionId: string;
  lastUserId?: string;
  generation: number;
  imageMimes?: string[];
  startingMessage?: { text: string; timestamp: number };
};
const provider = "pi-auto-model";
const modelId = "auto";
const efforts: readonly AutomaticEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const tiers: readonly Tier[] = ["trivial", "moderate", "complex", "frontier"];

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => block?.type === "text" && typeof block.text === "string" ? block.text : "").join("");
}

function physical(model: Model<Api> | undefined, level: ModelThinkingLevel | undefined): PhysicalPair | undefined {
  if (!model || model.api === "pi-virtual" || !level || !efforts.includes(level as AutomaticEffort)) return undefined;
  if (!getSupportedThinkingLevels(model).includes(level)) return undefined;
  return { provider: model.provider, model: model.id, effort: level as AutomaticEffort };
}

function pair(value: unknown, ctx: ExtensionContext, requireSupportedEffort = true): PhysicalPair | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.provider !== "string" || typeof candidate.model !== "string" || typeof candidate.effort !== "string") return undefined;
  const model = ctx.modelRegistry.find(candidate.provider, candidate.model);
  const level = candidate.effort as AutomaticEffort;
  if (!model || model.api === "pi-virtual" || !efforts.includes(level)) return undefined;
  return requireSupportedEffort ? physical(model, level) : {
    provider: model.provider, model: model.id, effort: level,
  };
}

function state(value: unknown, ctx: ExtensionContext): State | undefined {
  if (!value || typeof value !== "object" || (value as { version?: unknown }).version !== 1) return undefined;
  const raw = value as { current?: unknown; captured?: unknown; tier?: unknown; heldTurns?: unknown; spike?: unknown };
  // Saved pairs establish identity; actual route evidence is validated separately.
  const current = pair(raw.current, ctx, false);
  const tier = typeof raw.tier === "string" && tiers.includes(raw.tier as Tier) ? raw.tier as Tier : undefined;
  const heldTurns = typeof raw.heldTurns === "number" && Number.isSafeInteger(raw.heldTurns) && raw.heldTurns > 0
    ? raw.heldTurns : undefined;
  const spike = raw.spike === true ? true : undefined;
  return current
    ? {
      version: 1,
      current,
      captured: pair(raw.captured, ctx, false),
      ...(tier ? { tier } : {}),
      ...(heldTurns ? { heldTurns } : {}),
      ...(spike ? { spike } : {}),
    }
    : undefined;
}

function branchState(ctx: ExtensionContext): State | undefined {
  for (const entry of ctx.sessionManager.getBranch().toReversed()) {
    if (entry.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY || !entry.data || typeof entry.data !== "object") continue;
    const raw = entry.data as { provider?: unknown; modelId?: unknown; state?: unknown };
    if (raw.provider === provider && raw.modelId === modelId) return state(raw.state, ctx);
  }
  return undefined;
}

function branchCurrent(ctx: ExtensionContext): PhysicalPair | undefined {
  for (const entry of ctx.sessionManager.getBranch().toReversed()) {
    if (entry.type === "message" && entry.message.role === "assistant"
      && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") {
      const observed = physical(
        ctx.modelRegistry.find(entry.message.provider, entry.message.model), entry.message.thinkingLevel,
      );
      if (observed) return observed;
    }
    if (entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY
      && entry.data && typeof entry.data === "object") {
      const raw = entry.data as { provider?: unknown; modelId?: unknown; state?: unknown };
      if (raw.provider === provider && raw.modelId === modelId) {
        const current = pair(state(raw.state, ctx)?.current, ctx);
        if (current) return current;
      }
    }
  }
  return undefined;
}

// Inspects the branch's last answer after any cache-invalidating rewrite to determine
// whether the prompt cache is warm (for cache-break warnings) and eligible for warm holding.
function warmInfo(ctx: ExtensionContext, saved: State | undefined): { tier?: Tier; contextTokens?: number } {
  const branch = ctx.sessionManager.getBranch();
  const invalidated = branch.findLastIndex((entry) => entry.type === "compaction"
    || entry.type === "context_edit"
    || (entry.type === "custom" && entry.customType === "pi-shake"));
  const last = branch.slice(invalidated + 1).findLast((entry) => entry.type === "message"
    && entry.message.role === "assistant" && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted");
  if (last?.type !== "message" || last.message.role !== "assistant") return {};
  const usage = last.message.usage;
  const contextTokens = usage
    ? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    : 0;
  if (contextTokens < WARM_MIN_CONTEXT_TOKENS) return {};
  const windowMs = warmWindowMs({ provider: last.message.provider, model: last.message.model });
  if (Date.now() - last.message.timestamp >= windowMs) return {};
  const holdEligible = saved?.tier && !saved.spike && (saved.heldTurns ?? 0) < MAX_WARM_HOLD_TURNS;
  return { ...(holdEligible ? { tier: saved.tier } : {}), contextTokens };
}

const mainToolArgKeys = ["path", "file_path", "command", "query", "pattern", "url", "task", "name", "action"] as const;

function toolSummary(block: unknown): string | undefined {
  if (!block || typeof block !== "object") return undefined;
  const call = block as { type?: unknown; name?: unknown; arguments?: unknown };
  if (call.type !== "toolCall" || typeof call.name !== "string" || !call.name.trim()) return undefined;
  const args = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
    ? call.arguments as Record<string, unknown> : undefined;
  let detail = "";
  if (args) {
    for (const key of mainToolArgKeys) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) { detail = value.trim(); break; }
      if (Array.isArray(value)) {
        const joined = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).join(" ");
        if (joined) { detail = joined; break; }
      }
    }
  }
  return (detail ? `${call.name} ${detail}` : call.name).replace(/\s+/g, " ").trim().slice(0, 100);
}

function previousTurn(ctx: ExtensionContext, boundary: number, currentEntryIndex: number): PreviousTurn | undefined {
  const branch = ctx.sessionManager.getBranch();
  const compacted = branch.findLastIndex((entry) => entry.type === "compaction");
  if (boundary <= compacted || boundary < 0 || currentEntryIndex <= boundary) return undefined;
  const start = branch[boundary];
  if (start?.type !== "message" || start.message.role !== "user") return undefined;
  const user = text(start.message.content).trim();
  if (!user || user.startsWith("<skill ")) return undefined;
  const tools: string[] = [];
  let failedToolCalls = 0;
  let assistant = "";
  for (const entry of branch.slice(boundary + 1, currentEntryIndex)) {
    if (entry.type !== "message") continue;
    if (entry.message.role === "assistant" && entry.message.stopReason !== "error" && entry.message.stopReason !== "aborted") {
      const reply = text(entry.message.content).trim();
      if (reply) assistant = reply;
      if (Array.isArray(entry.message.content)) {
        for (const block of entry.message.content) {
          const summary = toolSummary(block);
          if (summary && !tools.includes(summary)) tools.push(summary);
        }
      }
    } else if (entry.message.role === "toolResult" && entry.message.isError) {
      failedToolCalls++;
    }
  }
  if (!assistant && !tools.length && !failedToolCalls) return undefined;
  return {
    user,
    ...(tools.length ? { tools: tools.slice(-8) } : {}),
    ...(failedToolCalls > 0 ? { failedToolCalls } : {}),
    ...(assistant ? { assistant } : {}),
  };
}

const MAX_STRUGGLE_TURNS = 3;

function recentStruggle(ctx: ExtensionContext, currentEntryIndex: number): RecentStruggle | undefined {
  if (currentEntryIndex <= 0) return undefined;
  const branch = ctx.sessionManager.getBranch();
  const compacted = branch.findLastIndex((entry) => entry.type === "compaction");
  const userIndices: number[] = [];
  for (let i = Math.max(0, compacted + 1); i < currentEntryIndex; i++) {
    const entry = branch[i];
    if (entry?.type === "message" && entry.message.role === "user") userIndices.push(i);
  }
  const recent = userIndices.slice(-MAX_STRUGGLE_TURNS);
  let failedToolTurns = 0;
  let totalFailedTools = 0;
  for (let pos = recent.length - 1; pos >= 0; pos--) {
    const start = recent[pos]!;
    const end = pos + 1 < recent.length ? recent[pos + 1]! : currentEntryIndex;
    let turnErrors = 0;
    for (let i = start + 1; i < end; i++) {
      const entry = branch[i];
      if (entry?.type === "message" && entry.message.role === "toolResult" && entry.message.isError) {
        turnErrors++;
      }
    }
    if (turnErrors === 0) break;
    failedToolTurns++;
    totalFailedTools += turnErrors;
  }
  return failedToolTurns >= 2 ? { failedToolTurns, totalFailedTools } : undefined;
}

function lastUser(ctx: ExtensionContext) {
  return ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "user");
}

function selectedPhysical(ctx: ExtensionContext): PhysicalPair | undefined {
  let model: Model<Api> | undefined;
  let effort: ModelThinkingLevel | undefined;
  let captured: PhysicalPair | undefined;
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "thinking_level_change") effort = entry.thinkingLevel as ModelThinkingLevel;
    if (entry.type === "model_change") {
      const next = ctx.modelRegistry.find(entry.provider, entry.modelId);
      model = next?.api === "pi-virtual" ? undefined : next;
    }
    captured = physical(model, effort) ?? captured;
  }
  return captured;
}

function startingTextMatches(candidate: Candidate, value: string): boolean {
  if (value === candidate.expected) return true;
  if (!candidate.imageMimes?.length) return false;
  const prefix = candidate.expected + "\n\n";
  if (!value.startsWith(prefix)) return false;
  const hints = value.slice(prefix.length).split("\n");
  if (!hints.length || hints.length > candidate.imageMimes.length * 2) return false;
  return hints.every((hint) => {
    if (hint === "[Image omitted: could not be converted to a supported inline image format.]"
      || hint === "[Image omitted: could not be resized below the inline image size limit.]") return true;
    const converted = /^\[Image converted from ([^\r\n]+) to (image\/(?:png|jpeg|gif|webp))\.\]$/.exec(hint);
    if (converted) return candidate.imageMimes!.includes(converted[1]!);
    const dimensions = /^\[Image: original (\d+)x(\d+), displayed at (\d+)x(\d+)\. Multiply coordinates by (\d+\.\d{2}) to map to original image\.\]$/.exec(hint);
    if (!dimensions) return false;
    const [width, height, displayedWidth, displayedHeight] = dimensions.slice(1, 5).map(Number);
    return [width, height, displayedWidth, displayedHeight].every((number) => Number.isSafeInteger(number) && number! > 0)
      && (width! / displayedWidth!).toFixed(2) === dimensions[5];
  });
}

function confirmation(value: string) {
  return /^(yes|y|yep|yeah|ok|okay|k|sure|no|nope|thanks|thank you|go|go ahead|go on|continue|keep going|do it|proceed(?: with (?:edits|updates|changes))?|apply|implement|lgtm|approve|approved|sounds good|looks good|carry on|ship it|yes please|please do|next|show(?: a| the)?(?: full| proposed)? diff|\d+)[.!]*$/i.test(value.trim());
}

export default function autoModel(pi: ExtensionAPI, configuration?: unknown, options: { directory?: string } = {}): void {
  let raw: Candidate | undefined;
  let accepted: Candidate | undefined;
  let captured: PhysicalPair | undefined;
  let generation = 0;
  let lifecycle = new AbortController();
  let activeSession = "";
  const invalidate = () => {
    lifecycle.abort(); lifecycle = new AbortController(); generation++;
    raw = undefined; accepted = undefined;
  };
  const restore = (ctx: ExtensionContext) => {
    invalidate(); activeSession = ctx.sessionManager.getSessionId();
    captured = physical(ctx.model, ctx.thinkingLevel) ?? branchState(ctx)?.captured ?? selectedPhysical(ctx);
  };

  pi.registerVirtualModel<State>({
    provider, id: modelId, name: "Auto", thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
    async route(request, ctx) {
      const saved = state(request.state, ctx) ?? branchState(ctx);
      const current = branchCurrent(ctx) ?? physical(request.previous?.model, request.previous?.thinkingLevel) ?? pair(saved?.current, ctx);
      const startup = captured ?? saved?.captured;
      if (request.reason === "direct") {
        return resolveRoute(controls.policy(ctx), { direct: true, current, captured: startup }, ctx.modelRegistry);
      }
      const failed = request.reason === "retry" ? request.failed : undefined;
      const stickyPair = failed ? physical(failed.model, failed.thinkingLevel)
        : request.reason === "continuation" ? current : undefined;
      if (stickyPair) {
        request.signal?.throwIfAborted();
        return {
          model: ctx.modelRegistry.find(stickyPair.provider, stickyPair.model)!,
          thinkingLevel: stickyPair.effort, state: request.state,
        };
      }
      const candidate = request.reason === "user" ? accepted : undefined;
      accepted = undefined;
      const branch = ctx.sessionManager.getBranch();
      const boundary = candidate?.lastUserId
        ? branch.findIndex((entry) => entry.id === candidate.lastUserId) : -1;
      const entryIndex = candidate?.startingMessage ? branch.findIndex(
        (item, index) => index > boundary && item.type === "message" && item.message.role === "user",
      ) : -1;
      const entry = entryIndex >= 0 ? branch[entryIndex] : undefined;
      const starting = candidate?.startingMessage;
      const represented = starting && request.messages.some((message) => message.role === "user"
        && message.timestamp === starting.timestamp && text(message.content) === starting.text);
      const owned = candidate && candidate.generation === generation && candidate.sessionId === activeSession
        && activeSession === ctx.sessionManager.getSessionId() && entry?.type === "message"
        && entry.message.role === "user" && entry.id !== candidate.lastUserId
        && entry.message.timestamp === starting?.timestamp
        && text(entry.message.content) === starting?.text && represented;
      const version = generation;
      const sessionId = ctx.sessionManager.getSessionId();
      const userEntryId = owned ? entry.id : undefined;
      const originSignal = lifecycle.signal;
      const prev = owned && candidate.task?.kind === "typed" ? previousTurn(ctx, boundary, entryIndex) : undefined;
      const struggle = owned && candidate.task?.kind === "typed" ? recentStruggle(ctx, entryIndex) : undefined;
      const attachedImages = owned && candidate.task?.kind === "typed" && candidate.imageMimes?.length
        ? candidate.imageMimes.length : undefined;
      const task = owned && candidate.task
        ? (candidate.task.kind === "typed"
          ? {
            ...candidate.task,
            ...(prev ? { previousTurn: prev } : {}),
            ...(struggle ? { recentStruggle: struggle } : {}),
            ...(attachedImages ? { attachedImages } : {}),
          }
          : candidate.task)
        : undefined;
      const activePolicy = controls.policy(ctx);
      const activeGate = controls.gate();
      const warm = owned && candidate.task ? warmInfo(ctx, saved) : {};
      const result = await resolveTaskRoute(activePolicy, {
        task, current, captured: startup,
        // A prompt or skill while the cache is warm is re-sent uncached on a switch, so only a bigger tier is worth it.
        warmTier: warm.tier,
      }, ctx.modelRegistry, {
        signal: request.signal, lifecycleSignal: originSignal,
        onClassifierUsage(record) {
          if (!userEntryId || version !== generation || sessionId !== activeSession || sessionId !== ctx.sessionManager.getSessionId()) return;
          if (!ctx.sessionManager.getBranch().some((item) => item.id === userEntryId)) return;
          pi.appendEntry("pi-auto-model.classifier-usage", {
            sessionId, userEntryId, pair: record.pair, usage: record.usage,
            outcome: record.outcome, ...(record.tier ? { tier: record.tier } : {}),
          });
        },
      });
      request.signal?.throwIfAborted();
      if (originSignal.aborted || version !== generation || sessionId !== activeSession) {
        throw new Error("Auto task was canceled before dispatch; submit it in the active session.");
      }
      let finalModel = result.model;
      let finalEffort = result.thinkingLevel;
      let tier = result.tier ?? saved?.tier;
      let heldTurns = result.held
        ? (saved?.heldTurns ?? 0) + 1
        : (task ? 0 : (saved?.heldTurns ?? 0));
      let spike: boolean | undefined = task ? undefined : saved?.spike;

      if (owned && task && ctx.mode === "tui" && ctx.hasUI) {
        const plan = planEscalationGate(activePolicy, {
          gate: activeGate,
          decision: result,
          current,
          currentTier: saved?.spike ? undefined : saved?.tier,
          warmContextTokens: warm.contextTokens,
        }, ctx.modelRegistry);
        if (plan) {
          const picked = await ctx.ui.select(plan.title, plan.actions.map((action) => action.label));
          request.signal?.throwIfAborted();
          if (originSignal.aborted || version !== generation || sessionId !== activeSession) {
            throw new Error("Auto task was canceled before dispatch; submit it in the active session.");
          }
          const action = plan.actions.find((candidate) => candidate.label === picked) ?? plan.fallback;
          const resolved = ctx.modelRegistry.find(action.pair.provider, action.pair.model);
          if (resolved) {
            finalModel = resolved;
            finalEffort = action.pair.effort;
            if (action.kind === "spike") {
              tier = saved?.tier;
              heldTurns = 0;
              spike = true;
            } else if (action.kind === "stay") {
              tier = action.tier ?? saved?.tier;
              heldTurns = current && action.pair.provider === current.provider && action.pair.model === current.model
                ? (saved?.heldTurns ?? 0) : 0;
              spike = undefined;
            } else if (action.kind === "bump-effort") {
              tier = action.tier ?? saved?.tier;
              heldTurns = 0;
              spike = undefined;
            } else {
              tier = action.tier;
              heldTurns = 0;
              spike = undefined;
            }
          }
        }
      }

      const chosen = physical(finalModel, finalEffort)!;
      if (result.source === "fallback" && result.classification && ctx.hasUI) {
        ctx.ui.notify(
          `${describeClassificationFailure(result.classification)}; routed to ${result.tier} (${formatPair(chosen)}).`,
          "warning",
        );
      }
      return {
        model: finalModel,
        thinkingLevel: finalEffort,
        state: {
          version: 1,
          current: chosen,
          captured: startup,
          ...(tier ? { tier } : {}),
          ...(heldTurns > 0 ? { heldTurns } : {}),
          ...(spike ? { spike } : {}),
        },
      };
    },
  });

  pi.on("session_start", (_event, ctx) => restore(ctx));
  pi.on("session_tree", (_event, ctx) => restore(ctx));
  pi.on("session_shutdown", () => { invalidate(); activeSession = ""; captured = undefined; });
  pi.on("agent_end", () => { raw = undefined; accepted = undefined; });
  pi.on("model_select", (event, ctx) => {
    invalidate(); activeSession = ctx.sessionManager.getSessionId();
    captured = physical(event.model, ctx.thinkingLevel) ?? selectedPhysical(ctx)
      ?? physical(event.previousModel, ctx.thinkingLevel) ?? branchState(ctx)?.captured ?? captured;
  });

  pi.on("input", (event, ctx) => {
    raw = undefined;
    if (ctx.model?.provider !== provider || ctx.model.id !== modelId || ctx.model.api !== "pi-virtual") return;
    if (event.source === "extension" || event.streamingBehavior || !ctx.isIdle() || ctx.hasPendingMessages()) return;
    let expected = event.text;
    let task: TaskInput["task"];
    let path: string | undefined;
    if (event.text.startsWith("/skill:")) {
      const split = event.text.indexOf(" ");
      const name = split < 0 ? event.text.slice(7) : event.text.slice(7, split);
      const args = split < 0 ? "" : event.text.slice(split + 1).trim();
      const command = pi.getCommands().find((item) => item.source === "skill" && item.name === `skill:${name}`);
      path = command?.sourceInfo?.path;
      if (!path || !command) return;
      try {
        const content = readFileSync(path, "utf8");
        const block = `<skill name="${name}" location="${path}">\nReferences are relative to ${dirname(path)}.\n\n${stripFrontmatter(content).trim()}\n</skill>`;
        expected = args ? `${block}\n\n${args}` : block;
        task = { kind: "skill", name, description: command.description ?? "", content };
      } catch { return; }
    } else if (/^\/[a-zA-Z0-9:_-]+(?:\s|$)/.test(event.text)) return;
    else if (!confirmation(event.text) && event.text.trim()) task = { kind: "typed", text: event.text };
    raw = { expected, task, path, sessionId: ctx.sessionManager.getSessionId(), lastUserId: lastUser(ctx)?.id, generation };
  });

  pi.on("message_start", (event, ctx) => {
    if (event.message.role !== "user" || !accepted || accepted.startingMessage) return;
    if (accepted.generation !== generation || accepted.sessionId !== ctx.sessionManager.getSessionId()) return;
    const startingText = text(event.message.content);
    // Preserve the entire accepted task. Only source-defined, bounded image notes
    // can follow it; an earlier event handler cannot supply a replacement identity.
    if (!startingTextMatches(accepted, startingText)) { accepted = undefined; return; }
    accepted.startingMessage = { text: startingText, timestamp: event.message.timestamp };
  });

  pi.on("before_agent_start", (event, ctx) => {
    accepted = undefined;
    const candidate = raw; raw = undefined;
    if (event.messageType !== "user" || !candidate || candidate.expected !== event.prompt) return;
    if (candidate.generation !== generation || candidate.sessionId !== ctx.sessionManager.getSessionId()) return;
    if (candidate.path && candidate.task?.kind === "skill") {
      try { if (readFileSync(candidate.path, "utf8") !== candidate.task.content) return; }
      catch { return; }
    }
    candidate.imageMimes = event.images?.map((image) => image.mimeType.split(";")[0]!.trim().toLowerCase());
    accepted = candidate;
  });

  const current = (ctx: ExtensionContext) => physical(ctx.model, ctx.thinkingLevel) ?? branchCurrent(ctx) ?? pair(captured, ctx);
  const controls = registerControls(pi, {
    directory: options.directory,
    readPolicy: () => configuration,
    setPolicy: (raw) => { configuration = raw; },
    current,
    capture: (value) => { captured = value; },
    invalidate,
    clearPopup: () => popups.clear(),
  });
  const popups = registerPopups(pi, { policy: controls.policy, current });
}
