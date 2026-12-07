#!/usr/bin/env bash
# Start (or replace) the self-hosted LibreTranslate used by core/translate. Idempotent: it only ever
# removes the container named exactly "libretranslate". Bound to loopback. First start fetches the
# missing models (--update-models) into the libretranslate_models volume: about 10 GB for all 50
# languages, a few minutes. Restarts reuse the volume and are ready in seconds.
#
# --update-models is opt-in: run with UPDATE_MODELS=1 on the first install or after adding languages to
# LOAD_ONLY. Without it the container loads only what the volume already holds, so a restart never
# starts a download.
set -euo pipefail

NAME=libretranslate
# Pinned to the image currently running (LibreTranslate 1.10.0, image built 2026-12-01, tagged :latest). Bump on purpose.
IMAGE="libretranslate/libretranslate@sha256:ebb53bc483dba812ada3544e64ed47a3ead042cd48bd50f00c10dd079a7e0401"
PORT="${LIBRETRANSLATE_PORT:-5005}"
# Mirrors LANGS in core/translate/langs.js (the 50 Argos codes, same order). Keep the two in step.
LOAD_ONLY="en,ar,az,bg,bn,ca,cs,da,de,el,eo,es,et,eu,fa,fi,fr,ga,gl,he,hi,hu,id,it,ja,ko,ky,lt,lv,ms,nb,nl,pb,pl,pt,ro,ru,sk,sl,sq,sv,sw,th,tl,tr,uk,ur,vi,zh,zt"

# LibreTranslate's --threads sets gunicorn workers; each worker loads every model, so 1 keeps one copy (R24).
UPDATE_ARGS=()
[ "${UPDATE_MODELS:-0}" = "1" ] && UPDATE_ARGS+=(--update-models)

docker rm -f "$NAME" >/dev/null 2>&1 || true

docker run -d --name "$NAME" --restart unless-stopped -p "127.0.0.1:${PORT}:5000" \
  -v libretranslate_models:/home/libretranslate/.local "$IMAGE" \
  --load-only "$LOAD_ONLY" ${UPDATE_ARGS[@]+"${UPDATE_ARGS[@]}"} --disable-web-ui --threads 1

echo "started $NAME on 127.0.0.1:${PORT}; wait for: curl -s 127.0.0.1:${PORT}/languages"
