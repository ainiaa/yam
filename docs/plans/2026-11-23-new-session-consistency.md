# YAM 新建会话一致性修复

作者：Jeff.Liu

范围包含新建会话、复制会话进入新建表单，以及三处共同显示的 CLI 图标。基线为 `64c7b802d221` 和开工时的未提交改动。按以下顺序执行，每步先补回归，验证通过后再进入下一步。

| 步骤 | 交付与验收 |
| --- | --- |
| T1 统一路由选择 | Agent CLI 共用路由入口和策略库。切换 CLI 时保留显式选择，明确显示兼容性。不可执行的组合在表单内拦截，选择直连或更换 CLI 后才能启动。OMP 普通新建默认直连，已保存的明确策略仍可恢复。 |
| T2 统一打开方式 | 将零散的对话复选框并入「打开方式」。YAM 对话、YAM 终端、外部终端按实际适用性提供。对话模式改变参数和首条消息的处理时，在同一字段附近说明。模型、推理和权限提示使用相同的位置。 |
| T3 修复默认值与连接联动 | 新会话从默认打开位置开始，复制会话按自身设置恢复。保存的模型连接只应用于兼容 CLI，切换程序时能看见连接如何处理。项目目录尚在编辑时维持当前模型列表，目录确认后刷新。 |
| T4 统一 CLI 身份 | 新建会话、侧边栏、任务监看复用官方名称和同一份官方图标映射。记录素材来源。需要另行授权或没有核实到官方图标的 CLI 使用官方名称。 |
| T5 联合验证 | 验证策略兼容、直连、模板和复制、打开位置、认证、模型选择及键盘入口。完成定向回归、前端构建与只读复核。 |

统一的是用户选择的策略和入口。路由规则最终由适配层按当前可用能力生成启动参数，不改变已有 CLI 路由协议。终端 Shell 无模型和路由，CLI 的现有授权边界继续生效。

## 验证记录

写入本节前的验证工作区指纹为 `3f9f4021eaf9097fa3f392d2f9a02cc60961b65d354e373da52077959d1535da`，包含开工前已有的未提交改动。

| 检查 | 结果 | 退出码 | 耗时 |
| --- | --- | --- | --- |
| 联合定向回归 | 893 项通过，零跳过 | 0 | 5.68 秒 |
| `pnpm --dir apps/desktop build` | TypeScript 检查和前端打包通过，Vite 有产物体积提示 | 0 | 7.35 秒 |
| `git diff --check` | 通过 | 0 | 小于 1 秒 |

定向回归在仓库根目录执行。

```sh
node --test apps/desktop/tests/{new-session-ui,omp-*,pi-routing-ui,pi-conversation-native,session-actions,unified-new-session,terminal-launch,desktop-optimization-workflows,external-terminal,sidebar-actions,provider-config,connection-details-ui,conversation-composer,launch-preflight,task-monitor,terminal-layout*,sidebar-session-groups,session-recovery,select-component,unified-select,launch-templates,project-config,ipc-security}.test.mjs
```

独立只读复核发现「当前启动策略」会在切换 CLI 后变成直连。已补回归并修复。定向复核确认策略快照可恢复、OMP 手动模型保留，以及切换支持的 CLI 时维持 YAM 对话选项。桌面弹窗交互及真实 CLI 联机能力未实测，本轮未重新安装。
