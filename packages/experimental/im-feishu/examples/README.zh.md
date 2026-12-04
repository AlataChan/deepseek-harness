# Linux IM 部署示例

[English](README.md) | 中文

入口以 `dsh-im-ingress` 身份运行，并连接 root 所有的 Unix socket。systemd 以各自独立的非特权 UID 启动租户。需显式安装并配置这些示例；真实平台验收和生产主机资格验证单独完成。

## 账户与目录

为 `dsh-im-ingress` 配置组和 UID 22001，为 `dsh-im-a` 配置 UID 22002，为 `dsh-im-b` 配置 UID 22003。入口组不能包含租户用户。示例 `trustedGid` 假定 GID 为 22001；选择其他 GID 时应同步修改账户预配置和 profile 配置。

将 [dsh-im.conf](tmpfiles.d/dsh-im.conf) 安装为 tmpfiles 配置。每次启动均重建 root:入口组所有、权限为 0750 的 socket 父目录。持久状态父目录为 root:root 0711，允许租户遍历到各自的 0700 目录，同时禁止列出目录内容。租户的 home、状态、工作区、源目录、发布目录及可执行临时目录均保持私有。入口的 home 和临时目录只属于入口用户。

## Profile 与单元

将构建好的包安装到选定的运行时环境。将[租户 A](profiles/tenant-a/) 复制到其私有 `DSH_HOME/profiles/tenant-a` 目录，将[租户 B](profiles/tenant-b/) 复制到对应目录。清单为本地构建闭包声明精确的源包版本；分发打包需使名称和版本与已发布包一致。准入真实任务前应在各租户身份下配置模型凭据。

socket 使用具体租户名称；service 模板实例标识连接，而非租户。安装以下配对：

| 租户 | Socket | 连接 service |
| --- | --- | --- |
| A | [dsh-im-a.socket](systemd/system/dsh-im-a.socket) | [dsh-im-a@.service](systemd/system/dsh-im-a@.service) |
| B | [dsh-im-b.socket](systemd/system/dsh-im-b.socket) | [dsh-im-b@.service](systemd/system/dsh-im-b@.service) |

完成 profile 和目录预配置后启用 socket 单元。租户运行时通过标准输入输出接收 socket，不开启 TCP 控制监听。service 固定 UID、工作区、私有 `HOME`/`DSH_HOME`/`TMPDIR`、cgroup 限额及控制组清理。运行时的工作区身份必须与入口端点设置一致。

将[入口 profile](profiles/ingress/) 复制到入口身份的私有 `DSH_HOME/profiles/im-ingress` 目录。它不包含 base bundle、Agent、模型提供方或执行工具。在入口服务环境中设置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 和 `DSH_IM_OPERATOR_BINDINGS`。最后一项为管理员已批准绑定记录组成的 JSON 数组；缺失或格式无效时在加载阶段报错。各记录包含提供方、应用、组织、会话、发送者 ID，对应 JSON 元组 `bindingKey`，内部操作者和目标租户 ID，授权时间戳及可空的撤销时间戳。由部署的进程管理器以入口 UID 启动 `dsh --profile im-ingress`。本仓库不自动配置主机账户或启用服务。

## 连接与恢复行为

飞书接入服务已禁用且未配置时，离线安装程序会让常驻服务独立激活版本。添加飞书接入配置后，重新执行签名安装包更新，再开启群访问。

`Accept=yes` 为每条连接创建一个租户进程，`MaxConnections=1` 在旧实例排空前拒绝第二个 writer 连接。入口崩溃或重启会中断当前租户轮次。EOF 会取消持有的任务，并在退出前写入终态；重连通过 Session 日志对账 receipt，绝不自动重放不确定的投递。systemd 停止期限和 `KillMode=control-group` 处理无法正常退出的进程。

可选常驻 unit [dsh-im-a-resident.socket](systemd/system/dsh-im-a-resident.socket)、[dsh-im-a-resident.service](systemd/system/dsh-im-a-resident.service) 和 [tenant-a-resident profile](profiles/tenant-a-resident/) 使用 `Accept=no`。一个租户进程在自身生命周期内持有 `root:dsh-im-ingress`、模式 `0660` 的套接字。对端关闭只释放该 writer，排空完成前拒绝第二个 writer。替换入口在握手前遇到该拒绝时，按现有分发间隔重试，且不重新提交、不重新发送。重连按原请求 ID 和会话 ID 报告已受理、已完成或未知的工作，且不重放未确认的效果。显式取消和运行时关闭仍会结束该轮次。只停止 service 会留下仍在监听的套接字，下一个连接会再启动一个进程；必须保持关闭时，要同时停止该 socket。`Accept=yes` 的行为保持不变。

阶段 1 unit [dsh-im-a-stage1.socket](systemd/system/dsh-im-a-stage1.socket)、[dsh-im-a-stage1.service](systemd/system/dsh-im-a-stage1.service) 和 [tenant-a-stage1 profile](profiles/tenant-a-stage1/) 使用相同的套接字所有权和 `dsh-im-a` UID，绑定一个具名助手、一份项目共享、私有草稿和计时提问工具。它们占用 `/run/dsh-im/a/rpc.sock`，不能与常驻配对或 `Accept=yes` 的 `dsh-im-a.socket` 同时启用。profile 选择 `deepseek-official` / `deepseek-flash`，不保存应用密钥。助手说明要求每次只问一个缺失事实：调用一次自由文本 `ask_user_question` 然后等待；用 `file_path` 读取标明的快照根下的文件；只在私有草稿下写入；引用快照版本和清单来源，而不编造截止日期。注册表上限只允许 `ask_user_question`、`read`、`write` 和 `edit`；运行时任务门仍会拒绝其他调用。将 [assistants.example.json](profiles/tenant-a-stage1/assistants.example.json) 复制到租户私有的 `storages/assistants.json`，把项目准则放进源目录。真实运行前替换合成的应用、组织、会话和发送者取值。

阶段 1 profile 设置 `intakeAcknowledgements: true`。飞书单聊新建任务时，入口单独发送接单确认，显示任务编号、助手、项目和资料版本。入口在发送前保存接单确认，保留补问和最终回复的待发记录。确认投递结果不确定时，入口停止自动补发。项目导入失败时，当前项目所有者会在已绑定的单聊中收到提示。上一个已发布快照继续可用，直到新的刷新成功。

[dsh-im-ingress.service](systemd/system/dsh-im-ingress.service) 以 `dsh-im-ingress` 单独监管该入口，`Restart=on-failure`，状态位于 `/var/lib/dsh-im/ingress`。用 `ln -sfn <runtime>/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh` 创建 `/usr/local/bin/dsh`，把 `<runtime>` 换成包含 `node_modules` 的已安装目录。不要把 `lib/bin.js` 复制出该目录：Node 从真实路径解析导入，分离出去的文件会因找不到 `@deepseek-ai/dsh-app-boot` 而以 `ERR_MODULE_NOT_FOUND` 失败。unit 以 `/usr/local/bin/dsh --profile im-ingress` 启动。`EnvironmentFile=/etc/dsh-im/ingress.env` 为 root:root、模式 0600，只向入口进程提供 `FEISHU_APP_ID`、`FEISHU_APP_SECRET` 和 `DSH_IM_OPERATOR_BINDINGS`。阶段 1 租户 unit 只从 `/etc/dsh-im/tenant-a-model.env` 读取 `DEEPSEEK_API_KEY`。systemd 在降权前以 root 读取这些文件；每行是 `KEY=value`，没有 shell 语法。`DSH_IM_OPERATOR_BINDINGS` 是同一行上不含空格的紧凑 JSON 数组。systemd 在该文件里把 `\` 当作转义，因此 JSON 中的每个反斜杠要写两遍。先启动阶段 1 socket，再启动租户 service，然后启动入口 service。先停止入口。只停止租户 service 会留下仍在监听的套接字，因此也要停止该 socket。回滚时停止这些 unit 并恢复安装前保存的 profile 目录，不删除已安装产物。这些示例不含凭据。

入口启动时，配置里缺失的绑定按原样插入，包括已经撤销的记录。已存储的活动行在配置写入 `revokedAt` 后被撤销，且发生在接受或发送之前；已存储的操作者、目标和 `senderFamily` 保持不变。配置把 `revokedAt` 写成 null 时，已存储的撤销不会被清除。配置省略的绑定保持不变，包括本进程不负责的旧行。未知目标会使加载失败，而不是改写该行。重新授权不是配置更新：停止入口，从 `ingress.sqlite` 的 `operators` 表删除该行，再用一条新的活动记录启动。桌面写入器可以覆盖一行；这条启动对账不会。入口绑定和运行时项目授权是不同的记录。`revokedAt` 停止该会话，不会移除项目所有者。运行时路由命令 `revoke` 移除该人的项目授权，不会撤销入口绑定。`im-op:refresh` 是唯一的会话短语，因此移除一个人需要两步都做。[bindings.example.json](profiles/ingress/bindings.example.json) 有一条已脱敏的 `open_id` 记录，其键、应用、组织、会话和发送者与阶段 1 的人员和项目所有者一致，另有一条已脱敏的 `user_id` 记录。只有入口认证接受该标识时才使用 `user_id`。没有 `senderFamily` 的绑定只匹配 `senderId`。

审批和问题卡片需要显式交互配置。默认运行时没有 IM 审批回答器，因此受保护操作失败关闭。可选卡片要求当前已认证绑定、精确的实时请求身份和单次持久决定。

可选的单守护进程候选 [dsh-im-a-single-daemon.service](systemd/system/dsh-im-a-single-daemon.service) 搭配 [dsh-im-single-daemon.conf](tmpfiles.d/dsh-im-single-daemon.conf) 和 [tenant-a-stage1-single-daemon profile](profiles/tenant-a-stage1-single-daemon/)，在 `dsh-im-single`（UID 22006）下通过单个 `dsh --profile` 进程同驻运行 `im-runtime`（`inProcess: true`，8 秒排空）与 `im-gateway`（10 秒排空），注册作用域内的 16 秒 CLI 优雅关闭宽限（排空未完成时返回非零退出码），启用 `Type=notify`、`WatchdogSec=30s`、`KillMode=mixed`、`TimeoutStopSec=25s`、`RestartPreventExitStatus=78`、持久化启动与心跳哨兵（`lifecycle-ledger.json` 读取单元自身的 cgroup v2 `MemoryMax=768M`）以及位于 `/run/dsh-im-single/operator.sock`（在规范 2750 setgid 目录下为 `dsh-im-single:dsh-im-operator` 模式 0660）的只读 Unix 运维套接字，提供带封闭错误码且不含消息正文、工具参数和密钥的 `GET /health`、`GET /ledger` 与 `GET /outbox`。由于同进程合设会把 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`DSH_IM_OPERATOR_BINDINGS` 和 `DEEPSEEK_API_KEY` 置于同一操作系统进程 UID 与地址空间内，该候选不保留 M0 双进程的操作系统级凭据隔离边界；发布保持可选与受控，其状态独立位于 `/var/lib/dsh-im-single`，使 M0 双进程配置完整保留。受支持的回滚范围仅限干净目标目录的排空切换（从 M1 回滚至尚无既有账本的空白 M0 入口目录；不支持直接覆盖已有历史状态的 M0 试点并会默认拒绝）。停止并禁用 `dsh-im-a-single-daemon.service` 后，将 [m1-to-m0-rollback profile](profiles/m1-to-m0-rollback/) 复制到 root 所有的 `DSH_HOME/profiles/m1-to-m0-rollback` 目录，并在启动 M0 前运行 `/usr/local/bin/dsh --profile m1-to-m0-rollback --owner-uid 22001 --owner-gid 22001`：它默认校验全部四个标准 M1/M0 单元（`dsh-im-a-single-daemon.service`、`dsh-im-ingress.service`、`dsh-im-a-stage1.service` 和 `dsh-im-a-stage1.socket`），可选的 `--check-unit` 参数仅向这四个必检单元追加而不替代它们（仅在自定义单元命名部署时通过 `cordis.patch.yml` 或 `--patch` 覆写 `systemdUnits`）；若任一受检单元未处于明确的非活跃零 PID 状态（或任一写入租约仍活跃）、若目标目录已存在 `ingress.sqlite` 或 `-wal`/`-shm` 伴生文件（拒绝时原样保留绝不触碰）、若 `lifecycle-ledger.json` 未确认 `cleanShutdown=true`，或若 `ingress.sqlite`/`tenant-runtime.sqlite` 仍含非终态（`received`/`in_flight`/`unknown`）投递、未结清重试发送、未结回执、可恢复任务或待处理澄清/交互动作，该 profile 均失败关闭；仅在全部预检通过后才以不覆盖方式发布经完整性校验的 `VACUUM INTO` 快照，保持 `/var/lib/dsh-im-single` 原样留档，并保留 `outboxStatus='unknown'` 不确定记录不自动补发。

## 验证

<a id="qualification"></a>

[已安装 Linux 验证器](../tests/linux/qualify-tenant-runtime.ts)读取这些 socket/service 和 tmpfiles 文件，替换一次性路径与无密钥重放启动方式，并以不同 UID 驱动真实租户进程。它验证 socket 拒绝、文件隔离、资源限额、取消、重复处理和重启持久性。[已安装入口验证器](../tests/linux/qualify-installed-ingress.ts)另以合成平台 I/O 验证飞书和钉钉分发。这些检查不代表真实平台投递或物理远程主机验收。

Linux 验证器等回放模型进入活跃轮次，再断开入口套接字或向运行时发出 `SIGKILL`。断连后，新运行时可查询已取消的回执。收到 `SIGKILL` 后，新运行时返回原受理请求和会话，且不重复执行。

[无头组合验证器](../tests/linux/qualify-stage0-composition.ts)通过已安装的无头 profile 启动智能体目录、团队服务与文件工具，比较挂载两个快照版本与仅挂载锁定版本时的读取范围。

[常驻验证器](../tests/linux/qualify-resident-runtime.ts)在一次性 systemd 中安装当前产物，并通过已安装的 CLI 启动随附的 `tenant-a-resident` profile。它等到合成模型进入活动轮次，在另一个已认证连接仍占用套接字时启动替换入口，并要求该进程观察到 writer 拒绝后再附着到同一个运行时 PID。它在重连前、重连后和一次完成的发件箱发送时核对原来的请求 ID 与会话 ID。显式关闭必须在运行时进程再次启动前把该轮次的租户回执写成 `cancelled`；下一个入口只做对账，不重新执行、不发送。它还覆盖传统 `Accept=yes` 的 EOF 取消、错误租户或工作区握手、重复事件和未确认发送。它不验收真实飞书或常开主机。

[阶段 1 部署验证器](../tests/linux/qualify-s4-deployment.ts)在一次性 systemd 中安装该产物，以 `dsh-im-a` 通过 `/usr/local/bin/dsh` 启动 `tenant-a-stage1`，入口作为独立的 `dsh-im-ingress` service 运行。该命令是指向已安装目录内 `node_modules/@deepseek-ai/dsh/lib/bin.js` 的 `ln -sfn`，复制出去的启动器必须以 `ERR_MODULE_NOT_FOUND` 失败。一次性租户补丁禁用付费提供方并插入无密钥夹具模型；助手、项目和提问设置仍在 profile 中。入口 unit 保持 `--profile im-ingress`，并附加一次性补丁：随附的飞书客户端会打开网络连接，因此禁用该行并挂上合成传输。对未修改 profile 单独做一次 `dump-config`，确认生产示例仍能组合。它检查已安装目录中的模型路由、具名助手实际广告的工具 schema、不会进入另一进程或日志的无害环境文件标记、普通清单、刷新与版本固定、`SIGKILL` 后 `systemctl start` 的已保存答复、一次继续发送、一次否定回忆和一次授权引用、轮次挂起期间的入口停止与启动、未确认发送，以及一次撤销活动绑定且不发送、不重新激活其他行的重启。该容器没有桌面。报告中的 `accepted` 保持为 false。此验证器不验收真实手机、真实平台重连，或 Mac 休眠后仍保持运行的主机。

[M1 单守护进程验证器](../tests/linux/qualify-m1-single-daemon.ts)在一次性 systemd 中安装已构建产物，并通过窄作用域无密钥外部平台夹具，以真实的 `FeishuTransport` 启动随附的 `tenant-a-stage1-single-daemon` profile 与 `@deepseek-ai/dsh-experimental-im-feishu/gateway` 包入口，与 M0 双进程基线并排验证。它检查未修改 profile 的 `--dump-config`、永久配置错误退出码 78 且零重启、真实传输启动拒绝与停止清理、`Type=notify` 就绪与 `WatchdogSec` 保活、只读来源目录约束（`EROFS`/`EBUSY`）、未授权运维套接字拒绝（`EACCES`）、变更 `405` 与畸形请求目标 `400`、单元级 cgroup v2 `MemoryMax=768M` 核算、封闭错误码与金丝雀脱敏、确认丢失前的发送尝试计数、超过 5 秒默认 CLI 时限的慢排空在途 `SIGTERM` 对账（账本/回执/发送次数）、强制 `SIGKILL` 异常退出检测与澄清续跑、与 M0 同口径 4 轮新启动 RSS/VmHWM 与操作系统凭据归属实测，以及排空切换回滚 M0 后重投 M1 事件不重复执行不重发、不确定记录保留且 M0 新事件正常完成。
