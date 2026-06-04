import type OpenAI from "openai";
import type { BrowserSession } from "./session.js";
import { screenshotPath } from "./session.js";

/** Tool definitions exposed to the GPT model (OpenAI function-calling schema) */
export const TOOL_DEFINITIONS: OpenAI.Chat.Completions.ChatCompletionTool[] = [
  {
    type: "function",
    function: {
      name: "take_screenshot",
      description:
        "Capture a PNG screenshot of the current browser viewport. Returns the saved file path.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "get_page_info",
      description: "Get the current page URL, document title, and visible heading text.",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "capture_first_api_call",
      description:
        "Return the first XHR/fetch network request captured since the page loaded (endpoint URL and HTTP method).",
      parameters: { type: "object", properties: {}, required: [] },
    },
  },
  {
    type: "function",
    function: {
      name: "click_link",
      description: "Click the first visible link on the page whose text contains the given substring.",
      parameters: {
        type: "object",
        properties: {
          text_contains: {
            type: "string",
            description: "Case-insensitive substring to match in link text, e.g. 'Companies' or 'About'",
          },
        },
        required: ["text_contains"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "finish",
      description:
        "Signal that the task is complete. Provide a short summary of what you learned or collected.",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "What the agent accomplished" },
        },
        required: ["summary"],
      },
    },
  },
];

export type ToolResult =
  | { ok: true; data: unknown; finished?: boolean; summary?: string }
  | { ok: false; error: string };

/** Execute a tool call against the live browser session */
export async function executeTool(
  session: BrowserSession,
  toolName: string,
  args: Record<string, unknown>,
  step: number
): Promise<ToolResult> {
  const { page } = session;

  switch (toolName) {
    case "take_screenshot": {
      const filePath = screenshotPath(session, step);
      await page.screenshot({ path: filePath, fullPage: false });
      return { ok: true, data: { path: filePath, message: "Screenshot saved" } };
    }

    case "get_page_info": {
      const title = await page.title();
      const url = page.url();
      const headings = await page
        .locator("h1, h2")
        .allTextContents()
        .then((texts) => texts.map((t) => t.trim()).filter(Boolean).slice(0, 5));
      return { ok: true, data: { url, title, headings } };
    }

    case "capture_first_api_call": {
      if (!session.firstApiCall) {
        return {
          ok: true,
          data: {
            found: false,
            message: "No XHR/fetch request captured yet. Try clicking a link to trigger one.",
          },
        };
      }
      return { ok: true, data: { found: true, ...session.firstApiCall } };
    }

    case "click_link": {
      const needle = String(args.text_contains ?? "").toLowerCase();
      if (!needle) return { ok: false, error: "text_contains is required" };

      const link = page.locator("a").filter({ hasText: new RegExp(needle, "i") }).first();
      const count = await link.count();
      if (count === 0) {
        return { ok: false, error: `No link found containing "${args.text_contains}"` };
      }

      const href = await link.getAttribute("href");
      await link.click();
      await page.waitForLoadState("domcontentloaded").catch(() => {});
      await page.waitForTimeout(1_500);

      return {
        ok: true,
        data: {
          clicked: args.text_contains,
          href,
          new_url: page.url(),
          new_title: await page.title(),
        },
      };
    }

    case "finish": {
      return {
        ok: true,
        data: { done: true },
        finished: true,
        summary: String(args.summary ?? "Task complete."),
      };
    }

    default:
      return { ok: false, error: `Unknown tool: ${toolName}` };
  }
}
