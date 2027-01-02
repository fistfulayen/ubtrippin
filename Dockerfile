# Build and run the same Node release. Pin the multi-platform manifest.
FROM node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM base AS packages
RUN corepack enable pnpm && corepack install --global pnpm@10.34.11+sha512.bc4e8c2463d446173e639aec3a8182c91c420c54f168438c6b5f1547067a60a62ce7e120965f3c4d2c0d642864b6c883a73eb2cfb3bd6fe69abe2da83606866c
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM packages AS production
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM packages AS builder
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY next.config.ts tsconfig.json postcss.config.mjs ./
COPY src ./src
COPY content ./content
COPY public ./public
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
# Stripe is initialized when the API routes are loaded. Never pass a real
# server secret to the build. The running process reads it separately.
RUN test -n "$NEXT_PUBLIC_SUPABASE_URL" && test -n "$NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY" \
    && STRIPE_SECRET_KEY=build-only-placeholder pnpm build \
    && rm -rf .next/cache

# Normalize private-checkout modes before copying root-owned runtime files.
FROM base AS assets
COPY package.json next.config.ts tsconfig.json ./
COPY public ./public
COPY content ./content
# The event refresh job uses the local tsx binary and these TypeScript imports.
COPY scripts/discover-events.ts ./scripts/
COPY scripts/lib ./scripts/lib
COPY src/lib/supabase/service.ts ./src/lib/supabase/
COPY src/lib/security/public-http.ts ./src/lib/security/
COPY src/lib/sanitize/pipeline.ts ./src/lib/sanitize/
COPY src/lib/validation.ts ./src/lib/
RUN chmod -R a+rX /app

FROM base AS runner
ENV NODE_ENV=production PORT=3000
COPY --from=production /app/node_modules ./node_modules
COPY --from=builder /app/.next ./.next
COPY --from=assets /app/ ./
USER node
EXPOSE 3000
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0"]
