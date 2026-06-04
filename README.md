# Harness Agent

A minimal **browser harness agent** demo. A GPT model decides what to do; the harness owns the loop, tools, context, and guardrails that make multi-step browser tasks work reliably.

Built with **Playwright** (Chromium) and the **OpenAI API** (`gpt-4o-mini` by default). No database, no extra services — just an API key and a browser.

---

## What is a harness agent?

A language model alone is stateless: one prompt in, one response out. A **harness** wraps the model in a runtime that can:

1. Hold a **browser session** (or any environment)
2. Expose **tools** the model can call
3. Maintain **context** across turns
4. Run a **loop** until the goal is met or limits are hit
5. Apply **guardrails** (step caps, context trimming, output policies)

The model provides reasoning. The harness provides structure, execution, and safety.

---

## Project structure

```
harness-agent/
├── index.ts              # Entry point — setup, run, print summary
├── src/
│   ├── session.ts        # Playwright Chromium session + network capture
│   ├── tools.ts          # Tool schemas + execution (screenshot, click, …)
│   ├── harness.ts        # Agent loop (model ↔ tools)
│   └── guardrails.ts     # Guardrails + context trimming + trace
├── output/               # Screenshots written here (gitignored)
├── .env.example
└── package.json
```

---

## Features

### Browser session
- Launches headless Chromium via Playwright
- Navigates to a configurable target URL (default: Y Combinator)
- Captures the first XHR/fetch network request for API inspection

### Agent tools
| Tool | Description |
|------|-------------|
| `take_screenshot` | Saves a PNG to `output/screenshot-step-N.png` |
| `get_page_info` | Returns URL, title, and top headings |
| `capture_first_api_call` | Returns the first XHR/fetch endpoint + HTTP method |
| `click_link` | Clicks a link matching a text substring |
| `finish` | Ends the run with a summary |

### Harness loop
- OpenAI function-calling — the model must pick one tool per step
- Tool results are appended to context and fed back on the next turn
- Full **audit trail** of every tool call and result
- Configurable step limit and custom goal via CLI or env

### Guardrails (`defaultGuardrails`)
| Guardrail | Behavior |
|-----------|----------|
| **maxIterations** | Hard cap: fewer than 5 steps (max 4). Clamps `MAX_STEPS` if set higher. |
| **maxMessages** | Trims context when it exceeds 12,000 chars — compresses old turns, then truncates long message bodies |
| **oneScreenshot** | Blocks `finish` until at least one screenshot exists in `output/` |

Guardrails are composable via `combineGuardrails()`.

### Context trace
Every step records:
- `contextSize` — character count before guardrails
- `contextSizeAfter` — character count sent to the model
- `contextTrimmed` — whether trimming occurred
- `messagesDropped` — how many messages were removed

Returned in `result.contextTrace` and printed in the run summary.

---

## Prerequisites

- **Node.js** 18+ (20+ recommended)
- **OpenAI API key** — [platform.openai.com/api-keys](https://platform.openai.com/api-keys)

---

## Execution

### 1. Install dependencies

```bash
cd harness-agent
npm install
npm run install:browsers   # downloads Chromium for Playwright
```

### 2. Configure environment

```bash
cp .env.example .env
```

Edit `.env`:

```env
OPENAI_API_KEY=sk-your-key-here

# Optional
# TARGET_URL=https://www.ycombinator.com
# MAX_STEPS=5
# OPENAI_MODEL=gpt-4o-mini
```

| Variable | Default | Description |
|----------|---------|-------------|
| `OPENAI_API_KEY` | — | **Required.** Your OpenAI API key |
| `TARGET_URL` | `https://www.ycombinator.com` | Page the browser opens |
| `MAX_STEPS` | `5` | Requested loop iterations (clamped to < 5 by guardrail) |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI chat model |

### 3. Run

```bash
npm start
```

Default goal: explore the Y Combinator homepage, take a screenshot, read page info, capture the first API call, then summarize.

### 4. Custom goal (CLI)

Pass a goal as arguments after `--`:

```bash
npm start -- "Screenshot the page, click the Companies link, then finish"
```

### 5. Expected output

```
╔══════════════════════════════════════════╗
║       Browser Harness Agent (demo)       ║
╚══════════════════════════════════════════╝

🌐 Opening https://www.ycombinator.com ...
   Page title: "Y Combinator"

🔄 Starting harness loop
   Goal: Explore the Y Combinator homepage...
   Max steps: 4
   Guardrails: maxIterations+maxMessages+oneScreenshot

── Step 1/4 ──
   📏 Context: 842 chars
   🤖 Agent chose: get_page_info({})
   ⚙️  Result: { "url": "...", "title": "...", "headings": [...] }

── Step 2/4 ──
   📏 Context: 1240 chars
   🤖 Agent chose: take_screenshot({})
   ⚙️  Result: { "path": "output/screenshot-step-2.png", ... }

...

📋 Run summary
   Steps: 4
   Finished cleanly: true
   Agent summary: ...

   Context trace:
     step 1: 842 chars (no trim)
     step 2: 1240 chars (no trim)
     ...

   Tool call history:
     1. get_page_info → ...
     2. take_screenshot → ...

   Screenshots saved in: output/
```

Screenshots are written to `output/screenshot-step-N.png`.

---

## Flowchart

```
                              ┌─────────────────┐
                              │     START       │
                              │   (index.ts)    │
                              └────────┬────────┘
                                       │
                                       ▼
                              ┌─────────────────┐
                              │ Load .env       │
                              │ Validate API key│
                              └────────┬────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  CREATE BROWSER SESSION            │
                    │  (session.ts)                      │
                    │  • Launch Chromium                 │
                    │  • Navigate to TARGET_URL          │
                    │  • Listen for XHR/fetch requests   │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  INIT HARNESS                      │
                    │  (harness.ts)                      │
                    │  • Build system prompt + goal        │
                    │  • Clamp maxSteps (< 5)            │
                    │  • Attach defaultGuardrails        │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
               ┌───────────────────────────────────────────────┐
               │            FOR each step (1 .. maxSteps)      │
               └───────────────────────┬───────────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  GUARDRAILS: beforeStep            │
                    │  • maxIterations — stop if over cap  │
                    │  • maxMessages — trim if > 12k chars │
                    │  • Record contextTrace             │
                    └──────────────────┬───────────────────┘
                                       │
                          ┌────────────┴────────────┐
                          │                         │
                     trimmed?                   under limit
                          │                         │
                          ▼                         │
              ┌───────────────────┐                │
              │ Compress / drop   │                │
              │ old messages      │                │
              └─────────┬─────────┘                │
                        │                          │
                        └────────────┬─────────────┘
                                     │
                                     ▼
                    ┌──────────────────────────────────────┐
                    │  CALL GPT (OpenAI)                   │
                    │  • messages + tool schemas         │
                    │  • tool_choice: required           │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  PARSE tool_call from response       │
                    └──────────────────┬───────────────────┘
                                       │
                          ┌────────────┴────────────┐
                          │                         │
                    tool = finish              other tool
                          │                         │
                          ▼                         ▼
              ┌───────────────────┐    ┌───────────────────────┐
              │ GUARDRAIL:        │    │ EXECUTE TOOL          │
              │ oneScreenshot     │    │ (tools.ts)            │
              │ screenshot exists?│    │ • screenshot          │
              └─────────┬─────────┘    │ • page info           │
                        │              │ • API capture         │
               no ──────┤              │ • click link          │
                        │              └───────────┬───────────┘
                        ▼                          │
              ┌───────────────────┐                │
              │ Block finish      │                │
              │ Return error to   │                │
              │ model, continue   │                │
              └─────────┬─────────┘                │
                        │                          │
                        └────────────┬─────────────┘
                                     │
                                     ▼
                    ┌──────────────────────────────────────┐
                    │  APPEND tool result to context       │
                    │  Append to history audit trail       │
                    └──────────────────┬───────────────────┘
                                       │
                          ┌────────────┴────────────┐
                          │                         │
                    tool = finish              not finish
                   (allowed)                        │
                          │                         │
                          ▼                         ▼
              ┌───────────────────┐    ┌───────────────────────┐
              │ DONE — exit loop  │    │ Next step             │
              └─────────┬─────────┘    └───────────┬───────────┘
                        │                          │
                        │              ┌───────────┘
                        │              │ (loop back if steps remain)
                        │              └──────────────────────────►
                        │
                        ▼
                    ┌──────────────────────────────────────┐
                    │  GUARDRAILS: afterLoop               │
                    │  • Warn if no screenshots on disk    │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  PRINT RUN SUMMARY                   │
                    │  • steps, summary, warnings          │
                    │  • contextTrace, tool history        │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                    ┌──────────────────────────────────────┐
                    │  CLOSE BROWSER SESSION               │
                    └──────────────────┬───────────────────┘
                                       │
                                       ▼
                              ┌─────────────────┐
                              │      END        │
                              └─────────────────┘
```

---

## Extending the project

### Add a new tool

1. Add a schema entry in `TOOL_DEFINITIONS` in `src/tools.ts`
2. Add a `case` in `executeTool()` for the same name

### Add a new guardrail

1. Create a function returning a `Guardrail` object in `src/guardrails.ts`
2. Register it in `defaultGuardrails` or pass a custom set to `runHarness`:

```typescript
import { combineGuardrails, defaultGuardrails, maxMessagesGuardrail } from "./src/guardrails.js";

const guardrails = combineGuardrails(
  defaultGuardrails,
  maxMessagesGuardrail({ charThreshold: 6_000 })
);

await runHarness(openai, session, { goal, maxSteps, model, guardrails });
```

### Force context trimming (for testing)

Lower the char threshold so trimming triggers on shorter runs:

```typescript
maxMessagesGuardrail({ charThreshold: 500 })
```

---

## Scripts

| Command | Description |
|---------|-------------|
| `npm start` | Run the harness agent |
| `npm run install:browsers` | Install Playwright Chromium binary |



<img width="772" height="654" alt="image" src="https://github.com/user-attachments/assets/9c6248b4-c35f-40ff-8a7e-57d1f1dcfac6" />

<img width="772" height="654" alt="image" src="https://github.com/user-attachments/assets/b35e7328-98dc-44b3-b88f-997cdf6cf353" />



---

## License

MIT — use freely for learning and experimentation.
