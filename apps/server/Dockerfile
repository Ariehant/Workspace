# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/server/Dockerfile .

# The build makes JavaScript bundles only (no native modules), Go cross-compiles and the
# secure core's WebAssembly is the same everywhere, so all run on the builder's own platform;
# only the small final stage is made per platform (linux/amd64, linux/arm64).

# The secure core's WebAssembly (native/, browser target) for the web app's encrypted
# teamspaces; the browser fetches it only once someone has one.
FROM --platform=$BUILDPLATFORM rust:1.89-bookworm AS wasm
RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-bindgen-cli --version 0.2.130 --locked
WORKDIR /src/native
COPY native ./
RUN cargo build -p ws-wasm --target wasm32-unknown-unknown --release --locked \
    && wasm-bindgen --target web --out-dir /out/wasm-web \
       target/wasm32-unknown-unknown/release/ws_wasm.wasm

FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS build
WORKDIR /src
RUN corepack enable
# Install only the server and the workspace packages it uses.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages packages
COPY apps/server apps/server
COPY apps/web apps/web
RUN pnpm install --frozen-lockfile --filter "@workspace/server..." --filter "@workspace/web..." --ignore-scripts
COPY --from=wasm /out/wasm-web packages/native/dist/wasm-web
# The maintainers' installed-app OAuth clients (docs/oauth-apps.md), from the release's secrets:
# BuildKit secrets, so they're in no layer, build argument or image history (the bundle has
# them, as any installed app's client does). Without them the image still builds, with none.
RUN --mount=type=secret,id=BUILTIN_OAUTH_GOOGLE_CLIENT_ID,env=BUILTIN_OAUTH_GOOGLE_CLIENT_ID \
    --mount=type=secret,id=BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET,env=BUILTIN_OAUTH_GOOGLE_CLIENT_SECRET \
    --mount=type=secret,id=BUILTIN_OAUTH_MICROSOFT_CLIENT_ID,env=BUILTIN_OAUTH_MICROSOFT_CLIENT_ID \
    --mount=type=secret,id=BUILTIN_OAUTH_GITHUB_CLIENT_ID,env=BUILTIN_OAUTH_GITHUB_CLIENT_ID \
    --mount=type=secret,id=BUILTIN_OAUTH_GITHUB_CLIENT_SECRET,env=BUILTIN_OAUTH_GITHUB_CLIENT_SECRET \
    pnpm --filter @workspace/server build && pnpm --filter @workspace/web build

# The SSH gateway (native/go/sshgate): a static Go program, cross-compiled on the builder for
# each platform the image is made for.
FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS sshgate
ARG TARGETOS TARGETARCH
WORKDIR /src
COPY native/go/sshgate/go.mod native/go/sshgate/go.sum ./
RUN go mod download && go mod verify
COPY native/go/sshgate ./
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -trimpath -ldflags='-s -w' -o /out/sshgate ./cmd/sshgate

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    FILES_DIR=/data/files \
    WEB_DIR=/app/web
# The bundle has everything; no node_modules needed.
COPY --from=build /src/apps/server/dist ./dist
# The web app, served at / (WEB_DIR).
COPY --from=build /src/apps/web/dist ./web
# The SSH gateway the server runs when SSH_PORT is set (SSH_GATEWAY=go, the default here).
COPY --from=sshgate /out/sshgate /usr/local/bin/sshgate
RUN mkdir -p /data/files && chown -R node:node /data \
 && printf '#!/bin/sh\nexec node /app/dist/admin.js "$@"\n' > /usr/local/bin/workspace-admin \
 && chmod +x /usr/local/bin/workspace-admin
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=6 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/main.js"]
