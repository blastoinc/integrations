// Standalone Node 22 entry point. All adapter logic runs inside program.wasm.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { handleRequest } from "./bridge.mjs";

const programUrl = new URL("../generated/blasto/program.wasm", import.meta.url);

export async function startServer({ env = process.env, port = Number(env.PORT || 8787), host = env.HOST || "0.0.0.0", ...options } = {}) {
  const program = await WebAssembly.compile(await readFile(programUrl));
  const server = createServer(async (incoming, outgoing) => {
    let response;
    try {
      const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) headers.set(name, String(value));
      const request = new Request("http://localhost" + incoming.url, {
        method: incoming.method,
        headers,
        ...(hasBody && { body: Readable.toWeb(incoming), duplex: "half" }),
      });
      response = await handleRequest(request, env, program, options);
    } catch {
      response = new Response("{\"ok\":false,\"error\":\"bad_request\"}", { status: 400, headers: { "Content-Type": "application/json" } });
    }
    if (outgoing.destroyed) return;
    // An unread body would otherwise be parsed as the next request on this connection.
    if (!incoming.complete) outgoing.setHeader("Connection", "close");
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(incoming.method === "HEAD" ? undefined : await response.text());
  });
  server.requestTimeout = 30_000;
  await new Promise((resolve, reject) => server.once("error", reject).listen(port, host, resolve));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await startServer();
  console.log("Listening on port " + server.address().port);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 10_000).unref();
    });
  }
}
