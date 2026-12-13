#!/usr/bin/env bash
# Run the stack without Docker (MySQL already running and db/init/01-init.sql applied).
#   tools/native.sh start-all | stop-all | start <svc> | stop <svc> | logs <svc>
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="${RUN_DIR:-/tmp/mslab}"; mkdir -p "$RUN"
start() { # name dir [env...]
  local name=$1 dir=$2; shift 2
  (cd "$ROOT/$dir" || exit 1; env "$@" nohup node src/index.js >> "$RUN/$name.log" 2>&1 & echo $! > "$RUN/$name.pid")
  sleep 1
}
stop() {
  if [ "$1" = mysql ]; then mysqladmin -uroot ${MYSQL_SOCK:+-S "$MYSQL_SOCK"} shutdown; return; fi
  local pid; pid="$(cat "$RUN/$1.pid" 2>/dev/null)"
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null; : > "$RUN/$1.pid"; fi
  sleep 1
}
start_mysql() { mysqld --user=root --daemonize --socket="${MYSQL_SOCK:-/var/run/mysqld/mysqld.sock}" --log-error="${MYSQL_LOG:-/tmp/mslab-mysqld.log}"; sleep 3; }
case "$1" in
  start-all) for s in product-service cart-service order-service gateway; do start "$s" "$s"; done; sleep 2 ;;
  stop-all) for s in gateway order-service cart-service product-service; do stop "$s"; done ;;
  start) if [ "$2" = mysql ]; then start_mysql; else start "$2" "$2"; fi ;;
  stop) stop "$2" ;;
  start-expiry-gateway) start gateway-expiry gateway PORT=8081 JWT_EXPIRES_IN=10s ;;
  logs) cat "$RUN/$2.log" ;;
esac
