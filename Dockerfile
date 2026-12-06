# syntax = docker/dockerfile:1.27

ARG NODE_VERSION=26.13.1-trixie

# build assets & compile TypeScript

FROM --platform=$TARGETPLATFORM rust:1.88-slim-bookworm AS rust-builder
WORKDIR /src
COPY --link services/camp-native-rs ./
RUN cargo build --release --locked --offline

FROM --platform=$BUILDPLATFORM golang:1.24-bookworm AS go-builder
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY --link services/camp-media-go ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -ldflags="-s -w" -o /out/camp-media-go ./cmd/camp-media-go

FROM --platform=$BUILDPLATFORM node:${NODE_VERSION} AS native-builder

RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
	--mount=type=cache,target=/var/lib/apt,sharing=locked \
	rm -f /etc/apt/apt.conf.d/docker-clean \
	; echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache \
	&& apt-get update \
	&& apt-get install -yqq --no-install-recommends \
	build-essential

WORKDIR /misskey

COPY --link ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "./"]
COPY --link ["scripts", "./scripts"]
COPY --link ["patches", "./patches"]
COPY --link ["packages/backend/package.json", "./packages/backend/"]
COPY --link ["packages/frontend-shared/package.json", "./packages/frontend-shared/"]
COPY --link ["packages/frontend/package.json", "./packages/frontend/"]
COPY --link ["packages/frontend-embed/package.json", "./packages/frontend-embed/"]
COPY --link ["packages/frontend-builder/package.json", "./packages/frontend-builder/"]
COPY --link ["packages/i18n/package.json", "./packages/i18n/"]
COPY --link ["packages/icons-subsetter/package.json", "./packages/icons-subsetter/"]
COPY --link ["packages/sw/package.json", "./packages/sw/"]
COPY --link ["packages/misskey-js/package.json", "./packages/misskey-js/"]
COPY --link ["packages/misskey-reversi/package.json", "./packages/misskey-reversi/"]
COPY --link ["packages/misskey-bubble-game/package.json", "./packages/misskey-bubble-game/"]
COPY --link ["packages/heartlink-crypto/package.json", "./packages/heartlink-crypto/"]
COPY --link ["packages/heartlink-vault/package.json", "./packages/heartlink-vault/"]

ARG NODE_ENV=production
ARG VITE_HEARTLINK_PINS=""
ENV VITE_HEARTLINK_PINS=${VITE_HEARTLINK_PINS}

RUN node -e "console.log(JSON.parse(require('node:fs').readFileSync('./package.json')).packageManager)" | xargs npm install -g

RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
	pnpm i --frozen-lockfile --aggregate-output

COPY --link . ./

RUN pnpm build \
	&& node --input-type=module -e "import { buildTarball } from './scripts/tarball.mjs'; await buildTarball();"
RUN rm -rf .git/

# build native dependencies for target platform

FROM --platform=$TARGETPLATFORM node:${NODE_VERSION} AS target-builder

RUN apt-get update \
	&& apt-get install -yqq --no-install-recommends \
	build-essential

WORKDIR /misskey

COPY --link ["pnpm-lock.yaml", "pnpm-workspace.yaml", "package.json", "./"]
COPY --link ["scripts", "./scripts"]
COPY --link ["patches", "./patches"]
COPY --link ["packages/backend/package.json", "./packages/backend/"]
COPY --link ["packages/misskey-js/package.json", "./packages/misskey-js/"]
COPY --link ["packages/misskey-reversi/package.json", "./packages/misskey-reversi/"]
COPY --link ["packages/misskey-bubble-game/package.json", "./packages/misskey-bubble-game/"]
COPY --link ["packages/heartlink-crypto/package.json", "./packages/heartlink-crypto/"]
COPY --link ["packages/heartlink-vault/package.json", "./packages/heartlink-vault/"]

ARG NODE_ENV=production

RUN node -e "console.log(JSON.parse(require('node:fs').readFileSync('./package.json')).packageManager)" | xargs npm install -g

RUN --mount=type=cache,target=/root/.local/share/pnpm/store,sharing=locked \
	pnpm i --frozen-lockfile --aggregate-output

FROM --platform=$TARGETPLATFORM node:${NODE_VERSION}-slim AS runner

ARG UID="991"
ARG GID="991"

ENV PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN=false

RUN apt-get update \
	&& apt-get install -y --no-install-recommends \
	ca-certificates ffmpeg tini curl libjemalloc-dev libjemalloc2 \
	&& ln -s /usr/lib/$(uname -m)-linux-gnu/libjemalloc.so.2 /usr/local/lib/libjemalloc.so \
	&& groupadd -g "${GID}" misskey \
	&& useradd -l -u "${UID}" -g "${GID}" -m -d /misskey misskey \
	&& find / -type d -path /sys -prune -o -type d -path /proc -prune -o -type f -perm /u+s -ignore_readdir_race -exec chmod u-s {} \; \
	&& find / -type d -path /sys -prune -o -type d -path /proc -prune -o -type f -perm /g+s -ignore_readdir_race -exec chmod g-s {} \; \
	&& apt-get clean \
	&& rm -rf /var/lib/apt/lists

# add package.json to add pnpm
COPY ./package.json ./package.json
RUN node -e "console.log(JSON.parse(require('node:fs').readFileSync('./package.json')).packageManager)" | xargs npm install -g

USER misskey
WORKDIR /misskey

COPY --chown=misskey:misskey --from=target-builder /misskey/node_modules ./node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/backend/node_modules ./packages/backend/node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/misskey-js/node_modules ./packages/misskey-js/node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/misskey-reversi/node_modules ./packages/misskey-reversi/node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/misskey-bubble-game/node_modules ./packages/misskey-bubble-game/node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/heartlink-crypto/node_modules ./packages/heartlink-crypto/node_modules
COPY --chown=misskey:misskey --from=target-builder /misskey/packages/heartlink-vault/node_modules ./packages/heartlink-vault/node_modules
COPY --chown=misskey:misskey --from=native-builder /misskey/built ./built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/misskey-js/built ./packages/misskey-js/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/misskey-reversi/built ./packages/misskey-reversi/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/misskey-bubble-game/built ./packages/misskey-bubble-game/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/heartlink-crypto/built ./packages/heartlink-crypto/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/heartlink-vault/built ./packages/heartlink-vault/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/backend/built ./packages/backend/built
COPY --chown=misskey:misskey --from=native-builder /misskey/packages/i18n/built ./packages/i18n/built
# Runtime files only. The complete corresponding source is in built/tarball.
COPY --chown=misskey:misskey ["package.json", "pnpm-workspace.yaml", ".node-version", "healthcheck.sh", "LICENSE", "./"]
COPY --chown=misskey:misskey ["scripts/start.mjs", "./scripts/"]
COPY --chown=misskey:misskey ["packages/backend/package.json", "packages/backend/ormconfig.js", "./packages/backend/"]
COPY --chown=misskey:misskey packages/backend/scripts ./packages/backend/scripts
COPY --chown=misskey:misskey packages/backend/migration ./packages/backend/migration
COPY --chown=misskey:misskey packages/backend/assets ./packages/backend/assets
COPY --chown=misskey:misskey packages/frontend/assets ./packages/frontend/assets
COPY --chown=misskey:misskey ["packages/misskey-js/package.json", "./packages/misskey-js/"]
COPY --chown=misskey:misskey ["packages/misskey-reversi/package.json", "./packages/misskey-reversi/"]
COPY --chown=misskey:misskey ["packages/misskey-bubble-game/package.json", "./packages/misskey-bubble-game/"]
COPY --chown=misskey:misskey ["packages/i18n/package.json", "./packages/i18n/"]
COPY --chown=misskey:misskey ["packages/heartlink-crypto/package.json", "./packages/heartlink-crypto/"]
COPY --chown=misskey:misskey ["packages/heartlink-vault/package.json", "./packages/heartlink-vault/"]
COPY --from=rust-builder /src/target/release/camp-native-rs /usr/local/bin/camp-native-rs
COPY --from=go-builder /out/camp-media-go /usr/local/bin/camp-media-go

ENV CAMP_NATIVE_RS_BIN=/usr/local/bin/camp-native-rs
ENV LD_PRELOAD=/usr/local/lib/libjemalloc.so
ENV NODE_ENV=production
# All runtime dependencies and pnpm are installed in this image.
ENV PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS=false
ENV PNPM_CONFIG_PM_ON_FAIL=ignore
HEALTHCHECK --interval=5s --retries=20 CMD ["/bin/bash", "/misskey/healthcheck.sh"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "scripts/start.mjs", "--migrate"]
