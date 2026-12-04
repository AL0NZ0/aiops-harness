#!/usr/bin/env bash
# 手动故障切换：把 mysql-replica 提升为写节点，并把 proxy 切到它。
# 默认只在 primary 已经不可连接时执行；计划内切换请先停掉 primary 或显式加 --force。
# 不做自动选主，也不会自动重建旧主；旧主恢复步骤见 README.md。
set -euo pipefail

cd "$(dirname "$0")"
[ -f .env ] || { echo "缺少 .env：先 cp .env.example .env 并修改" >&2; exit 1; }

FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    -h|--help)
      echo "用法: $0 [--force]"
      echo "  默认: primary 仍可连接时拒绝切换（防脑裂）"
      echo "  --force: 计划内切换，已知 primary 仍在线也继续"
      exit 0 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

compose() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    docker compose "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
  else
    echo "找不到 docker compose 或 docker-compose" >&2
    exit 1
  fi
}

env_get() { sed -n "s/^$1=//p" .env | tail -n 1; }

set_env() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  awk -v k="$key" -v v="$value" '
    BEGIN { done = 0 }
    $0 ~ "^" k "=" { print k "=" v; done = 1; next }
    { print }
    END { if (!done) print k "=" v }
  ' .env > "$tmp"
  mv "$tmp" .env
}

ROOT_PW="$(env_get MYSQL_ROOT_PASSWORD)"
[ -n "$ROOT_PW" ] || { echo ".env 缺少 MYSQL_ROOT_PASSWORD" >&2; exit 1; }

running="$(compose ps --status running --services 2>/dev/null || true)"
if ! printf '%s\n' "$running" | grep -qx mysql-replica; then
  echo "mysql-replica 没有运行，不能切换" >&2
  exit 1
fi

sql_replica() {
  compose exec -T -e MYSQL_PWD="$ROOT_PW" mysql-replica mysql -uroot -N -e "$1"
}

# -N 会去掉竖排输出的字段名，SHOW REPLICA STATUS 必须用带列名的格式。
status_replica() {
  compose exec -T -e MYSQL_PWD="$ROOT_PW" mysql-replica mysql -uroot -e 'SHOW REPLICA STATUS\G'
}

read_only="$(sql_replica 'SELECT @@GLOBAL.read_only')"
if [ "$read_only" != "1" ]; then
  echo "mysql-replica 当前可写（read_only=${read_only}），可能已经切换过，不再重复提升" >&2
  exit 1
fi

status="$(status_replica || true)"
if ! printf '%s\n' "$status" | grep -q 'Source_Host: mysql-primary'; then
  echo "mysql-replica 没有配置从 mysql-primary 复制，拒绝提升" >&2
  exit 1
fi
sql_running="$(printf '%s\n' "$status" | sed -n 's/^ *Replica_SQL_Running: //p' | head -1)"
if [ "$sql_running" != "Yes" ]; then
  echo "副本 SQL 线程没有运行（${sql_running}），拒绝提升；先确认副本状态" >&2
  exit 1
fi

# 已接收的事务必须全部回放，否则提升会丢最后几条事务。
synced="$(sql_replica 'SELECT IF(RECEIVED_TRANSACTION_SET = @@GLOBAL.gtid_executed, 1, 0) FROM performance_schema.replication_connection_status' || true)"
if [ "$synced" != "1" ]; then
  echo "副本还有未回放事务，拒绝提升。先在原 primary 上确认复制追平，或接受数据丢失后手工处理" >&2
  exit 1
fi

if compose exec -T -e MYSQL_PWD="$ROOT_PW" mysql-primary mysql -uroot -e 'SELECT 1' >/dev/null 2>&1; then
  if [ "$FORCE" -ne 1 ]; then
    echo "mysql-primary 仍然可连接：直接提升可能脑裂。" >&2
    echo "计划内切换请先 docker compose stop mysql-primary，或确认无写入后加 --force。"
    exit 1
  fi
  echo "警告：primary 仍可连接，按 --force 继续"
fi

echo "提升 mysql-replica 为写节点"
compose exec -T -e MYSQL_PWD="$ROOT_PW" mysql-replica mysql -uroot <<'SQL'
STOP REPLICA;
RESET REPLICA ALL;
SET PERSIST super_read_only=OFF;
SET PERSIST read_only=OFF;
SQL

flags="$(sql_replica 'SELECT CONCAT(@@GLOBAL.read_only, "/", @@GLOBAL.super_read_only)')"
if [ "$flags" != "0/0" ]; then
  echo "提升后 read_only/super_read_only 仍为 ${flags}，检查失败，proxy 未切换" >&2
  exit 1
fi

echo "把 proxy 的写节点切到 mysql-replica"
set_env MYSQL_WRITER_HOST mysql-replica
compose up -d --no-deps --force-recreate proxy

echo
echo "切换完成："
echo "  写节点: mysql-replica（端口 13306 经 proxy）"
echo "  原 primary 如果还在运行，立即停止并保持停止，避免有人直连写入："
echo "    docker compose stop mysql-primary"
echo "  重建旧主为副本的步骤见 README.md「旧主恢复」。"