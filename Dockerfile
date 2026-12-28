# syntax=docker/dockerfile:1

FROM node:22-bookworm AS web-builder
WORKDIR /src/web-macmini
COPY web-macmini/package.json web-macmini/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web-macmini/ ./
RUN npm run build

FROM rust:1.98-bookworm@sha256:93ce27a88655056a51dbdd8f5f2d7ddc071c7b0070fb288a37b5a285fc83971e AS rust-builder
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates/ ./crates/
RUN cargo build --release -p macmini-platform --bin kin-macmini

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl procps tzdata \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 10001 --create-home app

ENV TZ=Asia/Shanghai \
    LISTEN_ADDR=0.0.0.0:18787 \
    STATIC_DIR=/app/web-macmini/dist \
    RUST_LOG=info

WORKDIR /app
COPY --from=rust-builder /src/target/release/kin-macmini /app/kin-macmini
COPY --from=web-builder /src/web-macmini/dist /app/web-macmini/dist
RUN mkdir -p /app/.runtime-macmini && chown -R app:app /app

USER app
EXPOSE 18787

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=5 \
  CMD curl -fsS http://127.0.0.1:18787/health >/dev/null || exit 1

ENTRYPOINT ["/app/kin-macmini"]
