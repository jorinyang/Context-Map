# 三张地图怎么拼在一起

悬浮条上的四个标签来自两个插件、一个 npm 包：

| 标签 | 提供方 |
|---|---|
| 对话 | DSH 本体 |
| 会话地图 | [dsh-synapse](https://github.com/liangmianya/dsh-synapse)（npm，MIT） |
| 上下文地图 | 本仓库 `dsh-synapse-context` |
| 创作地图 | 本仓库 `dsh-synapse-context` + `@wtt/dsh-creation-workbench` |

## 装配

1. `dsh plugin --profile <profile> add dsh-synapse`
2. `dsh plugin --profile <profile> add link:/path/to/Context-Map`
3. 需要创作地图时，再装 `@wtt/dsh-creation-workbench`（本地目录 link 或 npm）。

`bundle.patch` 会把插件插进 profile；客户端把三个按钮追加到 `dsh-synapse` 的悬浮条上。
「创作地图」选中宿主的主面板 `wtt-creation-workbench`，由创作工作台插件注册。

## 排错顺序

1. 悬浮条按钮不出现：查 profile 的 `bundles` 是否包含两个插件，重启面板。
2. 点「创作地图」闪「没有注册 wtt-creation-workbench 面板」：见 `workbench-0.2.3.md` 补丁一。
3. 点「创作地图」空白：查浏览器控制台，常见是 `without inject`（补丁二）。
4. 「交给 AI」报「目录信息不完整」：补丁三（宿主 + 客户端两处）。
5. 面板报「最近项目读取失败」：`projects.json` 带 BOM，见补丁四。
