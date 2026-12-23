FROM node:24.24.0-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run check && npm run build && npm test
FROM node:24.24.0-bookworm-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY --from=build /app/public public
COPY --from=build /app/src src
COPY package.json .
ENV BIND=0.0.0.0 PORT=4607 DB_PATH=/data/tablepilot.sqlite
USER node
EXPOSE 4607
CMD ["node","src/server.ts"]
