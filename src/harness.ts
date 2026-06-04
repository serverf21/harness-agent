import OpenAI from "openai";
import type { BrowserSession } from "./session.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";
import {
  clampMaxSteps,
  defaultGuardrails,
  getContextSize,
  type ContextTraceRecord,
  type Guardrail,
  type GuardrailContext,
  type StepRecord,
} from "./guardrails.js";

export interface HarnessConfig {
  goal: string;
  maxSteps: number;
  model: string;
  guardrails?: Guardrail;
}

export interface HarnessResult {
  stepsRun: number;
  finished: boolean;
  summary?: string;
  history: StepRecord[];
  guardrailWarnings: string[];
  contextTrace: ContextTraceRecord[];
}

export type { ContextTraceRecord, StepRecord } from "./guardrails.js";

const SYSTEM_PROMPT = `You are a browser agent running inside a harness loop.

You receive a goal and a set of tools bound to a real Chromium browser session.
Each turn you must call exactly ONE tool. The harness executes it and feeds the result back.

Available tools let you inspect the page, take screenshots, capture network API calls, click links, or finish.

Guidelines:
- Work toward the user's goal step by step.
- Prefer gathering evidence (screenshot, page info, API endpoint) before finishing.
- Call "finish" only when you have enough information to summarize what you found.
- If a tool fails, try a different approach.
- Be concise in your reasoning; actions speak through tool calls.`;

async function applyBeforeStep(
  guardrails: Guardrail,
  ctx: GuardrailContext,
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]
): Promise<
  | { ok: true; messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]; trace: ContextTraceRecord }
  | { ok: false; reason: string; trace: ContextTraceRecord }
> {
  const contextSize = getContextSize(messages);
  const messageCountBefore = messages.length;

  const baseTrace = (step: number, after: OpenAI.Chat.Completions.ChatCompletionMessageParam[], trimmed: boolean, dropped: number): ContextTraceRecord => ({
    step,
    contextSize,
    contextSizeAfter: getContextSize(after),
    contextTrimmed: trimmed,
    messagesDropped: dropped,
    messageCountBefore,
    messageCountAfter: after.length,
  });

  if (!guardrails.beforeStep) {
    return { ok: true, messages, trace: baseTrace(ctx.step, messages, false, 0) };
  }

  const action = await guardrails.beforeStep({ ...ctx, messages });
  if (action.type === "stop") {
    return {
      ok: false,
      reason: action.reason,
      trace: baseTrace(ctx.step, messages, false, 0),
    };
  }
  if (action.type === "compress") {
    const trace = baseTrace(ctx.step, action.messages, true, action.trim.messagesDropped);
    return { ok: true, messages: action.messages, trace };
  }
  return { ok: true, messages, trace: baseTrace(ctx.step, messages, false, 0) };
}

/**
 * The harness loop — the core pattern every agent runtime shares:
 *
 *   while (steps < max) {
 *     1. assemble context (system + goal + history)
 *     2. run guardrails (iterations, message size, screenshot policy, …)
 *     3. call the model with tool schemas
 *     4. parse tool call(s)
 *     5. execute tool in the real environment (browser)
 *     6. append observation to context
 *     7. stop if done or step cap hit
 *   }
 */
export async function runHarness(
  openai: OpenAI,
  session: BrowserSession,
  config: HarnessConfig
): Promise<HarnessResult> {
  const guardrails = config.guardrails ?? defaultGuardrails;
  const guardrailWarnings: string[] = [];

  const effectiveMaxSteps = clampMaxSteps(config.maxSteps);
  if (effectiveMaxSteps !== config.maxSteps) {
    const msg = `maxSteps clamped from ${config.maxSteps} to ${effectiveMaxSteps} (< 5)`;
    guardrailWarnings.push(msg);
    console.warn(`   ⚠️  Guardrail: ${msg}`);
  }

  const history: StepRecord[] = [];
  const contextTrace: ContextTraceRecord[] = [];

  let messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: SYSTEM_PROMPT },
    {
      role: "user",
      content: [
        `Goal: ${config.goal}`,
        "",
        `You have at most ${effectiveMaxSteps} steps. Start by inspecting the page, then gather evidence, then finish.`,
      ].join("\n"),
    },
  ];

  const baseCtx: Omit<GuardrailContext, "step" | "messages"> = {
    maxSteps: effectiveMaxSteps,
    session,
    history,
  };

  if (guardrails.beforeLoop) {
    await guardrails.beforeLoop({ ...baseCtx, step: 0, messages });
  }

  console.log("\n🔄 Starting harness loop");
  console.log(`   Goal: ${config.goal}`);
  console.log(`   Max steps: ${effectiveMaxSteps}`);
  console.log(`   Model: ${config.model}`);
  console.log(`   Guardrails: ${guardrails.name}\n`);

  let finished = false;
  let summary: string | undefined;
  let stepsRun = 0;

  for (let step = 1; step <= effectiveMaxSteps; step++) {
    console.log(`── Step ${step}/${effectiveMaxSteps} ──`);

    const stepCheck = await applyBeforeStep(guardrails, { ...baseCtx, step, messages }, messages);
    contextTrace.push(stepCheck.trace);

    const trimLabel = stepCheck.trace.contextTrimmed
      ? ` → ${stepCheck.trace.contextSizeAfter} (trimmed, dropped ${stepCheck.trace.messagesDropped} msg(s))`
      : "";
    console.log(`   📏 Context: ${stepCheck.trace.contextSize} chars${trimLabel}`);

    if (!stepCheck.ok) {
      console.log(`   🛑 Guardrail stop: ${stepCheck.reason}`);
      guardrailWarnings.push(stepCheck.reason);
      break;
    }
    messages = stepCheck.messages;

    const response = await openai.chat.completions.create({
      model: config.model,
      messages,
      tools: TOOL_DEFINITIONS,
      tool_choice: "required",
    });

    const choice = response.choices[0];
    const assistantMessage = choice.message;

    if (!assistantMessage.tool_calls?.length) {
      console.log("   Model returned no tool call — stopping.");
      messages.push(assistantMessage);
      break;
    }

    messages.push(assistantMessage);

    for (const toolCall of assistantMessage.tool_calls) {
      if (toolCall.type !== "function") continue;

      const toolName = toolCall.function.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(toolCall.function.arguments || "{}");
      } catch {
        args = {};
      }

      console.log(`   🤖 Agent chose: ${toolName}(${JSON.stringify(args)})`);

      // oneScreenshot guardrail: block finish until a screenshot exists
      if (toolName === "finish" && guardrails.beforeFinish) {
        const finishCheck = await guardrails.beforeFinish({
          ...baseCtx,
          step,
          messages,
          pendingTool: toolName,
        });

        if (finishCheck.type === "block_finish") {
          console.warn(`   ⚠️  Guardrail: ${finishCheck.message}`);
          guardrailWarnings.push(finishCheck.message);

          const blockPayload = {
            blocked: true,
            reason: finishCheck.message,
            hint: "Call take_screenshot, then try finish again.",
          };

          history.push({ step, tool: toolName, args, result: blockPayload });
          messages.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify(blockPayload),
          });
          stepsRun = step;
          continue;
        }
      }

      const result = await executeTool(session, toolName, args, step);
      const resultPayload = result.ok ? result.data : { error: result.error };

      history.push({ step, tool: toolName, args, result: resultPayload });

      console.log(`   ⚙️  Result:`, JSON.stringify(resultPayload, null, 2).split("\n").join("\n      "));

      messages.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: JSON.stringify(resultPayload),
      });

      if (result.ok && result.finished) {
        finished = true;
        summary = result.summary;
        console.log(`\n✅ Agent finished: ${summary}`);
        stepsRun = step;

        if (guardrails.afterLoop) {
          await guardrails.afterLoop({ ...baseCtx, step, messages });
        }

        return { stepsRun, finished, summary, history, guardrailWarnings, contextTrace };
      }
    }

    stepsRun = step;
  }

  if (!finished) {
    console.log(`\n⏱️  Reached step limit (${effectiveMaxSteps}) without calling finish.`);
  }

  if (guardrails.afterLoop) {
    await guardrails.afterLoop({ ...baseCtx, step: stepsRun, messages });
  }

  return { stepsRun, finished, summary, history, guardrailWarnings, contextTrace };
}
