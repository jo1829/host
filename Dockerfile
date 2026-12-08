FROM node:22-alpine
WORKDIR /app
COPY server.js modes.json ./
COPY public ./public
USER node
EXPOSE 8080
CMD ["node", "server.js"]
