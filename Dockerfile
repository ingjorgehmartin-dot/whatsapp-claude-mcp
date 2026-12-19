FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npm prune --omit=dev
ENV NODE_ENV=production \
    WA_DATA_DIR=/data \
    PORT=3000
VOLUME ["/data"]
EXPOSE 3000
CMD ["node", "dist/http.js"]
