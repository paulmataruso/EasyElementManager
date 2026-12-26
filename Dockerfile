# ---------------------------------------------------------------- frontend build
# The UI bundle is the same for every platform: build it natively on the build machine.
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS ui
WORKDIR /ui
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npx tsc --noEmit -p tsconfig.json && npx vite build

# ---------------------------------------------------------------- runtime
FROM python:3.12-slim-bookworm

ARG EEM_VERSION=dev
LABEL org.opencontainers.image.title="EasyElementManager" \
      org.opencontainers.image.description="Web element manager for Ericsson Baseband (BBU) units running RadioNode software (NETCONF, SSH, SFTP), with Prometheus metrics" \
      org.opencontainers.image.version="${EEM_VERSION}"

# moshell needs perl, Java 17+, expect and the OpenSSH client tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      openssh-client sshpass expect perl libxml-simple-perl libio-pty-perl \
      openjdk-17-jre-headless gzip unzip zip curl procps less file iputils-ping netcat-openbsd tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /var/empty

WORKDIR /app
COPY backend/requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt

COPY backend/app ./app
COPY --from=ui /ui/dist ./static

ENV EEM_VERSION=${EEM_VERSION} \
    DATA_DIR=/data \
    STATIC_DIR=/app/static \
    MOSHELL_PATH=/opt/moshell/moshell \
    APP_PORT=8090 \
    PYTHONUNBUFFERED=1

VOLUME ["/data"]
EXPOSE 8090 2222

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${APP_PORT}/healthz" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${APP_PORT} --proxy-headers --forwarded-allow-ips='*'"]
