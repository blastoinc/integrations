// Shared host bridge for the Worker and the Node server. It checks signatures, runs
// program.wasm and sends the request that program chose. Routing, normalization and
// payloads belong in blasto/*.blasto, never here.

export const maxBodyBytes = 512 * 1024;
const slackWindowSeconds = 300;
const encoder = new TextEncoder();

// The only request headers the program sees.
const programHeaders = ["content-type", "x-github-event", "sentry-hook-resource", "linear-event"];

// How each sender signs its raw body. The secret name is an environment variable.
const senders = {
  "/webhooks/github": { secret: "GITHUB_WEBHOOK_SECRET", header: "x-hub-signature-256", prefix: "sha256=" },
  "/webhooks/slack": { secret: "SLACK_SIGNING_SECRET", header: "x-slack-signature", prefix: "v0=", timestamp: "x-slack-request-timestamp" },
  "/webhooks/pagerduty": { secret: "PAGERDUTY_WEBHOOK_SECRET", header: "x-pagerduty-signature", prefix: "v1=" },
  "/webhooks/sentry": { secret: "SENTRY_CLIENT_SECRET", header: "sentry-hook-signature", prefix: "" },
  "/webhooks/linear": { secret: "LINEAR_WEBHOOK_SECRET", header: "linear-signature", prefix: "" },
  "/webhooks/generic": { secret: "GENERIC_WEBHOOK_SECRET", header: "x-blasto-signature-256", prefix: "sha256=", shared: "x-blasto-webhook-secret" },
};

const setting = (env, name) => String(env[name] ?? "").trim();

function reply(status, body, allow = "") {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  if (allow) headers.Allow = allow;
  return new Response(body, { status, headers });
}

const fail = (status, error) => reply(status, JSON.stringify({ ok: false, error }));

function concat(chunks) {
  const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return joined;
}

// Read the body, or return null once it passes the limit.
async function readBody(request) {
  if (Number(request.headers.get("content-length")) > maxBodyBytes) return null;
  const chunks = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.length;
      if (size > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(part.value);
    }
  }
  return concat(chunks);
}

function hexBytes(text) {
  return /^[0-9a-f]{64}$/i.test(text) ? Uint8Array.from(text.match(/../g), pair => parseInt(pair, 16)) : null;
}

// Web Crypto compares signatures in constant time.
export async function isSigned(sender, secret, headers, body, now = Date.now()) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const given = sender.shared && headers.get(sender.shared);
  if (given) {
    return crypto.subtle.verify("HMAC", key, await crypto.subtle.sign("HMAC", key, encoder.encode(secret)), encoder.encode(given));
  }
  let signed = body;
  if (sender.timestamp) {
    const time = headers.get(sender.timestamp) ?? "";
    if (!/^\d{1,12}$/.test(time) || Math.abs(now / 1000 - Number(time)) > slackWindowSeconds) return false;
    signed = concat([encoder.encode(`v0:${time}:`), body]);
  }
  // PagerDuty lists several signatures while a secret is being replaced.
  for (const part of (headers.get(sender.header) ?? "").split(",").slice(0, 10)) {
    const text = part.trim();
    const signature = text.startsWith(sender.prefix) ? hexBytes(text.slice(sender.prefix.length)) : null;
    if (signature && await crypto.subtle.verify("HMAC", key, signature, signed)) return true;
  }
  return false;
}

class Exit extends Error {
  constructor(code) {
    super("exit");
    this.code = code;
  }
}

// Run the program once with arguments and standard input, and return its standard output.
// This is the small part of WASI preview 1 that a Blasto command uses. It grants no files,
// environment or network. Each request gets a new instance, so requests share no memory.
export function runProgram(module, args, input) {
  const output = [];
  let offset = 0;
  let memory;
  const view = () => new DataView(memory.buffer);
  const bytes = () => new Uint8Array(memory.buffer);
  const list = args.map(arg => encoder.encode(arg + "\0"));
  const buffers = (start, count) => Array.from({ length: count }, (_, i) =>
    bytes().subarray(view().getUint32(start + i * 8, true), view().getUint32(start + i * 8, true) + view().getUint32(start + i * 8 + 4, true)));
  const badFile = 8;
  const system = {
    args_sizes_get(count, size) {
      view().setUint32(count, list.length, true);
      view().setUint32(size, list.reduce((total, arg) => total + arg.length, 0), true);
      return 0;
    },
    args_get(pointers, buffer) {
      for (const [i, arg] of list.entries()) {
        view().setUint32(pointers + i * 4, buffer, true);
        bytes().set(arg, buffer);
        buffer += arg.length;
      }
      return 0;
    },
    environ_sizes_get(count, size) {
      view().setUint32(count, 0, true);
      view().setUint32(size, 0, true);
      return 0;
    },
    environ_get: () => 0,
    clock_time_get(_clock, _precision, result) {
      view().setBigUint64(result, BigInt(Date.now()) * 1_000_000n, true);
      return 0;
    },
    fd_fdstat_get(fd, result) {
      if (fd > 2) return badFile;
      bytes().fill(0, result, result + 24);
      return 0;
    },
    fd_read(fd, start, count, result) {
      if (fd !== 0) return badFile;
      let total = 0;
      for (const buffer of buffers(start, count)) {
        const chunk = input.subarray(offset, offset + buffer.length);
        buffer.set(chunk);
        offset += chunk.length;
        total += chunk.length;
      }
      view().setUint32(result, total, true);
      return 0;
    },
    fd_write(fd, start, count, result) {
      if (fd !== 1 && fd !== 2) return badFile;
      let total = 0;
      for (const buffer of buffers(start, count)) {
        // Standard error can quote a payload, so it is dropped.
        if (fd === 1) output.push(buffer.slice());
        total += buffer.length;
      }
      view().setUint32(result, total, true);
      return 0;
    },
    proc_exit(code) {
      throw new Exit(code);
    },
  };
  const instance = new WebAssembly.Instance(module, { wasi_snapshot_preview1: system });
  memory = instance.exports.memory;
  try {
    instance.exports._start();
  } catch (error) {
    if (!(error instanceof Exit) || error.code !== 0) throw new Error("The Blasto program stopped.");
  }
  return new TextDecoder().decode(concat(output));
}

// Send the payload to the selected receiver. Errors carry a short code and no remote details.
async function forward(decision, env, tokens, fetchImpl) {
  const headers = { "Content-Type": "application/json", "X-Blasto-Source": "blasto-integrations" };
  if (decision.authorize) headers.Authorization = "Bearer " + tokens[decision.mode];
  const limit = Number(setting(env, "BLASTO_INTAKE_TIMEOUT_MS")) || 10_000;
  const signal = AbortSignal.timeout(Math.min(Math.max(limit, 100), 60_000));
  try {
    const response = await fetchImpl(decision.target_url, {
      method: "POST",
      headers,
      body: decision.payload,
      redirect: "error",
      signal,
    });
    await response.body?.cancel();
    return response.ok ? "" : "intake_rejected";
  } catch {
    return signal.aborted ? "intake_timeout" : "intake_unreachable";
  }
}

export async function handleRequest(request, env, module, { fetchImpl = fetch, log = console.error } = {}) {
  const { method } = request;
  const { pathname } = new URL(request.url);
  const body = await readBody(request);
  if (!body) return fail(413, "payload_too_large");

  const sender = method === "POST" && Object.hasOwn(senders, pathname) ? senders[pathname] : null;
  const secret = sender ? setting(env, sender.secret) : "";
  if (secret) {
    if (!await isSigned(sender, secret, request.headers, body)) return fail(401, "invalid_signature");
  } else if (sender && setting(env, "ALLOW_UNSIGNED_WEBHOOKS") !== "true") {
    // Without a secret anyone could use the intake token, so this takes an explicit choice.
    return fail(503, "webhook_secret_not_configured");
  }

  const tokens = {
    standalone: setting(env, "BLASTO_RECEIVER_TOKEN"),
    core: setting(env, "BLASTO_INTAKE_TOKEN"),
  };
  let decision;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return fail(400, "invalid_encoding");
  }
  try {
    const headers = programHeaders.filter(name => request.headers.has(name)).map(name => `${name}: ${request.headers.get(name)}`);
    const metadata = JSON.stringify({
      headers: headers.join("\n"),
      receiverUrl: String(env.BLASTO_RECEIVER_URL ?? ""),
      receiverHasToken: Boolean(tokens.standalone),
      coreUrl: setting(env, "BLASTO_CORE_URL"),
      coreHasToken: Boolean(tokens.core),
    });
    decision = JSON.parse(runProgram(module, ["blasto-integrations", method, pathname, metadata], body));
  } catch {
    log("adapter_failed");
    return fail(500, "adapter_failed");
  }
  if (decision.action === "forward") {
    // Only a checked sender may use the intake token.
    const problem = sender ? await forward(decision, env, tokens, fetchImpl) : "adapter_failed";
    if (problem) {
      log(problem);
      return fail(problem === "intake_timeout" ? 504 : 502, problem);
    }
  }
  return reply(decision.status, decision.response, decision.allow);
}
