# ── Stage 1: builder ──────────────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:22-alpine AS builder
#   ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
#   WHY ECR Public: no Docker Hub rate limits in AWS environments.
#   public.ecr.aws is AWS's own CDN for public container images.
#   node:22-alpine = Node.js 22 LTS on Alpine Linux (~5MB base OS)

WORKDIR /build
COPY package.json .

# --omit=dev: production dependencies only — no test frameworks, no build tools
# npm cache clean: removes npm cache from the image layer (smaller image)
RUN npm install --omit=dev && npm cache clean --force

# ── Stage 2: runtime ──────────────────────────────────────────────────
FROM public.ecr.aws/docker/library/node:22-alpine
#   WHY multi-stage: Stage 1 installed npm, build tools, cache.
#   Stage 2 starts fresh — copies only node_modules and app code.
#   Result: build tools are NOT in the production image.
#   Final image: ~70MB vs ~200MB if single stage.

# WHY non-root user: if the app is compromised and attacker gets code
# execution, they run as "appuser" (no sudo, no system access) not root.
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app
COPY --from=builder /build/node_modules ./node_modules
COPY server.js .
COPY package.json .

# Drop to non-root BEFORE the CMD — process starts without root privileges
USER appuser

EXPOSE 3000

# WHY HEALTHCHECK: Docker and ECS use this to determine if the container
# is ready to serve traffic. Without it, ECS marks the task healthy
# immediately on start — before the server is actually listening.
# --start-period=10s: grace period before health check failures count.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "require('http').get('http://localhost:3000/health', \
    r => process.exit(r.statusCode===200?0:1))"

CMD ["node", "server.js"]