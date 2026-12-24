# syntax=docker/dockerfile:1
# check=skip=FromPlatformFlagConstDisallowed

# Blasto 0.7.0 ships a Linux x64 compiler. Its WebAssembly output runs on any platform.
FROM --platform=linux/amd64 rust:1.88.0-slim-bookworm@sha256:38bc5a86d998772d4aec2348656ed21438d20fcdce2795b56ca434cf21430d89 AS build
WORKDIR /download
ADD https://github.com/blastoinc/blasto/releases/download/v0.7.0/blasto-0.7.0-linux-x64.tar.gz ./
ADD https://github.com/blastoinc/blasto/releases/download/v0.7.0/SHA256SUMS ./
# Check the published sum, then the sum pinned here, before unpacking anything.
RUN grep --fixed-strings "  blasto-0.7.0-linux-x64.tar.gz" SHA256SUMS > archive.sha256 \
    && sha256sum --check --strict archive.sha256 \
    && echo "1ca8a7a9afa05469fb8f91125fc58b3922b23da6edd5c425700b66d4c4ebaa59  blasto-0.7.0-linux-x64.tar.gz" | sha256sum --check --strict \
    && tar -xzf blasto-0.7.0-linux-x64.tar.gz -C /usr/local/bin blasto \
    && rustup target add wasm32-wasip1
WORKDIR /build
COPY blasto/ blasto/
RUN blasto check blasto/main.blasto \
    && blasto test blasto/main.blasto \
    && mkdir -p generated/blasto \
    && blasto build blasto/main.blasto --target wasm32-wasip1 --release -o generated/blasto/program.wasm

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
LABEL org.opencontainers.image.title="Blasto Integrations" \
      org.opencontainers.image.source="https://github.com/blastoinc/integrations"
WORKDIR /app
COPY src/bridge.mjs src/server.mjs src/
COPY --from=build /build/generated/blasto/program.wasm generated/blasto/program.wasm
ENV NODE_ENV=production PORT=8787
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/server.mjs"]
