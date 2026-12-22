# API and worker share this image. The worker overrides the command.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
# Prisma client generation needs a URL only to load the config; no connection is made.
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build npx prisma generate && npm run build

FROM node:22-alpine
# Links the ghcr.io package to this repo so GITHUB_TOKEN can push to it.
LABEL org.opencontainers.image.source="https://github.com/opuopu/v2_backend"
WORKDIR /app
ENV NODE_ENV=production \
    PORT=5000
# The whole build folder is kept: the prisma CLI (migrations) and tsx (db:seed) are dev dependencies.
COPY --from=build --chown=node:node /app /app
RUN chmod +x docker-entrypoint.sh
USER node
EXPOSE 5000
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "dist/src/server.js"]
