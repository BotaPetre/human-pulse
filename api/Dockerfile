FROM node:26-alpine

WORKDIR /app
ENV HP_PORT=8787

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY src ./src
COPY config ./config

USER node
EXPOSE ${HP_PORT}
HEALTHCHECK --interval=30s --timeout=3s CMD wget -Y off -qO- "http://127.0.0.1:${HP_PORT}/ping" || exit 1

CMD ["node", "src/main.ts"]
