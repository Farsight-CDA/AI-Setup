# Build the headless OpenCode server and CLI. Caddy only exposes the API, pairing and OpenAPI schema.
# To test just this stage: docker build -f devbox/Dockerfile --target opencode-build .
FROM node:26.15.0-bookworm AS opencode-build
WORKDIR /build/src
ENV HUSKY=0 CI=1 OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_MODELS_FETCH=1

# Match packageManager in upstream package.json. Pin the digest from `docker buildx imagetools inspect oven/bun:<version>`.
COPY --from=oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d /usr/local/bin/bun /usr/local/bin/bun

# On upgrades, pin the SHA-256 of the codeload archive below.
ARG OPENCODE_VERSION=2.7.0
ARG OPENCODE_SOURCE_SHA256=80e40681572056ebcd9e2edd1b28723935b49781c58af0b6734e77730503e344
ADD --checksum=sha256:${OPENCODE_SOURCE_SHA256} \
    https://codeload.github.com/anomalyco/opencode/tar.gz/refs/tags/v${OPENCODE_VERSION} /build/source.tgz
RUN tar -xzf /build/source.tgz --strip-components=1 \
    && test "$(node -p 'require("./package.json").packageManager')" = "bun@$(bun --version)" \
    && bun install --frozen-lockfile --filter @opencode/cli --filter @opencode/core
COPY devbox/opencode/audio.patch /build/
COPY devbox/opencode/audio.test.ts packages/core/test/devbox-audio.test.ts
RUN git apply --whitespace=error /build/audio.patch \
    && cd packages/core \
    && bun run test test/devbox-audio.test.ts test/session-model-request.test.ts test/media-limit.test.ts

WORKDIR /build/src/packages/cli
RUN bun run script/build.ts --single --skip-install --skip-web-ui \
    && install -Dm755 dist/cli-linux-x64/bin/opencode /out/opencode

# What every devbox needs: OpenCode, SSH, Docker and basic tools. A company builds its own image on top, with its toolchains,
# skills in /etc/opencode/skills, instructions in /etc/opencode/instructions, and variables added to /etc/environment.
#
# /root is a volume, so tools that would install themselves under /root live under /usr/local or /opt here; otherwise the
# volume would hide them. Their commands are linked into /usr/local/bin where possible. The remaining runtime
# environment is in rootfs/etc/environment.
FROM ubuntu:26.04

ARG DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        bash \
        bash-completion \
        ca-certificates \
        coreutils \
        curl \
        dnsutils \
        file \
        gh \
        git \
        git-lfs \
        gpg \
        htop \
        iproute2 \
        iputils-ping \
        jq \
        less \
        lsof \
        nano \
        openssh-client \
        openssh-server \
        openssl \
        procps \
        python-is-python3 \
        python3 \
        python3-pip \
        python3-venv \
        ripgrep \
        rsync \
        sqlite3 \
        tmux \
        unzip \
        vim \
        xz-utils \
        zip \
    && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
    && chmod go+r /etc/apt/keyrings/nodesource.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_26.x nodistro main" > /etc/apt/sources.list.d/nodesource.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        nodejs \
    && rm -rf /var/lib/apt/lists/*

# Docker inside the devbox; Sysbox lets it run without --privileged.
RUN curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
    && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
        containerd.io \
        docker-buildx-plugin \
        docker-ce \
        docker-ce-cli \
        docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

# Corepack downloads yarn and pnpm on first use and keeps them in /root.
RUN npm install -g --no-fund --no-audit npm@latest corepack@latest \
    && corepack enable

# Installs bun and bunx into /usr/local/bin.
RUN curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash

# For tables, spreadsheets and charts.
RUN python3 -m venv /opt/ds \
    && /opt/ds/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/ds/bin/pip install --no-cache-dir \
        duckdb \
        matplotlib \
        openpyxl \
        pandas

# Claude Code, for OpenCode's Claude Agent provider and on its own.
ARG CLAUDE_CODE_VERSION=2.1.354
RUN npm install -g --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
    && claude --version

# Antigravity CLI, for the opencode-antigravity-acp plugin and on its own. To upgrade, take url and sha512 from
# https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json.
ARG AGY_URL=https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-x64/cli_linux_x64.tar.gz
ARG AGY_SHA512=f6ad9a71eaedf44327e9923336b5997566d2c42a960871b7dc900b38fd6a8087b37f5d2a69d155ef885292c76de655cd70d0c4c29c9e0f5592bb7f6895125545
RUN curl -fsSL "${AGY_URL}" -o /tmp/agy.tgz \
    && echo "${AGY_SHA512}  /tmp/agy.tgz" | sha512sum -c - \
    && mkdir /tmp/agy \
    && tar -xzf /tmp/agy.tgz -C /tmp/agy antigravity \
    && install -D -m 0755 /tmp/agy/antigravity /usr/local/bin/agy \
    && rm -rf /tmp/agy.tgz /tmp/agy \
    && agy --version

# Voxpane's plugin, with the version of this repository.
COPY version.json /tmp/
COPY voxpane/plugin/voxpane/package.json voxpane/plugin/voxpane/bun.lock voxpane/plugin/voxpane/*.ts /usr/local/lib/voxpane/
RUN cd /usr/local/lib/voxpane \
    && bun install --frozen-lockfile --production --ignore-scripts --cache-dir /tmp/bun \
    && npm pkg set "version=$(jq -r .version /tmp/version.json)" \
    && rm -r /tmp/bun /tmp/version.json

COPY devbox/rootfs/ /

COPY --from=opencode-build /out/opencode /usr/local/lib/opencode/opencode
RUN /usr/local/lib/opencode/opencode --version

WORKDIR /workspace

ENTRYPOINT ["/usr/local/bin/devbox-entrypoint"]
