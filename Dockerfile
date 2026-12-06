# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build && npm run build:cc

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/command-center/dist ./command-center/dist
COPY --from=build /app/prisma ./prisma
# Non-secret five-rooftop readiness registry (evidence states only).
COPY --from=build /app/config/rooftops ./config/rooftops
# Isolated staging synthetic seed (fail-closed; never used in production tier).
COPY --from=build /app/scripts/seed-isolated-staging-five-rooftops.ts ./scripts/
# Identity-only bootstrap of the five real Dial rooftops (fail-closed; see scripts/lib/dial-bootstrap-gate.ts).
COPY --from=build /app/scripts/bootstrap-dial-rooftops.ts ./scripts/
COPY --from=build /app/scripts/diagnose-vauto-sftp-readonly.mjs ./scripts/
COPY --from=build /app/scripts/vauto-staging-import.cjs ./scripts/

COPY --from=build /app/scripts/lib ./scripts/lib
COPY --from=build /app/src/config ./src/config
COPY --from=build /app/tsconfig.json ./tsconfig.json
COPY --from=build /app/package.json ./package.json
# Optional deploy-time provenance stamp (glob keeps COPY happy when absent).
COPY --from=build /app/release.jso[n] ./
# Prefer build-arg stamps when provided by CI / railway up.
ARG APP_COMMIT_SHA=unknown
ARG APP_BUILD_TIME=unknown
ARG APP_RELEASE_ID=unknown
ARG APP_RELEASE_VERSION=0.0.1
ARG APP_SERVICE_NAME=unknown
RUN if [ ! -f release.json ] || [ "${APP_COMMIT_SHA}" != "unknown" ]; then \
  printf '%s\n' \
    '{' \
    "  \"version\": \"${APP_RELEASE_VERSION}\"," \
    "  \"commitSha\": \"${APP_COMMIT_SHA}\"," \
    "  \"buildTime\": \"${APP_BUILD_TIME}\"," \
    "  \"releaseId\": \"${APP_RELEASE_ID}\"," \
    "  \"service\": \"${APP_SERVICE_NAME}\"" \
    '}' > release.json; \
  fi
ENV APP_COMMIT_SHA=${APP_COMMIT_SHA} \
    APP_BUILD_TIME=${APP_BUILD_TIME} \
    APP_RELEASE_ID=${APP_RELEASE_ID} \
    APP_RELEASE_VERSION=${APP_RELEASE_VERSION} \
    APP_SERVICE_NAME=${APP_SERVICE_NAME}
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "if(process.env.PROCESS_ROLE==='worker'){process.exit(0)}fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# PROCESS_ROLE=worker → outbox only (no migrate race). api/all → migrate then API.
CMD ["sh", "-c", "if [ \"$PROCESS_ROLE\" = \"worker\" ]; then exec node dist/worker.js; else npx prisma migrate deploy && exec node dist/main.js; fi"]
