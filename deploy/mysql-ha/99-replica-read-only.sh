#!/usr/bin/env bash
# 只在 replica 首次初始化数据目录时执行：初始化完成后立即只读。
# 用 PERSIST 让容器重启后仍然生效；super_read_only 由 replica-init 在复制就绪后再打开，
# 避免阻塞首次初始化里的账号创建。
set -eu

: "${MYSQL_ROOT_PASSWORD:?缺少 MYSQL_ROOT_PASSWORD}"

MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=socket -uroot -e \
  "SET PERSIST read_only=ON; SET GLOBAL read_only=ON;"

echo "[replica-init] read_only 已持久化"