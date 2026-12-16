#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Validate with synthetic settings and no developer dotenv files.
monitoring_token=validation-only-monitoring-token
export METRICS_TOKEN="$monitoring_token"

docker compose --env-file /dev/null -f docker-compose.monitoring.yml config --quiet
env APP_ENV=production APP_URL=https://validation.example.test MAIL_DRIVER=smtp \
  POSTGRES_USER= POSTGRES_PASSWORD=validation-only STRATA_APP_PASSWORD=validation-only \
  REDIS_PASSWORD=validation-only SESSION_SECRET=validation-only \
  TOKEN_HASH_PEPPER=validation-only JWT_SECRET=validation-only \
  SHUTDOWN_TIMEOUT_MS= STOP_GRACE_PERIOD= \
  docker compose --env-file /dev/null -f docker-compose.prod.yml -f docker-compose.monitoring.yml \
  --profile administration config --quiet

compose_json=$(docker compose --env-file /dev/null -f docker-compose.monitoring.yml config --format json)
collector_image=$(bun -e 'console.log(JSON.parse(await Bun.stdin.text()).services["otel-collector"].image)' <<<"$compose_json")
prometheus_image=$(bun -e 'console.log(JSON.parse(await Bun.stdin.text()).services.prometheus.image)' <<<"$compose_json")

monitoring_tmp=$(mktemp -d)
trap 'rm -rf -- "$monitoring_tmp"' EXIT
cp infra/otel/collector.yaml infra/prometheus/prometheus.yml infra/prometheus/alerts.yml "$monitoring_tmp/"
printf '%s\n' "$monitoring_token" > "$monitoring_tmp/metrics_token"
chmod 0444 "$monitoring_tmp/"*

docker run --rm -v "$monitoring_tmp/collector.yaml:/etc/otelcol/config.yaml:ro" \
  "$collector_image" validate --config=/etc/otelcol/config.yaml

docker run --rm --entrypoint /bin/promtool \
  -v "$monitoring_tmp/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "$monitoring_tmp/alerts.yml:/etc/prometheus/alerts.yml:ro" \
  -v "$monitoring_tmp/metrics_token:/run/secrets/metrics_token:ro" \
  "$prometheus_image" check config /etc/prometheus/prometheus.yml
