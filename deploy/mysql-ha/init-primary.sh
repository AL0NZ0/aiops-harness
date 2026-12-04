#!/usr/bin/env bash
# 只在 primary 首次初始化数据目录时执行：创建复制账号。
# 应用库和账号由镜像的 MYSQL_DATABASE / MYSQL_USER 负责。
set -eu

: "${MYSQL_ROOT_PASSWORD:?缺少 MYSQL_ROOT_PASSWORD}"
: "${MYSQL_REPL_PASSWORD:?缺少 MYSQL_REPL_PASSWORD}"

MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql --protocol=socket -uroot <<SQL
CREATE USER IF NOT EXISTS 'repl'@'%' IDENTIFIED BY '${MYSQL_REPL_PASSWORD}';
GRANT REPLICATION SLAVE ON *.* TO 'repl'@'%';
SQL

echo "[init-primary] 复制账号 repl@% 已创建"