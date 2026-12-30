// Writes the Cloudflare Pages `_headers` file for one deploy target (card 9:
// security headers, CSP, staged HSTS). The CSP is derived from the artifact
// itself: every inline <style> block is allowed by its SHA-256 hash, so no
// 'unsafe-inline' or 'unsafe-eval' is needed.
//
// Staging sends the CSP as Report-Only (violations show in the browser
// console without breaking the page) plus noindex. Production enforces the
// CSP and sends HSTS with a short, staged max-age and no includeSubDomains or
// preload (those need separate founder approval).
//
// Usage: node tests/site-headers.mjs <site-dir> <staging|production> <supabase-project-ref>
//        node tests/site-headers.mjs --self-test
// Optional: CSP_MODE=report-only (Production rollback switch), HSTS_MAX_AGE.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()";
export const DEFAULT_HSTS_MAX_AGE = 300;

export function inlineStyleHashes(htmlTexts) {
  const hashes = new Set();
  for (const html of htmlTexts) {
    for (const match of String(html).matchAll(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi)) {
      hashes.add(`'sha256-${createHash("sha256").update(match[1], "utf8").digest("base64")}'`);
    }
  }
  return [...hashes].sort();
}

export function buildCsp({ projectRef, styleHashes, target }) {
  if (!/^[a-z0-9]{20}$/.test(projectRef ?? "")) throw new Error("invalid project ref shape");
  const directives = [
    "default-src 'self'",
    // supabase-js for Admin sign-in, loaded with Subresource Integrity.
    "script-src 'self' https://cdn.jsdelivr.net",
    ["style-src 'self' https://fonts.googleapis.com", ...styleHashes].join(" "),
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    `connect-src 'self' https://${projectRef}.supabase.co`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  if (target === "production") directives.push("upgrade-insecure-requests");
  return directives.join("; ");
}

export function renderHeaders({ target, projectRef, styleHashes, cspMode, hstsMaxAge }) {
  if (!["staging", "production"].includes(target)) throw new Error("unknown deploy target");
  const csp = buildCsp({ projectRef, styleHashes, target });
  const reportOnly = target === "staging" || cspMode === "report-only";
  const lines = [
    "/*",
    "  X-Content-Type-Options: nosniff",
    "  Referrer-Policy: strict-origin-when-cross-origin",
    `  Permissions-Policy: ${PERMISSIONS_POLICY}`,
    "  X-Frame-Options: DENY",
    `  ${reportOnly ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy"}: ${csp}`,
  ];
  if (target === "staging") lines.push("  X-Robots-Tag: noindex, nofollow");
  if (target === "production") {
    const maxAge = Number(hstsMaxAge ?? DEFAULT_HSTS_MAX_AGE);
    if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 63072000) throw new Error("invalid HSTS max-age");
    lines.push(`  Strict-Transport-Security: max-age=${maxAge}`);
  }
  return `${lines.join("\n")}\n`;
}

function htmlFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...htmlFiles(path));
    else if (entry.name.endsWith(".html")) out.push(path);
  }
  return out;
}

function selfTest() {
  const ref = "abcdefghijklmnopqrst";
  const hashes = inlineStyleHashes(["<style>a{}</style><p>x</p><style media=\"x\">b{}</style>", "<style>a{}</style>"]);
  const expected = `'sha256-${createHash("sha256").update("a{}").digest("base64")}'`;
  const checks = [
    [hashes.length === 2 && hashes.includes(expected), "inline style hashes are collected once each"],
    [inlineStyleHashes(["<p>no style</p>"]).length === 0, "pages without inline styles add no hash"],
  ];
  const staging = renderHeaders({ target: "staging", projectRef: ref, styleHashes: hashes });
  const production = renderHeaders({ target: "production", projectRef: ref, styleHashes: hashes });
  const rollback = renderHeaders({ target: "production", projectRef: ref, styleHashes: hashes, cspMode: "report-only" });
  checks.push(
    [/Content-Security-Policy-Report-Only: /.test(staging) && !/\n {2}Content-Security-Policy: /.test(staging), "Staging CSP is report-only"],
    [/X-Robots-Tag: noindex, nofollow/.test(staging) && !/Strict-Transport-Security/.test(staging), "Staging is noindex without HSTS"],
    [/\n {2}Content-Security-Policy: /.test(production) && !/Report-Only/.test(production), "Production CSP is enforced"],
    [/Strict-Transport-Security: max-age=300\n/.test(production), "Production HSTS starts at a short max-age"],
    [!/includeSubDomains|preload/i.test(production), "Production HSTS has no includeSubDomains or preload"],
    [!/X-Robots-Tag/.test(production), "Production stays indexable"],
    [/Content-Security-Policy-Report-Only/.test(rollback), "CSP_MODE=report-only rolls Production back to report-only"],
    [!/unsafe-inline|unsafe-eval/.test(production), "CSP has no unsafe-inline or unsafe-eval"],
    [/frame-ancestors 'none'/.test(production) && /X-Frame-Options: DENY/.test(production), "framing is refused"],
    [production.includes(`connect-src 'self' https://${ref}.supabase.co`), "CSP connects only to this project"],
    [/Permissions-Policy: camera=\(\)/.test(production) && /X-Content-Type-Options: nosniff/.test(production), "baseline headers are present"],
  );
  for (const [bad, label] of [
    [() => renderHeaders({ target: "preview", projectRef: ref, styleHashes: [] }), "unknown target"],
    [() => renderHeaders({ target: "production", projectRef: "bad", styleHashes: [] }), "bad project ref"],
    [() => renderHeaders({ target: "production", projectRef: ref, styleHashes: [], hstsMaxAge: "1e99" }), "bad HSTS max-age"],
  ]) {
    let threw = false;
    try { bad(); } catch { threw = true; }
    checks.push([threw, `rejects ${label}`]);
  }
  const failed = checks.filter(([ok]) => !ok);
  if (failed.length) throw new Error(`site headers self-test failed: ${failed.map(([, label]) => label).join("; ")}`);
  console.log(`PASS site headers self-tests: ${checks.length} cases`);
}

if (process.argv[2] === "--self-test") {
  selfTest();
} else {
  const [siteDir, target, projectRef] = process.argv.slice(2);
  if (!siteDir || !target) throw new Error("usage: site-headers.mjs <site-dir> <staging|production> <project-ref> | --self-test");
  const styleHashes = inlineStyleHashes(htmlFiles(siteDir).map((path) => readFileSync(path, "utf8")));
  const text = renderHeaders({
    target,
    projectRef,
    styleHashes,
    cspMode: process.env.CSP_MODE || undefined,
    hstsMaxAge: process.env.HSTS_MAX_AGE || undefined,
  });
  writeFileSync(join(siteDir, "_headers"), text);
  console.log(`PASS ${target} _headers written: CSP ${/Report-Only/.test(text) ? "report-only" : "enforced"}, ${styleHashes.length} inline style hashes${target === "production" ? ", staged HSTS" : ", noindex"}`);
}
