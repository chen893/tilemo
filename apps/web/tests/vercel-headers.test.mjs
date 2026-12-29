import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");

const rootConfigPath = path.join(repoRoot, "vercel.json");
const webConfigPath = path.join(webDir, "vercel.json");

function loadJson(filePath) {
  const raw = readFileSync(filePath, "utf8");
  return JSON.parse(raw);
}

function getCatchAllHeaders(config, label) {
  assert.ok(Array.isArray(config.headers), `${label} must define a headers array`);
  const rule = config.headers.find((entry) => entry && entry.source === "/(.*)");
  assert.ok(rule, `${label} must define a catch-all header rule for "/(.*)"`);
  assert.ok(Array.isArray(rule.headers), `${label} catch-all rule must define a headers array`);
  return new Map(rule.headers.map((h) => [h.key, h.value]));
}

const REQUIRED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
];

test("both vercel.json configs define valid JSON with required security headers on /(.*)", () => {
  for (const [label, filePath] of [
    ["vercel.json", rootConfigPath],
    ["apps/web/vercel.json", webConfigPath],
  ]) {
    const config = loadJson(filePath);
    const headers = getCatchAllHeaders(config, label);

    assert.equal(headers.get("X-Frame-Options"), "DENY", `${label} X-Frame-Options`);
    assert.equal(headers.get("X-Content-Type-Options"), "nosniff", `${label} X-Content-Type-Options`);
    assert.equal(
      headers.get("Referrer-Policy"),
      "strict-origin-when-cross-origin",
      `${label} Referrer-Policy`,
    );

    const permissionsPolicy = headers.get("Permissions-Policy");
    assert.ok(permissionsPolicy, `${label} must define Permissions-Policy`);
    for (const feature of ["camera=()", "microphone=()", "geolocation=()"]) {
      assert.ok(
        permissionsPolicy.includes(feature),
        `${label} Permissions-Policy must disable ${feature}`,
      );
    }

    const csp = headers.get("Content-Security-Policy");
    assert.ok(csp, `${label} must define Content-Security-Policy`);
    const directives = csp
      .split(";")
      .map((d) => d.trim())
      .filter(Boolean);
    for (const directive of REQUIRED_CSP_DIRECTIVES) {
      assert.ok(
        directives.includes(directive),
        `${label} Content-Security-Policy must include "${directive}"`,
      );
    }
  }
});

test("root vercel.json and apps/web/vercel.json keep identical headers arrays", () => {
  const rootConfig = loadJson(rootConfigPath);
  const webConfig = loadJson(webConfigPath);

  assert.deepEqual(
    rootConfig.headers,
    webConfig.headers,
    "vercel.json and apps/web/vercel.json must define identical headers arrays",
  );
});
