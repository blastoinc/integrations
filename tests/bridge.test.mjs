// Host tests only. Routing, normalization and payload cases live in blasto/main.blasto.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { after, before, describe, test } from "node:test";
import { handleRequest, maxBodyBytes, runProgram } from "../src/bridge.mjs";
import { startServer } from "../src/server.mjs";

const program = new WebAssembly.Module(readFileSync(new URL("../generated/blasto/program.wasm", import.meta.url)));
const spec = JSON.parse(readFileSync(new URL("../spec/integrations.blastospec", import.meta.url), "utf8"));
const core = { BLASTO_CORE_URL: "https://core.example.test/", BLASTO_INTAKE_TOKEN: "test-token" };
const hmac = (secret, text) => createHmac("sha256", secret).update(text).digest("hex");
const alert = JSON.stringify({ title: "Disk full é😀", severity: "critical", service: "db" });

// Send one request through the bridge and record what would reach the receiver.
async function send(path, { body, headers = {}, env = {}, method = "POST", answer = () => new Response(null, { status: 202 }) } = {}) {
  const calls = [];
  const logs = [];
  const response = await handleRequest(new Request("https://hooks.example.test" + path, { method, headers, body }), { ...core, ...env }, program, {
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return answer(options);
    },
    log: line => logs.push(line),
  });
  return { status: response.status, headers: response.headers, json: await response.json(), calls, logs };
}

const open = { ALLOW_UNSIGNED_WEBHOOKS: "true" };

test("health answers without any configuration", async () => {
  const response = await handleRequest(new Request("https://hooks.example.test/health"), {}, program);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), '{"ok":true,"service":"blasto-integrations"}');
});

test("unknown paths and wrong methods come from the program", async () => {
  assert.equal((await send("/nope", { body: "{}" })).status, 404);
  const wrong = await send("/webhooks/github", { method: "GET" });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.get("allow"), "POST");
});

const now = Math.floor(Date.now() / 1000);
const slackBody = JSON.stringify({ type: "event_callback", team_id: "T1", event: { type: "message", channel: "C1", ts: "1.2", text: "bug: Save fails" } });
const githubBody = JSON.stringify({ action: "labeled", label: { name: "enhancement" }, repository: { full_name: "example/app", name: "app" },
  issue: { number: 1, state: "open", title: "Dark mode", labels: [{ name: "enhancement" }] } });
const pagerdutyBody = JSON.stringify({ event: { event_type: "incident.triggered", data: { id: "P1", title: "API down", service: { summary: "API" } } } });
const sentryBody = JSON.stringify({ action: "created", data: { issue: { id: "1", title: "TypeError", level: "error" } } });
const linearBody = JSON.stringify({ action: "create", type: "Issue", data: { id: "u", title: "Save fails", priority: 1, labels: [] } });

for (const [path, secret, body, headers, target] of [
  ["github", "GITHUB_WEBHOOK_SECRET", githubBody, { "x-github-event": "issues", "x-hub-signature-256": "sha256=" + hmac("s", githubBody) }, "feature-requests"],
  ["slack", "SLACK_SIGNING_SECRET", slackBody, { "x-slack-request-timestamp": String(now), "x-slack-signature": "v0=" + hmac("s", `v0:${now}:${slackBody}`) }, "bugs"],
  ["pagerduty", "PAGERDUTY_WEBHOOK_SECRET", pagerdutyBody, { "x-pagerduty-signature": `v1=${hmac("old", pagerdutyBody)},v1=${hmac("s", pagerdutyBody)}` }, "alerts"],
  ["sentry", "SENTRY_CLIENT_SECRET", sentryBody, { "sentry-hook-resource": "issue", "sentry-hook-signature": hmac("s", sentryBody) }, "bugs"],
  ["linear", "LINEAR_WEBHOOK_SECRET", linearBody, { "linear-event": "Issue", "linear-signature": hmac("s", linearBody) }, "bugs"],
  ["generic", "GENERIC_WEBHOOK_SECRET", alert, { "x-blasto-signature-256": "sha256=" + hmac("s", alert) }, "alerts"],
  ["generic", "GENERIC_WEBHOOK_SECRET", alert, { "x-blasto-webhook-secret": "s" }, "alerts"],
]) {
  test(`${path} accepts ${Object.keys(headers).at(-1)} and sends one request that matches the BlastoSpec`, async () => {
    const env = { [secret]: "s" };
    const { status, calls } = await send("/webhooks/" + path, { body, headers, env });
    assert.equal(status, 200);
    assert.equal(calls.length, 1);
    const [{ url, options }] = calls;
    assert.equal(url, "https://core.example.test/api/intake/" + target);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(options.headers, { "Authorization": "Bearer test-token", "Content-Type": "application/json", "X-Blasto-Source": "blasto-integrations" });
    const payload = JSON.parse(options.body);
    const endpoint = spec.consumes[0].required_endpoints.find(entry => entry.path === "/api/intake/" + target);
    for (const field of endpoint.required_request_fields) assert.ok(payload[field], field);
    const known = [...endpoint.required_request_fields, ...endpoint.optional_request_fields];
    assert.deepEqual(Object.keys(payload).filter(field => !known.includes(field)), []);

    // A changed body, a wrong secret and a missing header all fail before the program runs.
    for (const change of [{ body: body + " " }, { env: { [secret]: "other" } }, { headers: {} }]) {
      if (change.body && headers["x-blasto-webhook-secret"]) continue;
      const refused = await send("/webhooks/" + path, { body, headers, env, ...change });
      assert.equal(refused.status, 401);
      assert.equal(refused.calls.length, 0);
    }
  });
}

test("Slack rejects a correctly signed request that is older than five minutes", async () => {
  const old = now - 301;
  const headers = { "x-slack-request-timestamp": String(old), "x-slack-signature": "v0=" + hmac("s", `v0:${old}:${slackBody}`) };
  assert.equal((await send("/webhooks/slack", { body: slackBody, headers, env: { SLACK_SIGNING_SECRET: "s" } })).status, 401);
});

test("the Slack challenge is answered inline without contacting Blasto Core", async () => {
  const body = JSON.stringify({ type: "url_verification", challenge: "abc" });
  const { status, json, calls } = await send("/webhooks/slack", { body, env: open });
  assert.equal(status, 200);
  assert.deepEqual(json, { challenge: "abc" });
  assert.equal(calls.length, 0);
});

test("a webhook without a secret is refused unless unsigned requests are allowed", async () => {
  const closed = await send("/webhooks/generic", { body: alert });
  assert.deepEqual([closed.status, closed.json.error, closed.calls.length], [503, "webhook_secret_not_configured", 0]);
  const { status, calls } = await send("/webhooks/generic", { body: alert, env: open });
  assert.equal(status, 200);
  assert.equal(JSON.parse(calls[0].options.body).title, "Disk full é😀");
});

test("standalone takes precedence and sends the same JSON with only its own optional token", async () => {
  for (const [type, path, token] of [
    ["alert", "alerts", undefined],
    ["bug", "bugs", ""],
    ["feature_request", "feature-requests", "receiver-token"],
  ]) {
    const body = JSON.stringify({ type, title: "Example", private: "drop" });
    const fallback = await send("/webhooks/generic", { body, env: { ...open, BLASTO_RECEIVER_URL: "", BLASTO_RECEIVER_TOKEN: "unused" } });
    assert.equal(fallback.calls[0].url, "https://core.example.test/api/intake/" + path);
    assert.equal(fallback.calls[0].options.headers.Authorization, "Bearer test-token");
    const env = { ...open, BLASTO_RECEIVER_URL: "https://receiver.test/hooks///", BLASTO_RECEIVER_TOKEN: token };
    const { status, json, calls, logs } = await send("/webhooks/generic", { body, env });
    assert.equal(status, 200);
    assert.deepEqual(json, fallback.json);
    assert.deepEqual(logs, []);
    assert.equal(calls.length, 1);
    const [{ url, options }] = calls;
    assert.equal(url, "https://receiver.test/hooks/api/intake/" + path);
    assert.equal(options.body, fallback.calls[0].options.body);
    assert.equal(options.redirect, "error");
    assert.deepEqual(options.headers, {
      "Content-Type": "application/json",
      "X-Blasto-Source": "blasto-integrations",
      ...(token && { Authorization: "Bearer receiver-token" }),
    });
  }
});

test("invalid standalone settings never fall back to Core or expose configuration", async () => {
  for (const url of [" ", "ftp://host", "https://user:pass@host", "https://host/?key=value", "https://host/#part", "http://host:bad"]) {
    const env = { ...open, BLASTO_RECEIVER_URL: url, BLASTO_RECEIVER_TOKEN: "dummy" };
    const { status, json, calls, logs } = await send("/webhooks/generic", { body: alert, env });
    assert.deepEqual([status, json, calls, logs], [503, { ok: false, error: "intake_not_configured" }, [], []]);
  }
});

test("missing or unusable Core settings return 503 without sending anything", async () => {
  for (const env of [{ BLASTO_CORE_URL: "" }, { BLASTO_INTAKE_TOKEN: " " }, { BLASTO_CORE_URL: "ftp://core.example.test" }, { BLASTO_CORE_URL: "https://user:pass@core.example.test" }]) {
    const { status, json, calls } = await send("/webhooks/generic", { body: alert, env: { ...open, ...env } });
    assert.deepEqual([status, json.error, calls.length], [503, "intake_not_configured", 0]);
  }
});

test("Core failures return a short code and never leak details", async () => {
  const refuse = status => () => new Response("private", { status });
  for (const [answer, status, error] of [
    [refuse(401), 502, "intake_rejected"],
    [refuse(503), 502, "intake_rejected"],
    [() => { throw new Error("private"); }, 502, "intake_unreachable"],
    [({ signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))), 504, "intake_timeout"],
  ]) {
    // AbortSignal.timeout does not keep Node running, so hold the process open.
    const hold = setTimeout(() => {}, 5000);
    const result = await send("/webhooks/generic", { body: alert, env: { ...open, BLASTO_INTAKE_TIMEOUT_MS: "100" }, answer });
    clearTimeout(hold);
    assert.deepEqual([result.status, result.json], [status, { ok: false, error }]);
    assert.deepEqual(result.logs, [error]);
  }
});

test("oversized and badly encoded bodies are refused", async () => {
  assert.equal((await send("/webhooks/generic", { body: "x".repeat(maxBodyBytes + 1), env: open })).status, 413);
  const bad = await send("/webhooks/generic", { body: new Uint8Array([123, 255, 125]), env: open });
  assert.deepEqual([bad.status, bad.json.error], [400, "invalid_encoding"]);
});

test("the program handles the largest accepted body", async () => {
  const text = JSON.stringify({ title: "x", description: "" });
  const body = text.replace('"description":""', `"description":"${"y".repeat(maxBodyBytes - text.length)}"`);
  assert.equal(body.length, maxBodyBytes);
  assert.equal((await send("/webhooks/generic", { body, env: open })).status, 200);
  const items = `{"title":"x","list":[${"1,".repeat(200_000)}1]}`;
  assert.equal((await send("/webhooks/generic", { body: items, env: open })).status, 200);
  const numbers = `{"title":"x","list":[${"1234567890123,".repeat(37_000)}1]}`;
  assert.equal((await send("/webhooks/generic", { body: numbers, env: open })).status, 200);
});

test("a program failure is reported without its output", async () => {
  assert.throws(() => runProgram(program, ["blasto-integrations"], new Uint8Array()), { message: "The Blasto program stopped." });
});

describe("HTTP server", () => {
  let server;
  let origin;
  let upstream;
  const received = [];
  before(async () => {
    const { createServer } = await import("node:http");
    upstream = createServer(async (incoming, outgoing) => {
      let body = "";
      for await (const chunk of incoming) body += chunk;
      received.push({ url: incoming.url, headers: incoming.headers, body });
      outgoing.writeHead(incoming.url.startsWith("/moved") ? 302 : 202, { location: "/api/intake/alerts" }).end();
    });
    await new Promise((resolve, reject) => upstream.once("error", reject).listen(0, "127.0.0.1", resolve));
    const env = { ...open, BLASTO_CORE_URL: `http://127.0.0.1:${upstream.address().port}`, BLASTO_INTAKE_TOKEN: "test-token" };
    server = await startServer({ env, port: 0, host: "127.0.0.1", log() {} });
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    for (const each of [server, upstream]) {
      if (!each) continue;
      each.closeAllConnections();
      each.close();
    }
  });

  test("the Node server exposes the same endpoints and forwards over HTTP", async () => {
    assert.deepEqual(await (await fetch(origin + "/health")).json(), { ok: true, service: "blasto-integrations" });
    assert.equal((await fetch(origin + "/nope")).status, 404);
    const response = await fetch(origin + "/webhooks/generic", { method: "POST", body: alert });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, forwarded: true, target: "/api/intake/alerts" });
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/api/intake/alerts");
    assert.equal(received[0].headers.authorization, "Bearer test-token");
    assert.equal(JSON.parse(received[0].body).severity, "critical");
  });

  test("the Node server refuses a large upload and an invalid address and keeps running", async () => {
    const large = await fetch(origin + "/webhooks/generic", { method: "POST", body: "x".repeat(maxBodyBytes + 1) });
    assert.equal(large.status, 413);
    await large.body.cancel();
    const status = await new Promise((resolve, reject) => {
      httpRequest(origin, { path: "http://[", method: "GET" }, response => resolve(response.resume().statusCode)).on("error", reject).end();
    });
    assert.equal(status, 404);
    assert.equal((await fetch(origin + "/health")).status, 200);
  });

  test("a redirect from Core is never followed", async () => {
    const count = received.length;
    const env = { ...open, BLASTO_CORE_URL: `http://127.0.0.1:${upstream.address().port}/moved`, BLASTO_INTAKE_TOKEN: "test-token" };
    const response = await handleRequest(new Request("http://localhost/webhooks/generic", { method: "POST", body: alert }), env, program, { log() {} });
    assert.equal(response.status, 502);
    assert.equal(received.length, count + 1);
  });

  test("the Docker/Node server forwards to a standalone receiver without Core settings", async t => {
    const env = { ...open, BLASTO_RECEIVER_URL: `http://127.0.0.1:${upstream.address().port}/hooks/` };
    const standalone = await startServer({ env, port: 0, host: "127.0.0.1", log() {} });
    t.after(() => standalone.close());
    const response = await fetch(`http://127.0.0.1:${standalone.address().port}/webhooks/generic`, { method: "POST", body: alert });
    assert.equal(response.status, 200);
    const last = received.at(-1);
    assert.equal(last.url, "/hooks/api/intake/alerts");
    assert.equal(last.headers.authorization, undefined);
    assert.equal(JSON.parse(last.body).severity, "critical");
  });
});
