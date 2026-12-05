# Google Cloud Run Deployment Container for Al-Qaem Portal API & SPA Server
# Architecture:
#   - Production/Staging API Backend: Google Cloud Run (runs server.ts on $PORT)
#   - Optional Static Frontend: Cloudflare Pages (dist/ pointing VITE_API_BASE_URL -> Cloud Run HTTPS URL)

FROM node:22-slim AS base
WORKDIR /app

# Install production + build dependencies deterministically
COPY package.json ./
RUN npm install --no-audit --no-fund

# Copy application source
COPY . .

# Build static frontend bundle (dist/)
RUN npm run build

# Enforce production runtime & Cloud Run port convention
ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npx", "tsx", "server.ts"]
