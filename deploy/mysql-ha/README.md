# MySQL 8.4 主从 + 手动故障切换模板

给平台提供一个固定的写入口：`proxy:13306`。平台只认这个地址，故障切换时改的是 proxy 指向的节点，不改平台配置。

这是**手动切换**模板，不做自动选主。判定、提升、切 proxy 由人执行；需要自动切换请用 InnoDB Cluster + MySQL Router、orchestrator 或云上托管 MySQL。

## 拓扑

```text
平台 --(AIOPS_DB_HOST/PORT)--> proxy:13306 (HAProxy, TCP)
                                  |
                                  +--> MYSQL_WRITER_HOST 指向的节点（默认 mysql-primary）
                                         |
                                         +--> mysql-replica（异步复制，GTID 自动定位）
```

- 不做读写分离：所有读写都走写节点，避免切换后平台读到旧副本。
- primary 和 replica 的 3306 只绑宿主机回环（13307/13308），方便排查；平台不要直连。
- replica 首次初始化后自动建立复制，随后打开 `read_only` / `super_read_only`，并用 `SET PERSIST` 保证重启后仍然只读。

## 前置条件

- 已安装 Docker Compose（`docker compose` 插件或独立 `docker-compose` 均可）。
- 两台节点或两个可用区最好，至少不要放在同一块盘上；本模板默认单机多容器，只用于功能验证。
- 端口 13306/13307/13308 未被占用。

## 初始化

```sh
cd deploy/mysql-ha
cp .env.example .env
chmod 600 .env
# 修改 .env 里的所有 change-me-*；模板要求密码只含字母、数字、下划线
set -a; . ./.env; set +a   # 让下面的命令直接使用 .env 里的变量
docker compose up -d
```

等待 `replica-init` 退出（`docker compose ps -a` 显示 `Exited (0)`）。它做三件事：清掉副本初始化产生的本地 GTID、建立复制、打开 `super_read_only`。失败时看：

```sh
docker compose logs replica-init
```

验证复制：

```sh
docker compose exec -T -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql-replica \
  mysql -uroot -e 'SHOW REPLICA STATUS\G' | grep -E 'Replica_(IO|SQL)_Running|Seconds_Behind_Source|Last_.*Error'
```

两个线程都应为 `Yes`，延迟为 `0`。再从 proxy 写一条、在副本读一条：

```sh
docker compose exec -T mysql-primary mysql -uroot -p"$MYSQL_ROOT_PASSWORD" \
  -e 'CREATE DATABASE IF NOT EXISTS drill; CREATE TABLE IF NOT EXISTS drill.t (id INT PRIMARY KEY); INSERT IGNORE INTO drill.t VALUES (1);'
docker compose exec -T mysql-replica mysql -uroot -p"$MYSQL_ROOT_PASSWORD" -e 'SELECT * FROM drill.t'
```

## 平台接入

平台配置里只写 proxy：

```env
AIOPS_DB_HOST=<proxy 所在地址>
AIOPS_DB_PORT=13306
AIOPS_DB_USER=aiops
AIOPS_DB_PASSWORD=<MYSQL_PASSWORD>
AIOPS_DB_NAME=aiops
```

proxy 默认只绑 `127.0.0.1:13306`。平台在另一台机器时，把 compose 里的 proxy 端口改成 `0.0.0.0:13306:3306` 或用防火墙/安全组限制来源，模板不负责 TLS。

切换期间平台会出现短暂 503 `database_unavailable`（`Retry-After: 3`），连接池会重建连接，不需要重启平台。

## 故障切换

### 判定

- `mysql-primary` 容器/主机不可用，或 MySQL 进程持续不可连接。
- 确认副本复制状态正常、`Seconds_Behind_Source` 已归零。

### 执行

```sh
cd deploy/mysql-ha

# 1. 确认旧主已经停止（没停就再确认一次，或者接受 --force 的风险）
docker compose stop mysql-primary

# 2. 提升副本并切换 proxy
./failover.sh
```

脚本会做这些检查，任何一项不满足都会退出、不切 proxy：

1. `mysql-replica` 在运行且仍处于只读状态（防止重复提升）。
2. 副本确实配置了从 `mysql-primary` 复制，且 SQL 线程在运行。
3. `RECEIVED_TRANSACTION_SET` 与 `@@GLOBAL.gtid_executed` 完全一致（防止丢最后几条事务）。
4. 旧 primary 不可连接；仍可连接时必须显式 `--force`（防脑裂，计划内切换用）。

通过后执行 `STOP REPLICA; RESET REPLICA ALL;`，持久化关闭只读，把 `.env` 的 `MYSQL_WRITER_HOST` 改成 `mysql-replica`，重建 proxy。

### 切换后

- 写节点现在是 `mysql-replica`，平台继续连 `proxy:13306`，不需要改配置。
- 旧 primary 保持停止，不要重启后让人直连写入。它的数据已经落后，重启只会造成两套可写数据。
- 冗余恢复见下一节；在恢复之前，这套环境只有单节点。

### 计划内切换（演练或维护）

先停平台写流量，等副本延迟归零，再停旧主并执行 `./failover.sh`。如果坚持不停旧主，只能用 `--force`，并且要自己保证没有写入。

## 旧主恢复（重建冗余）

模板不会自动把旧主变成副本。推荐做法：

1. 把当前写节点（`mysql-replica`）当作新的 primary，保持 `.env` 的 `MYSQL_WRITER_HOST=mysql-replica`。
2. 找一台干净机器或清空旧主的数据目录，用和 `mysql-replica` 服务相同的初始化方式起一个**空实例**：只设 `MYSQL_ROOT_PASSWORD`，不要设 `MYSQL_DATABASE` / `MYSQL_USER`。
   - 原因：业务库和账号会从主库通过复制带过来；本地再建一遍会让 `CREATE USER` 复制冲突。
   - 实例需要唯一的 `server-id`（例如 3）和同样的 GTID/binlog 参数。
3. 在这个空实例上执行（把密码和地址换成实际值）：

```sql
RESET BINARY LOGS AND GTIDS;
SET PERSIST read_only=ON;
CHANGE REPLICATION SOURCE TO
  SOURCE_HOST='mysql-replica',
  SOURCE_PORT=3306,
  SOURCE_USER='repl',
  SOURCE_PASSWORD='<MYSQL_REPL_PASSWORD>',
  SOURCE_AUTO_POSITION=1,
  GET_SOURCE_PUBLIC_KEY=1;
START REPLICA;
```

4. 确认 `Replica_IO_Running` / `Replica_SQL_Running` 都是 `Yes` 后，再打开 `SET PERSIST super_read_only=ON`。

只有确认新副本追平、应用验证通过后，才考虑把写入口切回去。回切同样走一次 `failover.sh` 流程，不要直接改 `MYSQL_WRITER_HOST` 了事。

## 回滚

- **平台回滚**：平台不存状态，把 `AIOPS_DB_*` 指回原来的数据库即可；没有 schema 变更时不需要动数据。
- **切换回旧主**：只有在旧主数据没有落后、或已用备份重建并追平的情况下才允许。否则以当前写节点为准，把旧主当副本重建。
- **整套环境回滚**：`docker compose down`（不要加 `-v`）保留数据卷；只有确认数据可丢弃时才用 `down -v`。

## 备份

`deploy/backup.sh` 默认找根 compose 里的 `mysql` 服务，不适用于本模板。二选一：

- 在宿主机上用 `BACKUP_MYSQL_MODE=host`，把 `AIOPS_DB_HOST/PORT` 指向 proxy；
- 或直接对当前写节点做逻辑备份：

```sh
docker compose exec -T -e MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysql-replica \
  sh -c 'exec mysqldump -uroot --single-transaction --routines --triggers --events --no-tablespaces --set-gtid-purged=OFF aiops'
```

备份必须包含当前写节点的数据；不要备份落后副本。

## 局限

- **手动切换**：没有自动检测和自动提升；proxy 本身也是单点。
- **异步复制**：主库崩溃时可能丢掉最后若干事务。模板已开 `sync_binlog=1` 和 `innodb_flush_log_at_trx_commit=1`，只能降低概率，不能消除。
- **不处理网络分区**：脑裂防护只靠“旧主不可连接才允许切换”和人的判断。
- **没有 TLS**：模板假设内网或本机；跨网络部署请加 stunnel/ProxySQL TLS 或改用托管服务。
- **单机 compose 仅用于验证**：生产请把 primary/replica 放到不同宿主机，并给数据卷做快照。

## 本模板的验证记录

2026-12-04 在 macOS + OrbStack（Docker Compose v5.1.2）上实际跑过：

- 从空卷启动：`replica-init` 退出码 0，复制两个线程 `Yes`，延迟 0。
- 经 `proxy:13306` 建表写入，副本能读到。
- `docker compose stop mysql-primary` 后执行 `failover.sh`：副本提升成功，`read_only/super_read_only=0/0`，`.env` 切到 `mysql-replica`，proxy 重建后经 13306 继续写入成功。
- 平台以 `AIOPS_DB_HOST=127.0.0.1`、`AIOPS_DB_PORT=13306` 启动，`/ready` 返回 `database: ok`，自动建表 16 张。
- 对已提升的节点再次执行 `failover.sh`，脚本拒绝重复提升。