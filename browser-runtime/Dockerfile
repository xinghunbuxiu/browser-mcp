FROM mcr.microsoft.com/playwright:v1.57.0-noble AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM mcr.microsoft.com/playwright:v1.57.0-noble AS runtime
ENV NODE_ENV=production \
    PORT=4318 \
    LIXH_BROWSER_WORKER_HOST=0.0.0.0 \
    LIXH_BROWSER_ARTIFACT_DIR=/var/lib/lixh-browser/artifacts
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && mkdir -p /var/lib/lixh-browser/artifacts \
    && chown -R pwuser:pwuser /app /var/lib/lixh-browser
COPY --from=build --chown=pwuser:pwuser /app/dist ./dist
USER pwuser
EXPOSE 4318
CMD ["node", "dist/index.js"]
