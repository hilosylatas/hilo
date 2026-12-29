# The relay only. The front end runs on the Mac.
FROM node:26-slim AS install
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:26-slim
WORKDIR /app
COPY package.json ./
# All that the relay uses. The rest is for the Mac.
COPY --from=install /app/node_modules/zod node_modules/zod
COPY src/relay src/relay
COPY src/wire src/wire
USER node
CMD ["node", "src/relay/main.ts"]
