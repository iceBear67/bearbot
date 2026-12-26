# 挂载目录迁移 (/bearbot/docs/operations/migrate-volumes)

把三个挂载目录迁移到另一台机器后，容器启动了却没有任何反应，通常是因为挂载目录中文件的属主不正确。

## 现象 [#现象]

```sh
docker exec bearbot bearbotd logs gateway -n 50
docker exec bearbot bearbotd logs daemon -n 100
```

- gateway 日志出现 `SQLITE_READONLY`、`EACCES` 等错误；
- daemon 日志反复出现 `gateway exited unexpectedly`；
- `docker compose logs` 中看不到 daemon 的输出，因为 daemon 只写 `profile/bearbot/logs/daemon.log`。

原因是挂载目录中文件的数字属主与容器内的 `bearbot`（UID 1000）、`bearbot-gw`（UID 1001）不一致。常见来源：

- 用普通用户解压；
- 用 root 解压但没有加 `--numeric-owner`；
- 宿主机的 Docker 使用 rootless 模式或 userns-remap。

daemon 启动时只修正各个目录本身的属主与权限，目录中的文件保持原样。gateway 无法写入 `gateway.db` 而不断退出，daemon 一直等待 gateway 连接，不会启动 agent。

## 修复 [#修复]

容器运行时，在仓库根目录执行 `CLEAN.sh`：

```sh
./CLEAN.sh
```

它进入名为 `bearbot` 的容器，对三个挂载点中的全部文件恢复属主（不跟随符号链接），为工作区恢复 `bearbot` 组的读写权限与目录的 setgid 位，然后重启容器：

- `profile/` 中文件的权限保持不变，`auth.json` 等凭据文件仍然只有 `bearbot` 可以读取；
- 启用凭据库时 `/bearbot/config/vault.db` 与 `/bearbot/config/vault-audit.db` 的属主保持 root（0600），`CLEAN.sh` 不会把它们交给其他用户。

重启后 `bearbotd logs daemon` 中出现 `gateway ready` 与 `agent ready` 即恢复正常。

## 复制挂载目录时的建议 [#复制挂载目录时的建议]

- 使用 `tar` 并带 `--numeric-owner` 保留数字属主；
- 在目标机器上检查 `/srv/bearbot/profile/agent/auth.json`、`/srv/bearbot/profile/bearbot/` 与 `/srv/bearbot/config/` 的属主；
- 不需要复制 `/run/bearbot`，它由容器启动时以 tmpfs 挂载并自动初始化。