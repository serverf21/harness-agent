/**
 * Harness Agent Demo
 *
 * This is the smallest useful "agent harness":
 *   Browser session  →  Tool registry  →  Context  →  Loop (model ↔ tools)
 *
 * Run:
 *   cp .env.example .env   # add your OPENAI_API_KEY
 *   npm install
 *   npm run install:browsers
 *   npm start
 */

import "dotenv/config";
import OpenAI from "openai";
import { runHarness } from "./src/harness.js";
import { defaultGuardrails } from "./src/guardrails.js";
import { closeBrowserSession, createBrowserSession } from "./src/session.js";

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const TARGET_URL = process.env.TARGET_URL ?? "https://www.ycombinator.com";
const MAX_STEPS = Number(process.env.MAX_STEPS ?? "5");
const MODEL = process.env.OPENAI_MODEL ?? "gpt-4o-mini";

const DEFAULT_GOAL =
  "Explore the Y Combinator homepage. Take a screenshot, read the page title and headings, " +
  "capture the first API/fetch call if any, then summarize what you found about the site.";

async function main(): Promise<void> {
  if (!OPENAI_API_KEY || OPENAI_API_KEY.startsWith("sk-your")) {
    console.error("\n❌ Set OPENAI_API_KEY in .env (copy from .env.example)\n");
    process.exit(1);
  }

  const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
  const goal = process.argv.slice(2).join(" ") || DEFAULT_GOAL;

  console.log("╔══════════════════════════════════════════╗");
  console.log("║       Browser Harness Agent (demo)       ║");
  console.log("╚══════════════════════════════════════════╝");

  // 1. Create browser session (Chromium via Playwright)
  const session = await createBrowserSession(TARGET_URL);

  try {
    // 2. Run the harness loop — GPT picks tools, we execute them, feed results back
    const result = await runHarness(openai, session, {
      goal,
      maxSteps: MAX_STEPS,
      model: MODEL,
      guardrails: defaultGuardrails,
    });

    // 3. Print a simple audit trail
    console.log("\n📋 Run summary");
    console.log(`   Steps: ${result.stepsRun}`);
    console.log(`   Finished cleanly: ${result.finished}`);
    if (result.summary) console.log(`   Agent summary: ${result.summary}`);
    if (result.guardrailWarnings.length) {
      console.log("\n   Guardrail warnings:");
      for (const w of result.guardrailWarnings) console.log(`     - ${w}`);
    }
    if (result.contextTrace.length) {
      console.log("\n   Context trace:");
      for (const t of result.contextTrace) {
        const trimmed = t.contextTrimmed
          ? `trimmed ${t.contextSize} → ${t.contextSizeAfter}, dropped ${t.messagesDropped} msg(s)`
          : "no trim";
        console.log(`     step ${t.step}: ${t.contextSize} chars (${trimmed})`);
      }
    }
    console.log("\n   Tool call history:");
    for (const entry of result.history) {
      console.log(`     ${entry.step}. ${entry.tool} → ${JSON.stringify(entry.result)}`);
    }
    console.log(`\n   Screenshots saved in: ${session.outputDir}/`);
  } finally {
    await closeBrowserSession(session);
  }
}

main().catch((err) => {
  console.error("\nFatal error:", err);
  process.exit(1);
});
