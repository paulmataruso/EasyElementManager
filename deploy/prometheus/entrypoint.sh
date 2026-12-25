#!/bin/sh
# EasyElementManager wrapper around Prometheus (prom/prometheus image, busybox, runs as nobody).
#
#  1. Gives this TSDB a stable random id, kept inside the TSDB volume (wiped volume = new id,
#     so the app exports the full PM history again).
#  2. Writes the file_sd scrape targets: the app at $BBU_TARGET (scraped as /metrics?tsdb=<id>)
#     and Prometheus itself.
#  3. Runs a background importer for the PM history the app exports to
#     $BBU_SHARED/backfill/<id>/*.om.gz: promtool turns each file into TSDB blocks in a staging
#     dir, and a block is moved into the TSDB only once it ends before the head block starts
#     (Prometheus loads new blocks within a minute; a later WAL replay can then never drop
#     live samples). Imported/failed files are listed in <tsdb>/bbu/{imported,failed}.list.
#  4. Execs Prometheus with the arguments given (docker-compose.yml `command:`).
set -eu

TSDB=${BBU_TSDB_PATH:-/prometheus}
SHARED=${BBU_SHARED:-/bbu}
TARGET=${BBU_TARGET:-127.0.0.1:8090}
SELF=127.0.0.1:${PROMETHEUS_PORT:-9090}
INTERVAL=${BBU_IMPORT_INTERVAL:-30}
JOB=${BBU_JOB:-bbu-manager}            # must match the scrape job/instance labels of the app target,
INSTANCE=${BBU_INSTANCE:-bbu-manager}  # so backfilled and scraped samples are the same series
STATE=$TSDB/bbu

log() { echo "bbu-backfill: $*" >&2; }

mkdir -p "$STATE/targets" "$STATE/staging"
if [ ! -s "$STATE/tsdb-id" ]; then
  tr -d '-' < /proc/sys/kernel/random/uuid | cut -c1-20 > "$STATE/tsdb-id.tmp"
  mv "$STATE/tsdb-id.tmp" "$STATE/tsdb-id"
fi
ID=$(cat "$STATE/tsdb-id")
touch "$STATE/imported.list" "$STATE/failed.list"

put() { printf '%s\n' "$2" > "$1.tmp" && mv "$1.tmp" "$1"; }
put "$STATE/targets/bbu-manager.json" \
  "[{\"targets\": [\"$TARGET\"], \"labels\": {\"instance\": \"$INSTANCE\", \"__param_tsdb\": \"$ID\"}}]"
put "$STATE/targets/prometheus.json" \
  "[{\"targets\": [\"$SELF\"], \"labels\": {\"instance\": \"prometheus\"}}]"
log "tsdb id $ID; scraping $TARGET; importing backfills from $SHARED/backfill/$ID"

head_min() {
  wget -qO- "http://$SELF/api/v1/status/tsdb" 2>/dev/null \
    | sed -n 's/.*"headStats":{[^}]*"minTime":\(-\{0,1\}[0-9][0-9]*\).*/\1/p'
}

import_one() {
  f=$1
  name=$(basename "$f")
  stage=$STATE/staging/$name
  if [ ! -f "$stage/.blocks" ]; then
    rm -rf "$stage"
    mkdir -p "$stage/out"
    case "$f" in
      *.gz) gzip -dc "$f" > "$stage/in.om" ;;
      *) cp "$f" "$stage/in.om" ;;
    esac || { log "$name: cannot read"; rm -rf "$stage"; return 1; }
    if ! promtool tsdb create-blocks-from openmetrics --max-block-duration=24h \
        --label="job=$JOB" --label="instance=$INSTANCE" \
        "$stage/in.om" "$stage/out" > "$stage/promtool.log" 2>&1; then
      log "$name: promtool failed: $(tail -n 3 "$stage/promtool.log" | tr '\n' ' ')"
      echo "$name" >> "$STATE/failed.list"
      rm -rf "$stage"
      return 1
    fi
    rm -f "$stage/in.om"
    touch "$stage/.blocks"
    log "$name: created $(ls "$stage/out" | wc -l) block(s)"
  fi
  hm=$(head_min)
  [ -n "$hm" ] || return 0              # Prometheus not ready yet: next round
  for meta in "$stage"/out/*/meta.json; do
    [ -f "$meta" ] || continue
    b=$(dirname "$meta")
    maxt=$(sed -n 's/.*"maxTime": *\([0-9][0-9]*\).*/\1/p' "$meta" | head -n 1)
    if awk -v a="$maxt" -v h="$hm" 'BEGIN { exit !(a != "" && a + 0 <= h + 0) }'; then
      mv "$b" "$TSDB/" && log "$name: imported block $(basename "$b")"
    elif [ ! -f "$stage/.waiting" ]; then
      touch "$stage/.waiting"
      log "$name: block $(basename "$b") overlaps the head block; importing once the head moves on"
    fi
  done
  if [ -z "$(ls "$stage/out")" ]; then
    rm -rf "$stage"
    echo "$name" >> "$STATE/imported.list"
    log "$name: done"
  fi
}

importer() {
  set +e
  while :; do
    for f in "$SHARED/backfill/$ID"/*.om.gz "$SHARED/backfill/$ID"/*.om; do
      [ -f "$f" ] || continue
      n=$(basename "$f")
      grep -qxF "$n" "$STATE/imported.list" "$STATE/failed.list" && continue
      import_one "$f"
    done
    sleep "$INTERVAL"
  done
}

importer &
exec /bin/prometheus "$@"
