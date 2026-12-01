import { test } from "bun:test";
import { ok, strictEqual } from "node:assert";
import type { ToolName } from "../llm.ts";
import { guestAgent } from "./guest.ts";

test("guest agent can generate images", () => {
  ok(guestAgent.tools.includes("generate_image"));
});

test("guest agent omits like and ignore tools and instructions", () => {
  const tools: readonly ToolName[] = guestAgent.tools;
  strictEqual(tools.includes("like"), false);
  strictEqual(tools.includes("ignore"), false);
  const instructions = guestAgent.buildInstructions(-1001234567890);
  strictEqual(instructions.includes("like tool"), false);
  strictEqual(instructions.includes("ignore tool"), false);
});
