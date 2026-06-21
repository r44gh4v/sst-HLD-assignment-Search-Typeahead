# Build context is the REPO ROOT (see docker-compose.yml) so we can copy the
# frontend, the data loader, and the dataset into the image alongside the app.
FROM node:20-alpine

WORKDIR /app/backend

# Install dependencies first for better layer caching. Copy the lockfile too
# and use `npm ci` so the image gets the exact, tested dependency tree.
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev

# Copy the project. The app lives in /app/backend; siblings are referenced by
# the loader (../../data) and static serving (../../frontend).
COPY backend ./
COPY frontend /app/frontend
COPY data /app/data

# Give the in-memory Trie plenty of heap headroom.
ENV NODE_OPTIONS=--max-old-space-size=2048

EXPOSE 3000
CMD ["node", "src/main.js"]
