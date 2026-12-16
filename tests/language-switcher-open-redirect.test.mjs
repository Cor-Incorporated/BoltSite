import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const SITE_HOST = "boltsite.vercel.app";
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const ENTRY = path.join(
  ROOT,
  ".vercel/output/functions/_render.func/dist/server/entry.mjs",
);

const LANGUAGE_LABELS = ["日本語", "English", "中文", "Español", "한국어"];

let handler;

before(async () => {
  const build = spawnSync(
    "npx",
    ["astro", "build", "--config", "astro.config.vercel.mjs"],
    {
      cwd: ROOT,
      stdio: "inherit",
      timeout: 180_000,
      env: process.env,
    },
  );
  assert.equal(
    build.status,
    0,
    `Vercel server build failed (status ${build.status})`,
  );
  assert.equal(existsSync(ENTRY), true, `missing server entry ${ENTRY}`);
  const server = await import(pathToFileURL(ENTRY).href);
  handler = server.default;
  assert.equal(typeof handler, "function");
});

after(() => {
  handler = undefined;
  spawnSync("git", ["checkout", "--", ".vercel"], { cwd: ROOT, stdio: "ignore" });
});

function render(requestPath) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = "GET";
    req.url = requestPath;
    req.headers = {
      host: SITE_HOST,
      "x-forwarded-proto": "https",
    };
    req.socket = { remoteAddress: "203.0.113.10", encrypted: true };

    const res = new EventEmitter();
    const chunks = [];
    res.statusCode = 200;
    res.headers = {};
    res.setHeader = (name, value) => {
      res.headers[name.toLowerCase()] = value;
    };
    res.writeHead = (status, headers) => {
      res.statusCode = status;
      if (headers) {
        for (const [name, value] of Object.entries(headers)) {
          res.headers[name.toLowerCase()] = value;
        }
      }
    };
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    };
    res.end = (chunk) => {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      res.body = Buffer.concat(chunks).toString("utf8");
      resolve(res);
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

function languageLinks(html) {
  const links = [];
  const anchor = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  let match;
  while ((match = anchor.exec(html))) {
    const text = match[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const label = LANGUAGE_LABELS.find((name) => text.includes(name));
    if (!label) continue;
    const href = match[1].match(/\bhref="([^"]*)"/)?.[1];
    assert.ok(href, `language link for ${label} has no href`);
    links.push({ label, href });
  }
  return links;
}

function assertLanguageLinksStayOnSite(html, requestPath) {
  const links = languageLinks(html);
  const labels = new Set(links.map((link) => link.label));
  for (const label of LANGUAGE_LABELS) {
    assert.equal(
      labels.has(label),
      true,
      `${requestPath} did not render a ${label} language link`,
    );
  }
  const base = `https://${SITE_HOST}/`;
  for (const link of links) {
    const resolved = new URL(link.href, base);
    assert.equal(
      resolved.protocol === "https:" && resolved.host === SITE_HOST,
      true,
      `${requestPath} ${link.label} href ${link.href} resolved to ${resolved.href}`,
    );
  }
}

describe("language switcher open redirect", { timeout: 180_000 }, () => {
  test("a backslash in the visitor URL does not send language links off-site", async () => {
    const crafted = new URL(`https://${SITE_HOST}/\\attacker.example`);
    assert.equal(crafted.host, SITE_HOST);
    const response = await render(crafted.pathname);
    assert.equal(response.statusCode, 404);
    assertLanguageLinksStayOnSite(response.body, crafted.pathname);
  });

  test("a backslash after a locale prefix does not send language links off-site", async () => {
    for (const locale of ["en", "zh", "es", "ko"]) {
      const crafted = new URL(
        `https://${SITE_HOST}/${locale}/\\attacker.example/phish`,
      );
      assert.equal(crafted.host, SITE_HOST);
      const response = await render(crafted.pathname);
      assert.equal(response.statusCode, 404);
      assertLanguageLinksStayOnSite(response.body, crafted.pathname);
    }
  });

  test("a raw backslash in the server request path is not an off-site language link", async () => {
    const response = await render("/\\attacker.example");
    assert.equal(response.statusCode, 404);
    assertLanguageLinksStayOnSite(response.body, "/\\attacker.example");
  });

  test("a percent-encoded backslash in the path stays on the site", async () => {
    const response = await render("/%5Cattacker.example");
    assert.equal(response.statusCode, 404);
    assertLanguageLinksStayOnSite(response.body, "/%5Cattacker.example");
  });

  test("ordinary pages keep language links on the site", async () => {
    const response = await render("/pricing");
    assert.equal(response.statusCode, 200);
    assertLanguageLinksStayOnSite(response.body, "/pricing");
  });

  test("unknown article slugs redirect on-site before rendering language links", async () => {
    const response = await render("/articles//attacker.example");
    assert.equal(response.statusCode, 302);
    const location = response.headers.location;
    assert.ok(location, "missing redirect location");
    const resolved = new URL(location, `https://${SITE_HOST}/`);
    assert.equal(resolved.host, SITE_HOST, resolved.href);
  });
});
