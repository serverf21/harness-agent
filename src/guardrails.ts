import { readdir } from "node:fs/promises";
import path from "node:path";
import type OpenAI from "openai";
import type { BrowserSession } from "./session.js";

export interface StepRecord {
  step: number;
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

/** Per-step record of context size and whether trimming occurred */
export interface ContextTraceRecord {
  step: number;
  contextSize: number;
  contextSizeAfter: number;
  contextTrimmed: boolean;
  messagesDropped: number;
  messageCountBefore: number;
  messageCountAfter: number;
}

export interface TrimResult {
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  trimmed: boolean;
  sizeBefore: number;
  sizeAfter: number;
  messagesDropped: number;
  messageCountBefore: number;
  messageCountAfter: number;
}

export interface GuardrailContext {
  step: number;
  maxSteps: number;
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
  session: BrowserSession;
  history: StepRecord[];
  pendingTool?: string;
}

export type GuardrailAction =
  | { type: "continue" }
  | { type: "stop"; reason: string }
  | { type: "warn"; message: string }
  | {
      type: "compress";
      messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
      trim: TrimResult;
    }
  | { type: "block_finish"; message: string };

export interface Guardrail {
  name: string;
  /** Runs once before the loop — can clamp maxSteps or validate config */
  beforeLoop?: (ctx: GuardrailContext) => GuardrailAction | Promise<GuardrailAction>;
  /** Runs at the start of each step, before the LLM call */
  beforeStep?: (ctx: GuardrailContext) => GuardrailAction | Promise<GuardrailAction>;
  /** Runs when the agent calls the finish tool, before accepting completion */
  beforeFinish?: (ctx: GuardrailContext) => GuardrailAction | Promise<GuardrailAction>;
  /** Runs after the loop ends (finished or step cap) */
  afterLoop?: (ctx: GuardrailContext) => GuardrailAction | Promise<GuardrailAction>;
}

export interface MaxIterationsOptions {
  /** Hard cap — iterations must stay below this value (default 5 → max 4 steps) */
  limit: number;
}

export interface MaxMessagesOptions {
  /** Total character budget across all messages (default 12_000) */
  charThreshold: number;
}

/** Total character count across all message contents */
export function getContextSize(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]
): number {
  return messages.reduce((total, msg) => {
    if (typeof msg.content === "string") return total + msg.content.length;
    if (Array.isArray(msg.content)) {
      return total + msg.content.reduce((n, part) => {
        if ("text" in part && part.text) return n + part.text.length;
        return n;
      }, 0);
    }
    return total;
  }, 0);
}

/** Shorten long string contents in tool/assistant messages (keeps structure intact) */
function truncateLongContents(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  maxChars = 800
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  return messages.map((msg) => {
    if (typeof msg.content !== "string" || msg.content.length <= maxChars) return msg;
    const omitted = msg.content.length - maxChars;
    return {
      ...msg,
      content: `${msg.content.slice(0, maxChars)}… [truncated ${omitted} chars]`,
    };
  });
}

/** Compress older tool/assistant turns, keeping system + initial user goal intact */
export function compressMessages(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]
): { messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[]; dropped: number } {
  if (messages.length <= 3) return { messages, dropped: 0 };

  const head = messages.slice(0, 2);
  const tail = messages.slice(-2);
  const dropped = messages.length - head.length - tail.length;

  const compressed: OpenAI.Chat.Completions.ChatCompletionMessageParam = {
    role: "user",
    content: `[Harness compressed ${dropped} older message(s) to stay within context limits. Recent results are preserved below.]`,
  };

  return { messages: [...head, compressed, ...tail], dropped };
}

/**
 * Trim context until it fits the threshold.
 * 1. Drop middle messages via compressMessages (repeat until under budget or stuck)
 * 2. Truncate long individual message bodies if still over
 */
export function trimContextToThreshold(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  charThreshold: number
): TrimResult {
  const messageCountBefore = messages.length;
  const sizeBefore = getContextSize(messages);
  let current = messages;
  let totalDropped = 0;

  if (sizeBefore <= charThreshold) {
    return {
      messages: current,
      trimmed: false,
      sizeBefore,
      sizeAfter: sizeBefore,
      messagesDropped: 0,
      messageCountBefore,
      messageCountAfter: messageCountBefore,
    };
  }

  // Pass 1: repeatedly compress middle history
  for (let i = 0; i < 10; i++) {
    const size = getContextSize(current);
    if (size <= charThreshold) break;

    const prevLen = current.length;
    const { messages: next, dropped } = compressMessages(current);
    current = next;
    totalDropped += dropped;
    if (current.length >= prevLen) break;
  }

  // Pass 2: truncate oversized individual messages
  if (getContextSize(current) > charThreshold) {
    current = truncateLongContents(current);
  }

  const sizeAfter = getContextSize(current);
  return {
    messages: current,
    trimmed: true,
    sizeBefore,
    sizeAfter,
    messagesDropped: totalDropped,
    messageCountBefore,
    messageCountAfter: current.length,
  };
}

export async function countScreenshots(outputDir: string): Promise<number> {
  try {
    const files = await readdir(outputDir);
    return files.filter((f) => f.endsWith(".png")).length;
  } catch {
    return 0;
  }
}

/** Enforces maxSteps < limit (default: fewer than 5 iterations) */
export function maxIterationsGuardrail(options: MaxIterationsOptions = { limit: 5 }): Guardrail {
  return {
    name: "maxIterations",
    beforeLoop(ctx) {
      if (ctx.maxSteps >= options.limit) {
        const clamped = options.limit - 1;
        return {
          type: "warn",
          message: `maxIterations guardrail: requested ${ctx.maxSteps} steps but limit is < ${options.limit}. Clamping to ${clamped}.`,
        };
      }
      return { type: "continue" };
    },
    beforeStep(ctx) {
      if (ctx.step >= options.limit) {
        return {
          type: "stop",
          reason: `maxIterations guardrail: step ${ctx.step} reached limit (< ${options.limit}).`,
        };
      }
      return { type: "continue" };
    },
  };
}

/** Warns and trims when message context exceeds a character threshold */
export function maxMessagesGuardrail(options: MaxMessagesOptions = { charThreshold: 12_000 }): Guardrail {
  return {
    name: "maxMessages",
    beforeStep(ctx) {
      const trim = trimContextToThreshold(ctx.messages, options.charThreshold);
      if (!trim.trimmed) return { type: "continue" };

      if (trim.sizeAfter > options.charThreshold) {
        console.warn(
          `   ⚠️  Guardrail [maxMessages]: trimmed ${trim.sizeBefore} → ${trim.sizeAfter} chars but still over threshold (${options.charThreshold})`
        );
      }

      return { type: "compress", messages: trim.messages, trim };
    },
  };
}

/** Ensures at least one screenshot exists in the output folder before a run completes */
export function oneScreenshotGuardrail(): Guardrail {
  return {
    name: "oneScreenshot",
    async beforeFinish(ctx) {
      const count = await countScreenshots(ctx.session.outputDir);
      if (count >= 1) return { type: "continue" };

      return {
        type: "block_finish",
        message:
          "oneScreenshot guardrail: finish blocked — output folder must contain at least one screenshot. Call take_screenshot first.",
      };
    },
    async afterLoop(ctx) {
      const count = await countScreenshots(ctx.session.outputDir);
      if (count >= 1) return { type: "continue" };

      return {
        type: "warn",
        message: `oneScreenshot guardrail: run ended with 0 screenshots in ${ctx.session.outputDir}/`,
      };
    },
  };
}

/** Merge multiple guardrails into one — runs hooks in order, first stop/block wins */
export function combineGuardrails(...guardrails: Guardrail[]): Guardrail {
  return {
    name: guardrails.map((g) => g.name).join("+"),

    async beforeLoop(ctx) {
      for (const g of guardrails) {
        if (!g.beforeLoop) continue;
        const action = await g.beforeLoop(ctx);
        if (action.type === "stop") return action;
        if (action.type === "warn") console.warn(`   ⚠️  Guardrail [${g.name}]: ${action.message}`);
      }
      return { type: "continue" };
    },

    async beforeStep(ctx) {
      let messages = ctx.messages;
      let lastTrim: TrimResult | undefined;

      for (const g of guardrails) {
        if (!g.beforeStep) continue;
        const action = await g.beforeStep({ ...ctx, messages });
        if (action.type === "stop") return action;
        if (action.type === "warn") console.warn(`   ⚠️  Guardrail [${g.name}]: ${action.message}`);
        if (action.type === "compress") {
          lastTrim = action.trim;
          console.warn(
            `   ⚠️  Guardrail [${g.name}]: context trimmed ${action.trim.sizeBefore} → ${action.trim.sizeAfter} chars (${action.trim.messagesDropped} message(s) dropped)`
          );
          messages = action.messages;
        }
      }

      if (messages !== ctx.messages && lastTrim) {
        return { type: "compress", messages, trim: lastTrim };
      }
      return { type: "continue" };
    },

    async beforeFinish(ctx) {
      for (const g of guardrails) {
        if (!g.beforeFinish) continue;
        const action = await g.beforeFinish(ctx);
        if (action.type === "block_finish" || action.type === "stop") return action;
        if (action.type === "warn") console.warn(`   ⚠️  Guardrail [${g.name}]: ${action.message}`);
      }
      return { type: "continue" };
    },

    async afterLoop(ctx) {
      for (const g of guardrails) {
        if (!g.afterLoop) continue;
        const action = await g.afterLoop(ctx);
        if (action.type === "warn") console.warn(`   ⚠️  Guardrail [${g.name}]: ${action.message}`);
      }
      return { type: "continue" };
    },
  };
}

export const defaultGuardrails = combineGuardrails(
  maxIterationsGuardrail(),
  maxMessagesGuardrail(),
  oneScreenshotGuardrail()
);

/** Apply maxIterations clamp from guardrail warn — returns effective step limit */
export function clampMaxSteps(requested: number, limit = 5): number {
  return requested >= limit ? limit - 1 : requested;
}
