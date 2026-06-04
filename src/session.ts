import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

export interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  /** First XHR/fetch request captured after navigation */
  firstApiCall: { url: string; method: string } | null;
  outputDir: string;
}

export async function createBrowserSession(
  targetUrl: string,
  outputDir = "output"
): Promise<BrowserSession> {
  await mkdir(outputDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  const session: BrowserSession = {
    browser,
    context,
    page,
    firstApiCall: null,
    outputDir,
  };

  // Capture the first API-like network request (XHR or fetch)
  page.on("request", (request) => {
    if (session.firstApiCall) return;
    const type = request.resourceType();
    if (type === "xhr" || type === "fetch") {
      session.firstApiCall = {
        url: request.url(),
        method: request.method(),
      };
    }
  });

  console.log(`\n🌐 Opening ${targetUrl} ...`);
  await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
  // Give the page a moment to fire async API calls
  await page.waitForTimeout(2_000);

  console.log(`   Page title: "${await page.title()}"`);
  if (session.firstApiCall) {
    console.log(
      `   First API call spotted: ${session.firstApiCall.method} ${session.firstApiCall.url}`
    );
  } else {
    console.log("   No XHR/fetch calls captured yet (agent can still look later).");
  }

  return session;
}

export async function closeBrowserSession(session: BrowserSession): Promise<void> {
  await session.browser.close();
}

export function screenshotPath(session: BrowserSession, step: number): string {
  return path.join(session.outputDir, `screenshot-step-${step}.png`);
}
