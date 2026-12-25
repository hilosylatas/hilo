# The relay only. The front end runs on the Mac.
FROM node:26-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY src/relay src/relay
COPY src/wire src/wire
USER node
CMD ["node", "src/relay/main.ts"]
