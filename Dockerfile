# Builds a single-file bundle so the CI job never runs `npm install` —
# matters on a thin, single-pod runner (see plan: 1-pod constraint).
FROM node:20-alpine AS builder
WORKDIR /build
COPY package.json package-lock.json* ./
RUN npm ci
COPY tsconfig.json esbuild.config.mjs ./
COPY src ./src
RUN npm run build

FROM node:20-alpine
ARG GITLEAKS_VERSION=8.21.2
RUN apk add --no-cache git curl tar \
  && curl -sSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz" -o /tmp/gitleaks.tar.gz \
  && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks \
  && chmod +x /usr/local/bin/gitleaks \
  && rm /tmp/gitleaks.tar.gz \
  && apk del curl tar

# No WORKDIR/ENTRYPOINT here on purpose: GitLab CI's docker executor runs
# `script:` from $CI_PROJECT_DIR regardless of the image's own workdir, and
# pr-score needs to run with that dir as its cwd (git diff, rubric.yml,
# CONVENTIONS.md all live in the *target* repo being reviewed, not this image).
COPY --from=builder /build/dist/index.js /opt/pr-score/index.js
