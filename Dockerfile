FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    LIXH_BROWSER_MCP_HOST=0.0.0.0 \
    LIXH_BROWSER_MCP_PORT=4320
WORKDIR /app
COPY --chown=node:node package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund
COPY --chown=node:node src ./src
USER node
EXPOSE 4320
CMD ["node", "src/index.mjs"]
