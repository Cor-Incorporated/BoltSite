/**
 * The server image route must not fetch a host outside the configured
 * allowlist, must not return that response as an image on this origin, and
 * must not send the visitor's request headers to that host. Href values that
 * use backslashes, or percent-encoded backslashes, are included: the URL
 * parser accepts them as the target address.
 *
 * These tests fail while that behavior is still present.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { describe, test, before, after } from "node:test";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = process.cwd();
const SVG_MARKER = "ssrf-probe-marker";
const VISITOR_COOKIE_VALUE = "visitor-placeholder";
const VISITOR_AUTHORIZATION = "Bearer visitor-placeholder";
const VISITOR_MARKER = "visitor-placeholder";

/** @returns {{ name: string, href: string, raw?: boolean }[]} */
function attackCases(port) {
  return [
    {
      name: "http scheme with backslashes",
      href: `http:\\\\127.0.0.1:${port}\\\\payload.svg`,
    },
    {
      name: "scheme-relative backslashes",
      href: `\\\\127.0.0.1:${port}\\\\payload.svg`,
    },
    {
      name: "http scheme with a backslash before the host",
      href: `http:/\\127.0.0.1:${port}/payload.svg`,
    },
    {
      name: "root-relative backslash before the host",
      href: `/\\127.0.0.1:${port}/payload.svg`,
    },
    {
      name: "percent-encoded backslashes",
      raw: true,
      href: `http:%5C%5C127.0.0.1:${port}%5Cpayload.svg`,
    },
    {
      name: "percent-encoded backslash before the host",
      raw: true,
      href: `/%5C127.0.0.1:${port}/payload.svg`,
    },
  ];
}

function svgBody() {
  return `<svg xmlns="http://www.w3.org/2000/svg"><script>window.${SVG_MARKER}=1</script></svg>`;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address == null || typeof address === "string") {
        reject(new Error("probe did not bind a TCP port"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server?.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

function startProbe() {
  /** @type {{ url: string, headers: http.IncomingHttpHeaders }[]} */
  const hits = [];
  const server = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      hits.push({
        url: req.url ?? "",
        headers: req.headers,
      });
      res.writeHead(200, { "content-type": "image/svg+xml" });
      res.end(svgBody());
    });
  });
  return { server, hits };
}

async function requestImage(appPort, href, raw = false) {
  const target = raw
    ? `http://127.0.0.1:${appPort}/_image?href=${href}&f=svg`
    : new URL(
        `/_image?${new URLSearchParams({ href, f: "svg" }).toString()}`,
        `http://127.0.0.1:${appPort}`,
      );
  const response = await fetch(target, {
    redirect: "manual",
    headers: {
      cookie: `session=${VISITOR_COOKIE_VALUE}`,
      authorization: VISITOR_AUTHORIZATION,
      "x-visitor-marker": VISITOR_MARKER,
    },
  });
  return {
    status: response.status,
    type: response.headers.get("content-type") ?? "",
    body: await response.text(),
  };
}

function proxyFailures(name, result, hits) {
  const failures = [];
  if (hits.length !== 0) {
    failures.push(
      `${name}: the image route fetched a host that is not on the allowlist`,
    );
  }
  const forwarded = hits.some((hit) => {
    const headerDump = JSON.stringify(hit.headers);
    return (
      headerDump.includes(VISITOR_COOKIE_VALUE) ||
      headerDump.includes(VISITOR_MARKER)
    );
  });
  if (forwarded) {
    failures.push(
      `${name}: the image route forwarded the visitor's request headers`,
    );
  }
  const reflectedSvg =
    result.body.includes(SVG_MARKER) ||
    (/svg/i.test(result.type) && result.body.includes("<script"));
  if (reflectedSvg) {
    failures.push(
      `${name}: the image route returned the remote SVG on this origin`,
    );
  }
  return failures;
}

async function exercise(appPort, probePort, hits) {
  const failures = [];
  for (const spec of attackCases(probePort)) {
    hits.length = 0;
    try {
      const result = await requestImage(appPort, spec.href, spec.raw === true);
      failures.push(...proxyFailures(spec.name, result, hits.slice()));
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  hits.length = 0;
  try {
    const result = await requestImage(
      appPort,
      `http://127.0.0.1:${probePort}/payload.svg`,
    );
    failures.push(
      ...proxyFailures("ordinary remote URL", result, hits.slice()),
    );
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
  }
  assert.deepEqual(failures, []);
}

describe(
  "Vercel server image route",
  { timeout: 120_000, concurrency: 1 },
  () => {
    const probe = startProbe();
    let probePort = 0;
    /** @type {http.Server | undefined} */
    let app;

    before(async () => {
      probePort = await listen(probe.server);
      const build = spawn(
        "npx",
        ["astro", "build", "--config", "astro.config.vercel.mjs"],
        { cwd: ROOT, stdio: "inherit" },
      );
      const buildCode = await new Promise((resolve, reject) => {
        build.once("error", reject);
        build.once("exit", (code) => resolve(code ?? 1));
      });
      assert.equal(buildCode, 0, "vercel server build failed");

      const entry = pathToFileURL(
        path.join(ROOT, ".vercel/output/_functions/entry.mjs"),
      );
      entry.searchParams.set("built", String(Date.now()));
      const mod = await import(entry.href);
      app = http.createServer(mod.default);
      const appPort = await listen(app);
      probe.appPort = appPort;
    });

    after(async () => {
      await closeServer(app);
      await closeServer(probe.server);
    });

    test("does not fetch or reflect backslash image URLs", async () => {
      await exercise(probe.appPort, probePort, probe.hits);
    });
  },
);

describe("dev server image route", { timeout: 120_000, concurrency: 1 }, () => {
  const probe = startProbe();
  let probePort = 0;
  let devPort = 0;
  /** @type {import("node:child_process").ChildProcess | undefined} */
  let dev;

  before(async () => {
    probePort = await listen(probe.server);
    devPort = 4500 + Math.floor(Math.random() * 400);
    dev = spawn(
      "npx",
      [
        "astro",
        "dev",
        "--config",
        "astro.config.vercel.mjs",
        "--host",
        "127.0.0.1",
        "--port",
        String(devPort),
      ],
      { cwd: ROOT, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let log = "";
    dev.stdout?.on("data", (chunk) => {
      log += chunk;
    });
    dev.stderr?.on("data", (chunk) => {
      log += chunk;
    });
    const deadline = Date.now() + 40_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (dev.exitCode != null) {
        throw new Error(`astro dev exited early\n${log}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${devPort}/`, {
          signal: AbortSignal.timeout(500),
        });
        if (res.status < 500) {
          ready = true;
          break;
        }
      } catch {
        // still starting
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!ready) {
      throw new Error(`astro dev did not start\n${log.slice(-2000)}`);
    }
  });

  after(async () => {
    if (dev?.pid) {
      try {
        process.kill(-dev.pid, "SIGKILL");
      } catch {
        dev.kill("SIGKILL");
      }
    }
    await closeServer(probe.server);
  });

  test("does not fetch or reflect backslash image URLs", async () => {
    await exercise(devPort, probePort, probe.hits);
  });
});
