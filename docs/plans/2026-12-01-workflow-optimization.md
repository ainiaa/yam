# YAM 对话、收件箱与评审优化计划

作者：Jeff.Liu

基线为干净的 a358faca694eb7a91e8bf59f3a053c467c12fd64。用户确认四项缺陷与三项增强全部在本轮实现。保持现有用户会话、原生 CLI 身份、手动基线和历史记录可读。验证使用临时 Git 仓库、隔离的数据目录、Node 组件夹具和 Rust 单测。

| 顺序 | 可观察结果 | 回归和验收 |
| --- | --- | --- |
| 1 | 四种受管 CLI 的实际运行目录含完整桥接依赖 | 在空数据目录调用生产打包逻辑，Node 分别加载 Claude 和 ACP 入口；重复准备可用，已有内容损坏时拒绝 |
| 2 | Pi／OMP 读过的消息在新消息到达后仍连续可搜索 | 读第 1–32 条，再接收第 33–34 条；检查中段、去重、会话切换及陈旧翻页 |
| 3 | ACP 长回复和较早消息可辨识、可按页读取保留部分 | 长 Unicode 回复、超过一页、容量边界与过期游标；沿用单次 IPC 大小限制 |
| 4 | 收件箱的同仓库过滤覆盖从 worktree 子目录启动的会话 | 根目录、子目录、嵌套独立仓库、失效目录及未加载的历史页 |
| 5 | 完成通知打开该次轮次对应的冻结差异 | 在有可信起止事件的本地受管工作树连做两轮，逐条打开各自结果；旧回执、容量不足、缺失边界和共享目录显示实际可用范围 |
| 6 | 每个仓库和原生会话分别保存评审草稿和待复核／已解决状态 | 两个工作树交替编辑、重新打开、旧草稿迁移、存储失败、差异位置过期 |
| 7 | 从工作树旁直接处理审批、查看完成结果和恢复失联会话 | 三个不同 worktree 和状态的会话，操作核对目标身份，重连与查看历史保持原有语义 |
| 8 | 使用说明与实际发布版本、OpenCode 发现顺序一致 | 对照发布记录和生产解析器；在联合复核中记录无界面回归、构建结果及未验收项 |

启动和仓库筛选、侧栏入口由主工作区集成。历史阅读、轮次差异、评审草稿分别在隔离工作树执行；主工作区负责共享入口、翻译、最终集成和复核。每项先记录失败测试，再实现。开发过程中不启动桌面、覆盖安装或推送。

## 竞品对照

T3 Code 从会话检查点生成轮次差异。YAM 的第 5 项据此以选中通知的回执标识定位结果；缺少该轮快照时，在界面提供明确的历史输出入口。[T3 Code 的 Provider 说明](https://github.com/pingdotgg/t3code/blob/main/docs/internals/providers.md)

Orca 在项目侧栏组织工作树，并为各工作树提供差异评审入口。YAM 的第 6、7 项沿用现有工作树和原生会话身份，让用户能在多个任务之间切换草稿、审批和恢复操作。[Orca 工作树](https://orca.dev/docs/model/worktrees) · [Orca 差异评审](https://orca.dev/docs/review/diff-viewer)

## 实施结果

四种桥接入口从私有运行目录实际加载成功。Pi／OMP 阅读器会保留已读区段，ACP 与 Claude 管道的历史不会无限增长。单次返回最多 16 条，预览每条最多 4,000 个 UTF-16 码元。加载失败可以重试；底层已淘汰数据时显示缺口并终止该游标。

收件箱从全部有回执的本地会话核实工作目录，再排序分页。核实期间发生历史写入，或两页之间子目录成为独立仓库，会使旧游标失效。普通含 `HEAD`、`objects/` 的夹具目录仍可归入父工作树。

冻结差异根据工作树、会话目录和可信轮次事件采集。顺序两轮、两个工作树并发、轮内短暂启动的 Shell、子目录旁的兄弟目录、Codex Stop 后才抵达的完成事件都使用实际临时 Git 工作树验证。后验管道事件、未经协商的旧后台、共享目录、超时或已淘汰快照会显示记录不可用。每次读取只返回指定回执；最多保留 16 轮、总计 32 MiB。本次初版仅对已跟踪文本生成逐行差异。后续[跨入口修复](2026-12-01-integration-repairs.md)已为受管轮次增加预算内的新文件文本评审；手动基线仍只记录未跟踪文件名。手动基线与实时 Git 变更可以单独打开。

评审草稿按工作树与原生会话恢复，评论支持待复核、已解决和重新打开。冻结文件和行评论保存回执 ID，复制与回填时仍可辨别同一文件不同轮次；旧手动基线采用原有核对方式。侧栏审批入口先核对对应会话与请求，完成结果和恢复操作也会丢弃已被新选择取代的响应。

## 集成验证

基线为本文开头的提交，验证对象为本地工作区相对基线的修改。首次全量前端运行发现了旧布局夹具与 IPC 注册契约尚未覆盖新增入口，更新后重跑通过。独立源码复核发现的翻页、草稿、通知入口和取样边界问题均有针对性修复和回归。

| 验证 | 实际命令 | 结果 |
| --- | --- | --- |
| 前端全量覆盖率 | `YAM_TEST_HEADLESS_CHROME=0 pnpm --dir apps/desktop test:coverage`，取消 Pi SDK、OpenCode v2、dsh 的本机测试选项 | 退出 0，用时 157.6 秒。3,358 项通过、7 项跳过。行 98.45%、分支 93.99%、函数 96.65% |
| 桌面前端构建 | `pnpm --dir apps/desktop build` | 退出 0，用时 12.6 秒。TypeScript 和 Vite 构建通过；Vite 报告部分产物超过 500 kB |
| Rust 全量覆盖率 | `CARGO_BUILD_JOBS=2 CARGO_PROFILE_TEST_DEBUG=1 CARGO_PROFILE_DEV_DEBUG=1 python3 scripts/native-coverage.py` | 退出 0，用时 197.8 秒。1,251 项通过、30 项忽略，行覆盖率 87.70% |
| Pi 事件发送兼容 | `node --test apps/desktop/tests/{pi-routing,pi-routing-feedback-native,goal-delivery-calibration}.test.mjs` | 退出 0，用时 15.0 秒。261 项通过，包含旧后台严格协议和新后台限时取样 |
| 桥接与文件读取定向复验 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --lib -- cli_conversation::tests agent_cli::tests agent_bridge::tests file_preview::tests managed_worktree_receipt_changes run_changes:: --test-threads=2` | 退出 0，用时 42.8 秒。69 项通过 |
| 别名改指与轮次归属定向复验 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --lib -- managed_worktree_receipt_changes run_changes:: agent_events::tests history::tests::inbox_ --test-threads=2` | 退出 0，用时 44.8 秒。64 项通过、1 项保留忽略。覆盖其他 Shell 使用的别名改指，以及 129 次启动后长期会话仍能继续采集 |
| 严格 Rust 静态检查 | `cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --all-targets -- -D warnings` | 退出 0，用时 17.3 秒。修正了 CLI 参数校验、OpenCode 发现逻辑和工作树夹具的 lint 告警 |
| 文档测试 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --doc -- --test-threads=2` | 退出 0，用时 20.3 秒，当前库有 0 个 doctest |

全量数据来自集成阶段；其后收紧的回执协议和文件边界按上表定向复验。前端跳过 3 个浏览器、2 个本机 Pi Markdown SDK、2 个本机 OpenCode v2／dsh 检查。Rust 的 30 个可选用例保持默认忽略。本轮未启动桌面、未覆盖安装和发布流程。

本地验证日志、计划校验和最终源码清单位于 `.artifacts/workflow-20261201/`。轮次差异和历史阅读工作树已归档；桌面应用将评审草稿工作树标为当前聊天的主检出并保护，已保留该工作树。完整交付位于原项目目录。

## Google Antigravity 接入与验证

新增独立的 `agy` 适配器。新建对话使用 `agy acp` 的本地标准输入输出，终端与单次任务调用同一个官方可执行文件。原生程序管理账号、模型和工具。回归验证了 YAM 拒绝为该适配器配置模型网关，并将单次许可决定交还给发起请求的会话。旧 Gemini CLI 配置保留自己的适配器标识。[Google 服务条款第 6 条](https://antigravity.google/terms) · [官方 ACP 接口](https://antigravity.google/docs/cli/acp/)

| 验证项 | 结果 |
| --- | --- |
| 前端覆盖率与构建 | `pnpm --dir apps/desktop test:coverage` 退出 0，用时 154.8 秒，3,361 项通过、7 项可选测试跳过。行／分支／函数为 98.45%／94.01%／96.65%。安装提示细化后定向重跑 `cli-setup.test.mjs` 和 `pnpm --dir apps/desktop build` 均通过。 |
| 后端启动链路 | Rust 定向检查 48 项通过，包含命令、桥接部署和项目配置。新增网关拒绝断言后定向重跑两个 Antigravity 用例通过。严格 Clippy 通过。 |
| 本机原版 CLI | 已有 Antigravity 桌面版 2.34.0。另按用户授权安装 Google 发布的 macOS arm64 CLI 1.5.20，通过发布清单 SHA-512 校验。安装后的命令在隔离环境返回服务名 `Antigravity ACP Server`、版本 1.5.20 和协议版本 1。 |
| 验证范围 | 真实 CLI 验证到初始化握手。禁网环境下新建会话因本地监听被阻止；登录提示、流式回复、权限响应和拒绝路径使用协议夹具验证。未使用真实 Google 账号或发送模型请求。 |

## 按模型选择终端与 Pi 委派

新建会话通过「按模型选择终端」选择模型和连接。Antigravity 列表来自官方 CLI 的 `agy models`，ChatGPT 列表来自 Codex 原生账号，本机 Pi API 模型和已保存的网关模板沿用自己的连接。同名模型可以出现在不同来源。普通旧 Gemini 默认入口迁移到 `agy`，已有会话、项目配置和显式 API 模板保留原适配器。

Pi 的 `yam_delegate` 支持指定 `agy/<模型>` 或 `codex/<模型>`。已有固定模型时需匹配其来源与标识。Antigravity 接收完整任务，在官方运行时执行工具并生成原生会话回执。API 或 Magpie 模型保留在原连接。启用「仅限已验证订阅」策略时，Pi 无法从 Antigravity CLI 的安装信息验证计费类型，会在派发前提示。[Google CLI 模型与无界面接口](https://antigravity.google/docs/cli/headless/)

| 本轮验证 | 结果 |
| --- | --- |
| 前端全量 | `YAM_TEST_HEADLESS_CHROME=0 pnpm --dir apps/desktop test:coverage` 退出 0，耗时 145.2 秒。3,370 项通过，7 项既有可选检查跳过，行／分支／函数覆盖率 98.46%／94.03%／96.66%。 |
| Rust 定向 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --lib -- antigravity pi_router::tests cli_conversation::tests measured_version --test-threads=2` 退出 0，19 项通过。 |
| Rust 静态检查 | `cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --locked --all-targets -- -D warnings` 退出 0，耗时 41.4 秒。 |
| macOS 本机调试包 | `pnpm --dir apps/desktop tauri build --debug --bundles app`、本机 ad hoc 签名及 `verify-yam-bundle.py` 均退出 0。版本 0.1.13，包标识、主程序与后台一致性、签名校验通过。无 GUI 验收或真实订阅推理。 |
