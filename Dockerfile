FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json drizzle.config.ts ./
COPY src ./src
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY --from=build /app/src/db/schema.ts ./src/db/schema.ts
COPY drizzle.config.ts ./
COPY drizzle ./drizzle
USER node
EXPOSE 3000
CMD ["npm", "run", "start:api"]
