# syntax=docker/dockerfile:1
FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9 AS build
WORKDIR /build
COPY package.json package-lock.json tsconfig.json release.json ./
RUN npm install -g "$(node -p 'require("./package.json").packageManager')" && npm ci
COPY src ./src
RUN npm run build && npm prune --omit=dev

# rust-v0.172.0 dereferences to this commit. The release used Rust 1.99.1;
# compilation uses OpenAI's unchanged package builder and supported GNU target.
FROM rust:1.99.1-bookworm@sha256:e6f2cff35d0f309acf8433b4f05878ed77092602c5065cc81801177da0bb3a9c AS codex-gnu-build
COPY release.json /tmp/release.json
ARG TARGETARCH
ARG CODEX_SOURCE_COMMIT=3d86e43b075adeba2193ec5c22ac92f55afd82e6
ENV CARGO_INCREMENTAL=0 CARGO_BUILD_JOBS=2
RUN test "$TARGETARCH" = amd64 || { echo 'Codex GNU build supports linux/amd64 only' >&2; exit 1; }
RUN apt-get update && apt-get install -y --no-install-recommends binutils git python3 pkg-config libssl-dev libcap-dev clang && rm -rf /var/lib/apt/lists/*
WORKDIR /source
RUN git init && git remote add origin https://github.com/openai/codex.git && \
    git fetch --depth 1 origin "$CODEX_SOURCE_COMMIT" && git checkout --detach FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "$CODEX_SOURCE_COMMIT"
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/source/codex-rs/target \
    --mount=type=cache,target=/tmp/codex-package \
    CODEX_REPO_ROOT=/source python3 scripts/build_codex_package.py --target x86_64-unknown-linux-gnu --cargo-profile dev-small --variant codex --package-dir /out/codex-package && \
    python3 -c 'import json; p=json.load(open("/out/codex-package/codex-package.json")); expected={"layoutVersion":1,"version":json.load(open("/tmp/release.json"))["codexVersion"],"target":"x86_64-unknown-linux-gnu","variant":"codex","entrypoint":"bin/codex"}; assert all(p.get(k)==v for k,v in expected.items()), "invalid Codex package metadata"' && \
    test -x /out/codex-package/bin/codex && test -d /out/codex-package/codex-resources && test -d /out/codex-package/codex-path && \
    readelf -l /out/codex-package/bin/codex | grep -Eq 'Requesting program interpreter: .*/ld-linux-x86-64\.so\.2' && \
    readelf -d /out/codex-package/bin/codex | grep -Eq 'Shared library: \[libc\.so\.6\]'

FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ARG CODEX_RUNNER_VERSION=development
LABEL org.opencontainers.image.source="https://github.com/zailghe3/artifact-dev-toolkit" \
      org.opencontainers.image.revision="$CODEX_RUNNER_VERSION"
ENV NODE_ENV=production CODEX_HOME=/data/codex CODEX_RUNNER_CONTAINER=1 CODEX_RUNNER_VERSION=$CODEX_RUNNER_VERSION
COPY --from=codex-gnu-build /out/codex-package /opt/codex
COPY --from=build /build/release.json /tmp/release.json
COPY gai.conf /tmp/gai.conf
COPY git-askpass.sh /tmp/adt-git-askpass
COPY --from=build /build/dist/validate-device-auth-schema.js /tmp/validate-device-auth-schema.js
# Validate and install the unchanged image-local address policy.
RUN test "$(grep -Ec '^precedence[[:space:]]+' /tmp/gai.conf)" = 5 && \
    grep -Eq '^precedence[[:space:]]+::1/128[[:space:]]+50$' /tmp/gai.conf && \
    grep -Eq '^precedence[[:space:]]+::/0[[:space:]]+40$' /tmp/gai.conf && \
    grep -Eq '^precedence[[:space:]]+2002::/16[[:space:]]+30$' /tmp/gai.conf && \
    grep -Eq '^precedence[[:space:]]+::/96[[:space:]]+20$' /tmp/gai.conf && \
    grep -Eq '^precedence[[:space:]]+::ffff:0:0/96[[:space:]]+100$' /tmp/gai.conf && \
    ! grep -Eiq 'openai|cloudflare|([0-9]{1,3}\.){3}[0-9]{1,3}' /tmp/gai.conf && \
    install -m 0644 /tmp/gai.conf /etc/gai.conf && rm /tmp/gai.conf
# Satisfy Codex 0.172.0's configured-home contract before executing the CLI.
RUN mkdir -p /data/codex /data/codex-sqlite /data/runner /data/repositories /workspaces && \
    chown node:node /data/codex /data/codex-sqlite /data/runner /data/repositories /workspaces && \
    chmod 0700 /data/codex /data/codex-sqlite /data/runner /data/repositories /workspaces
# Keep Git credentials in the bounded subprocess environment while installing
# its askpass program in the immutable image rather than the noexec /tmp mount.
RUN install -D -o root -g root -m 0555 /tmp/adt-git-askpass /usr/local/libexec/adt-git-askpass && \
    rm /tmp/adt-git-askpass && test -x /usr/local/libexec/adt-git-askpass
# Install exactly one authoritative Codex entrypoint without executing it.
RUN ln -s /opt/codex/bin/codex /usr/local/bin/codex && \
    test "$(command -v codex)" = /usr/local/bin/codex && \
    test ! -e /usr/bin/codex && \
    test ! -e /usr/local/lib/node_modules/@openai/codex
# Install the minimal runtime libraries, trust store, and Git workspace tooling.
RUN apt-get update && \
    apt-get install -y --no-install-recommends libssl3 ca-certificates git sqlite3 \
      python3 python3-openpyxl python3-docx python3-pil python3-reportlab \
      python3-xlsxwriter python3-lxml fonts-dejavu-core && \
    rm -rf /var/lib/apt/lists/* && \
    dpkg-query -W -f='${Status}\n' ca-certificates | grep -Fxq 'install ok installed' && \
    test -f /etc/ssl/certs/ca-certificates.crt && \
    test -r /etc/ssl/certs/ca-certificates.crt && \
    test -s /etc/ssl/certs/ca-certificates.crt && \
    grep -m 1 -Fq -- '-----BEGIN CERTIFICATE-----' /etc/ssl/certs/ca-certificates.crt
# Bookworm packages the supporting libraries. Install the two additional
# universal wheels at image build time with immutable content checks.
ADD --checksum=sha256:160838e0b8565a8b1f67947675886e9fea18aa5e795db7ae531606d68e785cba https://files.pythonhosted.org/packages/d9/4f/00be2196329ebbff56ce564aa94efb0fbc828d00de250b1980de1a34ab49/python_pptx-1.0.2-py3-none-any.whl /tmp/python_pptx.whl
ADD --checksum=sha256:f0fa19c6845758ab08074a0cfa8b7aecb71c999ca73d62883bc25cc018c4e548 https://files.pythonhosted.org/packages/18/67/36e9267722cc04a6b9f15c7f3441c2363321a3ea07da7ae0c0707beb2a9c/typing_extensions-4.15.0-py3-none-any.whl /tmp/typing_extensions.whl
RUN document_site="$(python3 -c 'import site; print(site.getsitepackages()[0])')" && \
    python3 -m zipfile -e /tmp/typing_extensions.whl "$document_site" && \
    python3 -m zipfile -e /tmp/python_pptx.whl "$document_site" && \
    rm /tmp/typing_extensions.whl /tmp/python_pptx.whl && \
    python3 -c 'import io, openpyxl, docx, PIL, reportlab; from pptx import Presentation; Presentation().save(io.BytesIO())'
RUN test -n "$(command -v git)" && git --version >/dev/null
# Prove the copied executable's dynamic dependency closure in the slim image.
RUN codex_ldd="$(ldd /opt/codex/bin/codex 2>&1)"; codex_ldd_status=$?; \
    missing_sonames="$(printf '%s\n' "$codex_ldd" | sed -nE 's/^[[:space:]]*([A-Za-z0-9_.+-]+)[[:space:]]+=>[[:space:]]+not found[[:space:]]*$/\1/p' | sort -u)"; \
    if test -n "$missing_sonames"; then \
      printf '%s\n' "$missing_sonames" | sed 's/^/codex_runtime_missing_soname=/' >&2; \
      exit 1; \
    fi; \
    test "$codex_ldd_status" = 0 || { echo codex_runtime_ldd_failed >&2; exit 1; }; \
    printf '%s\n' "$codex_ldd" | grep -Eq 'libc\.so\.6' || { echo codex_runtime_not_glibc_dynamic >&2; exit 1; }; \
    ! printf '%s\n' "$codex_ldd" | grep -Fq 'not found' || { echo codex_runtime_dependencies_missing >&2; exit 1; }
# Execute the installed CLI and require the exact pinned version.
RUN codex_version="$(codex --version)" && \
    printf '%s\n' "$codex_version" && \
    test "$(printf '%s\n' "$codex_version" | sed -E 's/^(codex-cli |codex )?//')" = "$(node -p 'require("/tmp/release.json").codexVersion')"
# Generate and validate schemas through the installed GNU CLI.
RUN node /tmp/validate-device-auth-schema.js codex && rm /tmp/validate-device-auth-schema.js
# Record only the bounded, build-validated libc classification.
RUN install -d -m 0755 /etc/codex-runner && \
    printf 'glibc\n' >/etc/codex-runner/codex-native-libc && \
    chmod 0444 /etc/codex-runner/codex-native-libc
WORKDIR /app
COPY --from=build --chown=node:node /build/package.json /build/package-lock.json ./
COPY --from=build --chown=node:node /build/dist ./dist
COPY --from=build --chown=node:node /build/release.json ./release.json
ENV CODEX_DEVICE_AUTH_COMPATIBLE=1 CODEX_RUNNER_ADDRESS_POLICY=ipv4_preferred
USER node
EXPOSE 8789 8790 8791
CMD ["node","dist/server.js"]
