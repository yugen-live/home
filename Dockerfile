FROM node:20-alpine

WORKDIR /app

# The app has no npm dependencies; copying the source is the whole build.
COPY . .

RUN mkdir -p /data/offline /data/avatars

ENV NODE_ENV=production \
    YUGEN_HOST=0.0.0.0 \
    YUGEN_DATA_FILE=/data/data.json \
    YUGEN_OFFLINE_DIR=/data/offline \
    YUGEN_TRUST_PROXY=1

EXPOSE 8585
VOLUME ["/data"]

CMD ["node", "serve.js"]
