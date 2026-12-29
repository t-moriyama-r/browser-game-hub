# 本番用。画面と API の web、裏の仕事の worker は同じイメージで、渡す言葉だけを変える。
# 品を確かめるブラウザは、鍵を渡さない別のイメージにする。
#   docker build --target service -t game-hub .
#   docker build --target browser -t game-hub-browser .
# 設定は環境変数で渡し、イメージには入れない。
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS base
ENV NODE_ENV=production
WORKDIR /app
RUN corepack enable

FROM base AS files
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages packages
COPY apps apps
# 動かすのに要る部品だけを、版を固定したまま入れる。
RUN pnpm install --prod --frozen-lockfile --filter "@game-api/server..."

# 画面の部品と SDK は、ここで組み立てておく。起動のときには組み立てない。
FROM files AS built
RUN node apps/server/src/main.ts build /app/built

FROM base AS service
COPY --from=files /app /app
COPY --from=built /app/built /app/built
ENV BUILT_DIR=/app/built
USER node
EXPOSE 8787
ENTRYPOINT ["node", "apps/server/src/main.ts"]
CMD ["web"]

FROM base AS browser
# 他人のゲームを開く。守りは閉じ込めに頼るので、作り直すたびに新しい版にする。
RUN apt-get update \
  && apt-get install -y --no-install-recommends chromium fonts-noto-cjk tini \
  && rm -rf /var/lib/apt/lists/*
COPY --from=files /app /app
USER node
EXPOSE 8787
# 終わったブラウザの子を片付ける。node を1番にすると残り続け、いずれ新しいブラウザを作れなくなる。
ENTRYPOINT ["tini", "--", "node", "apps/server/src/main.ts"]
CMD ["browser"]
