ARG BUILD_FROM
FROM $BUILD_FROM

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --omit=dev && npm cache clean --force

COPY server.js ./
COPY run.sh /run.sh
RUN chmod +x /run.sh

ENV PORT=3000 \
    DATA_FILE=/data/data.json

EXPOSE 3000

CMD ["/run.sh"]
