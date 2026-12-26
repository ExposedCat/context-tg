import { test } from "bun:test";
import { ok, strictEqual } from "node:assert";
import { guestAgent, normalAgent, trollAgent } from "./index.ts";

test("agents receive formatting and memory guidance for their capabilities", () => {
  const mediaSyntax = [
    "![](tg://photo?id=IMAGE_ID)",
    "![](tg://document?id=IMAGE_ID)",
    "<tg-collage>",
    "<tg-slideshow>",
    "<figcaption>",
  ];
  const richRespondingGuidance = [
    "Find a representation that makes the details cleaner than prose, rather than migrating text into a visual block.",
    "It earns its pixels with 2D spatial structure",
    "Decide on a visual by asking whether the answer has a shape",
    "write prose with no visual",
    "never side-by-side text boxes",
    "When you include a visual, let it carry the explanation.",
    "Always use <media-*> tags for graphics, diagrams, schematics, and charts",
  ];
  const richSyntax = [
    "<br>",
    "||spoiler||",
    "(tg://user?id=USER_ID)",
    "<blockquote expandable>",
    "<details><summary>",
    "<table bordered striped>",
    'align="right"',
    "<tg-math>",
    "<tg-math-block>",
    "<media-html-freeform>…</media-html-freeform>",
    "<media-chart viewBox=",
    "<media-plot>",
    "<media-mermaid>",
    "<media-intervals unit=",
    "<media-stacked-bars unit=",
    "<media-timebands>",
    "Consecutive graphic tags render as one image.",
    'size="half"',
    "Kit classes work inside the canvas",
  ];

  for (const agent of [normalAgent, guestAgent, trollAgent]) {
    const instructions = agent.buildInstructions(-1001234567890);
    const richFormatting = agent.id !== "troll";
    const respondingSection =
      instructions.match(/<responding>[\s\S]*?<\/responding>/)?.[0] ?? "";
    const formattingSection =
      instructions.match(/<formatting>[\s\S]*?<\/formatting>/)?.[0] ?? "";
    strictEqual(
      respondingSection.includes(
        "Identify the parts that are easy to misunderstand or leave vague",
      ),
      richFormatting,
      `${agent.id} precision guidance`,
    );
    for (const syntax of mediaSyntax) {
      ok(formattingSection.includes(syntax), `${agent.id}: missing ${syntax}`);
    }
    for (const guidance of richRespondingGuidance) {
      strictEqual(
        respondingSection.includes(guidance),
        richFormatting,
        `${agent.id} responding: ${guidance}`,
      );
      strictEqual(
        formattingSection.includes(guidance),
        false,
        `${agent.id} formatting should not contain behavioral rule: ${guidance}`,
      );
    }
    for (const syntax of richSyntax) {
      strictEqual(
        formattingSection.includes(syntax),
        richFormatting,
        `${agent.id}: ${syntax}`,
      );
    }
    strictEqual(instructions.includes("<memory>"), agent.id !== "guest");
    strictEqual(
      respondingSection.includes("When the like tool is available"),
      agent.id !== "guest",
    );
    strictEqual(
      respondingSection.includes("When the ignore tool is available"),
      agent.id !== "guest",
    );
    ok(
      respondingSection.includes(
        "Never simply repeat or echo back what the user wrote as your reply.",
      ),
      `${agent.id}: missing no-echo rule`,
    );
    ok(
      instructions.includes(
        "Current chat participants went PEGI18 verification",
      ),
    );
  }
});
