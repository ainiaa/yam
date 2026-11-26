# YAM 全项目优化执行计划

作者：Jeff.Liu。

## 范围

以 2026-11-20 的全项目审查为输入。当前提交为 `64c7b802d221f42f46ee4696d974381d65fd1a5a`，保留开始前的 8 个未提交文件。源码回执 08f981f3384215983d7ef0c634a3224ea4cb0126906b37d5e45c3a7e6f39c050。

沿现有 Tauri 单实例、后台会话、输入租约和目录权限实现。验证采用无窗口或隔离夹具。更新中断只在临时目录测试，路由使用模拟请求。暂停中的物理内存长测与对外发布保持原安排。

## 执行顺序与验收

共享文件所在任务顺序执行。每项先记录失败回归，再实现、定向验证、复核；最后检查组合行为。

| 步骤 | 验收 | 定向入口 |
| --- | --- | --- |
| T1 事件期间保留历史分页和阅读位置 | 加载两页后其他会话产生一批回执，保留已加载历史；查询切换、状态变动及游标过期后以新快照续接。 | `node --test apps/desktop/tests/{attention-actions,history,history-pagination,inbox,terminal-views,terminal-layout-restore}.test.mjs` |
| T2 收件箱切换工作树时最后一次差异选择生效 | 旧查询收到取消并仍在退出时，最新工作树等待其退出再读取；旧结果不可覆盖。关闭和普通导航保留既有行为。 | `node --test apps/desktop/tests/{attention-actions,git-changes,project-tools-layout,project-workspace}.test.mjs` |
| T3 CLI 尚未确认就绪时可复制原反馈草稿 | 未就绪和历史会话清楚显示为何无法填入，可显式复制校验后的反馈。复制错误保留草稿；现有身份、位置和终端输入校验保持。 | `node --test apps/desktop/tests/review-feedback.test.mjs` |
| T4 单模型验证与多档探测的请求范围清晰可控 | 单模型验证最多调用一次夹具；三档探测前展示候选，用户明确选择后才探测。已有角色和订阅计费边界保持。 | `node --test apps/desktop/tests/pi-routing.test.mjs apps/desktop/tests/pi-routing-ui.test.mjs` |
| T5 在保持历史恢复契约下减少热历史写入量 | 用隔离历史夹具比较不同并发下的写入量和耗时。沿用 JSON 格式与原子落盘，不增加依赖；如果实测瓶颈指向其他位置，保留测量结论。 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked history::tests -- --test-threads=2` |
| T6 增加经验证的同仓库工作树视图 | 同仓库工作树能一起查看，不把不同仓库或未验证目录混入；单目录筛选、目录信任和通知策略保持。 | `node --test apps/desktop/tests/{session-inbox-ui,inbox,sidebar-actions,git-context,git-changes}.test.mjs`<br>`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked git_context::tests -- --test-threads=2`<br>`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked t12_git_context_rpc_has_only_bounded_directory_argument -- --test-threads=2` |
| T7 更新中断前后安装路径都有可用版本 | 仅在受控临时目录用当前签名和版本验证链测试；macOS 同卷准备和原子交换，交换前后退出仍可读旧包或已验证新包。无法安全交换时保留原包并引导手动更新。 | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked updater_install::tests -- --test-threads=2`<br>`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked updater::tests -- --test-threads=2` |
| T8 当前源码、公开版本和验收证据边界一致 | 以一个当前入口说明更新、持久基线、路由探测和仓库视图；保留历史、内存暂停和真实验收边界。 | `git diff --check`<br>`pnpm --dir apps/desktop build`<br>`env -u YAM_PI_SDK_DIR YAM_TEST_HEADLESS_CHROME=0 pnpm --dir apps/desktop test:coverage` |

## 交付记录

| 步骤 | 实现与回归结果 |
| --- | --- |
| T1 | 后台事件合并至单个进行中刷新和一个待刷标记。手动翻页期间延后事件刷新。新查询从第一页开始，加载窗口游标过期时重建，重建期间一次过期可从头重试。持续过期时保留可见记录并报告错误。 |
| T2 | 差异列表复用同一查询控制器。旧请求退出后处理最新选择，旧结果被隔离，用户关闭工作区后待处理的请求也不会重新打开。 |
| T3 | 反馈组件允许显式复制现有草稿，复制失败时文本仍可用。对原会话的填入继续核对会话、目录和输入状态。 |
| T4 | 模拟提供方记录验证调用。基础设置发出一次，额外档位仅探测已展示且仍可用的候选。 |
| T5 | 87 项 Rust 历史测试通过，约 56.6 秒。1,000 条记录的临时夹具中，旧格式为 814,782 字节，1、8、16 并发组的紧凑格式分别为 568,788、568,837、568,893 字节，约少 30%。这三组写入耗时分别为 81、409、756 毫秒，缺少同负载旧格式耗时对照。 |
| T6 | Git 回归验证已删除后被其他仓库占用的路径、确切目录匹配、加载新会话后的再验证，以及旧调用仍只需单个目录参数。 |
| T7 | 临时签名包走过解包、`codesign`、标识和版本核对，测试进程在原子交换两侧退出。交换前原位置保留旧目录，交换后原位置已有通过签名和版本核对的新包。 |
| T8 | 已更新 [能力矩阵](../yam-capability-matrix.md) 与 [更新说明](../yam-updater.md)。仓库内历史验收记录继续归属原版本。 |

独立源码复核发现的分页时序、待打开工作区取消、同仓库路径匹配与有效期、更新夹具签名链问题，均补了失败回归并修正。共享 App 测试使用实际被调用的源码片段验证状态。真实桌面、真实模型、公开发布包安装重启、物理内存长测采用现有单独验收路线。

最终源码及测试共 34 个变更文件。指纹为 `ee08311abdab72f400eee7393f0060dd8c0ed8512ff5998d6242f345f8251272`。按相对路径字节排序，将路径、NUL、文件 SHA-256 二进制摘要依次串接，再计算 SHA-256。

| 本机组合检查 | 结果 | 墙钟耗时 |
| --- | --- | --- |
| `env -u YAM_PI_SDK_DIR YAM_TEST_HEADLESS_CHROME=0 pnpm --dir apps/desktop test:coverage` | 3,191 通过，0 失败，5 跳过，退出码 0 | 179.13 秒 |
| `pnpm --dir apps/desktop build` | 退出码 0 | 11.93 秒 |
| `git diff --check` | 退出码 0 | <1 秒 |
| T5 历史组 | 87 通过，退出码 0 | 56.63 秒 |
| T6 Git 组、目录参数与原生包装器 | 49 + 1 + 1 通过，退出码均为 0 | 30.35、0.61、0.65 秒 |
| T7 更新安装组与更新控制器 | 5 + 27 通过，退出码均为 0 | 0.39、1.14 秒 |
| `env PYTHONPATH=scripts python3 -m unittest scripts.test_prepare_release scripts.test_updater_release` | 13 通过，退出码 0 | 0.61 秒 |

前端行、分支、函数覆盖率分别为 99.80%、94.37%、96.78%。5 项 opt-in 跳过包含 3 项真实浏览器检查和 2 项真实 Pi Markdown 解析集成。Rust 此轮按受影响模块定向执行。
