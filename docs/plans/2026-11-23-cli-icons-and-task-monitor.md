# YAM 会话图标和多任务监看

作者：Jeff.Liu

基线为 `64c7b802d221` 和任务开始时已有的工作区改动。以下步骤在同一会话顺序执行，每步先补可执行回归。桌面验收使用无界面夹具，保留当前运行的 YAM。

| 步骤 | 交付 | 验收 |
| --- | --- | --- |
| T1 会话图标 | 从会话摘要的 `adapter` 显示 CLI 标识和完整名称 | 已知 CLI、旧历史、普通终端及未知值均有图标。状态点和未读状态可独立识别。 |
| T2 多任务监看 | 从布局菜单读取运行中会话，把已有会话放入四宫格或九宫格 | 可替换和放大单格。超过容量时显示数量。窗口不足时选用可读布局。输入只发往当前会话。退出恢复进入前的布局与焦点。 |
| T3 对话预览 | 对 YAM 对话会话显示最近回复和待审批状态 | 以现有受授权的会话状态读取预览。打开原会话处理输入和审批。迟到结果不出现在其他格。 |
| T4 联合验证 | 回归整个监看工作流与原布局入口 | 九个会话的格位、焦点、隐藏与恢复不触发 `create_session`、停任务或接管其他窗口。已有布局持久化兼容。 |

进入监看时按当前焦点、当前项目、其余运行中会话的顺序填充。格子在本轮监看内保持位置，已结束任务保留结果。侧边栏点击可换入当前格，已在监看中的会话直接聚焦。手动替换和放大沿用原会话 ID。过小的窗口提示用户扩大窗口。原布局保留在其窗口，临时监看状态不会覆盖恢复偏好。其他窗口已占用的会话保留状态和说明，输入权限仍走现有窗口属主校验。

验证入口为 `node --test apps/desktop/tests/task-monitor.test.mjs apps/desktop/tests/terminal-layout.test.mjs apps/desktop/tests/terminal-layout-restore.test.mjs apps/desktop/tests/terminal-views.test.mjs apps/desktop/tests/conversation-composer.test.mjs apps/desktop/tests/ipc-security.test.mjs` 和 `pnpm --dir apps/desktop build`。测试覆盖布局边界、双击放大、会话身份、过期预览、待审批标识和退出恢复。原生桌面负载按实际执行情况记录。

## 验证记录

源码基线 `64c7b802d221f42f46ee4696d974381d65fd1a5a`。写入本节前的验证工作区指纹为 `8e53586953bb168557a24979cbe0e1abe243e70d682985b3c933c4bf82a2149f`，包含当时已有的未提交改动。

| 检查 | 结果 | 退出码 | 耗时 |
| --- | --- | --- | --- |
| 定向回归 | 742 项通过，零跳过 | 0 | 4.29 秒 |
| `pnpm --dir apps/desktop build` | TypeScript 与前端打包通过，Vite 暂有产物体积提示 | 0 | 6.25 秒 |
| `git diff --check` | 通过 | 0 | 小于 1 秒 |

定向回归在仓库根目录执行。

```sh
node --test apps/desktop/tests/task-monitor.test.mjs \
  apps/desktop/tests/terminal-layout*.test.mjs \
  apps/desktop/tests/{terminal-views,terminal-frame,terminal-launch,crosswindow-move-ui,session-recovery,session-navigation,attention-actions,sidebar-actions,sidebar-session-groups,conversation-composer,ipc-security,project-backup,history-archive,zsh-command-reporting-ui,zsh-directory-reporting-ui}.test.mjs
```

独立只读复核发现两处问题。已补回归并修复监看中启动新会话可能释放原布局的已结束终端，以及退出后未恢复原项目。定向复核确认两处修复。九个终端的挂载和输入隔离通过无界面测试验证。真实 macOS 桌面交互和九路实时负载未实测。
