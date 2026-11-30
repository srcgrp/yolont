# Builds a single-file bundle so the CI job never runs `npm install` —
# matters on a thin, single-pod runner (see plan: 1-pod constraint).
FROM node:22-alpine AS builder
WORKDIR /build
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json esbuild.config.mjs ./
COPY src ./src
RUN npm run build:ci

FROM node:22-alpine
ARG GITLEAKS_VERSION=8.21.2
RUN apk add --no-cache git curl tar \
  && curl -sSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" -o /tmp/gitleaks.tar.gz \
  && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks \
  && chmod +x /usr/local/bin/gitleaks \
  && rm /tmp/gitleaks.tar.gz \
  && apk del curl tar

# No WORKDIR/ENTRYPOINT here on purpose: GitLab CI's docker executor runs
# `script:` from $CI_PROJECT_DIR regardless of the image's own workdir, and
# Yolont needs to run with that dir as its cwd (git diff and .yolont/ live in
# the *target* repo being reviewed, not this image). The GitHub Action sets
# its own entrypoint in action.yml.
COPY --from=builder /build/dist/index.js /opt/yolont/index.js
# Built-in defaults, used when the reviewed repo has no .yolont/ files.
COPY .pr-reviewer/rubric.yml /opt/yolont/rubric.yml
COPY conventions/default.md /opt/yolont/conventions.md
# Old path, kept for pipelines that still run `node /opt/pr-score/index.js`.
# Old paths (pr-score, then Ethos) keep working for pipelines that still use them.
RUN mkdir -p /opt/pr-score /opt/ethos && ln -s /opt/yolont/index.js /opt/pr-score/index.js && ln -s /opt/yolont/index.js /opt/ethos/index.js
