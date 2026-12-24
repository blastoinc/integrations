// Cloudflare Worker entry point. All adapter logic runs inside program.wasm.
import program from "../generated/blasto/program.wasm";
import { handleRequest } from "./bridge.mjs";

export default {
  fetch(request, env) {
    return handleRequest(request, env, program);
  },
};
