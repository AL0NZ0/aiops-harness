#!/bin/sh
# 一次性任务：让空副本从 primary 建立 GTID 自动定位的复制。
# 幂等：已配置复制或副本已经被提升为写节点时直接退出，不覆盖现有角色。
set -eu

: "${MYSQL_ROOT_PASSWORD:?缺少 MYSQL_ROOT_PASSWORD}"
: "${MYSQL_REPL_PASSWORD:?缺少 MYSQL_REPL_PASSWORD}"

REPLICA=mysql-replica
PRIMARY=mysql-primary

replica_sql() {
  MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h "$REPLICA" -uroot -N "$@"
}

# -N 会去掉竖排输出的字段名，SHOW REPLICA STATUS 必须用带列名的格式。
replica_status() {
  MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h "$REPLICA" -uroot -e 'SHOW REPLICA STATUS\G'
}

primary_sql() {
  MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h "$PRIMARY" -uroot -N "$@"
}

wait_for() {
  host="$1"
  i=0
  until MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h "$host" -uroot -e 'SELECT 1' >/dev/null 2>&1; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "[replica-init] $host 60 秒内不可达" >&2
      exit 1
    fi
    sleep 2
  done
}

echo "[replica-init] 等待 $REPLICA"
wait_for "$REPLICA"

read_only="$(replica_sql -e 'SELECT @@GLOBAL.read_only')"
if [ "$read_only" != "1" ]; then
  echo "[replica-init] $REPLICA 当前可写（read_only=${read_only}），可能已被提升为主库，拒绝自动配置" >&2
  exit 1
fi

if replica_status | grep -q "Source_Host: $PRIMARY"; then
  echo "[replica-init] 复制已配置，跳过"
  exit 0
fi

gtid="$(replica_sql -e 'SELECT @@GLOBAL.gtid_executed' | tr -d '\n')"
if [ -n "$gtid" ]; then
  # 首次初始化时 entrypoint 改 root 账号也会产生本地 GTID；只有确认没有业务库时才清掉。
  user_schemas="$(replica_sql -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name NOT IN ('mysql','information_schema','performance_schema','sys')")"
  if [ "$user_schemas" != "0" ]; then
    echo "[replica-init] $REPLICA 存在本地 GTID（${gtid}）且已有业务库，拒绝自动配置；请确认这不是一个有数据的旧主库" >&2
    exit 1
  fi
  echo "[replica-init] 清除初始化产生的本地 GTID（无业务库）"
  replica_sql -e 'RESET BINARY LOGS AND GTIDS'
fi

echo "[replica-init] 等待 $PRIMARY"
wait_for "$PRIMARY"

MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=tcp -h "$REPLICA" -uroot <<SQL
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='${PRIMARY}',
  SOURCE_PORT=3306,
  SOURCE_USER='repl',
  SOURCE_PASSWORD='${MYSQL_REPL_PASSWORD}',
  SOURCE_AUTO_POSITION=1,
  GET_SOURCE_PUBLIC_KEY=1;
START REPLICA;
SQL

i=0
while :; do
  status="$(replica_status || true)"
  io="$(printf '%s\n' "$status" | sed -n 's/^ *Replica_IO_Running: //p' | head -1)"
  sql="$(printf '%s\n' "$status" | sed -n 's/^ *Replica_SQL_Running: //p' | head -1)"
  if [ "$io" = "Yes" ] && [ "$sql" = "Yes" ]; then
    break
  fi
  i=$((i + 1))
  if [ "$i" -gt 30 ]; then
    echo "[replica-init] 复制线程未就绪：IO=$io SQL=$sql" >&2
    exit 1
  fi
  sleep 2
done

# 复制已经跑起来，再打开 super_read_only；PERSIST 保证容器重启后仍然只读。
replica_sql -e 'SET PERSIST super_read_only=ON; SET GLOBAL super_read_only=ON'
echo "[replica-init] 复制已建立，副本已设为 super_read_only"