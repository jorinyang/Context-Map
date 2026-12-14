# 创作地图：适配 DSH 0.2.3 的补丁说明

「创作地图」本身不是本仓库的代码，它把 `@wtt/dsh-creation-workbench`（创作工作台，v0.58.9）
接进悬浮条。这个插件按 DSH 0.2.2 写，在 0.2.3 上需要三处本机补丁，否则会闪
「创作工作台没有加载：DSH 里没有注册 wtt-creation-workbench 面板」或渲染成空白。
记录下来，方便升级时重打。

## 补丁一：文档预览 apply 缺 config 参数

`dist/client.js` 里调用宿主的文档预览插件：

```js
(0, import_dsh_client_ui_sidebar_documentpreview.apply)(scope);
```

0.2.3 的签名是 `apply(ctx, config)`，函数体直接读 `config.office.get()` / `config.excel.get()`。
不传第二个参数 → 抛 TypeError → 整个 apply 中断 → 后面注册 `main` 面板的代码执行不到。

```js
// 改前
(0, import_dsh_client_ui_sidebar_documentpreview.apply)(scope);
// 改后
(0, import_dsh_client_ui_sidebar_documentpreview.apply)(scope, { office: { get: () => undefined }, excel: { get: () => undefined } });
```

`get: () => undefined` 让它回落到自己的默认值，行为与原版一致。

## 补丁二：client 的 inject 缺 `uiSession.sessionStatus`

0.2.3 的客户端上下文是严格注入的：没在 `inject` 里声明的子服务，一读就抛
`cannot get property "uiSession.sessionStatus" without inject`。面板 props 工厂里读了它，
但 `inject` 数组只有 `"uiSession"`，于是面板空白。

```js
var inject = ["conversation", ..., "uiSession", "uiSession.sessionStatus", "uiConversation", ...];
```

## 补丁三：宿主与客户端各有一份 POSIX 路径校验

插件用 `startsWith('/')` 判断项目目录是否绝对路径，Windows 的 `C:\...` 永远不满足，于是
「交给 AI」报「当前项目目录信息不完整，无法核对原生会话，请重新打开项目」。

同一段代码在**两个地方**各有一份：

1. 宿主 `src/session.mjs`（五处）；
2. 客户端 `dist/client.js` 里内联的同一段（中文以 `\uXXXX` 转义，直接搜中文搜不到）。

两处都要换成 Windows 也认的判断：

```js
const isAbsoluteProjectPath = p => typeof p === 'string'
  && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\]/.test(p));
const projectPathKey = p => {
  const s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(s) ? s.toLowerCase() : s;
};
```

`src/native-task-state.mjs` 里的 `workspaceRoot.startsWith('/')` 同理会把任务运行状态静默关掉，
一并换掉。

## 补丁四：项目注册表带 BOM 就整份读不出

`src/project-registry.mjs` 直接 `JSON.parse(readFileSync(file,'utf8'))`，Node 不去 BOM。
手改过 `~/.dsh/wtt-creation-workbench/projects.json`（比如用 PowerShell 的
`Set-Content -Encoding UTF8`）就会报「最近项目读取失败」。修法：

```js
const saved = JSON.parse(readFileSync(this.registryFile, 'utf8').replace(/^\uFEFF/, ''));
```

## 使用要点

「交给 AI」创建任务后，**把「任务控制 → 任务对话」保持打开**（或用「继续任务」推进）：
面板关掉时这一轮会被判定无人消费而中断（会话日志里 `turn/end reason: interrupted`），
只建任务不出内容。保持打开时，这一轮会跑完并给卡片写出新版本。

## 升级后

替换插件版本后按上面四条重打；先点「创作地图」看是否闪「没有注册」，
再试「交给 AI」看是否报「目录信息不完整」。
