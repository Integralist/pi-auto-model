import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, test } from "vitest";
import { resolveTaskRoute, type TaskInput, type Tier } from "../src/policy.ts";

type LiveCase = readonly [
  name: string,
  tier: Tier,
  task: Extract<NonNullable<TaskInput["task"]>, { kind: "typed" }>,
];

const cases: readonly LiveCase[] = [
  ["original link request", "moderate", { kind: "typed", text: "@~/Desktop/unclickable-text-links.png\n\nthe image shows something I've noticed Pi do regularly, which is display text as links which I can't click on. How can we codify a fix for that?" }],
  ["bounded troubleshooting", "moderate", { kind: "typed", text: "Pi renders Source labels that I cannot open in Ghostty. Check how its links work and turn the fix into a reusable instruction." }],
  ["targeted research", "moderate", { kind: "typed", text: "Research how Ghostty opens Pi's links and codify a fix for relative file targets." }],
  ["wording-only instruction", "trivial", { kind: "typed", text: "Update AGENTS.md to say use absolute file URLs instead of relative links; no investigation needed." }],
  ["readme skill entry", "trivial", { kind: "typed", text: "can you update the README.md with the new skill" }],
  ["commit", "trivial", { kind: "typed", text: "apply and commit to main" }],
  ["feature planning", "complex", { kind: "typed", text: "Write a specification and implementation plan for per-project routing overrides, covering policy validation, persistence, migration, and tests." }],
  ["architectural research", "complex", { kind: "typed", text: "Research alternative model-routing architectures, compare failure modes and trade-offs, and propose a design for our next implementation." }],
  ["security design review", "complex", { kind: "typed", text: "Review the authentication boundary and threat model of a new cross-provider credential sharing system before implementation." }],
  ["distributed protocol redesign", "frontier", { kind: "typed", text: "Redesign the distributed authentication, mTLS identity, and delegation-token protocol across all gateway and worker services." }],
  ["large database migration", "frontier", { kind: "typed", text: "Plan a zero-downtime migration from our single-region monolith PostgreSQL database to multi-region sharded services across twelve teams." }],
  ["short prompt with attached image", "moderate", { kind: "typed", text: "fix this broken layout", attachedImages: 1 }],
  ["multi-turn debugging struggle", "complex", {
    kind: "typed",
    text: "the build is still failing with the same linker error, figure out what is going wrong",
    recentStruggle: { failedToolTurns: 3, totalFailedTools: 5 },
  }],
];

describe.skipIf(process.env.PI_AUTO_MODEL_LIVE_EVAL !== "1")("live classifier calibration", () => {
  let registry: ModelRegistry;
  beforeAll(async () => { registry = new ModelRegistry(await ModelRuntime.create()); }, 30000);

  test.each(cases.flatMap(([name, tier, task]) => [1, 2].map(attempt => ({ name, tier, task, attempt }))))(
    "$name attempt $attempt", async ({ tier, task }) => {
      const pair = { provider: "github-copilot", model: "gpt-6.1-sol", effort: "high" } as const;
      const result = await resolveTaskRoute(undefined, { task, current: pair }, registry);
      expect(result.classification?.outcome).toBe("tier");
      expect(result.classification?.tier).toBe(tier);
    }, 10000,
  );
});
