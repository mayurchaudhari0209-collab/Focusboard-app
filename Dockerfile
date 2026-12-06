# ---------- Stage 1: test ----------
# The image build fails if the tests fail, so a broken app never reaches ECR.
FROM node:22-alpine AS test
WORKDIR /app
COPY package.json ./
COPY app.js ./
COPY src ./src
COPY public ./public
COPY test ./test
RUN npm test

# ---------- Stage 2: runtime ----------
FROM node:22-alpine
ENV NODE_ENV=production \
    PORT=8000
WORKDIR /app

# Copy only what the app needs at runtime, from the tested stage.
COPY --from=test /app/package.json ./
COPY --from=test /app/app.js ./
COPY --from=test /app/src ./src
COPY --from=test /app/public ./public

# Run as the unprivileged "node" user (built into the base image).
USER node
EXPOSE 8000

# Used by Docker locally; ECS uses the health check in the task definition.
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8000/health || exit 1

CMD ["node", "app.js"]
