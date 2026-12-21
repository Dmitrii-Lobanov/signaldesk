#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "$0")/.."

environment="${1:-}"
capacity="${2:-10000}"

if ! [[ "$capacity" =~ ^[1-9][0-9]*$ ]]; then
  echo "Capacity must be a positive integer."
  exit 1
fi

case "$environment" in
  test)
    compose=(
      docker compose
      -p signaldesk-processing-test
      -f compose.processing-test.yaml
    )
    ;;

  development)
    compose=(
      docker compose
      --profile processing
    )
    ;;

  *)
    echo "Usage: bash scripts/configure-processing-queue-capacity.sh test|development [capacity]"
    exit 1
    ;;
esac

definition=$(printf \
  '{"max-length":%s,"overflow":"reject-publish"}' \
  "$capacity")

"${compose[@]}" exec -T rabbitmq \
  rabbitmqctl set_policy \
  --apply-to queues \
  --priority 20 \
  signaldesk-processing-capacity \
  '^signaldesk\.feedback\.processing(\.dlq)?\.v1$' \
  "$definition"

"${compose[@]}" exec -T rabbitmq \
  rabbitmqctl list_policies