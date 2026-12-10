#!/bin/sh
# 把 MySQL documents 表里的运行配置导出成旧的 data/*.json。
# 仅在回滚到 0.4.4 及更早版本前使用；0.4.5 运行时以 documents 表为准。
# 用法（在仓库根目录）：./deploy/export-documents.sh [输出目录，默认 data]
set -eu

DATA_DIR=${1:-data}
COMPOSE=${COMPOSE:-docker compose}
if ! $COMPOSE version >/dev/null 2>&1; then
  COMPOSE=docker-compose
fi

if ! $COMPOSE ps mysql >/dev/null 2>&1; then
  echo "找不到 compose 里的 mysql 服务；请在部署目录执行，或用 COMPOSE='docker compose -f ...' 指定" >&2
  exit 1
fi

mkdir -p "$DATA_DIR"
chmod 700 "$DATA_DIR"

for name in assets credentials mcp-servers model-providers notifications alert-sources tool-policies dingtalk-bot; do
  body=$(
    $COMPOSE exec -T mysql sh -c \
      'MYSQL_PWD="$MYSQL_PASSWORD" mysql -u"$MYSQL_USER" "$MYSQL_DATABASE" -N -r -e "SELECT body FROM documents WHERE name = '\''$1'\''"' \
      sh "$name"
  )
  if [ -z "$body" ]; then
    echo "跳过 ${name}：documents 表里没有记录"
    continue
  fi
  tmp="$DATA_DIR/.$name.json.tmp.$$"
  printf '%s\n' "$body" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$DATA_DIR/$name.json"
  echo "已导出 $DATA_DIR/$name.json"
done