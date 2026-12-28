// Staging-only browser verification for Orders 43, 44, 50.
import { chromium } from "@playwright/test";

const OUT = process.env.OUT_DIR || ".";
import { mkdirSync } from "node:fs"; mkdirSync(OUT, { recursive: true });
const API = "https://lynrpgsnbbeztqiqlbzc.supabase.co/functions/v1/op4n-api/api/v1";
const FRONT = "https://staging.op4n.com";
const log = (k, v) => console.log(JSON.stringify({ check: k, ...v }));
const apiCard = async (code) => (await (await fetch(`${API}/links/${code}`, { headers: { Origin: FRONT } })).json());

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
let page = await context.newPage();
await page.goto(`${FRONT}/index.html`);
log("disclosure", { visible: await page.getByText("Guest links are public and read-only").isVisible() });

const dest = "https://example.com/r1-check/ui?utm_source=qa-ui#uifrag";
await page.getByLabel("Title (Optional)").fill("R1 UI check 2026-12-28");
await page.getByLabel("URL", { exact: true }).fill(dest);
const createResp = page.waitForResponse((r) => r.url().endsWith("/api/v1/links") && r.request().method() === "POST");
await page.getByRole("button", { name: "Make Link" }).click();
const resp = await createResp;
const created = await resp.json();
const code = created.canonicalCode;
log("ui-create", { status: resp.status(), requestId: resp.headers()["x-request-id"], code, discovery: created.publicDiscovery });
await page.locator("#formStatus").filter({ hasText: "Short link created" }).waitFor();
const card = page.locator(".public-link-card", { has: page.locator(".link-title", { hasText: "R1 UI check" }) }).first();
await card.screenshot({ path: `${OUT}/created-card.png` });

const html = await card.evaluate((el) => el.outerHTML);
const opens = await card.locator("a.open-destination-btn").evaluateAll((els) => els.map((a) => ({ href: a.getAttribute("href"), target: a.target, rel: a.rel, label: a.getAttribute("aria-label") })));
log("card-markup", {
  clicksText: (await card.locator(".public-click-count strong").textContent()).trim(),
  opens,
  hrefIsCanonical: opens.every((o) => o.href === created.canonicalOpenUrl),
  leaksHiddenParts: /qa-ui|uifrag|utm_source/.test(html),
  forbiddenWords: /people|visitor|users|unique/i.test(await card.innerText()),
});

// Order 44: Open from the card -> new tab via the short URL, no opener.
const [popup] = await Promise.all([context.waitForEvent("page"), card.locator(".guest-action-button.open-destination-btn").click()]);
await popup.waitForLoadState("domcontentloaded");
log("open-popup", { url: popup.url(), reachedDestination: popup.url() === dest, opener: await popup.evaluate(() => window.opener === null ? "null" : "present") });
await popup.close();

// Order 50: close the creation tab, then use the short URL from a fresh tab.
await page.close();
page = await context.newPage();
const nav = await page.goto(created.canonicalShortUrl);
log("after-close-redirect", { url: page.url(), ok: page.url() === dest, status: nav?.status() });

await new Promise((r) => setTimeout(r, 8000));
const after = await apiCard(code);
log("clicks-after-open-and-revisit", { clicks: after.aggregateTotalClicks, expected: 2 });

// Latest Links and exact search show the same card with the same count.
await page.goto(`${FRONT}/latest.html`);
const latestCard = page.locator("#latestList .public-link-card", { has: page.locator(".link-title", { hasText: "R1 UI check" }) }).first();
await latestCard.waitFor();
log("latest-ui", { clicksText: (await latestCard.locator(".public-click-count strong").textContent()).trim(), leaks: /qa-ui|uifrag|utm_source/.test(await latestCard.evaluate((e) => e.outerHTML)) });
await page.getByLabel("Find a link by short URL or code").fill(created.canonicalShortUrl);
await page.getByRole("button", { name: "Find" }).click();
const result = page.locator("#searchResult .public-link-card");
await result.waitFor();
log("search-ui", { title: (await result.locator(".link-title").textContent()).trim(), clicksText: (await result.locator(".public-click-count strong").textContent()).trim() });
await page.screenshot({ path: `${OUT}/latest-search.png`, fullPage: false });

// Order 43 AC3: invalid aggregate values render the unavailable fallback.
const fallbacks = await page.evaluate(() => [0, 1, 1234, null, undefined, -1, "5", 1.5, NaN].map((value) => {
  const el = window.op4nPublicCard.createPublicCard({ id: "x", code: "TESTCODE1", title: "t", shortUrl: "https://staging.op4n.me/TESTCODE1", openUrl: "https://staging.op4n.me/TESTCODE1", destinationSummary: "https://example.com", clickCount: value, source: "api" });
  return { value: String(value), text: el.querySelector(".public-click-count strong").textContent.trim(), label: el.querySelector(".click-count-btn").getAttribute("aria-label") };
}));
log("click-format", { fallbacks });

// Admin-free check of a non-eligible state: unknown code page.
const unknown = await page.goto("https://staging.op4n.me/ZZZZZZZZ9q");
log("unknown-page", { status: unknown.status(), title: await page.title() });
console.log(`CODE=${code}`);
await browser.close();
