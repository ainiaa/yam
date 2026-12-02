# YAM 会话工作区改版计划

作者：Jeff.Liu

基线为 `64c7b802d221f42f46ee4696d974381d65fd1a5a` 及开始时的工作区差异。沿用当前工作区和已经存在的改动，按批次顺序验证。

## 1. 默认视图与会话搜索

- [x] 支持对话的交互式 Agent 默认打开对话。Shell、SSH 和无法提供完整对话的启动方式使用可用的终端视图。
- [x] 记住每个会话明确选择的视图。切换视图复用现有会话，兼容已保存的启动偏好。
- [x] 工具栏和快捷键随当前视图启用搜索。对话结果支持高亮、计数、前后跳转和按需加载更早的消息。索引不完整时显示当前搜索范围。
- 验证 `node --test apps/desktop/tests/{new-session-ui,session-actions,conversation-view,conversation-view-ui,terminal-find-routing}.test.mjs`。

## 2. 会话信息与输入

- [x] 常态顶部集中展示会话和主要动作。路由诊断、日志与验收入口可按需打开，故障和审批保留可见操作。
- [x] 活动阶段和计时位于输入区上方。本轮模型和推理在路由选定后显示在耗时与输入框之间，结束后更新为可确认的实际结果。
- [x] 「下一条」路由、模型和推理区放于进度或耗时与输入框之间。输入框空白时保持紧凑，权限和发送仍可操作。
- 验证 `node --test apps/desktop/tests/{conversation-composer,conversation-view-ui,pi-routing-ui,task-delivery,compact-workspace-ui}.test.mjs`。

## 3. 管理界面

- [x] 侧栏用 CLI 图标、任务名和必要状态区分会话。任务监看有可见入口、运行及审批信息，网格可回到对应会话。
- [x] 新建会话优先显示目录、CLI、打开方式和路由策略。检查与高级项按需展开。工作区底栏保留连接、目录和需要注意的状态，性能数据在诊断区查阅。
- 验证 `node --test apps/desktop/tests/{sidebar-actions,task-monitor,new-session-ui,settings-navigation,quiet-workspace}.test.mjs`。

## 4. 验收与安装

- [x] 运行完整前端测试、类型检查和桌面打包。用隔离 WebKit 验证宽窄窗口、Pi/OMP、搜索切换及等待与完成布局。
- [x] 更新唯一的 YAM 本机调试包，重新安装并以单实例启动，确认连接和已有任务状态。

### 验证记录

- 前端全量 `npm --prefix apps/desktop test -- --test-concurrency=6` 退出码 0，约 51 秒，3296 项通过、7 项按环境条件跳过。跳过项为已安装 OpenCode/dsh 的 ACP、Pi SDK Markdown 和 Chrome 专用检查。一次全量执行的终端搜索用例偶发失败，定向复测 31 项通过，随后全量复测通过。
- `npm --prefix apps/desktop run tauri -- build --debug --bundles app` 退出码 0，约 45 秒，包含 TypeScript 检查。打包后的 Pi、OMP 扩展加载了当前会话运行时。
- 隔离 WebKit 以 960 px 深色和 620 px 浅色复验等待动画、连续计时、单轮模型和耗时、历史分页后搜索与视图切换。另验证新建会话的路由选项、设置快捷键、监看网格缩放和打开所选会话。
- Rust 定向 `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --lib history_overview` 退出码 0，约 45 秒，1 项通过。
- 已覆盖安装到 `/Applications/YAM.app` 并重新启动。签名和包内 Pi、OMP 运行时校验通过，GUI 单实例已连接原后台，原 2 个活动会话继续运行。
