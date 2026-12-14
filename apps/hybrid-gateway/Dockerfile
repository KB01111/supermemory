FROM oven/bun:1.3.6-alpine AS build
WORKDIR /app
COPY package.json ./
RUN bun install --production
COPY src ./src
RUN bun build src/index.ts --target=bun --minify --outfile=server.js

FROM oven/bun:1.3.6-alpine
WORKDIR /app
COPY --from=build /app/server.js ./server.js
EXPOSE 3006
USER bun
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
	CMD wget -qO- http://127.0.0.1:3006/healthz || exit 1
CMD ["bun", "run", "server.js"]
