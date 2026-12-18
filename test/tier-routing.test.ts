import { ModelRegistry, SessionManager, VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { WARM_MS } from "../src/policy.ts";
import { createFixture, type Fixture } from "./support/session.ts";
import { createUI } from "./support/ui.ts";

/** Moves the wall clock past the warm window, so the last answer's prompt cache has lapsed. */
function coldCache() {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + WARM_MS + 1);
}

const sol = { provider: "github-copilot", model: "gpt-6.1-sol", effort: "xhigh" };
const luna = { provider: "github-copilot", model: "gpt-6-luna", effort: "high" };
const lunaXhigh = { ...luna, effort: "xhigh" };

function last(f: Fixture) {
  return f.session.messages.filter((message) => message.role === "assistant").at(-1)!;
}

async function select(f: Fixture) {
  const auto = f.runtime.getModel("pi-auto-model", "auto");
  expect(auto?.api).toBe("pi-virtual");
  await f.session.setModel(auto!);
}

function config() {
  return {
    version: 1, mode: "model-and-effort", summaryTier: "trivial",
    tiers: { trivial: { ...luna }, moderate: { ...lunaXhigh }, complex: { ...sol }, frontier: { ...sol } },
    classifier: { ...luna, maxInputChars: 12000, maxOutputTokens: 256, timeoutMs: 10000 },
  };
}

function states(f: Fixture) {
  return f.session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === VIRTUAL_MODEL_STATE_ENTRY);
}

test("an explicit loaded trivial skill dispatches Terra/low without classification", async () => {
  const f = await createFixture({ skills: [{ name: "new-skill", description: "Small work", tier: "trivial" }] });
  try {
    expect(f.session.model?.id).toBe("gpt-6.1-sol");
    await select(f);
    f.respond("main answer");
    await f.session.prompt("/skill:new-skill");
    expect(last(f).model).toBe("gpt-6.1-terra");
    expect(last(f).thinkingLevel).toBe("low");
    expect(last(f).stopReason).toBe("stop");
    expect(f.faux.state.callCount).toBe(1);
    expect(f.session.model?.id).toBe("auto");
    expect(f.errors).toEqual([]);
    expect(states(f)).toHaveLength(1);
  } finally { f.close(); }
});

test.each([
  ["moderate", "gpt-6.2-sol", "medium"], ["  CoMpLeX  ", "gpt-6.2-sol", "xhigh"],
  ["frontier", "gpt-6.3-astra", "high"],
])("arbitrary commit skill honors declared %s instead of its name", async (tier, model, effort) => {
  const f = await createFixture({ skills: [{ name: "commit", description: "Work", tier }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:commit extra arguments");
    expect(last(f).model).toBe(model); expect(last(f).thinkingLevel).toBe(effort);
    expect(f.faux.state.callCount).toBe(1);
  } finally { f.close(); }
});

test.each([undefined, "unknown", ["complex"], 7].map((tier) => ({ tier })))(
  "invalid/absent declared tier $tier classifies loaded name and description only", async ({ tier }) => {
    const f = await createFixture({ skills: [{ name: "new-skill", description: "Draft a short PR", tier, body: "POISON_BODY" }] });
    try {
      await select(f);
      const observed: unknown[] = [];
      f.faux.setResponses([(context, _options, _state, model) => {
        const user = context.messages.find((message) => message.role === "user");
        observed.push({ model: model.id, payload: JSON.parse(user!.content as string) });
        return fauxAssistantMessage("moderate");
      }, fauxAssistantMessage("main answer")]);
      await f.session.prompt("/skill:new-skill POISON_ARGUMENTS");
      expect(observed).toEqual([{ model: "gpt-6-luna", payload: { kind: "skill", name: "new-skill", description: "Draft a short PR" } }]);
      expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
      expect(f.faux.state.callCount).toBe(2);
      const usage = f.session.sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "pi-auto-model.classifier-usage");
      expect(usage).toHaveLength(1);
      expect(JSON.stringify(usage)).not.toContain("POISON_BODY");
      expect(JSON.stringify(usage)).not.toContain("POISON_ARGUMENTS");
      expect(f.session.messages.filter((message) => message.role === "assistant")).toHaveLength(1);
    } finally { f.close(); }
  },
);

test.each(["draft a PR", "debug authentication"])("fresh typed %s gets its own tier after a frontier skill once the cache is cold", async (text) => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    coldCache();
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("new task")]);
    await f.session.prompt(text);
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
    expect(f.faux.state.callCount).toBe(3);
  } finally { vi.useRealTimers(); f.close(); }
});

const largeBody = "context ".repeat(9000);

test("a smaller fresh typed task keeps the frontier pair while the cache is warm and context is large", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier", body: largeBody }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("same task")]);
    await f.session.prompt("now debug the failing authentication test");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
    expect(f.faux.state.callCount).toBe(3);
  } finally { f.close(); }
});

test("a small conversation (< 15k input tokens) steps down immediately instead of holding a higher tier", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier" }] });
  try {
    await select(f); f.respond("short answer"); await f.session.prompt("/skill:hard");
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("stepped down")]);
    await f.session.prompt("now debug the failing authentication test");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
  } finally { f.close(); }
});

test("holding a warm model for a trivial task uses the lowest tier mapped to that model", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "complex", body: largeBody }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
    f.faux.setResponses([fauxAssistantMessage("trivial"), fauxAssistantMessage("lowered effort")]);
    await f.session.prompt("rename the local variable");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
  } finally { f.close(); }
});

test("warm-cache holds cap at two consecutive lower-tier tasks and confirmations preserve the count", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier", body: largeBody }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    expect(last(f).model).toBe("gpt-6.3-astra");

    // 1st lower-tier task: held (heldTurns = 1)
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("held 1")]);
    await f.session.prompt("fix a small bug");
    expect(last(f).model).toBe("gpt-6.3-astra");

    // Confirmation preserves heldTurns = 1 without resetting or incrementing
    f.respond("confirmed");
    await f.session.prompt("yes");
    expect(last(f).model).toBe("gpt-6.3-astra");

    // 2nd lower-tier task: held (heldTurns = 2)
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("held 2")]);
    await f.session.prompt("add a unit test for the bug");
    expect(last(f).model).toBe("gpt-6.3-astra");

    // 3rd consecutive lower-tier task: hold cap reached, steps down to moderate
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("stepped down")]);
    await f.session.prompt("clean up unused imports");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
  } finally { f.close(); }
});

test("a higher-tier task resets the consecutive warm-hold counter", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier", body: largeBody }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    // Hold 1
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("held 1")]);
    await f.session.prompt("fix a small bug");
    expect(last(f).model).toBe("gpt-6.3-astra");
    // Genuine frontier task resets counter
    f.faux.setResponses([fauxAssistantMessage("frontier"), fauxAssistantMessage("hard again")]);
    await f.session.prompt("redesign the whole architecture");
    expect(last(f).model).toBe("gpt-6.3-astra");
    // Can hold 2 more consecutive lower-tier tasks again
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("held again 1")]);
    await f.session.prompt("adjust config");
    expect(last(f).model).toBe("gpt-6.3-astra");
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("held again 2")]);
    await f.session.prompt("update comments");
    expect(last(f).model).toBe("gpt-6.3-astra");
  } finally { f.close(); }
});

test("provider-specific warm windows expire Gemini holds after 4 minutes while Copilot GPT stays warm at 20 minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = Date.now();
  vi.setSystemTime(base);
  const gpt = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier", body: largeBody }] });
  try {
    await select(gpt); gpt.respond(); await gpt.session.prompt("/skill:hard");
    // 20 minutes later: Copilot GPT (25m window) is still warm
    vi.setSystemTime(base + 20 * 60 * 1000);
    gpt.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("still warm")]);
    await gpt.session.prompt("small tweak");
    expect(last(gpt).model).toBe("gpt-6.3-astra");
    // 26 minutes after that reply: Copilot GPT is cold
    vi.setSystemTime(base + 46 * 60 * 1000);
    gpt.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("now cold")]);
    await gpt.session.prompt("another small tweak");
    expect(last(gpt).model).toBe("gpt-6.2-sol");
  } finally { gpt.close(); }

  // Gemini on google-vertex (4m window)
  const vertexConfig = {
    version: 1, mode: "model-and-effort", summaryTier: "trivial",
    tiers: {
      trivial: { provider: "google-vertex", model: "gpt-6.1-terra", effort: "low" },
      moderate: { provider: "google-vertex", model: "gpt-6.2-sol", effort: "low" },
      complex: { provider: "google-vertex", model: "gpt-6.3-astra", effort: "high" },
      frontier: { provider: "google-vertex", model: "gpt-6.3-astra", effort: "xhigh" },
    },
    classifier: { provider: "google-vertex", model: "gpt-6-luna", effort: "low", maxInputChars: 12000, maxOutputTokens: 256, timeoutMs: 10000 },
  };
  vi.setSystemTime(base);
  const gemini = await createFixture({
    physicalProvider: "google-vertex",
    configuration: vertexConfig,
    skills: [{ name: "hard", description: "Hard work", tier: "complex", body: largeBody }],
  });
  try {
    await select(gemini); gemini.respond(); await gemini.session.prompt("/skill:hard");
    expect(last(gemini).model).toBe("gpt-6.3-astra");
    // 5 minutes later: google-vertex (4m window) has expired
    vi.setSystemTime(base + 5 * 60 * 1000);
    gemini.faux.setResponses([fauxAssistantMessage("trivial"), fauxAssistantMessage("cold vertex")]);
    await gemini.session.prompt("quick rename");
    expect(last(gemini).model).toBe("gpt-6.1-terra");
  } finally { vi.useRealTimers(); gemini.close(); }
});

test.each(["compaction", "pi-shake"] as const)("%s invalidates the warm cache so the next smaller task steps down immediately", async (kind) => {
  const f = await createFixture({ skills: [
    { name: "hard", description: "Hard work", tier: "frontier", body: largeBody },
    { name: "small", description: "Small work", tier: "trivial" },
  ] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
    const branch = f.session.sessionManager.getBranch();
    if (kind === "compaction") {
      f.session.sessionManager.appendCompaction("compacted summary", branch.at(-1)!.id, 4000);
    } else {
      f.session.sessionManager.appendCustomEntry("pi-shake", { v: 1, modes: { tools: true, images: true, thinking: true } });
    }
    f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-terra"); expect(last(f).thinkingLevel).toBe("low");
  } finally { f.close(); }
});

test("two consecutive tool-error turns add recentStruggle and inline images add attachedImages to the classifier payload", async () => {
  const f = await createFixture({ tools: ["read"] });
  try {
    await select(f);
    const observed: unknown[] = [];
    // Turn 1: 1 failed tool call
    f.faux.setResponses([
      fauxAssistantMessage("moderate"),
      fauxAssistantMessage([fauxToolCall("read", { path: "/missing-one" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("First read failed."),
      // Turn 2: 2 failed tool calls
      fauxAssistantMessage("moderate"),
      fauxAssistantMessage([
        fauxToolCall("read", { path: "/missing-two" }),
        fauxToolCall("read", { path: "/missing-three" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Still failing."),
      // Turn 3: classifier observes recentStruggle + attachedImages
      (context) => {
        const user = context.messages.find((message) => message.role === "user");
        observed.push(JSON.parse(user!.content as string));
        return fauxAssistantMessage("complex");
      },
      fauxAssistantMessage("Escalated fix."),
    ]);
    await f.session.prompt("check config one");
    await f.session.prompt("try another path");
    await f.session.prompt("still broken, look at this screenshot", {
      images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      kind: "typed",
      text: "still broken, look at this screenshot",
      attachedImages: 1,
      recentStruggle: { failedToolTurns: 2, totalFailedTools: 3 },
    });
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("xhigh");

    // Compaction clears recentStruggle
    const branch = f.session.sessionManager.getBranch();
    f.session.sessionManager.appendCompaction("summary", branch.at(-1)!.id, 4000);
    f.faux.setResponses([
      (context) => {
        const user = context.messages.find((message) => message.role === "user");
        observed.push(JSON.parse(user!.content as string));
        return fauxAssistantMessage("trivial");
      },
      fauxAssistantMessage("clean"),
    ]);
    await f.session.prompt("rename the variable");
    expect(observed.at(-1)).toEqual({ kind: "typed", text: "rename the variable" });
  } finally { f.close(); }
});

test("a follow-up typed task includes previous typed turn tools and failures in classifier payload", async () => {
  const f = await createFixture({ tools: ["read"] });
  try {
    await select(f);
    const observed: unknown[] = [];
    f.faux.setResponses([
      fauxAssistantMessage("moderate"),
      fauxAssistantMessage([fauxToolCall("read", { path: "/nonexistent-auto-model-path" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("The file read failed; want me to check another path?"),
      (context) => {
        const user = context.messages.find((message) => message.role === "user");
        observed.push(JSON.parse(user!.content as string));
        return fauxAssistantMessage("complex");
      },
      fauxAssistantMessage("escalated answer"),
    ]);
    await f.session.prompt("check the missing config file");
    await f.session.prompt("redistribute the config loader across modules");
    expect(observed).toEqual([{
      kind: "typed",
      text: "redistribute the config loader across modules",
      previousTurn: {
        user: "check the missing config file",
        tools: ["read /nonexistent-auto-model-path"],
        failedToolCalls: 1,
        assistant: "The file read failed; want me to check another path?",
      },
    }]);
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
    const branch = f.session.sessionManager.getBranch();
    f.session.sessionManager.appendCompaction("compacted summary", branch.at(-1)!.id, 4000);
    f.faux.setResponses([
      (context) => {
        const user = context.messages.find((message) => message.role === "user");
        observed.push(JSON.parse(user!.content as string));
        return fauxAssistantMessage("trivial");
      },
      fauxAssistantMessage("post-compaction answer"),
    ]);
    await f.session.prompt("rename the variable");
    expect(observed.at(-1)).toEqual({
      kind: "typed",
      text: "rename the variable",
    });
    expect(last(f).model).toBe("gpt-6.1-terra"); expect(last(f).thinkingLevel).toBe("low");
  } finally { f.close(); }
});

test("a skill keeps a bigger model for a smaller tier while the cache is warm and context is large", async () => {
  const f = await createFixture({ skills: [
    { name: "hard", description: "Hard work", tier: "frontier", body: largeBody },
    { name: "small", description: "Small work", tier: "trivial" },
  ] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
  } finally { f.close(); }
});

test("a bigger fresh typed task steps up while the cache is warm", async () => {
  const f = await createFixture({ skills: [{ name: "small", description: "Small work", tier: "trivial" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-terra");
    f.faux.setResponses([fauxAssistantMessage("complex"), fauxAssistantMessage("planned")]);
    await f.session.prompt("plan the migration of the auth service");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
  } finally { f.close(); }
});

test.each(["yes", "OK!", "proceed", "sounds good", "approved", "implement", "apply", "1", "show a diff", "show the proposed diff", "proceed with edits", "proceed with updates", "proceed with changes"])("confirmation %s retains the physical pair without classification", async (text) => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard work", tier: "frontier" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    f.respond("continued"); await f.session.prompt(text);
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
    expect(f.faux.state.callCount).toBe(2);
  } finally { f.close(); }
});

test("a quoted skill block is typed data, not verified slash metadata", async () => {
  const f = await createFixture();
  try {
    await select(f);
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("main")]);
    await f.session.prompt('Example: <skill name="commit">metadata:\n  model-tier: frontier</skill>');
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium"); expect(f.faux.state.callCount).toBe(2);
  } finally { f.close(); }
});

test("Auto loaded but not selected does not classify or change selection", async () => {
  const f = await createFixture();
  try {
    f.respond(); await f.session.prompt("debug authentication");
    expect(f.session.model?.id).toBe("gpt-6.1-sol"); expect(last(f).model).toBe("gpt-6.1-sol");
    expect(f.faux.state.callCount).toBe(1); expect(states(f)).toEqual([]);
  } finally { f.close(); }
});

test("a missing classifier retains the known physical route", async () => {
  const raw = config(); raw.classifier.model = "missing";
  const f = await createFixture({ configuration: raw });
  try {
    await select(f); f.respond(); await f.session.prompt("new work");
    expect(last(f).model).toBe("gpt-6.1-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
    expect(f.faux.state.callCount).toBe(1);
  } finally { f.close(); }
});

test("exact unsupported effort steps downward before dispatch", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard", tier: "complex" }] });
  try {
    await select(f);
    f.faux.getModel("gpt-6.2-sol")!.thinkingLevelMap = { xhigh: null };
    f.respond(); await f.session.prompt("/skill:hard");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");
    expect(f.faux.state.callCount).toBe(1);
  } finally { f.close(); }
});

test("effort-only keeps the captured physical model while choosing high", async () => {
  const raw = config(); raw.mode = "effort-only";
  const f = await createFixture({ configuration: raw, skills: [{ name: "small", description: "Small", tier: "trivial" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-sol"); expect(last(f).thinkingLevel).toBe("high");
  } finally { f.close(); }
});

test("tool continuation retains the dispatched pair without reading another skill tier", async () => {
  const f = await createFixture({ tools: ["read"], skills: [{ name: "small", description: "Small", tier: "trivial" }, { name: "hard", description: "Hard", tier: "frontier" }] });
  try {
    await select(f);
    f.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: f.skills[1]!.filePath })], { stopReason: "toolUse" }), fauxAssistantMessage("after tool")]);
    await f.session.prompt("/skill:small");
    expect(f.session.messages.some((message) => message.role === "toolResult")).toBe(true);
    expect(last(f).model).toBe("gpt-6.1-terra"); expect(last(f).thinkingLevel).toBe("low");
    expect(f.faux.state.callCount).toBe(2);
  } finally { f.close(); }
});

test("a retryable live failure retries the failed pair without classification or step-up", async () => {
  const f = await createFixture({ retry: true, skills: [{ name: "hard", description: "Hard", tier: "complex" }] });
  try {
    await select(f);
    const models: string[] = [];
    f.faux.setResponses([(_context, _options, _state, model) => {
      models.push(model.id);
      return fauxAssistantMessage("failure", { stopReason: "error", errorMessage: "429 rate limit" });
    }, (_context, _options, _state, model) => {
      models.push(model.id); return fauxAssistantMessage("recovered");
    }]);
    await f.session.prompt("/skill:hard");
    expect(models).toEqual(["gpt-6.2-sol", "gpt-6.2-sol"]);
    expect(last(f).thinkingLevel).toBe("xhigh"); expect(last(f).stopReason).toBe("stop");
  } finally { f.close(); }
});

test("physical catalog collisions are rejected without replacing the model", async () => {
  const f = await createFixture({ physicalAuto: true });
  try {
    expect(f.runtime.getModel("pi-auto-model", "auto")?.api).not.toBe("pi-virtual");
    expect(f.errors.join("\n")).toMatch(/physical model/);
    expect(f.session.model?.id).toBe("gpt-6.1-sol");
    expect(f.faux.state.callCount).toBe(0);
  } finally { f.close(); }
});

test("invalid automatic max is actionable before any physical dispatch", async () => {
  const raw = config(); raw.classifier.effort = "max";
  const f = await createFixture({ configuration: raw });
  try {
    await select(f); f.respond(); await f.session.prompt("new work");
    expect(last(f).stopReason).toBe("error");
    expect(last(f).errorMessage).toContain("config.classifier.effort");
    expect(f.faux.state.callCount).toBe(0);
  } finally { f.close(); }
});

test("saved Auto selection and native physical state restore before the first resumed request", async () => {
  const first = await createFixture({ skills: [{ name: "small", description: "Small", tier: "trivial" }] });
  let restored: Fixture | undefined;
  try {
    await select(first); first.respond(); await first.session.prompt("/skill:small");
    const entries = structuredClone(first.session.sessionManager.getEntries());
    const manager = SessionManager.inMemory(undefined, undefined, [first.session.sessionManager.getHeader()!, ...entries]);
    restored = await createFixture({ restore: true, sessionManager: manager });
    expect(restored.session.model?.id).toBe("auto");
    restored.respond(); await restored.session.prompt("yes");
    expect(last(restored).model).toBe("gpt-6.1-terra"); expect(last(restored).thinkingLevel).toBe("low");
    expect(restored.faux.state.callCount).toBe(1); expect(restored.errors).toEqual([]);
  } finally { restored?.close(); first.close(); }
});

test("all configured tiers unavailable retain a known physical pair without stepping up", async () => {
  const raw = config();
  for (const tier of Object.values(raw.tiers)) tier.model = "missing";
  const f = await createFixture({ configuration: raw, skills: [{ name: "small", description: "Small", tier: "trivial" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
    expect(f.faux.state.callCount).toBe(1);
  } finally { f.close(); }
});

test("a prompt starting with an absolute file path classifies on a cold Auto session", async () => {
  const manager = SessionManager.inMemory();
  manager.appendModelChange("pi-auto-model", "auto"); manager.appendThinkingLevelChange("xhigh");
  manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
  const f = await createFixture({ restore: true, sessionManager: manager });
  try {
    expect(f.session.model?.id).toBe("auto");
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("main")]);
    await f.session.prompt("/var/folders/1k/tmp/Screenshot\\ 2026-10-19.png\n\nthe UI here is a bit ugly");
    expect(last(f).stopReason).toBe("stop");
    expect(last(f).model).toBe("gpt-6.2-sol");
    expect(last(f).thinkingLevel).toBe("medium");
    expect(f.faux.state.callCount).toBe(2);
  } finally { f.close(); }
});

test("escalation gate in TUI lets the user stay, bump effort, upgrade, or take a non-sticky one-turn spike", async () => {
  const display = createUI();
  const f = await createFixture({
    mode: "tui", ui: display.ui,
    skills: [
      { name: "small", description: "Small work", tier: "trivial" },
      { name: "mod", description: "Moderate work", tier: "moderate" },
      { name: "hardest", description: "Frontier work", tier: "frontier", body: largeBody },
    ],
  });
  try {
    await f.session.prompt("/automodel gate model-upgrade");
    await select(f);
    // Start on trivial (Terra/low)
    f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-terra");

    // 1. Dismissing (Escape -> undefined) keeps Terra/low instead of upgrading to Astra
    display.answers.push(undefined);
    f.faux.setResponses([fauxAssistantMessage("frontier"), fauxAssistantMessage("stayed")]);
    await f.session.prompt("redesign the whole architecture");
    expect(display.dialogs).toHaveLength(1);
    expect(display.dialogs[0]!.choices).toHaveLength(4);
    expect(last(f).model).toBe("gpt-6.1-terra"); expect(last(f).thinkingLevel).toBe("low");

    // 2. Bump effort keeps Terra at next higher supported effort (medium)
    display.answers.push("Keep github-copilot/gpt-6.1-terra, bump effort to medium");
    f.faux.setResponses([fauxAssistantMessage("frontier"), fauxAssistantMessage("bumped")]);
    await f.session.prompt("redesign the whole architecture again");
    expect(last(f).model).toBe("gpt-6.1-terra"); expect(last(f).thinkingLevel).toBe("medium");

    // 3. One-turn spike runs Astra/high on a large context, confirmation keeps Astra/high,
    //    and the next fresh moderate task steps back to Sol/medium without warm-holding Astra
    display.answers.push("One-turn spike: frontier — github-copilot/gpt-6.3-astra (high)");
    f.respond("spiked reply"); await f.session.prompt("/skill:hardest");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");

    // Confirmation stays on Astra without opening a gate
    const dialogCountBeforeConfirm = display.dialogs.length;
    f.respond("confirmed spike"); await f.session.prompt("yes");
    expect(display.dialogs).toHaveLength(dialogCountBeforeConfirm);
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");

    // Next fresh moderate task does NOT hold Astra (spike is non-sticky)
    f.faux.setResponses([fauxAssistantMessage("moderate"), fauxAssistantMessage("back to moderate")]);
    await f.session.prompt("implement the helper function");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("medium");

    // 4. Choosing Upgrade switches to Astra/high normally
    display.answers.push("Upgrade to frontier — github-copilot/gpt-6.3-astra (high)");
    f.faux.setResponses([fauxAssistantMessage("frontier"), fauxAssistantMessage("upgraded")]);
    await f.session.prompt("plan the full system migration");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
  } finally { f.close(); }
});

test("escalation gate never prompts in non-interactive print mode", async () => {
  const f = await createFixture({
    mode: "print",
    skills: [
      { name: "small", description: "Small work", tier: "trivial" },
      { name: "hardest", description: "Frontier work", tier: "frontier" },
    ],
  });
  try {
    await f.session.prompt("/automodel gate complex");
    await select(f);
    f.respond(); await f.session.prompt("/skill:small");
    expect(last(f).model).toBe("gpt-6.1-terra");
    f.respond(); await f.session.prompt("/skill:hardest");
    expect(last(f).model).toBe("gpt-6.3-astra"); expect(last(f).thinkingLevel).toBe("high");
  } finally { f.close(); }
});

test("an unusable classified tier with no captured or active pair falls back to moderate and warns", async () => {
  const display = createUI();
  const manager = SessionManager.inMemory();
  manager.appendModelChange("pi-auto-model", "auto"); manager.appendThinkingLevelChange("xhigh");
  manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
  const f = await createFixture({ mode: "tui", ui: display.ui, restore: true, sessionManager: manager });
  try {
    expect(f.session.model?.id).toBe("auto");
    f.faux.setResponses([fauxAssistantMessage("unknown"), fauxAssistantMessage("main")]);
    await f.session.prompt("new task");
    expect(last(f).stopReason).toBe("stop");
    expect(last(f).model).toBe("gpt-6.2-sol");
    expect(last(f).thinkingLevel).toBe("medium");
    expect(f.faux.state.callCount).toBe(2);
    expect(display.notices).toContainEqual({
      text: "Classifier github-copilot/gpt-6-luna returned no usable tier; routed to moderate (github-copilot/gpt-6.2-sol (medium)).",
      type: "warning",
    });
  } finally { await f.owner.dispose(); f.close(); }
});

test("an unusable classified tier with no known pair or fallback tiers reports both failures", async () => {
  const manager = SessionManager.inMemory();
  manager.appendModelChange("pi-auto-model", "auto"); manager.appendThinkingLevelChange("xhigh");
  manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
  const raw = config();
  raw.tiers.moderate.model = "absent";
  raw.tiers.trivial.model = "absent";
  const f = await createFixture({ configuration: raw, restore: true, sessionManager: manager });
  try {
    expect(f.session.model?.id).toBe("auto");
    f.respond("unknown"); await f.session.prompt("new task");
    expect(last(f).stopReason).toBe("error");
    expect(last(f).errorMessage).toMatch(/Classifier github-copilot\/gpt-6-luna returned no usable tier/);
    expect(last(f).errorMessage).toMatch(/No available physical pair for tier "moderate"/);
    expect(last(f).errorMessage).toMatch(/Select an available physical model and effort/);
    expect(f.faux.state.callCount).toBe(1);
  } finally { f.close(); }
});

test("an unavailable declared trivial skill with no known pair names the missing target", async () => {
  const manager = SessionManager.inMemory();
  manager.appendModelChange("pi-auto-model", "auto"); manager.appendThinkingLevelChange("xhigh");
  manager.appendMessage({ role: "user", content: "seed", timestamp: 0 });
  const raw = config();
  raw.tiers.trivial.model = "gpt-6-missing";
  const f = await createFixture({
    configuration: raw, restore: true, sessionManager: manager,
    skills: [{ name: "bcp", description: "Branch, commit, PR", tier: "trivial" }],
  });
  try {
    expect(f.session.model?.id).toBe("auto");
    await f.session.prompt("/skill:bcp");
    expect(last(f).stopReason).toBe("error");
    expect(last(f).errorMessage).toMatch(/No available physical pair for tier "trivial" \(github-copilot\/gpt-6-missing \(high\)\)/);
    expect(last(f).errorMessage).toMatch(/Select an available physical model and effort/);
    expect(f.faux.state.callCount).toBe(0);
  } finally { f.close(); }
});

test("a virtual configured physical target is rejected before any provider call", async () => {
  const raw = config(); raw.tiers.frontier = { provider: "pi-auto-model", model: "auto", effort: "xhigh" };
  const f = await createFixture({ configuration: raw });
  try {
    await select(f); f.respond(); await f.session.prompt("new task");
    expect(last(f).stopReason).toBe("error"); expect(last(f).errorMessage).toMatch(/virtual target/);
    expect(f.faux.state.callCount).toBe(0);
  } finally { f.close(); }
});

test("an explicitly saved physical selection is not replaced with Auto on resume", async () => {
  const first = await createFixture(); let restored: Fixture | undefined;
  try {
    await select(first); first.respond(); await first.session.prompt("background", { source: "extension" });
    await first.session.setModel(first.faux.getModel("gpt-6.1-sol")!);
    first.respond(); await first.session.prompt("physical work", { source: "extension" });
    const manager = SessionManager.inMemory(undefined, undefined, [first.session.sessionManager.getHeader()!, ...structuredClone(first.session.sessionManager.getEntries())]);
    restored = await createFixture({ restore: true, sessionManager: manager });
    expect(restored.session.model?.id).toBe("gpt-6.1-sol");
    restored.respond(); await restored.session.prompt("new task");
    expect(restored.faux.state.callCount).toBe(1); expect(last(restored).model).toBe("gpt-6.1-sol");
  } finally { restored?.close(); first.close(); }
});

test("direct summary dispatch does not write main native route state", async () => {
  const f = await createFixture({ skills: [{ name: "hard", description: "Hard", tier: "complex" }] });
  try {
    await select(f); f.respond(); await f.session.prompt("/skill:hard");
    const before = structuredClone(f.session.sessionManager.getBranch());
    const messages = structuredClone(f.session.messages);
    const requests: { model: string; effort?: string }[] = [];
    f.faux.setResponses([(_context, options, _state, model) => {
      requests.push({ model: model.id, effort: options?.reasoning });
      return fauxAssistantMessage("summary");
    }]);
    const auto = f.runtime.getModel("pi-auto-model", "auto")!;
    const summary = await new ModelRegistry(f.runtime).streamSimple(auto, { messages: [{ role: "user", content: "summary", timestamp: Date.now() }] }).result();
    expect(summary.model).toBe("gpt-6.1-terra");
    expect(requests).toEqual([{ model: "gpt-6.1-terra", effort: "low" }]);
    expect(f.session.sessionManager.getBranch()).toEqual(before); expect(f.session.messages).toEqual(messages);
    f.respond(); await f.session.prompt("yes");
    expect(last(f).model).toBe("gpt-6.2-sol"); expect(last(f).thinkingLevel).toBe("xhigh");
  } finally { f.close(); }
});
