# dsh-project-panel 开发笔记

面向 DSH web 端（`0.2.0-rc.2`）的工程面板插件。当前形态：**右侧栏的一个 tab**
+ 侧栏底部一个「工程」按钮。中间栏（会话 + 输入框）保持原样，绝不占用。

## 目录

```
dsh-project-panel/
  package.json          依赖只有给脚手架用的那 4 个（见下）；dsh.bundle.patch / dsh.client.platform = "web"
  cordis.patch.yml      insert: dsh-project-panel
  lib/index.js          host 半边：desktopProject/* RPC
  lib/client.js         client 半边：手写 ESM，改了刷新即生效
  lib/client.editor.js  ⚠ 构建产物（650 KB，CodeMirror 6）—— 不要手改
  src/editor.js         编辑器分片的源码，npm run build:editor 生成上面那个
  scaffold/             自带的平台脚本模板 + 规范（source-*.js / utils.js / package.json / AGENTS.md / AGENTS.global.md / project-rules.md / help.md）
  NOTES.md              这份笔记
```

### 仓库里**没有**的东西

开发时用过、但不进仓库的两个目录（`.gitignore` 里挡着，本地重新建也不会被提交）：

- `_dbg/lintprobe/` —— 24 个 `.mjs` 探针，是改这个插件时的**唯一回归网**。套路是
  「复制一份 `lib/index.js`，把 `const HANDLERS = {` 换成 `export`，再 import 真模块」；
  `scriptsui.mjs` / `runcallbacks.mjs` / `treemenu.mjs` / `pushbadge.mjs` 那类则是从
  `lib/client.js` 里**原文抠出** `renderScripts` / 回调 / `renderPushBadge`，喂一个假的
  `h` 再断言。**笔记里凡是写 `_dbg/lintprobe/xxx.mjs` 的地方，路径都已经不存在** ——
  留下的只是「当时怎么验的」和结论，要重跑得照描述重建那个探针。
- `_ref/` —— 两个第三方仓库的克隆，只用来对照原版实现：
  `gitee-dsh` ← `https://gitee.com/nblt_1/dsh.git`（`176afdc`）、
  `magical-src` ← `https://github.com/lzqzm/dsh-magical-lowcode-project.git`（`b5f5f20`）。
  笔记里 `_ref/gitee-dsh/plugins/dsh-desktop-project/lib/index.js:532-584` 指的是前者里
  那三个**还没移植**的 RPC：`projectSetProjectName` / `projectAssemblePreview` /
  `projectRenameEntry` —— 要接着做就按上面的地址重新 clone 一份。

  ⚠ 那个 `magical-src` 的地址要打折扣看：**这个仓库后来被改名成
  `https://github.com/lzqzm/dsh-project-panel`，内容也被本插件整体覆盖了**（commit
  `5deb8fa`）。当时 clone 的 `b5f5f20` 是它的前身 —— 一个 0.2.28 的旧版实现，
  git 历史里还在，想对照得 `git show b5f5f20:lib/index.js`。

（`_dbg/scriptbak/` 是平台脚本改造前的备份，连同 `_dbg/` 一起移除了；脚本本体在
`scaffold/` 里。）

装进 profile，两种装法：

```
dsh plugin --profile web add github:lzqzm/dsh-project-panel   # 从仓库装：市场能给一键更新
dsh plugin --profile web add <本仓库的绝对路径>                # link: 装本地这份：改代码即时生效
```

仓库名在 2026-10 从 `dsh-magical-lowcode-project` 改成了 `dsh-project-panel`；旧地址
GitHub 会 301 重定向，所以按旧名装过的机器照样能用，只是依赖里那行 spec 是旧字符串。

`link:` 安装不装传递依赖，所以**两个半边都不许 import 第三方包，也不许
import `@deepseek-ai/*`**（Node 从插件真实路径向上解析，够不到
`profile/node_modules`）。顶层 import 失败会打挂整个 profile。

`node_modules/` 里分两类，**运行时都不参与 host / client 的 import**：

- 构建期：esbuild + CodeMirror（编辑器代码已经打进 `lib/client.editor.js`）。
- 给**脚手架**用的：axios / archiver / form-data / unzipper。铺到新工作区的
  `source-*.js` 要 require 它们，但那边的目录里没有 `node_modules` —— 所以由
  `projectRunScript` 给子进程塞 `NODE_PATH=<插件根>/node_modules`（详见
  「空目录也能拉项目」一节）。`package.json` 里那个 `"//dependencies"` 注释键
  就是给未来的自己留的说明：这几个不属于本插件的运行依赖。

改了东西之后要做什么：

| 改了哪 | 要做什么 |
| --- | --- |
| `lib/client.js` | 刷新页面 |
| `lib/index.js`（host） | 重启 `dsh web` |
| `src/editor.js` | `npm run build:editor`，再刷新页面 |

## client 半边的硬约束

- 产物必须是 `window.__ModuleLoader__.load({ id: "<npm 包名>", factory: (require) => exports })`。
  `id` 必须逐字等于 npm 包名。
- **只能 require 这 9 个说明符**：`react`、`react/jsx-runtime`、`react-dom`、
  `react-dom/client`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-store`、
  `@deepseek-ai/dsh-client-ui-slots`、`@deepseek-ai/dsh-client-ui-primitives`、
  `@deepseek-ai/dsh-client-ui-dockkit`。其他说明符运行时直接抛错。
- 具名导出 `apply` 与 `inject`，**没有 default export**。`inject` 是 cordis
  服务键数组。
- 所有注册都走 `slots.inject(key, () => slots.register(...))`，让 disposer
  落在本插件 fiber 上。
- **不能在模块体做副作用**：整个文件只定义函数并调用一次 `load()`。
- **绝不注册 `root` scope 的 slot**（`sidebar` / `main` / `rightbar` /
  `shell.overlay` / `shell.leading`）：single 且被 shell 独占，注册会 shadow
  整个 AppFrame。

## 右侧栏 tab 的注册（两段式）

**第一段**——`ctx.sidebarRightTabs.register(definition)`，声明这个类型是
什么。契约见 `@deepseek-ai/dsh-client-ui-sidebar-right/lib/types/client/tab-registry.d.ts`：

```ts
interface SidebarRightTabDefinition {
  id: string;                 // 实现身份，唯一；body/title 在这个 key 下注册
  kind: string;               // 类型判别符
  multiple?: boolean;         // 省略 = 每个 pane 只保留一个页面
  keepMounted?: boolean;
  patterns?: readonly string[];   // 资源地址 glob；页面类型省略
  priority?: 'extension' | 'builtin' | 'fallback';   // 默认 extension
  canOpen?: (address: string) => boolean;
  title: (address: string) => string;
  guide?: readonly { id: string; order: number; title: () => string;
                     description?: () => string; icon?: ComponentType }[];
}
```

- 一个 kind 可以同时有一个 `builtin` 和一个 `extension`，**extension 生效**。
- 同一 band 内重复注册、或 id 重复 → 抛错。
- 默认页规则：恰好一个 guide 入口时直接打开该页；0 个或多个时打开引导页。
- 布局存 `localStorage` 键 `dsh.sidebar-right.v1.<sessionId>`。

**第二段**——正文注册进 keyed 席位：

```js
slots.inject("sidebar.right.pane.tab", () =>
  slots.register({ name: "sidebar.right.pane.tab", key: id }, Body));
```

`sidebar.right.pane.tab` 的 `children` 声明在 `ui-sidebar-right` 里带了
`inject: { hooks: { tabInfo: tabInfoFactory } }`，所以**正文组件自动收到
`useTabInfo` prop**，无需自己 inject。`useTabInfo()` 返回：

```js
{ sidebar: { expanded, fullscreen },
  panel:   { id },
  tab:     { ...record, visible, navigation, signal, actions, refreshShortcut } }
```

`tab.actions` 有 `openResource(address, options?)` / `openTab(kind, options?)`
/ `close()` / `bindCommands(commands)`。

**打开 tab**：`ctx.sidebarRight.openTab(kind, options?)`（跨插件服务面，
`lib/types/client/service.d.ts` 的 `ISidebarRight`）。**同一步会自动展开
右侧栏**——"content the user cannot see is not opened"。

## 文件预览怎么走

点文件时把绝对路径折成 `dsh-resource://file/session/<sessionId>/<相对路径>`
交给 `tab.actions.openResource(...)`，官方 `dsh-client-ui-sidebar-documentpreview`
接管渲染（高亮、折行、图片、Markdown）。地址构造逻辑抄自
`@deepseek-ai/dsh-client-ui-sidebar-files/lib/client.js` 的 file-address 段：

```js
const FILE_ADDRESS_PREFIX = "dsh-resource://file/";
encodeSegment = (s) => encodeURIComponent(s).replace(/%3A/gi, ":");
encodePath = (p) => p.split("/").map(encodeSegment).join("/");
```

一定要带 `//`：`new URL("dsh-resource://file")` 会把裸 `file` 当主机名丢掉。

## host 半边的 RPC

走 `connection.fetch.register`（认证 Fetch 路由，与 `/api/agent-preset.export`
同机制），**不需要 `@deepseek-ai/dsh-typert-protocol`**：

```
POST /api/desktopProject/<method>
body: { type: "client-request", rpcId, method: "desktopProject/<method>",
        payload: { args: { ...} } }
resp: { ok: true, value } | { ok: false, error: { code, message, detail } }
```

已实现（共 18 个）：
`listProjectWorkspaces`、`listProjectEntries`、`projectReadFile`、`projectWriteFile`、
`projectCreateEntry`（可带 `content`，见下面的模板一节）、`projectRenameEntry`、`projectMoveEntry`、`projectDeleteEntry`、
`projectSearchEntries`、`projectGrepFiles`、`projectLint`（见「推送前静态校验」一节）、
`projectPushStatus`（会连校验一起算，见「徽章上的校验计数」一节）、
`projectMarkPushed`、`projectResetPushState`、
`projectListScripts`、`projectRunScript`、`projectRunScriptPoll`、`projectRunScriptStop`
（后四个见「『脚本』页签」一节）。

**曾经有过 `projectCopyEntry`**（连同 client 的复制 / 粘贴一起在 2026 年那轮被撤掉了）。
它当时是 `projectMoveEntry` 的复制版，唯一区别是重名不报错、靠 `freeName()` 往后找空位
（`a.txt` → `a (2).txt`），目录用自写的 `copyTree()` 递归、**不用**实验性的 `fs.cp`。
要恢复的话按这个形状写回去，注意 `copyFile` 的 import 也已经一起删了。

**路由是一次性注册的**：`apply()` 里按 `Object.keys(HANDLERS)` 建表挂上去。
所以往 `HANDLERS` 里加 RPC 之后**必须重启 `dsh web`**，光刷新页面拿到的还是旧路由 ——
症状是新 RPC 返回 `HTTP 404`，而旧的照常能用。

**连通性自检**：拿一个已注册工作区内的路径调 `listProjectEntries`；报
`path-outside-workspace` 就说明路由通了（这是应用层错误，不是 404）。

## 路径边界

一切路径必须落在 `ctx.workspaceRegistry.list()` 给出的某个工作区内，否则抛
`path-outside-workspace`。比较前统一分隔符并在 win32 上转小写。
`projectWriteFile` 额外禁止把工作区根当文件写。

**所以用户的工程目录必须先在 DSH 里注册成工作区**，否则面板看不见它。

## 环境事实

- host RPC 或 client bundle 改动后**必须重启 `dsh web`**；`dsh` CLI 没有
  reload 子命令，client 插件清单在启动时固化。
- 真实安装路径前缀（**不在 `profiles/web/node_modules` 下**）：
  `<pnpm 全局目录>\…\.pnpm\@deepseek-ai+dsh-web-app@<版本哈希>\node_modules\@deepseek-ai\`
- profile 备份：`<用户目录>\.dsh\profiles\web\package.json.bak-before-project-panel`、
  `cordis.patch.yml.bak-before-project-panel`。

## 走过的弯路（别再踩）

1. **注册 `main` + `sidebar.panellist`** → `ctx.layout.selectPanel(id)` 把中栏
   整块换成插件面板，用户的会话和底部输入框全没了。
2. **注册 `shell.overlay` 做浮层** → `dsh` 的 overlay 层级里 `position: fixed`
   不可靠，主区被挤窄；窄浮层里树 300px + 详情区只剩 20px，文件基本没法看。
3. **用 `ctx.remote.$mount`** → 要走构建期生成的 typed contribution，运行期
   手写不出来，真实浏览器里以 `descriptor.parameters is not iterable` 崩掉。
   必须走 fetch 信封。
4. **手写 `git clone` 上游桌面端插件直接装** → 上游锚 `0.1.2-alpha.5`，且
   `dsh-agent-presets` 在 0.2.0 已改名 `dsh-agent-preset-registry`。

## 输入框引用（工程树 → `@` 引用）

树里每个条目（文件、目录都有）行尾一个「引用」按钮：点它把一条引用 token 插进
会话输入框。走官方输入面，**不要自己注册 `@` source**（会和官方
`dsh-client-ui-reference` 抢同一个 trigger，同 trigger 重复注册直接抛错）：

```js
const span = inputActions.captureInsertion();   // 带 draftRev 做 CAS
inputActions.insertText(text, span);            // 一个撤销步
```

`inputActions` 由 ui-conversation 通过 `ctx.uiSession.provide({ props: ["inputActions"] })`
登记（`dsh-client-ui-conversation/lib/client.js:18126-18142`），再经 `UiSession.adapter`
按 scope 自动注入到**所有 session scope 的 slot 组件**，`sidebar.right.pane.tab`
就在其中 —— 不必在 `slots.register` 里声明 inject。取不到时退到剪贴板 + 提示。

**格式逐字照抄官方 grammar**（`dsh-client-ui-reference/lib/client.js:17-23` 的
`formatFileMention`），否则装饰匹配不上、显示成普通文本：

- 目录补尾斜杠：`@src/`
- 含空白走引号：文件 `@"a b.ts"`；目录 `@"a b/`（**故意不闭合**，光标停在下钻位）
- 含控制字符或 `"` → undefined，放弃插入

**路径基准必须是会话工作目录**（`useSessions((s) => s.byId[sessionId]?.cwd)`），
与官方文件树、预览地址同一个根。改用面板自己选的目录当基准，一旦两者不同，
预览地址就退化成带盘符的绝对路径 → 「文件不存在，可能已被移动或删除」。

实测：目录引用同样被渲染成蓝色可点击芯片 ✓

**「引用 / 查看源码」两个入口必须同判据。** 行尾那两个小按钮（「源码」「引用」）和
右键菜单里同样的两项，用的是同一套判断：

- 「查看源码」只给文件（目录没有源码可看，走进编辑器只会弹「无法预览」）；
- 「引用」不给工作区根（引一个根没有意义）—— 判据就是
  `relativeUnder(cwd, entry.path) !== ""`，和行尾按钮**一模一样**。

用户提过「右键的时候把引用和查看源码也放进去吧，这样子更方便操作」—— 右键是这类
面板里最顺手的入口，但复制一份逻辑就等于埋一个分岔点：哪天行尾改了判据、菜单忘了
改，用户看到的就是「按钮有、菜单里没有」。所以两处共用同一个 helper、同一个判据，
`treemenu.mjs`（27 项）专门钉这条 —— 文件菜单 8 项、目录菜单 7 项、工作区根既无
「引用」也无「查看源码」、空白处只剩新建 + 推送状态那几项。

菜单位置：文件在「新建文件 / 新建文件夹」之后、「编辑」之前（**读在改前面**）；
目录在「新建文件 / 新建文件夹」之后、「推送前校验」之前。

## 源码页签与多标签

面板只有两个页签：**文件树** / **源码**（`view` 状态）。源码页签里可以**同时开多个
文件**，顶部一条标签条来回切 —— 状态是数组：

```js
const [shots, setShots] = useState([]);   // { mode, status, path, name, content, error, withBody, anchor, focus, dragging }
const [shotAt, setShotAt] = useState(-1); // 当前标签下标，-1 = 一个都没开
const snippet = shotAt >= 0 && shotAt < shots.length ? shots[shotAt] : null;
```

- `mode: "code"` —— 选行视图，拖选行区间引 `@文件 L起-止`。
- `mode: "edit"` —— 面板内文本编辑器，带「写回」。**现在有主动入口了**
  （见下面「面板内编辑文件」）；它最初只是委托官方预览器失败时的兜底
  （工作区外的文件，或组件拿不到 `tab.actions`）。
- `setSnippet(updater)` 保留成原单例 setter 的形状（改当前标签，传 `null` 关掉它），
  拖选、勾选、编辑器输入这些调用点不用挨个改。
- `patchShot(path, patch)` 按路径改标签：`projectReadFile` 回来时下标可能已经被挪过。
- 关掉标签后由一个 effect 把 `shotAt` 夹回合法范围；一个都不剩就退回文件树。
- 换工程目录（`dir` 变）时所有标签作废 —— 它们记的是旧根下的相对路径。

### 行号引用

`insertRange()` 取 `Math.min/max(anchor, focus)` 算出 `L12` 或 `L12-25`，拼成
`@相对路径 L12-25 ` 一次插进输入框。勾了「带行内容」还会把这几行的原文贴成代码块 ——
只给行号的话，官方引用芯片投喂的是整份文件，AI 得自己数行，常常数不准。

**拖出去的行号以浏览器原生选区为准**（`selectionLines()`），不是我们记的 `anchor`：
先拉选区、再按住选区往外拖时，那次 `mousedown` 会把 `anchor` 重置，只有原生选区
还留着真实范围。所以行上**不能**加 `userSelect: none`。

## 状态保持（两处坑）

1. **tab 注册必须写 `keepMounted: true`。** 点树里的文件会把当前 tab 换成官方
   documentpreview，切回「工程」时如果组件已被卸载，展开的树、拉过的层级、
   所有源码标签全部归零。默认（省略）是**不**保活。
2. **每个工程目录各留一份浏览状态**（`dirStatesRef`，key 是 `dir`）。
   换目录时先把当前这份存进去，再看新目录有没有缓存 —— 有就直接接上，
   没有才清空重拉。没有这层缓存的话，切到工作区 B 再切回 A，A 的树和
   源码标签都会被重置。

`dirStatesRef` 的存取放在监听 `dir` 的 effect 里，并且**靠 `prevDirRef` 判断
是不是真的换了目录**：`loadLevel` 换身份也会让 effect 重跑，那种情况必须原样返回，
否则会把用户刚展开的状态又覆盖回缓存里的旧快照。

## 文件的增删改 + 移动

树里**没有任何新建按钮**，一律右键：目录上右键建在它**里面**，文件上右键建在它**旁边**，
空白处右键算工程根。菜单项 = 新建文件 / 新建文件夹 / 重命名 / 移动到… / 删除
（后四项只在条目上出现）。
重命名和删除另有键盘入口（`F2` / `Delete`，见下面的「键盘导航」），
但**菜单仍然是唯一能新建和移动的入口**。

```js
onContextMenu: (event) => { event.preventDefault(); openMenu(event, entry); }
```

- 新建的**输入行长在目标那一层的开头**（`renderLevel` 里按 `newAt.parent === path` 插一行），
  不再有顶部工具条 —— 工具条那种全局入口在多级目录下根本看不出会建到哪个文件夹。
- 菜单用 `position: absolute`、坐标相对 `CSS.body`（`bodyRef`），**不要 `fixed` + `clientX`**：
  外层一旦有 transform 就会偏。贴底时把 `y` 往上顶，免得被面板裁掉。
- 关菜单用 **window `mousedown`（capture）监听**：命中 `menuRef.current.contains(target)` 放过，
  点别处关掉。菜单项自己的 `onClick` 在 `mousedown` 之后跑，所以不会误关。
- 右键**收着的**目录也要先 `setExpanded` 展开，否则输入行没地方长。
- `renderTree` 的未就绪 / 报错 / 空目录三个分支也套同一层带 `onContextMenu` 的容器 ——
  空目录里一行都没有，不然连新建都点不到。

### 新建文件时的模板（`templateFor`）

新建文件会按扩展名套一份骨架 —— 表放在 **client**（`lib/client.js` 的 `FILE_TEMPLATES`），
**不是 host**：它是纯静态数据，为它加一个 RPC 不值当。

判据是**文件名最后一个点之后**那段：`lastIndexOf(".") > 0` 且不是结尾的那个点。
所以 `.env` / `.gitignore` 这类「点开头、后面再没有点」的整名不算扩展名，和 host
`freeName()` 判「有没有扩展名」是同一个口径；扩展名一律 `toLowerCase()` 比（`UPPER.HTML` 也认）。
表的值可以写成**函数**，参数是去掉扩展名的文件名 —— `.md` 拿它当一级标题：`README.md` → `# README`。

**内容跟创建放在同一次写里**：`projectCreateEntry` 多了一个可选 `content`，client 挑好模板当
第 4 个实参传过去（没命中传 `""`，就是原来那个空文件）。**不要改成「建完再补一次写」** ——
中间会留下一个空文件，文件监视器和 git 都会看到两次写入，补内容那一步失败时还多出一个
本不该存在的空壳。

目前有模板的扩展名：`html`/`htm`、`vue`、`json`、`sh`/`bash`、`svg`、`md`/`markdown`。
其余一律空文件 —— 模板该省掉的是「每次都得敲的那几行」，**不要为了凑数往里塞写上去
就会被删掉的样板**。

### 移动 / 拖拽整理

两种入口，都落到同一个 `moveEntry(path, parent)`（`path` 是**源的那一条**，`parent` 是**目标目录**，不是目标全路径）：

- 右键「移动到…」→ `setMoveList(entry.path)` 进模式，之后**点哪儿就是搬到哪儿**，Esc 或提示条上的
  「取消」退出。顶栏下面会出一条提示条 —— 进了模式却不提示的话，接下来每一次点击都变成搬家，
  用户只会以为面板坏了。
- 直接把行拖到目标上松手。树行 `draggable`；目录行和文件行都是 drop 区（拖到文件上算落到
  它的父目录），行之间的空隙落到工作区根。

**`dataTransfer.getData` 在 `dragover` 里读不到** —— 浏览器只在 `drop` 时才允许读。所以拖拽中的
源路径另存 `dragPathRef`（`useRef(null)`），`dragover` / `drop` 都只看它；`drop` 时用
`{ path: src, name: baseNameOf(src) }` 现造一个最小 entry 就够了。

搬到别处之后有两件事必须跟着做，漏一个都是 bug：

1. **刷新源和目标两边的层级**（`loadLevel(here)` + `loadLevel(parent)`）。只刷一边的话，旧位置
   会留下一行幽灵：盘上已经没了，界面上还挂着。
2. **`remapShots(from, to)`** —— 把开着源码标签的路径前缀换掉，连同 `editorViewRef.current.path`。
   不换标签还挂在旧路径上，点「写回」会往一个不存在的位置写，重则把文件在**旧地方重新创建出来**；
   不换 ref 则挂载 effect 会以为「换文件了」而销毁重建，内容还在（`setSnippet` 改的本来就是
   `shots`），但滚动位置和撤销栈全丢。

host 侧 `projectMoveEntry` 的拒绝理由：目标不是目录、目标已存在（`already-exists`）、把目录搬进
它自己里面（`bad-target`）、搬工作区根、跨盘符（`EXDEV` → `cross-device`）。最后一条是
`fs.rename` 的硬限制，Windows 上换盘符一定撞上，只能提示没法绕。

### 键盘导航

| 键 | 作用 |
| --- | --- |
| `↑` `↓` | 上下走行（光标还没落过时：`↓` 从第一行、`↑` 从最后一行起） |
| `Home` `End` | 跳到首 / 末行 |
| `Enter` | 目录展开/收起；文件打开（和点击一致） |
| `→` | 展开目录。文件不响应，**不白吃这个键** |
| `←` | 展开着的目录收起；已经收着的（或文件）跳到父目录 |
| `F2` | 行内改名（复用右键那套 `editPath` / `editName`） |
| `Delete` | 删除 —— 走 `removeEntry`，目录仍会弹确认 |

**监听挂在 `window` 上，不给树加 `tabIndex`。** 树行是普通 `div`，要让它收焦点就得
「先点一下、再按键」，手感很别扭。改成「只要焦点不在输入类元素里就接管方向键」：
`INPUT` / `TEXTAREA` / `SELECT` / `isContentEditable` 一律不插手 —— 最后一条正好把
CodeMirror 也算进去了，在编辑器里打字不会触发导航。另外带 `alt` / `ctrl` / `meta` 的组合键
直接放行，不抢系统的。

**行上挂了 `data-path` / `data-kind` / `data-name`**，键盘处理按 DOM 顺序
`querySelectorAll("[data-path]")` 捞可见行，再从属性反查这一行是什么。不遍历 `nodes` 查表 ——
DOM 顺序天然就是「展开树从上到下」的顺序，省一次查表也省一类不同步的 bug。
`host.offsetParent === null` 用来兜「切到源码页签、树被藏起来了」这种情况。

**`cursor` 和 `selected` 是两份 state，不能合并。** `selected` 是「当前打开的那个文件」
（写回、标签都认它），`cursor` 只是键盘走到哪儿了 —— 合并的话上下走一圈就会顺手把开着的
标签全换掉。三种行高亮也因此能同时存在、互不打架：

- 整块底色 = `selected`（打开中）
- 虚线轮廓 = `dragOver`（拖拽落点）
- 左侧内阴影 = `cursor`（键盘光标）

光标失效的四个口子都补了：切工作区（`setCursor(null)`）、删除、改名（指向的路径已经不存在了，
按方向键会找不到它）、移动（跟着 `moved` 走）。漏掉不崩 —— `paths.indexOf(cursor)` 返回 -1，
`↓` 从头、`↑` 从尾重新开始 —— 但光标会在视觉上凭空消失。

### 首屏卡在「读取中」

`prevDirRef` 必须从 `null` 起步：

```js
const prevDirRef = useRef(null);   // 写成 useRef(dir) 就完了
```

写成 `useRef(dir)` 时，首屏那次 effect 里 `prev === dir` 当场 return，
**第一次请求永远发不出去**，树一直停在「读取中」，非要点一下打开 / 刷新才行。

## 搜索：文件名 + 文件内容（顶栏那个输入框）

顶栏原来是「工作区下拉 + 路径输入框 + 打开」三件套，已撤掉 —— 工作区就是会话
目录，没得选也不用选；真正麻烦的是树只能一层层点。现在顶栏是：

```
[ 搜索… ] [文件名] [内容] [清空] [刷新]
```

两个模式不是自动降级的，用户按 `文件名` / `内容` 自己选（选中态 = `CSS.modeOn`）。
**理由是代价差一个量级**：文件名搜索只翻目录，内容搜索要真读每个文件；
自动降级会让「怎么突然卡了两秒」变得无法解释。

### 文件名模式（`projectSearchEntries`）
- **host RPC** `projectSearchEntries({ path, query })` → `{ hits, truncated }`，
  每项 `{ name, relPath, path, kind, score, hidden }`，已按 `score` 降序排好。
- **打分是子序列匹配**（`fuzzyScore`，host 侧 `lib/index.js`）：needle 的字符按顺序
  出现在**相对路径**里就算命中，不要求连续 —— `dsprjp` 能命中
  `dsh-project-panel/lib/client.js`。加分项：连续命中（streak）、命中位置靠前、
  整条路径短。实测 `clientjs` 让 `lib/client.js`(98) 排在 `lib/client.editor.js`(95) 前面。
  打分对象是 `relPath` 而不是文件名，所以带目录的关键字（`libcli`）也能用。
- 上限 `MAX_SEARCH_HITS = 200`；超了返回 `truncated: true`，client 提示写细关键字。

### 内容模式（`projectGrepFiles`）
- **host RPC** `projectGrepFiles({ path, query, ignoreCase })` →
  `{ hits, files, matched, skipped, truncated }`。`hits` 每项
  `{ name, relPath, path, line, column, text }`，`line` / `column` 都是 **1 基**。
- **纯字面量匹配，不做正则**：用户十次有九次找的是一段普通文本，让正则悄悄吃掉
  `(` 或 `.` 反而更难解释。`ignoreCase` 默认 `true`（client 固定传 `true`）。
- **`text` 会从左边切一段**（`clipLine`）：命中列号超过 80 时从 `hitAt - 60` 开始截
  200 字符，两头补 `…`。`line` / `column` 仍是真实位置，只有展示被裁了 ——
  不然命中在长行尾部时预览里根本看不见命中本身。
- **二进制靠嗅 NUL 判断**（`looksBinary`）：只看前 8 KB（`BINARY_SNIFF_BYTES`）。
  按扩展名列白名单永远会漏，而图片 / exe / 压缩包一读一个准。
- 上限：`MAX_GREP_HITS = 400`、`MAX_GREP_FILES = 3000`、
  `MAX_GREP_FILE_BYTES = 512 KB`（超了算 `skipped` 而不是 `truncated`）、
  `MAX_GREP_LINE_CHARS = 200`。摘要行会报「读了 N 个文件，M 个文件命中 K 行，
  跳过 X 个（太大或是二进制）」，所以被跳过的量用户看得见。
- **client 侧渲染是「文件 → 行」两层**（`renderGrepSearch()`）：文件名占一行、
  右侧标「N 行」，命中行缩进挂在下面（行号右对齐 + 等宽字体的 `text`）。
  同一文件连续的行合并成一组，省掉重复文件名。
- **点命中行（或那个文件行尾的「源码」按钮）→ `openGrepHit(entry, line)` →
  `openLocal(entry, "edit", line)`**：在**面板自己的编辑器**里打开，并落在那一行。
  这里故意开 `"edit"` 而不是 `"code"`（选行视图）—— 选行视图的行是它自己渲染的，
  接不了「滚到第 N 行」；编辑器分片从 0.2.0 起认 `line`。看命中行本来也要语法高亮。
  早先这条路走的是 `revealHit` → 官方预览器的 `params.line`（跳到右侧栏去），
  在面板里搜完却要跑别处看，很别扭，所以换掉了。**文件名模式点文件行仍是 `revealHit`。**
- **`params.line` 是 1 基**（`dsh-api-workspace-files/lib/types/client/types.d.ts:14` 原文：
  “1-based line to scroll into view; absent leaves the position alone”），
  `openFile(entry, line)` 就是往那里塞的。`openShotTab(entry, mode, line)` 的 `line`
  同样 1 基，落到 shot 的 `caret` 字段上，只影响滚动位置，和选行引用的 `anchor`/`focus` 无关。

### 两边共用的部分
- **遍历是同一个 `walkWorkspace(root, visit)`**（host 侧）：DFS，跳过
  `SEARCH_SKIP_DIRS` 和符号链接，`visit` 返回 `false` 就**立刻停整棵树** ——
  两个调用方都靠它实现「命中到上限就收工」。`relPath` 一律 `/` 分隔。
  改遍历规则只改这一处。
- **跳过重目录**：`SEARCH_SKIP_DIRS` = node_modules / .git / dist / build / release /
  out / coverage / target / \_\_pycache\_\_ / .venv / venv / .next / .nuxt / .cache。
  不跳的话一个前端工程动辄几万条，面板会卡好几秒。递归深度 `SEARCH_MAX_DEPTH = 12`。
- **client 侧**：输入 250 ms 防抖（每敲一个字全量扫盘会卡手），`search` 非空时
  `renderTree()` 改道 `renderSearch()` / `renderGrepSearch()` —— 搜索结果和树是
  两套视图，不混着显示。文件名模式的行显示 `relPath`（命中可能在任意深度，
  只给文件名认不出是哪个），点目录就地展开、点文件直接打开，行尾的「源码 / 引用」
  和右键菜单与树行完全一致。
- **切模式时清掉对面那份结果**（`setGrep(null)` / `setSearchHits(null)`），
  否则旧结果会在新模式的渲染分支里短暂闪一下。
- **没有手动切换工作区的入口，这是故意的**：面板的根跟着**会话的 cwd** 走
  （`useSessions((s) => s.byId[sessionId]?.cwd)`），换会话就是换工作区。
  曾经加过「空白处右键列出工作区」，用户明确否掉了 —— 和切会话重复，多一个入口
  只会让人猜哪个才是生效的那个。`workspaces` 状态、`listProjectWorkspaces` 调用、
  `switchWorkspace()` / `CSS.select` 一并删干净。**别再往菜单里加回来。**
- 删掉 `draft` / `openDir` / `workspacePicker` 后**记得搜一遍残留引用**：
  `setDraft(cwd)` 还挂在 cwd 那个 effect 里，漏掉就是运行时错误。
- `walkWorkspace` 的 `visit` 允许是 async（内容搜索要 `await readFile`），
  内部统一 `await visit(...)` —— 同步函数也一样能用。

## CodeMirror 编辑器（分片，全插件唯一有构建步骤的一块）

编辑态默认是内置 `<textarea>`。语法高亮和多光标来自 **CodeMirror 6**，但它没法直接
`import` —— client 半边是经典 script，只能 `require` 宿主给的那几个固定模块，别的一律报错。

办法是**分片**：宿主支持 `require.async("./xxx.js")` 去取同一插件目录下的另一个 js 文件
（官方 `dsh-client-ui-sidebar-documentpreview` 就是这么把 pdf / excel 拆出去的）。

- `src/editor.js` 是分片源码，`npm run build:editor`（esbuild `--format=iife --minify`）
  打包成 `lib/client.editor.js`，**650 KB，按需加载**。
- 主文件这边：`useEffect` 里 `require.async("./client.editor.js")` 拿到 `mod`；
  再调 `mod.createEditor(host, { path, doc, line, onChange })`，返回
  `{ getValue, setValue, revealLine, focus, destroy }`。
- **`line` / `revealLine`（分片 0.2.0 加的）**：`line` 是打开时要落到的 **1 基行号**
  （0 / 缺省 = 停在开头），`revealLine` 是给已经挂着的实例挪光标。两者都只动 selection、
  不动 doc，所以「跳过去看一眼」不会触发 `onChange`（不该被记成一次编辑）。行号越界会夹到
  `[1, doc.lines]`，不抛。搜索命中跳行就靠它，见上面「搜索」一节。
- **改了 `src/editor.js` 就把 `VERSION` 也往上抬一格**：宿主按 `?rev=` 取分片文件，
  版本号不动时浏览器可能还在用旧缓存，而弹窗里显示的就是这个号。
- **主文件仍然是手写的**，改了刷新页面就生效；只有编辑器这一块要重跑 `npm run build:editor`。
- 拉不到分片（没打包 / 路径错）就退回 textarea，编辑本身不受影响 ——
  `editorMod.status === "error"` 时界面上会写一行原因。
- **实例生命周期得自己管**：CodeMirror 是命令式的，`editorViewRef` 里握着当前实例；
  换文件、切回选行视图、面板卸载，都要先 `destroy()`，否则会往同一个容器里叠 DOM。
  但**同一个文件里换落点别重建实例**（会丢滚动位置和撤销栈），调 `revealLine` 即可；
  `editorViewRef.current.caret` 记着已经跳到第几行 —— 这个判断不能省，否则每次
  `setSnippet`（打字时每个键都会触发）都会把光标拽回那一行。
- `CSS.editorHost` 必须是「高度确定的 flex 列」（`flex:1` + `minHeight:0` + `flexDirection:column`），
  因为 CM 用 `height: 100%` 撑满、内部自己滚。光给 `flex: 1` 它撑不开。
- 分片里用的是 `codemirror` 包的整个 `basicSetup`，再按扩展名叠
  javascript / typescript / html / css / json / markdown / python。
- **不要图省事把分片内联回主文件**：那样每改一次面板代码都得重新打包，等于把
  「改完刷新就生效」的手感换掉了。

### 0.3.0：手感对齐 VSCode（明暗自适应 + Tab 缩进）

轮子早就是 CodeMirror 6 了，问题出在**配置**：`basicSetup` 只管「功能存在」，
不管「看起来像不像个正经编辑器」。这一版补的就是这一层。

- **明暗不靠 JS 猜**。宿主 `dsh-client-ui-theme/lib/index.js` 里是
  ``return `${light}@media(prefers-color-scheme:dark){${dark}}` `` —— 所有
  `--dsw-alias-*` 变量挂在 `body` 上，深色那套包在 `@media (prefers-color-scheme: dark)`
  里。所以分片里也照这个来：**界面骨架用 `--dsw-alias-*`，语法 token 用自建的
  `--dsp-code-*` 并同样给两套值**（`TOKEN_CSS` 注入到 `<head>`，带
  `data-dsp-editor-tokens` 标记，幂等）。系统一切深色，编辑器立刻跟着变，不需要监听、
  不需要重渲染，也不用去读 `getComputedStyle` 算亮度。
- **`indentWithTab` 必须自己加**：`basicSetup` 不含它，缺了之后按 Tab 是把焦点
  移出编辑区 —— 这是「手感差」里最劝退的一条。配 `EditorState.tabSize.of(4)`。
- **搜索面板（Ctrl+F）要重上色**：CM 默认那套 `.cm-panel.cm-search` 在深色底上
  基本看不见，`panelTheme` 里逐个改了输入框、按钮、标签的底色与边框。
- **`scrollPastEnd()`**：滚到文件末尾还能再往下留一屏空白，视线不用贴着底边。
- **字号 / 行高**：12px / 1.55 → **13px / 1.6**。分片、选行视图（`CSS.lines`）、
  textarea 兜底（`CSS.editor`）、只读整文件（`CSS.code`）四处必须一致，否则在
  同一面板里切换视图会看到字距跳动。`lib/client.js` 里为此抽了一个 `MONO` 常量
  （`var(--dsw-font-mono, …)`），和脚本输出那两处已经用上的写法对齐。
- **只读视图跟着一起改**：`CSS.gutter` 从 `opacity: 0.45` 换成
  `color: var(--dsw-alias-label-tertiary, …)` —— opacity 会把行号连同底色一起变透明，
  底下的选中行高亮透出来就发灰；`CSS.lineOn` 加一条
  `box-shadow: inset 2px 0 0 0 var(--dsw-alias-brand-primary)`，和 CM 的 `activeLine`
  一样，一眼看出「现在是这行」。
- 分片 `VERSION` 0.2.0 → **0.3.0**，产物 650 KB → **650 KB**（`@codemirror/commands`
  的 `indentWithTab` 和新的主题 CSS 都在这一截增量里）。

### 0.3.1：折叠（两处，一处是 CodeMirror，一处根本不是）

**只读源码区不是 CodeMirror**。`snippet.mode !== "edit"` 走的是 `renderCodeBody()` 手写的
行列表（`CSS.lines` / `CSS.line` / `CSS.gutter` / `CSS.lineText`），所以它从来就没有折叠 ——
在分片里加 `foldGutter()` 对它一点用都没有，用户看到的「折叠没做」指的是这里。

- `lib/client.js` 里加了个纯函数 `foldRanges(lines)`：**只看缩进**算块，不去配对括号 ——
  同一个视图里混着 HTML / JS / JSON / CSS，括号在字符串和注释里到处都是，配对只会更错。
  两条规矩：① 空行归上一块（常见于分段注释之间）；② 块尾那个**同缩进的**闭合行
  （`}` `]` `)` `</div>`）一起收进来，判据是 `indents[j] === indents[i]` + `/^(?:\s*[}\]\)]|\s*<\/)/`
  —— 少了这个同缩进判断，内层块的每个闭合行都会被外层吞掉，整页每行都多画一个标记。
- 折叠状态存在 `snippet.folded`（**每个文件各记各的**，切换标签不串），行尾显示
  `⋯ N 行`。渲染时行号仍然是真实行号 —— 所以**折叠不影响「引用这段」**：拖选得到的
  `@文件 L9-13` 依然是原文件里的 9 到 13 行，中间被折掉的行本来就该算在这个区间里。
  （我一度以为会失灵，用户实测证伪。）
- CodeMirror 那边本来就有折叠（`basicSetup` 含 `foldGutter()`，它返回的最后一个元素就是
  `codeFolding()`，`foldKeymap` 也在）。真正的毛病是**标记看不见**：
  `foldGutterDefaults` 的 `openText` 是 `"⌄"`（U+2304），这个字形在 ui-monospace / Consolas
  这类等宽字体里普遍没有，浏览器就画个空白。CSS 里把 `.cm-foldGutter span` 的字体换成
  `system-ui` 栈 + 提亮 + hover 品牌色即好；`.cm-foldPlaceholder` 另给了深色配色
  （默认 `#eee` 白底在深色主题里像贴了张白纸）。
  **不能为了加折叠再 `foldGutter()` 一次** —— 会渲染出两条 gutter。
- **最贵的坑（症状极具欺骗性）**：语法配色表里写了 `tags.selfName`，而 `@lezer/highlight`
  只有 `tags.self`。`HighlightStyle.define` 是**模块顶层**执行的，`tagHighlighter` 里
  `map[tag.id]` 拿到 `undefined` 直接抛 `TypeError`；于是整个分片没走到
  `window.__ModuleLoader__.load(...)`，宿主只报
  `bundle …/client.editor.js?rev=… loaded without registering "dsh-project-panel/client.editor.js"`，
  面板静默退回内置 textarea —— 表现是「编辑模式下不能折叠」，跟折叠功能本身毫无关系。
  三条后续：① 名字改成 `tags.self` 并归到关键字那组；② `TOKEN_SPECS` 建完统一
  `filter(tag => tag != null)` 一遍，写错顶多不上色、不会再拉垮整个编辑器；
  ③ 探针把 `src/editor.js` 里所有 `tags.xxx` 与真对象对一遍（先摘注释，否则注释里的
  例子会被当成真的用到）。
- **验证分片是「能注册」而不只是「能解析」**：`node --check` 对这种情况毫无反应。办法是
  在 Node 里开个 sandbox，给个假的 `window.__ModuleLoader__.load`，把产物 `runInContext`
  执行一遍 —— 抛错会带可读栈，没抛错就能看到 `id / chunk / factory` 三件套。打包时加
  `--minify=false` 再跑一次，栈里就是源码行号而不是第 11 行第 64029 列。
- 顺带记两条 PowerShell 老坑（这一轮又踩了）：`Get-Content -Raw` 按 ANSI 解码，会把
  `⌄` `›` 读坏；`[System.IO.File]::ReadAllText('.\x.md', …)` 的相对路径按**进程**当前目录
  解析，不是 `cd` 之后的目录，要用绝对路径。

## 面板内编辑文件

点**文件名**走的是官方预览器（只读，它没有写回接口）。要改内容有两条入口，最终都落到
`mode: "edit"` 的标签：

- 树里点「源码」→ 只读视图 → 工具条上的 **「编辑」**（进去后工具条上有 **「选行」** 切回只读）
- 文件行**右键 → 编辑**（直接开成编辑态）

编辑态默认是一个 `<textarea>`（`CSS.editor`：等宽、`flex: 1`，靠 `CSS.detail` 的
`flex-direction: column` 撑满），分片就绪后换成 CodeMirror。
**「写回」** 调 `projectWriteFile`，**Ctrl/Cmd+S** 等价（CM 的按键会冒泡到宿主容器，
所以两种编辑器共用同一个 `onKeyDown`）。

- `openShotTab` 对**已打开**的标签会 `Object.assign({}, copy[at], { mode, name })`，
  所以「编辑」对已经开着的只读标签同样生效，不会因为「反正开过了」而无动于衷。
- `saved` 是「盘上那份」的基准：`openLocal` 读回来时和 `content` 写成同一个值，
  新标签初始化成 `""`。按钮显示 `写回 •` 表示有改动还没存；写回**成功**才刷新基准，
  失败时标记不能消。

## 推送状态账本（低代码工程的已推 / 待推）

树里每个推送单元的**名字后面**挂一个徽章：`✔ 已推送`（绿）、`● 待推送`（橙）、
`✗ 定位不到`（红，缺 uuid / id，记不了账）。只有 host 扫描认得这个目录
（`pages` / `apis` / `databases` 区里带 `page.json` 或 `meta.json`）才显示 ——
**普通工程一个徽章都不出现**，`pushMap` 是空的，不打扰跟推送无关的项目。

徽章上那三个字是后加的：以前只有一个 `✔` / `●` / `✗`，符号的含义全靠悬停提示，
用户直接问「这些图标把对应的文字显示出来吧」。颜色留着 —— 扫一眼找橙色的那几行，
仍然是最快的用法。挨着它的校验计数也一并写成 `校验 ✗3`，免得跟推送状态那个 `✗`
混成一个东西（`pushbadge.mjs` 25 项专门钉这套渲染）。

### host 半边（4 个 RPC）

- `projectPushStatus(path)` → `{ nodes, projectUuid, projectNames, remote, targetLabel, scripts }`
- `projectMarkPushed(path, relDir, scope, target, noAncestors?)` —— 标记一个单元，**子孙一律跟着记**
  （推送 / 拉取都是整棵子树一起走的，见「推父目录，子页面也得记账」）。
  `noAncestors: true` 时**不刷祖先**（单个页面 / API 跑完自动记账用 —— 否则推一个子页面
  会把父目录也刷成已推送，父目录其实还是脏的）；不传就是老行为，祖先子孙一起刷
  （右键「标记已推送」的语义）
- `projectResyncPush(path, zone, project?)` —— **把某个 zone 下的记账整批删掉**，让下一次扫描
  按「首次见到即已推送」重新开张。给拉取类脚本跑完之后用（见「拉取跑完为什么要重记一遍」）
- `projectResetPushState(path?)` —— 带 `path` 只清这个工作区那批键（回 `dropped` / `kept`），
  不带才整份清空

节点形状：`{ key, scope, target, name, relPath, dir, status, aggregate, pushable }`，
`status` 只有 `"pushed"` / `"dirty"` 两个值。

**扫描边界**：只找 `pages` / `apis` / `databases` 三个区（`PUSH_FIND_MAX_DEPTH`），
找到才往下钻到 `PUSH_SCAN_MAX_DEPTH`，别的一律不下钻 —— 不设这道闸，一个
`node_modules` 就能把面板拖死。

**账本**存在 `~/.dsh/project-push-state.json`，内容是 `"<scope>:<target>" → { files, pushedAt }`，
`files` 是这个目录下所有文件的 `路径 → 大小 + mtime` 快照。`computePushStatus` 拿当前快照
跟账本比：一致 = 已推送；**账本里没这条 → 登记一次并当场算已推送**（首次扫描不报全脏）；
不一致 = 待推送。

#### 账本的键带工作区前缀（**后来改的，原先不分工作区**）

键是 `<归一化工作区根>|<scope>:<target>`，例如
`<工作区绝对路径>|page:afc7393…`。`pushKeyPrefix(root)` 造前缀，
`pushKeyOf(dir, prefix)` 拼键，节点上的 `scope` / `target` 单独留着。

**为什么改。** 用户在一个**全新目录**里 clone 下来一个项目，树里有的显示已推送、
有的显示待推送。根因是两条规则叠在一起：

- 原来的键是 `page:<page.json 的 uuid>` / `api:<meta.json 的 id>` —— **服务端的身份**，
  没有工作区、也没有路径参与。同一个项目在 A 目录里被面板扫过一次，在 B 目录里再拉
  一份，键是同一批。
- 首次见到记成已推送；**见过且时间戳对不上就是待推送**。新拉下来的文件 mtime 全是
  新的，于是「本该全新开局」的项目一进去就一片橙色。

现场核对（`<工作区>/5853ca14…`）：

| 单元 | 账本里的时间戳来自 | 原来 | 现在 |
| --- | --- | --- | --- |
| `apis/基础档案`（`api:9a59810c…`，145 个文件） | **本工作区**（145/145 一致） | ✔ 已推送 | ✔ 已推送 |
| `pages/产品建档`（36 个文件） | **另一个工作区 `localdev`**（36/36 全不一致） | ● 待推送 | ✔ 已推送（本工作区第一次见） |

`apis/基础档案` 之所以原本就是绿的，只是因为那个 uuid 那次才第一次见到 —— 同一套规则
的另一面。改完两边都从自己的第一眼开始算，代价是**同一个项目在两个目录里各记一份、
互不同步**（推过一个之后另一个还显示待推送）。用户明确要了这个取舍。

**坑：不要再拿 key 切冒号。** 节点构造原来写的是
`scope: key.slice(0, key.indexOf(":"))` / `target: key.slice(key.indexOf(":") + 1)`。
键里加了工作区根之后，Windows 的盘符 `C:` 会先把那个冒号撞上，切出来全是错的。
现在 `pushKeyOf` 直接回 `scope` / `target`，节点直接用它们。

**老键怎么办：不迁移、也不删。** 迁移需要知道每条记录属于哪个工作区，而那正是当初
丢掉的信息 —— 猜不出来。老格式的裸键（`page:<uuid>`）永远命不中，只是占几行；
`projectResetPushState` 按前缀清账时也不会碰它们（删老数据是另一件事）。

**重置的范围**：带 `path` 只清这个工作区那批键，回 `{ ok, scope: "workspace", dropped, kept }`；
不带 `path` 才整份清空，回 `{ ok, scope: "all", kept: 0 }`。界面上那句提示直接报出
清了几条（`resetPushState` 在 `runcallbacks.mjs` 里有 7 条断言）。

**聚合节点**：`pages/` 这种自己没 `page.json`、但底下有推送单元的目录，造一个
`aggregate: true` 的节点，状态由子孙决定。`markPushed` 对聚合写进去的键
（`aggregate:<rel>`）扫描时根本读不到，**但它会递归标记所有子孙** —— 子孙变已推，
聚合自然跟着变 `pushed`。所以聚合标记照样生效，只是绕了一层。

**聚合节点**：`pages/` 这种自己没 `page.json`、但底下有推送单元的目录，造一个
`aggregate: true` 的节点，状态由子孙决定。`markPushed` 对聚合写进去的键
（`aggregate:<rel>`）扫描时根本读不到，**但它会递归标记所有子孙** —— 子孙变已推，
聚合自然跟着变 `pushed`。所以聚合标记照样生效，只是绕了一层。

### client 半边

```js
const [pushMap, setPushMap] = useState(new Map());   // pathKey(绝对路径) → 节点
const [pushBusy, setPushBusy] = useState(false);
```

- `pathKey(value)` = 反斜杠折正斜杠 + 去尾斜杠 + 折小写。**必须有这一层**：host 用
  `node:path` 拼路径（Windows 下是 `\`），树里的 `entry.path` 是正斜杠，不归一永远查不到。
- `loadPushStatus(target)` 是**显式动作**，不做成每次展开目录都自动拉 —— 递归遍历 +
  逐文件 stat 在工程大了要几百毫秒。只在换工作区时自动来一次，之后靠右键菜单。
- 徽章挂在 `renderLevel` 里名字 span 之后、`flex spacer` 之前，靠
  `renderPushBadge(entry.path)` 按路径查表。
- 右键菜单：命中的**页面 / API 单元**先多两项「推送这个页面 / 拉取这个页面」（API 写
  「这个 API」，`databases` 底下的不给），下面才是「标记已推送」；空白处（= 工程根）是
  「刷新推送状态 / 重置推送状态」。
- `openMenu` 的钳位值跟着菜单变长调大了（`clientWidth - 168` / `clientHeight - 236`）：
  最长那份菜单有 8 项，贴底时得往上顶得更多，不然会被面板裁掉。
- `METHOD_PARAMS` 里这几个 RPC 的参数名**必须跟 host 的 `args.xxx` 对齐**
  （`projectPushStatus: ["path"]`、`projectMarkPushed: ["path", "relDir", "scope", "target", "noAncestors"]`、
  `projectResyncPush: ["path", "zone", "project"]`、`projectResetPushState: ["path"]`）——
  之前它们是占位，写的是 `dir`，host 读 `args.path`
  会拿到 `undefined`，报「缺少参数」。

#### 推 / 拉**单个**页面或 API（右键菜单里）

用户：「需要新增单个页面和api的推送和拉起」。

**脚本一行没改** —— 那四个脚本本来就吃单个目标，只是面板一直只喂 `-a`：

| 脚本 | 单个目标 | 全部 |
| --- | --- | --- |
| `source-page-push.js` | `argv[2]` = page uuid | `-a` |
| `source-page-pull.js` | `argv[2]` = page uuid | `-a` |
| `source-api-push.js` | `argv[2]` = api id | `-a` |
| `source-api-pull.js` | `argv[2]` = api id | `-a` |

于是要补的只有**面板这一侧**：把树上那个单元的 `target`（扫描时刚从 `page.json` 的
`uuid` / `meta.json` 的 `id` 读出来的）当成脚本第一个参数递下去。为了做到这点，
`projectPushStatus` 的回值多了四样东西：

- `scripts` —— 工作区根下现有哪些 `source-*.js`。**脚本不在就不摆入口**，点了必然
  `not-found`；只装了 push 脚本就只给「推送」。
- `remote` / `targetLabel` —— 外网地址下从菜单发起的运行同样要二次确认，而树这边
  原先只留了 `nodes`（`loadPushStatus` 把回值其余字段都丢了），所以多了一个 `pushInfo`
  state 专门存这几项。
- 每个节点多了 `zone`。**光看 `scope` 分不出区**：`databases` 底下的单元在账本里也是
  `api:<meta.json 的 id>` 键，但它归 `source-db-pull.js` 管，那个脚本吃的是项目 uuid、
  不是单元 id。`scanZone(dir, rel, depth, zone)` 就是为这个把区名一路带下去。
  菜单只在 `page+pages` / `api+apis` 两种组合上出现。

**外网地址的确认放在菜单里**，没有复用「脚本」页签那套 `runAsk`：`runAsk` 只有页签里
的卡片会渲染，从树里发起的话确认按钮根本没人画，点了就卡住。做法是给 `menu` 挂一个
可选的 `confirm: { node, mode, verb, noun, targetLabel }`，`renderMenu` 见到它就整份
换成一张确认屏（`menuNote` 那行说明 + 「确认推送 / 取消」两项）—— 菜单本来就是
`position: absolute` 的一块浮层，原地换内容不用另起一套状态。

运行起来后 `setView("run")` 切到「脚本」页签看输出（和 `runLint` 切「校验」页签同一
套先例）。有任务在跑时菜单项写「推送这个页面（有任务在跑）」，点了只给一句提示，
不排队 —— 和「同一时刻只留一个运行」的既有约定一致。

`startUnit` 这个 `useCallback` 必须放在 `const runRunning = …` **之后**：它的依赖数组
要读 `runRunning`，而 `const` 在依赖数组求值时就进 TDZ 了，放前面会直接
`ReferenceError`（`runcallbacks.mjs` 的「自由变量体检」不查这个，是跑起来才炸的）。

跑完之后的**记账**是后补的（第一版只重扫，用户报「单个页面推送和拉起后状态没有
刷新」）。`startUnit` 发起时把节点挂到 job 上（`unit: node` → `startRun` 透传成
`unit: item.unit ?? null`），`pollRun` 见到 `code === 0` 就 `markUnitPushed` ——
详见下一节。


### 什么时候重扫（徽章为什么会「不更新」）

徽章是**扫描那一刻**的结论，不重扫就永远不变。三条触发路径：

1. 换工作区（`dir` 变）—— 自动一次。
2. **面板内写回成功**（`saveShot`）—— 文件刚被改，不立刻重扫，徽章当场就是错的。
3. **切回「文件树」页签** —— AI 在会话里改的文件、外部编辑器改的文件，面板都没经手，
   只有这次重扫才知道账本已经过期。

外加右键菜单的「刷新推送状态 / 重置推送状态」当手动兜底。

#### 单个页面 / API 跑完，重扫是不够的 —— 得**记账**

用户报的「单个页面推送和拉起后状态没有刷新」就是因为只重扫。两条路都不通：

- **推送不改本地文件**，重扫拿到的快照跟账本里那份一模一样 → 徽章还是「待推送」。
- **拉取会改本地文件**，但原来的重扫条件是 `job.push === true`（`mode === "push"`），
  拉取根本不触发。

所以 `pollRun` 里跑完那一支改成：

```js
if (value.running !== true && value.killed !== true && runPushDoneRef.current !== job.runId) {
    const unit = job.unit === undefined ? null : job.unit;   // startUnit 发起时挂上的节点
    const zone = typeof job.syncZone === "string" ? job.syncZone : "";
    if (value.code === 0 && unit !== null) {                 // 只有真的成功才点绿
        runPushDoneRef.current = job.runId;
        await markUnitPushed(unit, job.push === true);       // 记账（推 / 拉都记）
    } else if (value.code === 0 && zone !== "") {
        runPushDoneRef.current = job.runId;
        await resyncPush(zone, job.project);                 // 拉取类脚本：整片重记
    } else if (job.push === true) {                          // 普通推送 / 失败 / 非单单元
        runPushDoneRef.current = job.runId;
        void loadPushStatus(String(dir ?? ""));
    }
}
```

`markUnitPushed(node, wasPush)` 调 `projectMarkPushed(root, relDir, scope, target, noAncestors=true)`
再 `loadPushStatus(dir)` 重扫一遍，并给一句「推送完成 / 拉取完成 —— <名字>」（失败时
说「跑完了，但状态没记上」，不重扫）。

#### 推父目录，子页面也得记账（用户报的问题 2）

用户报的第二个问题：「我在父页面那边执行推送页面把子页面推送了，子页面的状态还是待推送，
实际上是已经推了的」。

机理在脚本里：`scaffold/source-page-push.js` 的头注写着 `page-uuid - 页面 UUID 或目录 UUID /
如果是目录 UUID，则推送该目录及目录下的所有页面 / 如果是页面 UUID，则只推送该页面` ——
面板右键「推送这个页面」传的是**目录 uuid**，脚本 `:373-406` 的 `copyAllPages` 会把
**整棵子树**推上去。

原来的 `only: true` 把**祖先和子孙一起关掉**了。这就关错了：

- **祖先该关**：推一个子页面并没有把父页面的内容推上去，把父目录点绿是撒谎；
- **子孙不该关**：脚本明明把子孙一起推了，子孙还留着橙点就是漏记账。

所以参数改名成 `noAncestors`，语义收窄成「只护住祖先」：

```js
if (noAncestors !== true) { /* 祖先那一圈照旧刷 */ }
await markDescendants(selfDir);   // 无条件：子孙本来就被推上去了
```

- 右键「标记已推送」→ 不带 `noAncestors`，祖先子孙一起刷；
- 单页 / 单接口跑完自动记账 → `noAncestors: true`，只护祖先。

界面上的表现：推完 `产品信息建档(新)`，它自己变绿，**它下面**的也一起变绿，
父目录 `产品建档` 还是橙的。

#### 拉取跑完为什么要重记一遍（用户报的问题 1）

用户报的第一个问题：「我在本地把这个项目删了后重新从服务器上拉下来，结果这边的状态
全部变成待推送了」。

账本记的是**本地文件的 mtime**（`computePushStatus(state, key, current)` 比对每个文件的
mtime；首次见到的键登记成已推送）。重新 clone / pull 下来的文件，内容跟服务器一模一样，
但 **mtime 全是新的** → 全部判成脏。

这个判据本身没错（mtime 是最便宜的「自上次推送后动过没有」代理），错的是**没人告诉账本
「这一片刚刚跟服务器对齐了」**。所以给拉取类脚本在 `RUN_CATALOG` 里标一个 `syncZone`：

| 脚本 | `syncZone` |
| --- | --- |
| `source-api-pull.js` | `"apis"` |
| `source-page-pull.js` | `"pages"` |
| `source-db-pull.js` | `"databases"` |
| `source-clone.js` | `"*"`（整个项目） |

`projectListScripts` 把这个字段一并回给 client；跑完且 `code === 0` 就
`resyncPush(zone, project)` → host 的 `projectResyncPush` 把 `<root>/<project>/<zone>/…`
那一批键**删掉**，下一次扫描按「首次见到即已推送」重新开张。

- **只删，不直接写「已推送」**：写需要伪造一份 mtime 清单，删掉让扫描自己登记更诚实，
  也顺带把已经不在磁盘上的陈旧键一起清掉。
- **范围必须是 zone**：整个工作区重记会把**没拉过的**那部分也点绿（比如只拉了 pages，
  本地改过的 api 就被洗白了）。`zone: "*"` 只有 clone 用。
- `project` 取自脚本任务（`item.project === true ? picked : ""`），空则回落 `.env` 的
  `PROJECT_UUID` —— 拉取脚本自己也是读那个，两边一致。

**每次重扫都连校验一起重算**（走 mtime 缓存，只有被改过的单元才真算），所以徽章上
的红框会跟着变。写回那一步另外还会用 `lintUnitOf()` 单独重算被写文件所属的那一个
单元 —— 见「徽章上的校验计数」节。

**`computePushStatus` 的语义很关键**（`lib/index.js:234`）：账本里没记录 → 登记当前
快照并算「已推送」（`changed: true`，所以首次扫描不会满树橙点）；**有记录但不一致 →
只返回 `dirty`，绝不改账本**。这一条不能动：一旦它顺手把新快照写回去，
「待推送」就永远显示不出来。快照存的是 `Math.round(mtimeMs)`，所以文件只要被写过
（哪怕长度一字不差）就会翻成 dirty。

## 推送前静态校验（`projectLint`）

照着原版插件 `_ref/gitee-dsh/plugins/dsh-desktop-project/lib/index.js:729-827` 搬的，
规则是魔改低代码平台 V1.01~V1.06 踩过的坑。**host 只读，不执行任何工程代码**：
JS 那几条拿 `new Function` 只做语法解析（`syntaxErrorOf`），其余全是文本匹配。

`projectLint(path)` → `{ dir, kind: "page"|"api", issues }`，每条 issue
`{ level: "error"|"warn", file, path, rule, message, line }`。**`path` 是 host 拼好的
绝对路径**，client 点一条就能直接 `openGrepHit` 打开文件跳到那一行，不用自己拼路径。
`line` 找不到给 0（面板里就只显示文件名）。`issues` 出来前已经排过序：错误在前，
同级按文件、再按行号 —— 面板从上往下读就是修复顺序。

目录既没 `page.json` 也没 `meta.json` → 抛 `not-a-page-or-api`。**这条是应用层错误、
不是「没问题」**，client 会把它当「校验没跑起来」显示在页签里。

**页面分支**（11 条）：`json-invalid` / `uuid-missing`（page.json）、`no-scene` /
`bare-mustache` / `attr-mustache`（index.html）、`js-syntax` / `no-myMethod` /
`no-merge-loop` / `sys-zone-modified` / `api-url`（page.js）、`css-brace`（page.css）。
**API 分支**（5 条）：`json-invalid` / `id-missing`（meta.json）、`js-syntax` /
`number-strict` / `no-return`（script.js）。

### 三处和原版不一样的地方

- **`bare-mustache` 的判据收紧了一大截，级别也从 error 降到 warn**。原版是
  「文本节点里出现 `{{}}` 就报 error，让你加 v-pre」——这在真实项目里会**成片误报**，
  而且照着改会把页面弄坏。平台设计器生成的列表页长这样：

  ```html
  <div class="card" v-for="(item,index) in maintenance" :key="item.id">
      <h3>{{item.deviceName}}</h3>
      <van-tag>{{item.status}}</van-tag>
  </div>
  ```

  `item` 是 `v-for` 的循环变量，`maintenance` 就在 `page.js` 的 `var myData={…}` 里，
  这些 `{{}}` **本来就是想让 Vue 渲染的**。加 `v-pre`（= 这棵子树别编译）会让页面上
  原样印出 `{{item.deviceName}}`，功能直接废掉。所以现在要满足**全部**下面几条才提一句：

  1. 不在 `v-pre` 子树里（`vPreRanges()`）；
  2. `{{}}` 的**根标识符**（`mustacheRoot()`，最靠左那个）不在当前作用域里 ——
     作用域由 `vForScopes()` 扫出来，包含两类名字：
     - `v-for` 的循环变量（`forAliases()`，支持 `(item,index) in list`）；
     - **插槽作用域变量**（`slotAliases()`）：`<template #option="scope">`、
       `v-slot:default="{ row }"`、老写法 `slot-scope="scope"` 都会往子树里带名字。
       组件库的表格 / 下拉框几乎全靠这个（`{{scope.row.name}}`、`{{scope.label}}`），
       不认它就会把整片模板报成「找不到定义」—— 这一步是**第二波误报**教会我的。
  3. 不以 `$` 开头（`$route`、`$magicaltool` 这类运行时对象）；
  4. 这个标识符在 `page.js` 里**根本没出现过**（词边界正则）。
     因此 `page.js` **提前到 `index.html` 之前读**（`const js = await readOpt(…)`，
     下面 page.js 那一段继续复用它，别再声明一次）。

  全都躲过了才报，而且是 **warn**：那种情况更像名字写错了，而不是缺 v-pre，
  措辞也改成「只有本意要显示字面量时才需要加 v-pre」。

- **`bare-mustache` 会跳过 `v-pre` 子树**（`vPreRanges()`）。原版正则
  `/>[^<]*\{\{[^}]*\}\}[^<]*</g` 只看有没有 `{{}}`，于是消息说「应加 v-pre」、
  加了 v-pre 却照样报 —— 自相矛盾。host 侧没有 DOM，这里手工压栈扫标签，
  `v-pre` 状态沿栈向下继承；自闭合标签不压栈。**`attr-mustache` 不跳**：
  `v-pre` 只管文本插值，属性上的 `{{}}` 该编译错还是编译错。
- **每条 issue 多带一个 `path`**（原版只有相对 `file`）。

### 教训：照搬正则之前先拿真实项目扫一遍

上面这条规则是**第一版照着原版写完、fixture 全绿之后才发现错的** —— 一上真实项目
就是成片的假阳性。所以每次动 lint 规则都要跑一遍 `_dbg/lintprobe/sweep.mjs`：
它递归找出 `localdev` 下所有含 `page.json` / `meta.json` 的目录（当前 **48 个**），
逐个真跑 `projectLint` 并统计每条规则的命中数。**48 个目录、零命中**是现在的基线；
哪天改完突然冒出几十条同一条规则，那基本是新引入的误报，不是项目真的坏了。

同样值得记住的是误报的**代价方向**：lint 说「应加 v-pre」，人会真去加，
而 v-pre 会让页面印出字面量 —— **误报在这里等于「照着修就把页面修坏」，
比漏报危险得多**，所以判据宁可放宽。真的漏了，人自己会看见页面不对；
误报一次，人可能就把好好的页面改坏了。

几个常量：`BARE_MUSTACHE_MAX = 5`（html 两类各最多报 5 条）、
`NUMBER_STRICT_MAX = 3`。`readOpt()` 读不到文件返回 `null` —— **lint 里「文件缺席」
不是错误，跳过即可**。

### client 半边

- state：`lint`（`null` = 这次会话没校验过 / `{dir,kind,issues}` / `{dir,issues:[],failed}`）、
  `lintBusy`。`runLint(target)` 跑完顺手 `setView("lint")`。
- 入口：**目录**的右键菜单「推送前校验」（文件上不给这一项 —— 只有目录才可能带
  `page.json` / `meta.json`）。空白处也不给。
- 页签「校验」，标题 `lintTabTitle()` 把错误/警告数摊开（`校验 2✗ 3!`、`校验 ✓`、
  `校验 ×`）。**`lint === null` 时页签是 disabled + 半透明**：空白页签比灰着更让人困惑。
- `renderLint()`：一条一行，`错误/警告` 徽章 + `文件:行` + `rule` + `message`，
  整行可点 → `openGrepHit({ path: issue.path, name: issue.file, kind: "file" }, issue.line)`。
- 换工作区的 effect 里 `setLint(null)` 并把 `view` 从 `"lint"` 退回 `"tree"`；
  `renderLint` 里另有 `stale` 判断（结果目录**已经不在当前工作区里**时提示
  「（属于另一个工作区）」）。

  这个 `stale` 判据踩过一次坑：最早写的是
  `pathKey(result.dir) !== pathKey(dir)` —— 拿「校验的那个目录」和「工作区根」
  **比相等**。但右键校验的绝大多数时候是在**子目录**上（`pages/DEMO/...`），
  子目录本来就不等于根，于是**每校验一次子目录都会多出一句「属于另一个工作区」**。
  要的是「还在不在这棵树里」，不是「等不等于根」，所以改成
  `isUnder(String(result.dir), dir) !== true`（`isUnder` 在 `lib/client.js:299`，
  `child === parent` 或落在其下都算）。教训：**判「同一个工作区」永远用「包含」，
  别用「相等」** —— 面板里所有的基准都是工作区根，而用户操作的对象几乎从来不是根。

### 验证手法（值得复用）

`_dbg/lintprobe/probe.mjs`：把 `lib/index.js` **复制一份，只把 `const HANDLERS = {`
改成 `export const HANDLERS = {`**，然后 `import` 真模块、传假 ctx
（`{ get: (k) => k === "workspaceRegistry" ? { list: () => [{ path: fixture }] } : undefined }`）
直接调 `HANDLERS.projectLint`。比把函数体抠出来求值靠谱得多 —— 依赖太多。
fixture 覆盖 `page`（踩满坑）/ `api` / `clean`（**必须零问题**）/ `nothing`（抛错）。
跑完删掉那份 patched 副本。

改账本的探针还要**先把 `process.env.DSH_HOME` 指到临时目录再 `import`** ——
`PUSH_STATE_FILE` 是模块加载时算出来的，设晚了就写到真账本上了。

| 探针 | 管什么 |
| --- | --- |
| `probe.mjs` | 规则回归：四条 fixture 的命中数与基线逐条对齐（改规则必跑） |
| `status.mjs` | 扫描带校验 + mtime 缓存：冷缓存算满、第二次全命中、失效后重算 |
| `writeback.mjs` | 写回只重算所属单元；写在单元外返回 `null` 且不污染缓存 |
| `realscan.mjs` | 真项目计时（冷 / 热）与已校验单元数 |
| `tally.mjs` | 真项目逐条规则的命中数（找噪音源用） |
| `profile.mjs` | 把扫描拆成四个阶段分别计时（找瓶颈用） |
| `gate.mjs` | 给 `lintCached` 开闸，对比「带校验 / 不带校验」的扫描耗时 |
| `badge.mjs` | 真项目上重放 `badIssuesOf`，并对比「校验页签那一行」新旧两种路径基准 |
| `editorref.mjs` | 从 `lib/client.js` 原文抠出回调 ref，用假 React 跑编辑器挂载/卸载/重建 |
| `clientcss.mjs` | 把 `const CSS = { … }` 抠出来配平，查悬空引用 / 重复键 / 死键（纯静态，最快） |
| `scriptsui.mjs` | 从 `lib/client.js` 原文抠出 `renderScripts`，喂假 `h`，按状态断言脚本页签渲染、下拉与点击（166 项） |
| `runcallbacks.mjs` | 抠出十二个回调，喂记账版 `call` / `setState` 跑行为，外加一项「自由变量都在 `PARAMS` 里」的静态体检（147 项） |
| `runscript.mjs` | 四个脚本 RPC：白名单、二次确认（外网推拉都拦、本机全放行）、增量轮询、停止、输出截断（60 项） |
| `pushbadge.mjs` | 从 `lib/client.js` 抠出 `renderPushBadge`，断言三种推送状态各自显示哪几个字、底色、悬停提示，以及校验计数并排那一块（25 项） |
| `treemenu.mjs` | 抠出 `renderMenu` + `pathKey` / `relativeUnder` / `parentOf` 三个真身，断言四种菜单各有哪些项、「引用 / 查看源码」点下去调谁，以及单单元推拉的入口与菜单内的二次确认（51 项） |
| `pushscope.mjs` | 推送账本按工作区隔离：同一个 uuid 在两个工作区里各自开张、改一个不动另一个、标记与重置都只落在自己那份、老格式裸键既不命中也不被误删；外加扫描回值里 `zone` / `scripts` / `remote` / `targetLabel` 四项，以及「只记一个单元」那个参数（当时叫 `only`，后来改名 `noAncestors`），49 项 |
| `scanargs.mjs` | 真项目根下每个 `source-*.js` 收什么参数（读脚本源码得出的对照表） |
| `envdump.mjs` | 真 `.env` 逐行带行号打印，凭据只报长度（看排版用） |
| `envparse.mjs` | `parseEnvText` / `splitHost` / `isRemoteUrl` / `labelOfUrl` 四个纯函数 + 真 `.env` 的解析结果（带 `.env` 路径跑 81 项，不带给 65 项） |
| `envload.mjs` | 把工作区四个脚本里的 `loadEnv` 原文抠进 `vm`，带假系统环境跑，看 `.env` 有没有赢过 `USERNAME`（22 项） |
| `loginlive.mjs` | 真机跑一次 curl 登录（只登录不推送），验证 `--data-binary @-` + `execSync` 的 `input` 真能送进 body，并带一个空 body 的对照 |

---

## 徽章上的校验计数：扫描带校验，但快了十倍

树的徽章要能一眼看出「哪个单元推上去会挂」，所以 `projectPushStatus` 顺手把每个
单元的校验结果一起返回（`lintCached`，带 mtime 缓存）。

第一版这么干的时候**慢到不能用**，一度把校验从扫描里摘了出去（只留「保存」和右键
手动两条路）。后来把开销真正压下来，校验又放回了扫描里 —— 结论是**能带着跑，但必须
按下面这三条改写，否则就是八秒**。

### 一、慢在哪：分阶段量出来的数字

真项目（`<真实低代码工程>`，2190 个节点 / 2179 个单元 / 12193 个文件）
一开始的分阶段开销：

| 阶段 | 耗时 | 量 |
| --- | --- | --- |
| 找 `pages`/`apis`/`databases` 区 | 35 ms | 12 个区 |
| 递归 `readdir` | 221 ms | 2212 个目录 |
| `pushKeyOf`（每目录最多 2 次读+parse） | 651 ms | 2179 个带键目录 |
| `snapshotDir`（每个单元递归 stat） | 1411 ms | 12193 个文件 |
| **lint 读文件 + 跑规则** | **3033 ms** | 每单元最多 6 个候选文件 |

关键发现：**mtime 缓存救不了它**。打点确认第二轮 `lintDir` 调用数已经是 0（缓存全中），
但耗时几乎没降 —— 因为省掉的只是「跑规则」，**读文件本身每次都得重来**。所以问题不在
缓存做得够不够好，在于这些 fs 调用**全是串行 await**。

### 二、三个改动

1. **并发闸门 `limiter(max)` / `scanSlot`（`SCAN_LIMIT = 16`）。**
   串行 await 一次只放一个请求进 libuv 线程池（默认 4 个工作线程），线程池大半时间
   是闲的。包一层就能喂饱它。

   **踩点：绝不能拿它包住整个递归调用。** 父调用握着名额等子调用，名额一耗尽就
   死锁 —— 递归本身用 `Promise.all` 铺开，名额只发给真正做 I/O 的那几小段
   （`readdir` / `stat` / `pushKeyOf` / `hasManifest` / `lintDir`）。
   `snapshotOf` 内部也一样：先收集，`Promise.all` 并发 stat，再并发下钻子目录。

2. **`snapshotOf` 顺手把「这一层有哪些文件」捞出来（`names`）。**
   这次 `readdir` 本来就要做，把直接子项的名字留下来，交给 `lintDir(resolved, soft, names)`
   —— 它就不再盲读「page.css 在不在」这种问题。每个单元最多 6 个候选文件、大半不存在，
   那些 ENOENT 是校验里最贵的一项（Windows 上还叠加杀软）。`names === null` 时退回盲读，
   语义不变，所以探针里单独调 `lintDir` 照样能用。

3. **lint 结果照旧按 `stampKey(snapshot.files)` 缓存**，没被碰过的单元不重算。

### 三、改完的数字

| 轮次 | 改前 | 改后 |
| --- | --- | --- |
| 第 1 次（冷缓存，真算 2179 个单元） | 7710 ms | **1354 ms** |
| 第 2 次（全部命中缓存） | 5363 ms | **498 ms** |
| 第 3 次 | 5286 ms | **490 ms** |

带着全量校验也比以前纯扫描快。所以**校验留在了扫描里**：打开面板、换工作区、写回之后
重扫，徽章都是齐的，不需要用户先点一次什么。

写回那一步另外还走 `lintUnitOf(file, root)`：从被写的文件往上找所属单元单独重算
（写回只可能影响那一个）。这是锦上添花，不是主路径了。

### 四、徽章只标错误，不标警告

同一轮量出来的规则命中（2179 个单元）：

| 命中数 | 规则 | 说明 |
| --- | --- | --- |
| **1236** | `warn no-return` | 平台容忍 `return '成功'` 这种非对象返回；本项目 57% 的 API 脚本中招 |
| 17 | `error js-syntax` | 真语法错误 |
| 5 | `warn bare-mustache` | 其中 `{{ parseIntNum(scope.row.stockNum) }}` 是漏报：根标识符是全局帮助函数 |
| 3 | `warn api-url` | |
| 3 | `error css-brace` | 真错误 |

1236 / 1264 条警告来自一条规则，**把警告标到徽章上等于给 1253 个目录挂黄标**，
比不标还糟。所以徽章只数 `error`：这个项目里正好亮 **20 个红徽章**（17 个
`js-syntax` + 3 个 `css-brace`），每一个都值得看。警告留在「校验」页签。

判断依据是**「这个数字能不能让人采取行动」**，不是「规则对不对」：`no-return` 作为
一句提示没错，但它不适合当徽章信号。真项目上一量就知道该不该上徽章 —— 这也是
`sweep.mjs` / `tally.mjs` 存在的理由。

## 徽章上的 ✗N 点得动了：从「有个错误」到「哪个文件」

徽章只报数量是不够的。用户截图 `…/apis ✔ ✗1` 的反馈是「这样子一个X我也不知道你哪个
文件有问题」—— 数字本身不构成可行动的信息，**必须能一路点到那一行**。

### 一、host 侧：把错误明细挂在树上（`lib/index.js`）

- `MAX_NODE_ISSUES = 20`、`MAX_TOTAL_ISSUES = 800`：单节点最多带 20 条、整个响应最多
  800 条。真项目现在只有 20 条，但烂工程不能让它把响应吹爆。
- `errorIssuesOf(lint)`：只筛 `level === "error"`，**不带警告**。理由见上一节 ——
  1236 条 `no-return` 会把真问题埋掉，也会让响应多出几百 KB。空数组返回 `null`。
- `projectPushStatus` 里按请求建一个 `issueBudget`，`attachIssues(node, lint)` 从预算里
  取 `Math.min(MAX_NODE_ISSUES, issueBudget)` 条挂到 `node.issues`。
- **聚合节点刻意不挂明细**：它的 `errors` 是子孙之和，每个子孙已经各带一份，再抄一遍
  就是重复计数。client 侧自己去子孙里收（见下）。

### 二、client 侧：悬停看清单，点击跳校验（`lib/client.js`）

| 函数 | 干什么 |
| --- | --- |
| `badIssuesOf(node)` | 单元节点直接读 `node.issues`；聚合节点遍历 `pushMap.values()`，用 `isUnder(item.dir, node.dir)` 收子孙的明细 |
| `badIssuesTitle(node, issues)` | 悬停 tooltip：首行报总数，随后最多 10 行 `相对路径:行号 规则名`，超出补「…还有 K 条」，末尾「点一下看明细」 |
| `openBadIssues(node)` | 有明细就 `setLint({ …, from: "badge" })` 并切到「校验」页签；没有则退回 `runLint()` 跑一次完整校验 |

`✗N` 现在是个可点的 `span`（`cursor: pointer`），`onClick` 里 `event.stopPropagation()`
—— 否则点徽章会顺带把树行展开/收起。`renderLint` 认 `result.from === "badge"`：
文件那一格显示相对路径（截断 + `title` 给全路径），摘要写「N 个错误 —— 只列错误，
点一行打开出问题的文件」，并且 `lintTabTitle()` 改用 `lint.errors` / `lint.warns`
而不是现数 `issues`，否则警告数会被算成 0。

### 三、验证（`_dbg/lintprobe/`）

- `probe.mjs` 规则回归、`status.mjs` 缓存回归：与基线逐条一致。
- `realscan.mjs` 新增统计：真项目 **冷 1491 ms、热 575 / 554 ms**，2190 节点、
  2179 已校验、**20 个节点带明细、合计 20 条**（17 `js-syntax` + 3 `css-brace`）、
  响应 1021 KB。
- **新增 `badge.mjs`**：把 client 的 `badIssuesOf` 在真项目上重放。缺 `path`/`rule`
  的明细 = 0；**聚合节点「徽章上的数字 vs 点开能看到的条数」全部相等**：
  `4ac34c…/apis 1=1`、`db18c4…/apis 16=16`、`db18c4…/pages 3=3`。
- 用户截图里那个 ✗1 = `aaaabbbbccccddddeeeeffff00001111/apis/ANDON/ANDON移动端/ANDON待处理/取消报警/script.js`。

### 四、遗留：语法错误没有行号

`js-syntax` / `css-brace` 的 `line` 一直是 0，点进去只能从文件头看。原因：
`syntaxErrorOf` 用 `new Function(text)` 只问「能不能编译」，而 V8 对 `new Function`
的编译错误**完全不给行号**（`e.stack` 只有 `at new Function (<anonymous>)`）。

试过换 `new vm.Script("function __l() {\n" + text + "\n}")`：`e.stack` 首行
`evalmachine.<anonymous>:N` 里的 N 对**中间行**的硬错确实等于源文本行号（钉死案例：
文本第 2 行少分号 → N=2），但对「缺右花括号」「多一个右花括号」这类会指到 EOF 或
包装行的位置（多出 2 行），得 `clamp` 到文本行数才勉强可用。

**没做**：要新增 `node:vm` import、要处理上述偏移、还得保证包装语义与 `new Function`
一致（平台脚本惯例是顶层 `return { ... }`，必须包在函数体里才不会误报
Illegal return statement）。收益（20 条里 17 条能定位到行）不抵这份耦合，
先记在这里。

---

## 点开 ✗N 之后：路径看不懂、源码页签还白屏

用户报的两个问题，其实是同一次操作的两步：先在「校验」页签看到一行
`4ac34c…/apis/ANDON/A… | js-syntax | JS 语法错误：missing ) after argument list`，
点它跳到「源码」页签之后**整片空白** —— 没有代码、没有报错、也没有退回文本框。

### 一、路径的基准取错了

`renderLint` 里那一行写的是 `relativeUnder(dir, entry.path)`，而 `dir` 是**工作区根**
的 state。四个 L1 项目目录前面全是同一串 32 位 uuid，于是每条明细都从 uuid 开始，
前端再截到 300px，剩下的信息量恰好是零。

基准该是**这次校验的那个目录**（`result.dir`；从徽章点进来时它就是那个节点自己的
目录）。换过之后：单元节点的明细显示成 `script.js`，聚合节点（`apis` / `pages`）
显示成 `ANDON/ANDON移动端/ANDON待处理/取消报警/script.js`。悬停提示
`badIssuesTitle` 里同一个错一并改了（那里用 `node.dir`）。

单元格顺带放宽：`maxWidth` 300 → 420，并改成 `flex: 0 1 auto` + `minWidth: 0`，
挤的时候才收缩，不再一上来就硬截。

### 二、白屏：编辑器实例的生命周期挂错了地方

CodeMirror 是命令式的。原来的做法是 `useRef` 存容器 + `useEffect`（依赖
`[snippet, editorMod, setSnippet]`）去建实例，**漏了一整个场景**：

- 面板正文是 `view === "code" ? renderDetail() : null`，切走页签时容器**整个从 DOM 上卸掉**；
- 可那个 effect 的依赖（`snippet` / `editorMod`）一个都没变，它**一次都不跑** ——
  旧实例既没销毁，`editorViewRef.current` 也仍然指着它；
- 切回来时 React 挂上一个**全新的空容器**，而 effect 就算跑了也会被
  `editorViewRef.current !== null` 挡回去，于是一个 `createEditor` 都不会发，
  容器就永远空着。

用户的路径正好踩满：先开过 `script.js`（实例已建）→ 切到「校验」→ 点那一行
（`openLocal` 看到标签已经是 `ready`，不再重读，只切视图）→ 白屏。

改成**回调 ref**：实例的生死跟着容器的挂载/卸载走，不存在「DOM 没了实例还在」的空档。
配套两点：

- 容器 `key` 用 `snippet.path` —— 换文件时让 React 换整个节点，回调 ref 自己会先
  销毁旧的、再按新文件建一个，不必再手写「路径变了要重建」；
- 回调 ref 的身份必须稳定（`useCallback(…, [])`），否则每渲染一次就 ref(null) →
  ref(节点)，等于每帧重建编辑器，撤销栈和滚动位置全丢。最新的 `snippet` /
  `editorMod` 经 `snippetRef` / `editorModRef` 转发进去。

原来的大 effect 缩成只干一件事：**同一个文件里又点了一条命中行**，不重建
（那会丢滚动位置和撤销栈），只 `revealLine` 把光标挪过去。

React 在同一个 commit 里换 keyed 节点时是**先 detach 旧 ref、再 attach 新 ref**
（mutation 阶段处理删除，layout 阶段挂新的），所以回调 ref 开头那句无条件的
「有旧实例就先销毁」是安全的。

### 三、验证

- `node --check lib/index.js` / `lib/client.js` 通过。
- **新增 `editorref.mjs`**：把 `lib/client.js` 里那段回调 ref **原文抠出来**
  （正则取 `const editorHostRef = useCallback(…` 整条语句、剥掉 `useCallback` 外壳），
  喂上假的 React 依赖跑 15 项断言 —— 测的是**发出去的那段代码**，不是照抄一份实现。
  第 3 项就是白屏那个场景：卸载后重新挂载**必须**再调一次 `createEditor`；
  另覆盖直接换文件（`destroy` 一次 + 按新文件建）、没有标签 / 分片没就绪 /「选行」
  视图都不该建、`onChange` 仍把内容写回标签。全部通过。
- `badge.mjs` 加了新旧基准的对比打印：真项目上逐条核过，**新基准下最长一条 42 字符、
  全部落在基准之下**；旧基准下每条都 60–80 字符，全从 uuid 开头。
- 规则回归（`probe.mjs`）与缓存回归（`status.mjs`）未受影响。

---

## 「脚本」页签：在面板里跑推送 / 拉取脚本

低代码工程的推送、拉取、克隆全靠工程**根目录**下那几个 `source-*.js`，
原来只能自己开个终端敲 `node source-push.js`。这一节把它搬进面板。

### 一、四个 RPC（host）

| RPC | 干什么 |
| --- | --- |
| `projectListScripts` | 列工作区根下的 `source-*.js`，顺带把 `.env` 的 `SERVER_URL` 读出来 |
| `projectRunScript` | 起一个脚本，**立刻**返回 `runId`（不等它跑完） |
| `projectRunScriptPoll` | 取 `since` 之后的新输出，外加 `running` / `code` |
| `projectRunScriptStop` | 停掉，win32 上连子孙进程一起杀 |

**为什么拆成「起 + 轮询」**：推送整个项目要好几分钟，同步等就意味着那个 HTTP
请求一路被占着，中间什么也做不了、断了还看不出来。拆开之后面板能一边跑一边把
输出流出来，还能刷出一个「停止」。

**`killTree`**：`source-push.js` 自己是用 `execSync` 去调 `source-api-push.js` /
`source-page-push.js` 的，真正干活的是**孙子进程**。Windows 上只 `child.kill()`
会留下一个还在推的孤儿，所以走 `taskkill /pid <pid> /T /F`（`/T` = 连子孙）。
其它平台仍旧 `child.kill()`。

**`.temp_*_push_*` 要先清掉**：那批脚本在根目录下用临时目录拼请求体，上一次失败
留下的残骸会让这一次读错。这点和原版一致。

**白名单 + 必须在根目录**：`/^source-[a-z0-9-]+\.js$/`，而且
`dirname(resolve(root, script)) === root` —— 不允许 `../`、不允许塞进子目录、
也不允许 `utils.js`（它虽然是根下的 .js，但不是入口）。`cwd` 本身还得在注册工作区内。

### 二、外网地址挡一道（`needs-confirm`）

> 判据改过两次：第一版看 `.env` 的 `ENV === "server"`；第二版换成「真实地址是不是外网」，
> 但只拦 push 类；第三版（现在）**推和拉一视同仁** —— 见下面「拉取为什么也要拦」。

这一关真正的风险是 **stdin**：面板里没有交互终端，脚本若在等输入就会永远挂住。
（`source-push.js` 早先 `ENV=server` 时会 readline 问一句「确认发布?」，那一整段现在
已删 —— 确认交给面板做，理由见后文。）所以：

- `projectListScripts` 把 `.env` 读一遍，算出 `serverUrl` / `remote` / `targetLabel`，
  以及每个脚本的 `needsConfirm`（**就是 `remote`**，不分推拉）；
- 目标地址是外网 → `projectRunScript` 不带 `confirm: true` 一律用
  `PanelError("needs-confirm", …)` 拒掉；
- 带 `confirm: true` 时，host 起完进程仍会**主动 `child.stdin.write("yes\n")` 再
  `end()`** —— 现在没有任何脚本会问，这一手留着是给**平台将来下发的新版脚本**兜底：
  只要它敢在等输入，面板就会替用户答一句然后把 stdin 关掉，绝不挂死。

界面上对应「两次点击」：目标不是本机时**每张卡的按钮**都先变成「确认运行 / 取消」，
点确认才带着 `confirm` 重来一次。**两边都拦**是有意的 —— 「连到外面」不该是一次误点
就能发生的事。本机地址下一个都不问，一次点击就跑（本地反复调试不该被拦）。

#### 拉取为什么也要拦

用户一句话点破：「拉取和推送一样需要二次确认」。原来的判据是
`remote && mode === "push"`，等于放过了更该问一声的那一半 —— 拉取看着「只是把东西
取回来」，实际是**拿服务器上的状态覆盖本地文件**（`source-page-pull.js` /
`source-api-pull.js` / `source-db-pull.js` 都会写盘，`source-clone.js` 更是一路建目录）。
破坏性和推送一个级别，而且它读的是别的机器，本地有什么它不管。

改动只有把那个 `&& mode === "push"` 删掉，三处一起：

| 位置 | 改动 |
| --- | --- |
| `lib/index.js` `projectListScripts` | `needsConfirm: remote && mode === "push"` → `needsConfirm: remote` |
| `lib/index.js` `projectRunScript` | `const needsConfirm = remote && preset !== undefined && preset.mode === "push";` → `const needsConfirm = remote;`（`preset` 随之没了别的用途，删掉） |
| `lib/client.js` `card()` | `const danger = remote === true && item.mode === "push";` → `const danger = remote === true;` |

`mode` 字段**保留**：它不再参与「要不要确认」，但 client 仍拿它认「这次跑的是不是推送」，
好在跑完之后决定要不要重扫推送状态（`startRun` 里的 `push: item.mode === "push"`）。

`danger` 是「这次点下去会弹确认」的唯一开关，所以**配色必须跟着它一起变**：外网地址下
7 张卡的「运行」按钮全部套红。要确认的按钮和不确认的长得一样，用户只会被突然冒出来的
确认框绊一下。

### 三、客户端

第 4 个页签，取值 `view === "run"`。清单**进了页签才去读**（不进就不麻烦 host），
换工作区时清空，由页签里那个 effect 重新拉。

轮询：`setInterval` 每 500ms 调一次 `projectRunScriptPoll`，**只取增量**拼到 `log`
上（整份重传的话，日志几万字会越传越大）。运行中给「停止」，跑完换成「清空」并显示
退出码；输出超 400000 字符被截断时写「输出超限，已终止」。

**推送跑完会自动重扫一次推送状态**：推送会动到本地文件，树里那些 ✔ 已经不作数了。
只对这一次 `runId` 做一遍（`runPushDoneRef`），否则每轮轮询都会重扫。

### 四、验证

`_dbg/lintprobe/runscript.mjs` —— fixture 里现搭几个脚本（`source-hello.js` 同时打
stdout 和 stderr、`source-slow.js` 每 120ms 打一行、`source-noisy.js` 打 80 万字符、
`source-push.js` 用 readline 问确认并只在 `yes` 时 exit 0），43 项全过。最要紧的那条是
**`confirm: true` 时脚本真的读到 `answer=yes` 并且 exit 0** —— 这条要是不对，
「确认过」的线上发布会静悄悄什么都没干。

`_dbg/lintprobe/scriptsui.mjs` —— 从 `lib/client.js` 里把 `renderScripts` **原文抠出来**
（按大括号配平），喂一个最小版 `h`（`{ type, props, children }`），按状态断言：
没清单 / 读失败 / 空目录 / 本地七个脚本 / 外网地址 / 两次点击确认（点「确认运行」
必须传 `confirmed: true`、点「取消」传 `null`）/ 运行中禁掉别的卡 / 七种收尾文案 /
刷新按钮；后面又长出连接配置那一整片（档案表单、`.env` 现状、脚手架确认框、
忙时禁用、手动维护项目）。测的是要发出去的那段代码，不是照抄一份实现。

`_dbg/lintprobe/clientcss.mjs` —— `lib/client.js` 是手写的、不过打包器，`CSS.xxx`
写错一个字母不会报错，只会把 style 传成 `undefined`：页面照常渲染，那处样式静悄悄
没了。这个探针把 `const CSS = { … }` 抠出来配平，查悬空引用 / 重复键 / 死键。
（顺手量出 `code` / `menuRow` / `toolHint` / `tools` 四个键早就没人用了，没动它们。）

`_dbg/lintprobe/runcallbacks.mjs` —— `scriptsui.mjs` 只覆盖「画出来什么样」，
真正的动作在那些 `useCallback` 里（现在是十一个：`loadScripts` / `startRun` / `pollRun` /
`stopRun` / `loadConfig` / `saveServer` / `deleteServer` / `bindWorkspace` / `applyConfig` /
`scaffoldWorkspace` / `resetPushState`），参数写错一个只会在用户点下去那一刻炸。
所以把它们的**原文抠出来**，喂一个记账版 `call`
（记下每次 RPC 的方法名与实参）和 `setState`（支持函数式更新）跑 132 项断言：参数顺序、
`needs-confirm` 分支、增量拼接、`code: null` 不许覆盖已有退出码、推送跑完只重扫一次、
被停掉的不重扫、轮询失败收摊但日志不丢……

这个「抠原文」的手法自己踩了两个坑，都记在这儿免得下次重踩：

1. **扫描器要认识正则字面量。** 跳过字符串 / 注释还不够 —— `lib/client.js` 里有
   `if (/[\u0000-\u001f\u007f-\u009f"]/u.test(text))`，字符类里那个 `"` 会被当成字符串
   开头，从那儿起**把后面 6 万个字符全吃掉**（实测只认到 121264 里的 6950 个），
   `pickArrow` 于是报「括号没配平」——看着像源码结构问题，其实是扫描器的锅。
   判断 `/` 是除号还是正则用标准启发式：前一个有效字符是标识符字符 / `)` / `]` / `}` /
   引号就是除号，否则是正则；正则体里 `[...]` 中的 `/` 不算结束。
   现在扫描器**返回 `{ code, unclosed }`**，探针开头先把这两个数打出来 ——
   错位的头一个迹象就是「未闭合」不为 0 或代码占比掉到个位数百分比。
2. **切箭头函数要用第一个深度 0 的逗号，不是最后一个。** 竖排的长参数带尾随逗号
   （`},` 后面还有 `[dir, loadScripts],`），取最后一个会把依赖数组也切进箭头里。
   另外抠完必须 `new Function("return (" + arrow + ");")` 解析一遍 —— 括号「配平」
   和「是合法表达式」是两回事，只有解析器不撒谎。
3. **「外来名字」必须逐个体检，否则探针会侥幸通过。** `startRun` 后来多引用了一个
   `runProject`（项目下拉选中的 uuid），而 `PARAMS` 没跟着加 —— 测试用的 `item` 恰好
   都不是 `project: true`，三元短路，这个自由变量一次都没被求值，59 项照样全绿。
   `new Function(...PARAMS, body)` 建的函数里，漏掉的自由变量只在**求值到那一行**时才
   ReferenceError。所以现在多一项静态体检：把箭头里所有标识符扫出来，减掉形参、
   局部 `const/let/var`、关键字、内置对象，剩下的必须全在 `PARAMS` 里；
   反向再查一遍 `PARAMS` 里有没有谁都不用的死参数。

---

## 判据是 `SERVER_URL` 的真实主机名，「环境」这个概念已经删掉

`.env` 里那个 `ENV` **只决定脚本打印什么文案，不决定请求打到哪里**：所有
`source-*.js` 一律读 `SERVER_URL`。于是 `ENV=local` + 一个外网 `SERVER_URL` 会
变成最坏的一种组合 —— 面板写着「本地环境」、实际直接推线上、**而且还不用二次确认**
（旧判据是 `ENV === "server"`）。`LOCAL_URL` 更彻底：一个脚本都没读它。

改法是把判据换成「目标地址是不是本机」，两边都不动脚本行为：

- host 新增四个纯函数：`parseEnvText(text)`（顺带把注释里的「项目名 + uuid」收成候选
  清单）、`splitHost(url)`、`isRemoteUrl(url)`、`labelOfUrl(url)`。
  `projectListScripts` 现在返回 `serverUrl` / `remote` / `targetLabel`
  / `projects` / `servers`，`needsConfirm` 就是 `remote`（后来连拉取一起拦，见上一节）；
  `projectRunScript` 同一套判据，错误文案直接写出真实地址。
- client 标题栏的徽章从 `envLabel`（「本地环境」这种会骗人的标签）换成 `targetLabel`。

**`labelOfUrl` 后来也把前缀去掉了。** 先是有「线上 xxx」/「本地 xxx」两种前缀，用户
看着截图说「标题栏那个把『线上』二字去掉只留地址」—— 于是它只返回 `host:port`
（`remote` 参数一并删掉，签名从两个参数变成一个；IPv6 会套回方括号，否则 `::1:18080`
分不清哪段是端口）。理由和删 ENV 是一路的：**标签本身没信息量**。地址已经写在脸上，
是内是外看 `remote`、要拦就在动作上拦，不必再给同一个事实起个名字。红色 / 绿色底留着
（那是个不用读字的提示），徽章文字只有地址。

### 再往前一步：ENV 也删了

上一版还留着「`envMismatch` —— `.env` 写着 `ENV=local` 但地址是外网」那条红字。
用户看截图时直接问「本地环境和那条红字提醒是什么东西，没用的话可以删掉，**因为没有
本地环境和线上环境的区分**」。这话是对的：ENV 只改文案，那面板上让人选 local /
server、选完再回头指责他选错了，纯属自找麻烦。于是整条链一起撤掉：

- **client**：编辑档案的表单里没有 `ENV` 这一项了，`setConfigEdit` 的两个初始值里
  也不带 `env`；标题栏下面那条「ENV 与真实地址不一致」的红字删掉。**恒写 `local`
  这件事落在 `saveServer` 这个 `useCallback` 里**（`call("projectSaveServer", …,
  "local")`），而不是让调用方带 —— 哪天有人从别处调它忘了带，档案就存成空串，
  而 host 那边空串 = 不写 ENV 行。
- **host**：`projectListScripts` 不再回 `envMismatch` 字段，`lib/index.js` 里那段
  「看 ENV 判断环境」的注释改成「本插件没有本地 / 线上的环境之分」。
- **脚本**：`scaffold/source-push.js` 里 `ENV` / `TARGET_NAME` / 那段 readline 确认
  整个删掉，`readline` 的 require 也删了；表头那行 `目标环境: 本地环境` 换成
  `服务器: <SERVER_URL>` —— **不再打印一个可能撒谎的标签，直接打它真正要连的地址**。
  工作区（`localdev`）里那份同步替换，旧版备份到
  `_dbg/scriptbak/20261010-201305/source-push.js`。

`ENV=local` 仍旧写进 `.env`（`applyConfigToEnv` 照旧），一来没有理由改成别的，
二来万一平台下发的旧版脚本还读它，也不至于空着。
- 「克隆整个项目 / 推送整个项目 / 拉取数据库」三张卡多了项目下拉 —— 这几个脚本第一个
  位置参数就是项目 uuid（`process.argv[2] || process.env.PROJECT_UUID`），候选清单从
  `.env` 里那些被注释掉的行捡（注释本身就是项目名）。不选就传空、让脚本回落到
  `.env` 的 `PROJECT_UUID`。

### 工作区脚本那边的四处（改了 `localdev` 根下的文件）

这三处不在插件里，在**被面板管理的低代码工程**里。`project-rules.md` 只禁止改
`localdev/magicalcoder`（系统核心）与 `pages/*/page.js` 的预置区，根下的
`source-*.js` / `utils.js` / `.env` 没有禁令 —— 但它们是平台下发的脚手架，
**下次平台重新拉取有被覆盖的风险**。改之前已备份到 `_dbg/scriptbak/<时间戳>/`。

1. `source-push.js` 与 `source-clone.js` 各自抄了一份 `loadEnv`，抄成了
   `if (!process.env[key]) process.env[key] = value`（**不覆盖**），和
   `utils.loadEnv()` 注释里写的「强制覆盖」正好相反。Windows 自带一个 `USERNAME`
   环境变量（当前登录账户名），于是单独跑这两个脚本会拿系统账户名去登录。
   两处都改成强制覆盖，并写明为什么不能写成 `if (!…)`。
   `source-db-pull.js` 那份本来就是对的，没动。
2. `source-api-push.js` 的登录把密码拼进 `execSync` 的 curl 命令行 —— 密码会出现在
   进程列表里，含 `"` 或 `$` 时还会把命令拼坏。改成 `--data-binary @-` 从 stdin 读
   body（`execSync(cmd, { input: JSON.stringify({ userName, password }) })`）。
   这条用 `loginlive.mjs` 对着真服务器验过：能拿到 `code:0`，而**不给 body 时登不上**
   （有对照才说明断言有分辨力）。
3. `source-clone.js` 把 `PULL_FILE` 原样打印（`page, api, component, database`），
   可 `component` 在下面三个 `includes(...)` 里全被静默跳过 —— 看着像拉了，其实没有。
   现在只打印真会拉的，被忽略的单独一行写「⚠ 忽略: component（这个脚本只拉
   page / api / database）」。
4. `source-push.js` 的 `ENV` / `TARGET_NAME` / readline 确认段整个删掉（表头改为直接
   打印 `${SERVER_URL}`）。这是**第二轮**改它，备份在
   `_dbg/scriptbak/20261010-201305/`；理由见上面「再往前一步：ENV 也删了」。


## 空目录也能拉项目：配置搬进插件，脚本自带

### 一、起因：`.env` 是脚本的，不是用户的

面板对「配置」一直没有任何主张 —— 它只是**读**工作区根下的 `.env`，把
`SERVER_URL` 摊到「脚本」页签上，再决定要不要弹二次确认。凭据全在脚本
手里，脚本自己 `loadEnv()`。这对已有工程是好事（零侵入），但空文件夹就死了：

> 我要是打开一个空白的文件夹想用这个插件拉服务器上的项目的话是拉不了的，
> 因为这时候是没有 `.env` 的 —— 所以这个配置信息你不能从 `.env` 上获取，
> 得弄成插件可维护的模式。

而且空文件夹连 `source-*.js` 都没有，光有配置也拉不动。所以这一轮是**两件事**：
配置搬到插件自己的存储里，脚本模板随插件走。

### 二、配置存哪

```
<DSH_HOME>/project-config.json
{
  "servers":    [ { "id": "srv-…", "label": "示例工程", "serverUrl": "http://…",
                    "username": "…", "password": "…", "env": "local" } ],
  "workspaces": { "<归一化后的绝对路径>": { "serverId": "srv-…", "projectUuid": "…" } }
}
```

- 路径键走 `workspaceKey(root) = normalizeForCompare(resolve(root))`，和推送账本
  同一套归一化，避免大小写 / 分隔符差异把同一目录认成两个。
- `id` 是 `"srv-" + Date.now().toString(36) + "-" + 随机`，不依赖顺序。
- **`publicServer(server)` 是唯一的出口**，它吐的字段是
  `{ id, label, serverUrl, username, hasPassword, env, remote, targetLabel }` ——
  没有 `password`。所有 RPC 返回值都必须过它（`configstore.mjs` 里有一条静态
  断言，专门查「有没有人手滑写 `password: server.password`」）。
- `.env` 是脚本唯一的输入通道，改不动，所以插件写完配置后**把它合并进工作区的
  `.env`**（`applyConfigToEnv`）。脚本那边一个字节没改。

### 三、`.env` 合并的三条规矩（`mergeEnvText` + `applyConfigToEnv`）

1. **注释行一行不动。** 平台的 `.env` 里堆着十个被注释掉的备选项目、四个备选
   地址，注释本身就是项目名 —— 那是用户唯一的人肉清单。生效行就地替换（不挪
   位置、不重复追加），缺的键追加到末尾（追加前先 pop 掉尾部空行）。
2. **幂等：内容一样就一个字节都不碰。** 判据是**整份文本**的比较，不是「有没有
   键被写过」。这有两个后果：跑脚本时那次自动同步不会每次留一份备份（备份只留
   最近 10 份，被一模一样的副本挤满就等于把有用的顶掉了）；返回值里
   `unchanged: true` 让界面能说「已经是当前配置，没动它」而不是谎报「已写入」。
   顺带把 `mergeEnvText` 的 `written` 语义收紧成「真改了什么」—— 值相同的行完全
   不碰，也不计进 `written`。
3. **写前备份，只留 10 份。** `backupEnvFile` 拷到 `<DSH_HOME>/project-env-backups/`，
   文件名 `<工作区名>-<ISO 时间戳>.env`，按 mtime 删旧的。备份失败不抛错（返回
   空串），不能因为备份不了就不让用户写配置。

`applyConfigToEnv(root, serverId, projectUuid)`：后两个参数给空串就用该工作区
**已绑定的**值；完全没绑定 → 返回 `null` **且不碰磁盘**（`projectApplyConfig`
据此抛 `no-server`）。这条是「别把没配置过的工程写坏」的保险。

**接线点在 `projectRunScript` 里，而且必须在读 `.env` 之前**：

```js
const confirm = …;                        /* 先算 needsConfirm */
await applyConfigToEnv(root, "", "");     /* 再同步 .env —— 顺序反了就会拿旧地址判确认 */
const parsed = await readProjectEnv(root);
```

### 四、脚手架：脚本从哪来、依赖装哪

- 模板随插件走：`dsh-project-panel/scaffold/` 下 9 个文件（七个 `source-*.js` +
  `utils.js` + `package.json`）。`projectScaffold` 只铺 `RUN_SCRIPT_RE` 匹配的
  `source-*.js` 与 `SCAFFOLD_FILES`，**已存在的一律不动**，进 `skipped` —— 用户
  手改过的脚本不能被模板覆盖掉。
- 依赖**不往每个新目录里各装一遍**：插件的 `package.json` 里声明
  `axios / archiver / form-data / unzipper`，装一份，跑脚本时由 host 给子进程塞
  `NODE_PATH`：

  ```js
  const spawnEnv = Object.assign({}, process.env);
  if ((await statOrNull(join(root, "node_modules"))) === null && modules !== "") {
      spawnEnv.NODE_PATH = modules;   /* 目标目录自带 node_modules 时那边优先 */
  }
  ```

- **「装一份」是哪一份，要看装法**（2026-10 踩到）。`link:` 装法下就是
  `<插件根>/node_modules`（开发目录里 `npm install` 出来的那份）。但改成从仓库装
  （`github:lzqzm/dsh-project-panel`）之后，pnpm 把依赖提到了 **profile 的**
  `node_modules`，插件目录里一个都没有 —— 旧的 `scaffoldModules()` 只 stat 了
  `<插件根>/node_modules`，于是恒回空串：客户端显示「装依赖」，点下去会在
  `profiles/web/node_modules/dsh-project-panel/` 里 `npm install`（污染 profile，
  下次市场更新还会被清掉）。
  现在按四个包**齐不齐**判断，找不到就往上走四层找就近的那份：

  ```js
  if (await hasScaffoldDeps(SCAFFOLD_MODULES)) return SCAFFOLD_MODULES;
  let dir = PANEL_ROOT;
  for (let depth = 0; depth < 4; depth += 1) {
      const parent = dirname(dir); if (parent === dir) break;
      dir = parent;
      const candidate = join(dir, "node_modules");
      if (await hasScaffoldDeps(candidate)) return candidate;
  }
  return "";
  ```

  实测（装好的 profile）：`scaffoldModules()` →
  `C:\Users\18013\.dsh\profiles\web\node_modules`，`NODE_PATH` 指过去四个包全部
  `require` 得到。

- `npm install` 不能用 `shell: true` 的 `.cmd`：node 20.12+ 在 Windows 上禁掉了
  `shell: false` 跑 `.cmd`（CVE-2024-27980）。所以 `npmCli()` 自己找
  `<node 安装目录>/node_modules/npm/bin/npm-cli.js`，用 `spawn(process.execPath,
  [npmCliPath, "install", "--no-audit", "--no-fund"])` 跑 —— 绕开 `.cmd` 这层壳。
- 安装是**长任务**（一分钟级），没走 `runs` 那套控制台，而是记在模块级
  `scaffoldInstall = { busy, doneAt, code, log, error }` 里，客户端进「脚本」页签
  后每秒轮询 `projectGetConfig` 的 `scaffold` 字段。日志 stdout + stderr 合成
  一条，截 8000 字符。

### 五、八个 RPC（host）

| RPC | 干什么 |
| --- | --- |
| `projectGetConfig({path?})` | 档案清单（已过 `publicServer`）+ 该工作区绑定 + `.env` 概览（只报 `hasUsername` / `hasPassword`，**不报值**）+ 脚手架状态 |
| `projectSaveServer({id?,label,serverUrl,username,password?,env?})` | `id` 空即新建。`password` **不是字符串就原样保留**（界面「留空即不改」靠这个），空串才是清空。**不动 `projects`** |
| `projectSetProjects({serverId,projects})` | 手动维护的项目清单，**全量替换**（同 uuid 再存一次 = 改名）。见下节 |
| `projectDeleteServer({id})` | 顺带把引用它的绑定清空 |
| `projectBindWorkspace({path,serverId,projectUuid})` | 只改配置里的绑定，**不碰 `.env`**（落盘是另一个动作） |
| `projectApplyConfig({path,serverId?,projectUuid?})` | 走 `applyConfigToEnv`；没绑定抛 `no-server` |
| `projectScaffold({path})` | 铺模板，回 `{copied, skipped, modules, needDeps}` |
| `projectScaffoldDeps()` | 装依赖；已在装 → `{busy:true}`，已装好 → `{reused:true}`，找不到 npm → `no-npm` |

### 五之二、项目清单必须能手动维护

`<DSH_HOME>/project-config.json` 里每个 server 多一个字段：

```json
"projects": [ { "uuid": "…", "name": "示例工程" } ]
```

**为什么非要有它**：候选项目原先只从 `.env` 的注释里捡 —— 而**新铺出来的 `.env`
一条注释都没有**（注释是平台下发那份才带的）。于是「空目录要去服务器上拉项目」
这件事卡在第一步：下拉里空着，脚本就没得拉。用户原话：「初始化没有项目的话不能
手动维护项目，需要手动维护这样子才好去服务器上拉数据下来」。

几个决定：

- **挂在档案上，不挂在文件树上**。项目是服务器上的资源，同一台服务器下的工作区
  看到的是同一份清单。
- **全量替换**（`projectSetProjects` 收整个数组）。改名 = 同一个 uuid 再存一次，
  增删改三条路走同一个 RPC，host 只负责清洗：`cleanProjects()` 干掉空 uuid、
  按 uuid 去重（先到的赢）、跳过非对象条目、名字里的换行抹成空格。
- **两个来源合并**（`projectList`）：手动那份排前面，`.env` 注释里捡的那批排后面；
  按 uuid 去重。合并是 **client 侧**做的 —— host 的 `projectListScripts` 只认 `.env`，
  不必知道面板里存了什么。
  - **不标「（手动）」**：来源对「这次跑哪个项目」没有指导意义。用户看到「基础建档
    （手动）」只会问「为什么要给我加上这两个字」。
  - **`.env` 里生效的那条已经在清单里时，不再单摆一个「不指定」占位项**。两者
    指向同一个 uuid，是同一个项目的两个化身 —— 两个选项一个效果，用户会问
    「只有一个项目为什么能选两个」。这种情况直接选中真身（选中它和「不指定」对
    脚本是一回事：`process.argv[2] || process.env.PROJECT_UUID`）。占位项只在
    `.env` 里根本没有项目时才出现，文案就是「（不指定）」。
  - **「`.env` 里生效的是哪条」必须从原始 `projects` 里取，不能在合并后的
    `projectList` 里 `find(item => item.active)`** —— 手动那份排前面，同一个 uuid 时
    它会把 host 标的 `active` 顶掉，`fallback` 就会显示成「绑定的那条」而实际生效的
    是另一条。现在合并后的条目干脆不带 `active`。
- **保存后顺手绑定**：原来没绑项目的话，加完就把它绑上、少一步点击；删掉的正是
  当前绑定的那个时，绑定一起清空（否则下拉的 value 指向一个列表里没有的 uuid）。
- **没选服务器时「＋ 项目」禁用** —— 项目挂在档案名下，没档案就没处放。

### 六、client 那一片

「脚本」页签顶部多了一块「连接配置」（`configPanel()`，可收起）：

- 服务器下拉 + 项目下拉（**两个来源合并**，见上节）+「＋ 项目」；**下拉显示的选中项**
  是「绑定那条，没绑过就退回 `.env` 里生效那条」，显示的哪条是手动项目，就给
  「改名 / 删除」和一张 `uuid + 名字` 的小表单；
- 四个动作，**按要操作的顺序排**：**新建档案** → **铺脚手架** → **写入 .env**（`.env`
  里的地址和选中档案对不上时套红）→ **刷新**。顺序本身就是说明书 —— 空目录开张那
  四步里前三步正是这三个按钮；摆成「写入 .env / 铺脚手架 / 新建档案」那种顺序，等于
  让人自己去找该先点哪个。
- `.env` 现状行（地址 ｜ 账号 有/无 ｜ 密码 有/无 ｜ 项目）；
- 档案清单：每行一个「编辑 / 删除」+「没密码」徽章。**不再标「外网 / 本机」** ——
  地址就跟它同一行摆着，用户自己的服务器是内是外他比面板清楚，多一个标签只是噪音
  （推送前的二次确认照旧按真实主机名判，判据在 host，跟这行显示无关）；
- 编辑表单：名称 / 地址 / 账号 / 密码（`type=password`，已有档案时 placeholder 写
  「留空即不改」并给「清空」按钮）。**没有 `ENV` 这一项** —— 它恒写 `local`，见上文
  「再往前一步：ENV 也删了」；
- 脚手架没装好时直接说「铺好脚手架也跑不起来」，并给「装依赖」。
- 推送卡右上角**不再挂「线上」角标**。三张 push 卡都顶同一个标签，看久了就是背景
  噪音；「这一下会发到外面」由点「运行」时的二次确认说，配色照旧偏红。
- 标题栏那个徽章**也只有地址**（`123.45.67.89:18080`，没有「线上」二字）。整页
  一处「线上」都不剩 —— 详见上文「`labelOfUrl` 后来也把前缀去掉了」。

另有几条行为约定：

- `config === null` 时**不摆空表单**，只写「读取配置…」—— 免得刚进页签看见一个
  空白表单以为配置丢了。
- **进页签才读配置**（`view === "run" && config.path !== dir`），页签外不麻烦 host。
- 写 `.env` / 铺脚手架之后都要 `loadLevel(root)` 重扫文件树 —— 否则用户点完
  「铺脚手架」，左边树里一个文件都没多，会以为没生效。
- **一个服务器档案都没有时「写入 .env」直接禁用**（`disabled`，原因写进 `title`）。
  不禁的话点下去必然吃一个 `no-server` 报错 —— 明知会失败还让人点，只是在教用户
  忽略红字。同时这种情况不套红：红是「催你去点」，禁用是「现在点不了」。
- 编辑表单的**地址占位符写通用格式**（`http://主机:端口`），不拿某个真实服务器
  当例子 —— 那看着像已经填好的值。
- 编辑表单的**输入框关掉浏览器自动填充**（`autoComplete`：明文 `off`、密码
  `new-password`）。这是「某台开发服务器的登录凭据」，不是网站登录；让密码管理器
  插一手，它会连着账号一起顶掉，存进去的还是个不相干的密码。
- **动作按钮的先后 = 操作先后**，而且和空目录那段 ①②③④ 的点名顺序**必须一致**
  —— 两处都按「档案 → 脚手架 → 写盘 → 装依赖」排，探针两边都盯着（`acts` 那排的
  文字串、以及开张指引里四个名字的下标递增）。
- **「铺脚手架」点下去先弹 `window.confirm`，文案里必须带出目标路径**。在任意目录
  点一下就会倒进 9 个文件（其中 `package.json` 会改变那个目录的 Node 模块解析边界），
  而面板标题上那行工作区路径离按钮太远，点下去之前不会去看 —— 真出过一次事故：
  用户在自己的插件开发目录（就是**装了本插件的那个目录**）上误点，多出 9 个文件。
  （事后靠 **`CreationTime`** 才认出来：`copyFile` 在 Windows 上走 `CopyFileExW`，
  **会保留源文件的 LastWriteTime**，所以新铺进来的文件在资源管理器里显示的是模板的
  06-05 / 06-17 那些日期，只看 mtime 会当成老文件。）
- **忙的时候（`configBusy === true`）这排四个按钮全部 `disabled`**：写盘、铺脚手架、
  刷新，外加下面那个「装依赖」。同一帧里连点两下是并发 RPC 的唯一入口。

### 反复点会不会重复生成

不会。三道锁，从外到内：

1. **按钮 `disabled`** —— 点一下 `configBusy` 就翻 true，这排全部点不动。
2. **host 侧 `projectScaffold` 绝不覆盖**：`if ((await statOrNull(target)) !== null)`
   → 进 `skipped` 然后 `continue`。所以第 N 次点永远是 `{ copied: [], skipped: [9 个] }`，
   一个字节都不写。用户手改过的文件也因此不会被模板盖回去。
3. **`scaffoldInto` 把同一个根上的并发调用合流成一次**（`const scaffoldRuns = new Map()`
   按 `normalizeForCompare(root)` 做键）。第 1 条是渲染之后才生效的，同一帧连点两下
   仍可能并发进来；两个 `copyFile` 抢同一个目标时，输的那个在 Windows 上会 EBUSY /
   EPERM，用户只会看到一句莫名其妙的「铺脚手架失败」，而文件其实已经铺好了。
   第二个调用直接拿到**同一个结果对象**（探针就是拿 `raceA === raceB` 当证据的）。

`projectScaffoldDeps` 同理：`scaffoldModules()` 非空立刻回 `{reused: true}`；
正在装则回 `{busy: true}`，不会起第二个 `npm install`。依赖装在**插件根**，
不往工作区里写，所以「重复点会不会在工作区里多出 node_modules」这个担心也不成立。

### 七、验证（`_dbg/lintprobe/`）

⚠ **`_dbg/` 整个已删**（见开头「仓库里没有的东西」）。下表是它还在时的成绩单，
数字对不上是正常的 —— 现在的回归只能靠一次性脚本，套路见本节末尾。

| 探针 | 管什么 | 结果 |
| --- | --- | --- |
| `configstore.mjs` | 配置存储全链路 + `.env` 合并 + 幂等 + 脚手架（含反复点 / 并发合流）+ 项目清单清洗 + 密码不外泄的静态断言 | ✓107 |
| `runcallbacks.mjs` | 十二个 `useCallback` 的**原文抠取** + 自由变量体检 + 逐个行为 | ✓147 |
| `scriptsui.mjs` | `renderScripts` 原文渲染，含连接配置的全部状态分支 + 确认框 + 忙时禁用 + 手动项目 + 项目下拉去重 + 外网下 7 个按钮全红 | ✓166 |
| `runscript.mjs` | 四个脚本 RPC：白名单、二次确认（外网推拉都拦、本机全放行）、增量轮询、停止、输出截断 | 60 项 |
| `pushbadge.mjs` | 文件树里推送徽章的渲染：三种状态各显示哪几个字、底色、提示，以及并排的校验计数 | ✓25 |
| `treemenu.mjs` | 文件树右键菜单：四种场景各有哪些项，「引用 / 查看源码」与行尾按钮同判据，外加单单元推拉的入口与菜单内确认 | ✓51 |
| `pushscope.mjs` | 推送账本按工作区隔离：同一 uuid 在两个工作区互不串味、markPushed 的祖先/子孙键、只清本工作区；外加 `zone` / `scripts` / `remote` / `targetLabel` 与「只记一个单元」（参数当时叫 `only`，后来改名 `noAncestors`） | ✓49 |
| `clientcss.mjs` | CSS 键完整性 | 54 键 / 50 引用 / 死键 4（都是老的） |
| `gate.mjs` | 扫描带/不带校验的耗时对照 | 已修 |

**`_dbg/` 删掉之后怎么回归**：写一份一次性脚本放 `%TEMP%`，跑完连同 sandbox 一起删
（2026-10 那次改 `noAncestors` + `projectResyncPush` 就是这么验的，33 项全过）。
要点：

- 复制真 `lib/index.js` 一份，把 `const HANDLERS = {` 换成 `export const HANDLERS = {`
  再 `import`；**`DSH_HOME` 必须在 import 之前设**（`PUSH_STATE_FILE` / `CONFIG_FILE` /
  `ENV_BACKUP_DIR` 都是模块加载时算的）。
- 副本**可以**放临时目录，**前提是被测的 handler 不碰 `SCAFFOLD_SRC`** ——
  那是 `import.meta.url` 算出来的，放临时目录会指到 `Temp\scaffold\`。
  测 `projectMarkPushed` / `projectResyncPush` 这类安全；测 `projectScaffold` 系列
  就必须放回 `dsh-project-panel/lib/` 并跑完删掉。
- 假 ctx：`{ get: (k) => k === "workspaceRegistry" ? { list: () => [{ path: wsA }, { path: wsB }] } : undefined }`。
- 造「脏」要动 mtime，且**别依赖写入时刻**：同一毫秒内连写两次，`mtimeMs` 可能一样，
  检测不到变化。用 `fs.utimes(file, t, t)` 显式设成固定基准 + 递增秒数最稳。
- 找节点**按 `key` 找**（`key` 形如 `<归一化根>|page:<uuid>`）而不是按 `relPath` ——
  同一 `relPath` 上可能同时挂着聚合节点和单位节点。顶层回值里**没有 `anyDirty`**
  （那只是递归中间值）。

三个手法上的坑（都记在这里，别再走一遍）：

1. **`SCAFFOLD_SRC` 是 `fileURLToPath(new URL("../", import.meta.url))` 算的**，
   所以探针把 `index.js` 复制到临时目录再 import 时，`../scaffold/` 会指到
   `Temp\scaffold\` 去。补丁副本**必须落在 `dsh-project-panel/lib/` 里**
   （当时叫 `index.cfgprobe.mjs`，跑完删）。
2. **`npm install` 装哪儿要定死。** 一开始让 `scaffoldModules()` 找
   `scaffold/node_modules`，可 `npm install` 是在插件根跑的 —— 找的地方和装的
   地方不是一个。统一成 `<插件根>/node_modules`，`cwd: PANEL_ROOT`。
3. **`JSON.stringify` 会把数组里的 `undefined` 变成 `null`**，所以「传了
   `undefined`（不改密码）」和「传了 `""`（清空密码）」在 `same()` 眼里长得一样。
   这两条得用 `args[i] === undefined` 直接比，另外补一条「`undefined` 后面的实参
   位置没塌掉」。
4. `gate.mjs` 早先钉死 `"async function lintCached(dir, stamp) {"` 当锚点，后来参数
   改名成 `snapshot` 就静默失效（报「没找到 lintCached」）。锚点改成按形状匹配
   `/async function lintCached\([^)]*\) \{/`。
5. **别拿 `anyDirty` 当断言**（顶层回值里根本没这个字段，写了就是一条永远失败的
   假断言）；也**别用 `api()` 去造页面目录**（那会写成 `meta.json`，之后 `touch(.../page.css)`
   直接 ENOENT）。这两条都是写一次性脚本时踩的。

## 工作区规范文件 + 用户级「全局开发规范」（`AGENTS.md`）

低代码平台那套规范（`project-rules.md` / `help.md` / 一份指向它们的 `AGENTS.md`）原本只在平台的
`localdev/` 模板里，插件铺脚手架时不管它们 —— 于是「拉过工程、没铺过脚手架」的工作区里，
AI 没有任何规范可读，照着记忆编接口路径和组件属性。现在脚手架把这三份一起铺
（`SCAFFOLD_FILES` 从 2 项变 5 项），另外多一条**用户级**的全局兜底。

### 为什么光铺工作区不够（这是整件事的起因）

`dsh-agent-instructions` 只沿**会话工作目录**向上找项目根：向上找 `.git`，找不到就退化到 cwd 本身；
然后从项目根往下扫 `AGENTS.md`。低代码工作区的真实布局是
`<工作区>/<projectUuid>/{apis,databases,pages}`，而 `<工作区>` 往往**没有 `.git`** ——
于是「项目根」落到 `<projectUuid>/` 上，**铺在工作区根的那份 `AGENTS.md` 根本不会被读到**
（`project-rules.md` 同理：它不是机制文件，只被 `AGENTS.md` 用相对路径提到，进不了注入）。

### 解法：装一份到 `$DSH_HOME/AGENTS.md`

`USER_GLOBAL_FILE = "AGENTS.md"`（`dsh-agent-instructions/lib/index.js:141`），
配 `USER_GLOBAL_DIRECTORY`（`:923`）做 scope key —— 这是**每个会话都会注入**的一层，
跟工作目录在哪无关。三个 RPC：

| RPC                          | 干什么                                                                 |
| ---------------------------- | ------------------------------------------------------------------- |
| `projectGlobalRules`         | 只读状态，回 `{ path, exists, bytes, srcBytes, stale }`                   |
| `projectInstallGlobalRules`  | 从 `scaffold/AGENTS.global.md` 拷过去；**已存在就回 `{installed:false, reason:"exists"}`，绝不覆盖** |
| `projectRemoveGlobalRules`   | 只有**逐字节等于模板**才删；用户改过回 `reason:"modified"`，本来没有回 `reason:"missing"`      |

`stale` 是给界面用的：模板变过（插件升级了），已装那份的字节数跟模板对不上就提示「可以移除再安装换成新版」。
**没做自动更新** —— 那是一份用户级文件，静默改掉别人的东西比提示他手点一次糟糕得多。

为什么复用 `projectGetConfig` 又撤了：面板上「全局规范状态」是独立的一件事，读它的时机
（面板挂出来就读、装/删完再读）跟配置完全无关；塞进 `projectGetConfig` 会让一次改动的状态有两个来源。

### 模板是「泛化版」，不是 `localdev` 的拷贝

`scaffold/AGENTS.md` 以平台 `localdev/AGENTS.md` 为底本，改了 4 处实例表述：第 4 行的 Trae 提示、
第 8 行「本地镜像容器」的定义、第 12-18 行目录树的根（`localdev/` → `<工作区>/`）、第 27 行「工作目录根下」。
`project-rules.md`（27184 B，SHA256 `79BEEA88…D56169`）与 `help.md`（5996 B，SHA256 `FED5F504…E7C5C78E`）
是**原样拷贝**，已 grep 确认全文不含 `localdev` / `.trae` / `AGENTS` 字样。

`scaffold/AGENTS.global.md` 是另写的**精简版**（约 3.5 KB，占 `dsh-agent-instructions` 默认 65536 字节预算的 5%），
首行一句适用范围声明：只对「根下同时有 `apis/`、`databases/`、`pages/`」的工作区生效，否则请忽略整个文件 ——
插件可能被用在任何工程上，一份「低代码专用」的全局规范不该对别的工程说话。

### 展开铺脚手架的副作用：存量工作区

`scaffoldCopy` 是「模板目录里逐个文件，目标已存在就跳过」，没有「目录必须为空」的门禁 ——
所以**已存在的工程再点一次「铺脚手架」就能把缺的说明补上，且一个字节都不覆盖**。
反过来，工作区里已经有自己那份 `AGENTS.md` 的，也会被跳过（不会被插件这份顶掉）。

### 提示挂在哪儿

两处，都只在**没装**的时候出现：

- 「脚本」页签顶部（`renderScripts` 里的 `globalRulesBar()`）—— 有完整状态 + 安装/移除。
- 文件树顶部 —— 只读提示条 + 一个「安装」按钮。挂在**页签层**
  （`view === "tree" ? renderGlobalRulesHint() : null`）而不是 `renderTree()` 内部：
  `renderTree()` 一进搜索模式就整块换成结果列表，挂在里面会跟着消失。

### 验证

- `node --check lib/index.js` / `lib/client.js` 通过（client 那半边是 `__ModuleLoader__.load({...})`
  包装的浏览器产物，但 `--check` 只做语法解析、不执行，所以照样能用）。
- 铺脚手架的文件数：原来 9 个（7 个 `source-*.js` + `utils.js` + `package.json`），现在 12 个。
- **动态验证还没跑**（`link:` 装好后重启 `dsh web` 才看得到新 RPC）：
  ① 文件树 / 脚本页签的提示条出现；② 点安装 → `$DSH_HOME/AGENTS.md` 生成，字节数等于
  `scaffold/AGENTS.global.md`；③ 再点 → 报「已经存在，没有覆盖它」且文件 mtime 不变；
  ④ 手动改一个字节再点「移除」→ 要拒（`reason:"modified"`）；⑤ 另开会话问
  「低代码工程的开发规范是什么」，看它引不引平台规则。

### 一个旁证：机制确实生效

写完 `scaffold/AGENTS.md` 的那个回合结束后，**下一条请求**就带上了
`<system-reminder> Additional instructions from: dsh-project-panel\scaffold\AGENTS.md` 并注入全文 ——
`dsh-agent-instructions` 是在成功的 `write` 之后、下一轮追加深层目录指令文件的。
顺带一个细节：`baselineInstructionState` 按 digest + version 比对（`lib/index.js:841-843`），
变了会用 `REPLACEMENT_AGENT_INSTRUCTIONS_INTRO`（`:114`）整段替换，**不是一次性追加后永不更新**。

### 权限声明没改枚举值

`dshhub.permissions` 是**给 dshhub 市场看的声明性元数据**，DSH 运行时不据它拦截。
本地查不到可用的枚举定义：`dsh-plugin-manager` 里 grep `permissions` 只命中 README.md:58
（讲 pnpm 构建脚本审批）与 `lib/types/types.d.ts:109`；`registered-workspaces` 在
`dsh-host-plugin` 里 No matches；`dshmarket` 里 46 处命中全是「文件系统」这个普通词；
profile 下其他插件**一个都没写这个字段**。
所以不臆造新枚举，保持 `["registered-workspaces"]` 不动，改在 package.json 顶层加一个
`"//permissions"` 说明键（跟已有的 `"//dependencies"` 同风格）如实交代还写 `$DSH_HOME` 下哪些文件。
本插件事实上一直在 `$DSH_HOME` 写 `project-config.json` 等，从未被拦。


## 「脚本」页签的输出控制台：高度可以拖

用户截图里控制台只剩下 `$ node source-clone.js` 那一行标题栏，脚本自己的输出一个字都看不见。
原因是 `CSS.runConsole` 是 `flex: 1 1 auto` —— 脚本卡片一多，剩余高度趋近 0，它就被压成一行。

三处改动，全在 `lib/client.js`：

1. **`runConsole` 的 `minHeight` 从 `0` 改成 `CONSOLE_MIN`（120 px）。** 不拖也至少能看见五六行。
2. **`detail` 加 `overflow: "auto"`。** 这是给上一条兜底的：`detail` 本身是 flex 容器、
   没有 overflow，`runConsole` 一旦有了 minHeight 就会顶破它，底部被直接裁掉（裁掉的恰恰是
   最想看的那几行）。加了之后内容超长时整片页签可滚。
3. **控制台上沿加一条拖拽手柄（`CSS.consoleGrip`，6 px，`cursor: ns-resize`）。**
   往上拖 = 变高；拖出来的高度写进 `localStorage`（键 `dsh-project-panel:console-height`，
   **全局一份**，不分工作区 —— 看日志的习惯不属于某个目录）；双击手柄恢复自适应。

几条实现上的取舍：

- **只在松手时写 localStorage**（拖的过程只 `setConsoleHeight`），否则一次拖拽要写几十遍。
  松手那一刻 state 还没落地，所以另存了一个同步的 `consoleHeightRef`。
- **上限是「容器高 - `CONSOLE_RESERVE`（160 px）」**，保证上面的卡片区不被挤没。
- **`ref` 能这么用是因为 `const h = React.createElement`**（`:130`）—— 哪天换成自写的 `h`，
  `ref: consoleRef` 会静默失效，量出来的高度就恒为兜底值。
- 高度 state 放在 `ProjectPanel` 里（和 `runLogRef` 挨着）；`renderScripts` 是它的内部函数声明，
  闭包拿得到。函数声明会提升，但它只在 `return` 里被调用，那时 state 早初始化完了。
- 拖拽的监听挂在 `window` 上（`pointermove` / `pointerup` / `pointercancel`），不用 `setPointerCapture` —— 见下一节。

**验证**：`node --check lib/client.js` 通过。动态部分要刷新页面看（client 半边不用重启 `dsh web`）。

## 手柄「拖不动」：`setPointerCapture` 不是这里的答案

第一版的拖拽把 `setPointerCapture` 写在手柄元素上（`onPointerMove` / `onPointerUp` 也是元素自己的 props）。
用户反馈：手柄画出来了，但拖不动。原因有两层，叠在一起：

1. **手柄只有 6 px 高。** 鼠标按下去、稍微一动就离开了它。
2. `setPointerCapture` 本该救这个场景（把后续指针事件重定向回手柄），但它和 React 的合成事件委托配合得
   不牢靠 —— 事件被重定向之后，React 在 root 上的委托未必还按预期派发到元素的 `onPointerMove`。
   两条一叠加，事件链在第一次 `pointermove` 就断了，手感就是「按下去没反应」。

改法是拖拽的经典写法：**在 `onGripDown` 里往 `window` 上挂 `pointermove` / `pointerup` / `pointercancel`**，
松手时 `removeEventListener` 并还原 `document.body.style.cursor` / `userSelect`。手柄元素上只剩
`onPointerDown` 与 `onDoubleClick`；`consoleDragRef` 连同它的 state 一起删了（起点、起始高度都进闭包）。

还有一条：**`onGripDown` 里不能调 `event.preventDefault()`** —— 它会把紧随其后的 `dblclick` 一起挡掉，
双击恢复自适应就废了。防选中正文改用拖拽期间给 `document.body` 设 `userSelect: "none"`。

## 脚本跑完，展开过的目录自己重扫

同一个反馈里还有一条：跑完拉取 / 克隆脚本，文件树还是旧的，得手动点「刷新」。

收尾逻辑本来就有（`lib/client.js` 里轮询到 `running !== true && killed !== true` 的那个块，用
`runPushDoneRef` 保证同一个 `runId` 只处理一次），但它只做记账：单元推送记 `markUnitPushed`、整片拉取记
`resyncPush`、纯推送重扫 `loadPushStatus`。文件树不在里面。补上的动作只有一句：

```js
if (value.code === 0) {
    for (const path of Array.from(nodesRef.current.keys())) void loadLevel(path);
}
```

- **只重扫「已经展开过的」层**（`nodesRef.current` 的 key 就是加载过的每一层目录）。没展开的层等用户点开时
  自然是最新的，不必提前递归 —— 低代码工程目录不浅，无脑递归会很吵。
- **顺带把 `runPushDoneRef.current = job.runId` 提到块首。** 原先它在三个分支里各写一遍，于是「退出码非 0
  且不是推送」这条路谁都不写它，每次轮询都会重新进这个块。提上去之后语义也直白：这次 `runId` 的收尾，
  成不成只做一遍。
- 依赖数组相应补了 `loadLevel`。

**验证**：`node --check lib/client.js` 通过。刷新页面后跑一次「拉取全部 API」看树会不会自己变。

## 控制台高度「拖了没反应」：不是事件，是 flex 父级

这条反馈来回了三轮。最后把三层彻底分开的，是抓手改成一行实时高度：

| 现象 | 结论 |
| --- | --- |
| 抓手那行字根本不出现 | 新的 `lib/client.js` 没到浏览器（HMR / 刷新问题） |
| 有字，但按下拖动数字不动 | 事件没到（`pointer` → `mouse` 那一次修的就是它） |
| 数字变了，区域高度不变 | 事件与 state 都没问题，**卡在布局** |

第三行就是当时的实况：抓手老老实实显示 `583px · 双击复位`，控制台上沿纹丝不动。

**根因**：`renderScripts` 返回的最外层是 `CSS.detail`（`display: "flex"` + `flexDirection: "column"`），
控制台是它的**最后一个孩子**。给一个 column 容器的最后一个孩子设 `height`，多出来的高度只能从**底部**
溢出 —— 上沿以上的兄弟节点高度一点不变，所以「控制台上沿往上走」这件事根本不会发生。更早为了让
`minHeight` 不顶破父级，还给 `detail` 加过 `overflow: "auto"`，溢出被它自己滚掉，连底部溢出都看不见。

**改法**：

1. `CSS.detail`（`lib/client.js` 约 `:569-574`）去掉 `overflow: "auto"`，回到原样；
2. 新增 `CSS.detailScroll = { flex: "1 1 auto", minHeight: 0, overflow: "auto" }`（约 `:573-579`），
   把控制台**上方**那一坨（路径栏 / 全局规范条 / 连接配置 / 失败提示 / 卡片网格）整段包进去；
3. 控制台仍是 `detail` 的直接孩子；
4. 控制台自己的高度：没拖过是 `50%`，拖过是 `Npx`（都写在 `consoleStyle` 里，`flex` 固定 `0 0 auto`）。

控制台的高度是**固定**的，所以 `detailScroll` 写 `flex: "1 1 auto"` —— 余下的空间全归它：内容多时
它收缩、把滚动条留给自己，内容少时它长高、把控制台顶到该在的位置（否则底部会空一截）。给控制台设
`height` 而它上面那块不跟着收缩，就是最初「拖了没反应」的成因。

> 默认的「一半」是后补的。第一版让控制台 `flex: "1 1 auto"` 吃满剩余空间：卡片一多，控制台被压成
> 只剩标题栏一行；卡片一少，控制台又占掉大半个面板。落成 `height: "50%"` 之后两头都稳了。

附带的好处：卡片一多，被压的是上面那块可滚动的区域，而不是控制台 —— 控制台有 `minHeight: 120` 顶着，
「脚本输出一行都看不到」这个老毛病不会再回来。

> 注：前面那节写的「`onGripDown` 里不能 `preventDefault`」是针对 pointer 事件的（它会连带挡掉 `dblclick`）。
> 改用 mouse 事件后，在 `mousedown` 上 `preventDefault` 只取消选择 / 聚焦这类默认行为，`click` / `dblclick`
> 照常派发，双击复位仍然有效。

**验证**：`node --check lib/client.js` 通过。刷新页面，抓手应从「拖动调整高度 · 双击复位」变成
`Npx · 双击复位`，拖的时候控制台上沿跟着走。

## 「刷新」要连推送账本一起重读

文件树和徽章是两套数据：树来自 `readdir`，徽章来自 host 侧的推送账本 + 校验。`refresh`
（`lib/client.js:2450-2469`）以前只重扫树，于是「AI 在会话里改了文件」「别的工具改了文件」这类变化
在树上看不出来 —— 目录结构可能变了，但 ✔ / 待推送 还是旧的。

补的动作只有一句（外加依赖）：

```js
void loadPushStatus(dir);
```

`projectPushStatus` 一次调用返回整棵树的节点状态，host 侧还带 mtime 缓存（冷缓存约 1.3 秒、
全命中约 0.5 秒），所以「刷新」多点几下也不心疼。切回「文件树」页签时本来就会重扫一次
（`lib/client.js:5213-5220`），现在按钮和页签走的是同一条路。

## 推了子页面，父目录为什么还是「待推送」

用户实测：`pages/组织架构` 底下每个子页面都是 ✔，它自己却一直是橙的。对账本一看就对上了：

```
员工信息建档/index.html  账本 1791686320407  磁盘 1791686564869   （差 4 分钟）
员工信息建档/page.js     账本 1791686320409  磁盘 1791686592413
```

（同一个目录里另有 6 个文件只差 1 毫秒 —— 那是探针用 PowerShell 取 `LastWriteTimeUtc` 的舍入
误差，host 内部两边都走 `Math.round(stat.mtimeMs)`，同源，不用管。）

**根因**：`snapshotDir` 是**递归**的（`snapshotOf` 会走遍子目录），所以父目录账本记的是**整棵子树**。
子页面一改，父目录那一截就对不上；而推送单个单元时客户端传 `noAncestors: true`
（`lib/client.js:1831-1832`，`markUnitPushed(unit, job.push === true)`），祖先快照**一动不动** ——
于是父目录永远停在待推送。原来那条注释「推一个子页面并没有把父页面自己的内容推上去」在
**非递归**快照下才成立。

**改法**（`lib/index.js` 的 `projectMarkPushed`）：`noAncestors: true` 时不再「整棵不动」，
而是**只把这次推上去的那棵子树在祖先快照里的那一截对齐到当前值**：

```js
const head = parts.slice(index).join("/") + "/";   // 子树相对这个祖先的路径前缀
const files = Object.assign({}, state[key.key].files ?? {});
for (const fileName of Object.keys(files)) {
    if (fileName.startsWith(head)) delete files[fileName];
}
for (const [fileName, stamp] of Object.entries(selfFiles)) files[head + fileName] = stamp;
state[key.key] = { files, pushedAt: Date.now() };
```

右键「标记已推送」走另一条路：整个祖先快照直接刷（用户手动宣布「这些我都推过了」）。

**为什么不干脆整刷祖先**：祖先自己可能有没推的内容，整刷就是把它一并点绿 —— 那还是撒谎；
而「整棵不动」又会留下这次的 bug。切片对齐两头都占。

**探针验证**（`DSH_HOME` 指到临时目录，真实账本一个字没碰）：

| 场景 | 期望 | 实测 |
| --- | --- | --- |
| 改了子页面，单独推它（`noAncestors`） | 父目录变 pushed | ✔ |
| 父目录自己的 `page.json` 改了 | 父目录仍 dirty | ✔ |
| 父目录下另一个兄弟页面没推，只推子页面 | 父目录仍 dirty | ✔ |
| 右键「标记已推送」（整刷祖先） | 全绿 | ✔ |

**注意**：这条改在 host 半边（`lib/index.js`），要**重启 dsh web** 才生效 —— client 半边才是刷新页面。

## 推送前校验补上 HTML 结构 / page.json 结构检查

用户故意把 `5853ca…/pages/组织架构/员工信息建档/index.html` 第 5 行改成
`:inline="true" 666>>><`（尾巴上多了一串 `<`），「推送前校验」却报「没问题」。原来的
`index.html` 只有两条规则：缺 `magicalDragScene`（warn `no-scene`）、属性值裸 `{{}}`
（error `attr-mustache`）—— 模板编译都过不了的文件，这里一路绿灯。

补了四块，都在 `lib/index.js`，插在 `mustacheRoot` 之后、`/* ---- 推送前静态校验 */` 之前：

- `scanHtmlTags(html)`：手写扫描器。跳注释 / `<!…` / `<?…` / **裸 `<`**（文本里写 `a < b` 不算标签），
  并跟踪引号状态 —— `v-if="a < b"` 里的 `<` 不许把标签截断。每项返回
  `{ name, closing, start, attrs, selfClosed, truncated }`。
- `malformedAttrNameAt(attrs)`：唯一判定是**属性名以数字开头**（`666`）。不查拼写、不限制字符集，
  免得对着 `:mc-config`、`@click.stop`、`#query` 喊狼来了。
- `htmlStructureIssues(html, push)`：压栈配对（`tag-close-unmatched` / `tag-not-closed`），
  每个开标签再过一遍属性名。**故意不校验 HTML 内容模型** —— 那得靠真解析器，手工扫描器装不来。
- `page-id-mismatch`：`mc-page-id` 与 `page.json` 的 `uuid` 对不上就报 —— 平台装配会把内容和页面对错。

顺带把 `lineOf` 拆出 `lineAt(text, at)`（按字符下标算 1 基行号），`lineOf` 只剩转发。

`page.json` 段从一条（缺 uuid）扩成五条：非对象 `not-object`、缺 uuid `uuid-missing`、
uuid 不是 32 位十六进制 `uuid-format`（warn）、`name` 不是非空字符串 `name-missing`（warn）、
`dir` 不是布尔 `dir-type`。阈值是照着这个工程 61 个真实 `page.json` 的字段分布定的 ——
只有 `uuid` / `name` / `dir` 三个字段，`dir: true` 表示容器节点。

### 翻车一次：属性名不能只按空白切

第一版用 `/[^\s=]+/g` 切 token、跳过 `=` 后面那个，在 61 个页面目录上**误报 369 处**，全是
`attr-malformed`，残渣长这样：`「20px;」`、`「100%;"」`、`「0,」`。

原因：值里带空格。`title="共 20px;"` 被切成 `title="共"` 与 `20px;"`，后者以数字开头就成了假属性名。
改成**连值一起切**：

```js
const pattern = /([^\s=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;
```

改完重跑：**61 个页面目录、60 个零问题、唯一一条 error 正是用户改坏的那处**；配对、`page-id`、
`page.json` 三项在其余 60 个文件上零误报。

### 推上去之后又漏了两类：`》》66` 和 `>>4564`

用户立刻抓到反例 —— `产品建档/产品信息建档/index.html`。第 21 行是
`<el-col :xs="12" :sm="4" 》》66>`，那两个是**全角书名号**（U+300B）。第一版只查「属性名以
数字开头」，`》》66` 是以 `》` 开头的，正正好好从缝里溜过去。补第二条判定：**属性名里有
非 ASCII 字符**（`/[^\x21-\x7e]/`），和第一条并成一个 `if`。

同一个文件第 11 行还有另一种坏法：`<el-col>>4564 style="display: flex; …" :xs="24">`。
标签在第一个 `>` 就结束了，后面那串**属性全被当成文本**显示在页面上（`el-col` 的元素内容
就是 `>4564 style="…"`）。这一类从属性串里根本看不出来 —— 得回头看标签**收尾的 `>` 后面
是不是紧跟又一个 `>`**。于是给 `scanHtmlTags` 的每一项补上 `end`（收尾 `>` 的下标，
`truncated` 时给 -1），`htmlStructureIssues` 里加一条 `stray-tag-close`。判定故意只认
**紧邻**（中间隔一个空格就不报），把误报压到零。

两条规则重跑探针：**61 个页面目录、60 个零问题**，两条 error 正好落在上面那两行上。

### 探针的另一个坑

生成探针副本（把 `const HANDLERS = {` 换成 `export const HANDLERS = {`）别用
`Get-Content -Raw` + `Set-Content -Encoding utf8`：中文会写成 mojibake，正则里的中文随之炸成
`SyntaxError: Invalid regular expression`。用
`[System.IO.File]::ReadAllText($src, [System.Text.Encoding]::UTF8)` 配
`[System.IO.File]::WriteAllText($dst, $text, (New-Object System.Text.UTF8Encoding $false))`。

## 脚本跑完，已打开的源码标签页自己重读

接「跑完重扫文件树」的下半截：树刷了，**已经打开的源码标签页却没换内容**。

`openLocal`（`lib/client.js:2540-2557`）有意不重读 —— `const known = shots.find(…)` 之后
`if (known !== undefined && known.status === "ready") return;`，注释写着「用户可能改过内容」。
对「点同一个文件」是对的；可脚本是**直接改磁盘**的，`source-page-pull.js` 把线上版本覆盖下来之后，
标签页里还是跑之前那份。更糟的是它会误导：照着旧内容按「保存」，就把刚拉下来的东西又写回去。

改在脚本轮询的收尾块（`lib/client.js:1843+`，和重扫文件树同一个 `if (value.code === 0)`）：

```js
for (const shot of Array.from(shotsRef.current)) {
    if (shot.status === "loading") continue;
    const loaded = await call("projectReadFile", shot.path);
    if (loaded.ok !== true) continue;
    const loadedValue = loaded.value === undefined || loaded.value === null ? {} : loaded.value;
    const text = typeof loadedValue.content === "string" ? loadedValue.content : "";
    patchShot(shot.path, { status: "ready", content: text, saved: text, error: "" });
}
```

三个要点：

- **口径**：一律重读，用户改过但没写回的内容会丢。这是当初明确选的那条 —— 宁可丢一次未写回的
  编辑，也不能让旧内容冒充最新版本。`saved` 必须一并复位，否则「改没改过」的判据（`content === saved`）
  会一直显示「改过」。
- **`shotsRef`**：这段跑在 `runJob` 那个 useEffect 的轮询里，依赖数组里没有 `shots`，闭包里的
  `shots` 是这一轮开始时那份。和 `shotAtRef`（`lib/client.js:1302`）一个路数，加个 ref 转发。
- **先拷再用**：`Array.from(shotsRef.current)` —— `await` 期间 state 可能又变了。

**注意**：客户端半边，刷新页面就生效，不用重启。

## 三个「整片推送」的入口收起来了

「脚本」页签上有三张卡属于「一整片推上去」：`source-push.js`（推送整个项目）、
`source-api-push.js`（推送全部 API）、`source-page-push.js`（推送全部页面）。用户要求把它们藏起来 ——
动静太大，误点一次不好收场。

做法不是删 `RUN_CATALOG` 的条目，而是加 `hidden: true`（`lib/index.js` 的 `RUN_CATALOG`，约 `:1617`），
在 `projectListScripts` 的循环里跳过：

```js
const preset = RUN_CATALOG[dirent.name];
/* 收起来的整片推送入口：脚本还在，只是不给按钮。 */
if (preset !== undefined && preset.hidden === true) continue;
```

三个要点：

- **条目要留着。** `label` / `mode` / `args` 这些信息别处还有用 —— 脚本万一被手动跑，面板仍认得它；
  条目一删就退化成「未登记」，标签和参数都得靠猜。
- **收起来的只是按钮。** 单个页面 / 接口的推送走文件树右键菜单，不看这张表；脚本本身也照样躺在
  工作区根目录下，真要全量推时开个终端 `node source-push.js` 手动跑即可。`projectRunScript` 按脚本名
  直接找，面板不显示也不影响它。
- **探针复核**：工作区根下 7 个 `source-*.js`，面板只列出 4 张卡（`source-clone.js` + 三个拉取），
  三个推送的都不见了。

host 半边，**要重启 dsh web**。

## 项目目录的备注：那串 uuid 终于能改了名

工作区根下那一层的目录名就是低代码项目在服务器上的 uuid（32 位十六进制，
如 `aaaabbbbccccddddeeeeffff00001111`）。文件树里看它跟看哈希一样，用户要求：
**脚本页签里维护过的备注优先显示，没有备注才显示 uuid；而且这一层的右键不能再「重命名」。**

### 备注存在哪

不存新文件。就是 `project-config.json` 里那个服务器档案的 `projects` 清单 ——
「脚本」页签的项目下拉维护的同一份（`servers[].projects[]`，每项 `{ uuid, name }`）。
写回去走已有的 `projectSetProjects`（**全量替换**语义，改名的做法本来就是"同一个 uuid 再存一次"）。

所以备注是**挂在档案名下**的，不是挂在工作区上：同一台服务器下的工作区看到同一份。
这也意味着**没选档案时改不了** —— 右键那项会灰掉，鼠标上去给一句原因
（`CSS.menuItemDisabled`，`item(...)` 的第四参）。

### 为什么不给改名

目录名 = 项目在服务器上的 uuid，是推送 / 拉取认项目的凭据。它不是装饰，改掉就对不上号了。
所以这一项换成：

| 行 | 项目目录（根那层 uuid） | 其他目录 / 文件 |
| --- | --- | --- |
| 右键菜单 | 「修改备注（当前：示例工程）」 | 「重命名」 |
| F2 | 进备注编辑 | 进改名编辑 |
| 输入框 placeholder | `项目备注（留空 = 显示 uuid）` | `文件夹名` / `文件名` |

**判定的三道关**（`isProjectDir`，`lib/client.js` 的 `renderLevel` 上方）：
`kind === "directory"` + `parentOf(entry.path)` 等于工作区根（两边都去掉尾分隔符再比）
+ 名字匹配 `/^[0-9a-f]{32}$/i`。**只认根的直接子目录** —— 更深几层就算名字碰巧长这样，
也只是普通目录，照旧给「重命名」。

### 两个实现细节

- **同一组编辑 state。** 改名和改备注共用一个输入框，靠 `editIsNote` 分流：
  是备注就走 `submitNote`（只动配置），否则走原来的 `submitRename`（动磁盘）。
  别为这个再养一套 `notePath` / `noteName`，那会多出一倍"取消时清哪个"的组合。
- **显示与数据分开。** 行里渲染的是 `entryLabel(entry)`，而 `data-name` 仍然是
  `String(entry.name)`（真 uuid）—— 键盘那条路（F2 / Delete / 拖着走）全靠 `data-name`，
  它必须还是真名。真实 uuid 想确认时把鼠标停在这一行上，整行的 `title` 是 `entry.path`，
  最后一段就是它。
- **空备注不等于删条目。** 清空备注存的是 `{ uuid, name: "" }` —— 条目留着（下拉里还认得出它），
  只是这一层显示回 uuid。host 的 `cleanProjects` 只要求 uuid 非空，所以这条路是通的。
- 「脚本」页签的项目下拉**本来就是** `name === "" ? uuid : name`，不用动。

**客户端半边，刷新页面就生效，不用重启。**

### 数据来源只有一个

备注只认「脚本」页签里手动维护的那份。`.env` 注释里捡出来的名字（`projectList` 的第二个来源）
**不参与**文件树的显示 —— 否则"备注"就成了两个地方都能改的东西，改哪个、以谁为准都说不清。

## 项目目录里的结构层也不给改名

备注那一节把根那层的 uuid 目录锁住了，用户接着指出：**里面这几层也是身份，同样不能改** ——
`apis` / `databases` / `pages` 三个固定目录，再加上 `databases` 底下的库和表。

### 哪一层锁、哪一层不锁

| 路径（相对工作区根） | 给不给改名 | 为什么 |
| --- | --- | --- |
| `<uuid>/apis`、`<uuid>/databases`、`<uuid>/pages` | **不给** | 三块固定结构，是平台约定的入口 |
| `<uuid>/databases/<库>`、`<uuid>/databases/<库>/<表>.json` | **不给** | 库名、表文件名就是平台认的库名和表名 |
| `<uuid>/apis/<接口目录>` | 给 | 接口的身份在 `meta.json` 的 `id` 上，目录名只是显示名 |
| `<uuid>/pages/<页面目录>` | 给 | 页面的身份在 `page.json` 的 `uuid` 上，目录名只是显示名 |
| 别的目录 / 文件 | 给 | 照旧 |

`apis` / `pages` 的子目录故意**不锁**；而 `databases` 底下连表文件名都是身份 ——
`databases/lims/lims_spc_item.json` 里 `mcTable.tableName = "lims_spc_item"`、
`mcTable.catalog = "mes"`（**库名和 catalog 还可能不一样**），所以整棵子树都锁。

### 判定与表现

`isStructurePath(entry)`（`lib/client.js`，紧跟 `isProjectDir`），把 `entry.path`
按工作区根切开逐段判：

- 第一段必须是 32 位十六进制（那层项目目录）；
- 只有两段时，第二段必须命中 `STRUCTURE_DIRS = new Set(["apis", "databases", "pages"])`；
- 三段以上时，第二段必须是 `databases`。

大小写不敏感（`APIS` 也认）。表现上**不把「重命名」藏起来，而是摆一条灰的**，
鼠标上去说明为什么（`item(...)` 的第五参换了这段说明）：

> 这是工程的结构层（apis / databases / pages，以及 databases 里的库和表），名字是平台认的，
> 改了推送 / 拉取就对不上号

灰的比凭空消失好懂 —— 用户看到「重命名」不见了会怀疑是不是坏了。F2 那条路同样拦下来，
弹一句 notice，**连输入框都不开**。

**探针**（`_probe-struct.mjs`，跑完即删）从原文抠出 `parentOf` / `isProjectDir` /
`isStructurePath` 三个函数加两行 const，**20 条用例全过**：三个固定目录 + 大写 + `databases/lims` +
表文件 + 库里的更深一层都拦；`apis/someapi`、`pages/somepage` 及其里的文件、项目目录本身、
工作区根下的文件和目录、首段不是 uuid 的路径、别的根下的同名路径、`null` 都不拦。

**客户端半边，刷新页面就生效。**

## 右键菜单：每一项前面加了图标

光靠文字扫菜单太累，给每一项配了个 emoji 前缀：

| 图标 | 项 | 图标 | 项 |
| --- | --- | --- | --- |
| 📄 | 新建文件 | 🏷 | 修改备注 |
| 📁 | 新建文件夹 | ✏ | 重命名 |
| 📖 | 查看源码 | 📦 | 移动到… |
| 🔗 | 引用 | 🗑 | 删除 |
| 📝 | 编辑 | ⬆️ / ⬇️ | 推送 / 拉取这个页面（API） |
| 🔍 | 推送前校验（含「校验中…」「…（缺 uuid / id）」） | ✅ | 标记已推送 |
| 🔄 | 刷新推送状态（含「扫描中…」） | ♻️ | 重置推送状态 |
| ✔️ / ✖️ | 确认推送·确认拉取 / 取消 | | |

图标直接写进 `label` 字符串，没有单独的数据结构 —— 菜单项都是就地拼出来的，
加一层「图标字段」只会多一处要同步的地方。「推送 / 拉取这个页面（API）」那两项的文案
本来就是拼的（`pushUnitItems` 里 `const label = (verb === "push" ? "⬆️ 推送" : "⬇️ 拉取") + noun;`），
图标一起拼进去。

**客户端半边，刷新页面就生效。**

## 备注名要切一趟「脚本」页签才出现

用户报：「我得先切换到脚本标签再切换回文件树，名称才会变。」

**根因在读配置的那个 effect**（`lib/client.js`，约 `:2126`）：

```js
/* 进了「脚本」页签才读配置；页签外不麻烦 host。 */
useEffect(() => {
    if (view !== "run") return;
    ...
    void loadConfig(dir);
}, [view, config, dir, loadConfig]);
```

配置只在 `view === "run"` 时读。而面板**默认就落在「文件树」**（`const [view, setView] = useState("tree")`，
`lib/client.js:1173`）—— 于是 `config` 恒为 `null`，`projectNote()` 一路返回空串，
根那层 uuid 目录只能显示 uuid。切到「脚本」触发一次 `loadConfig`，config 到了，
再切回来才认得出备注。**备注本身没丢，是文件树没去读。**

**修法**：条件放宽成 `if (view !== "run" && view !== "tree") return;`。
当初只认「脚本」是为了「页签外不麻烦 host」（那次 RPC 原来只有脚本页签需要），
现在文件树显示备注也要它 —— **显示正确优先于省一次请求**。
仍然保留「`config.path` 就是当前目录就不再问」这一句，避免来回切页签反复打 host。

**客户端半边，刷新页面就生效。**

## 点项目里的 index.html：去平台自己的预览页看

> 登录那一整段的结论与完整推导另有一份独立文档：[平台预览页登录说明.md](./平台预览页登录说明.md)。

本地这份 `index.html` 只是平台导出的镜像 —— `mc-*`、`el-*` 那些组件在这儿渲染不出该有的样子。
点它就该去看平台那边的真家伙。规则一条：

> 命中「`<工作区根>\<项目 uuid>\pages\<…>\index.html`」的文件行，**点行时不再交给官方预览器**，
> 改成新标签页打开
> `<服务器>/youyaboot-admin/magicalcoder/editor/publish.html?pid=<项目 uuid>&id=<页面 uuid>`。

几个要点：

- **判的是位置不是内容**（`pageProjectOf(path, dir)`）：至少四段、第二段必须是 `pages`、末段必须是
  `index.html`、第一段必须是 32 位 hex。于是 `apis/foo/index.html`、工作区根下的 `index.html`、
  `pages/` 下光秃秃那份都不算页面，照旧走官方预览器。分隔符先归一化成 `/` 再比 —— host 给的路径
  和登记的工作区根来源不同，混着斜杠也要认。
- **`pid` 是路径第二段**（就是项目目录名）；**`id` 是页面 uuid，路径里没有**，得读同目录的 `page.json`
  的 `uuid`。那份缺失或坏了就退回 index.html 上的 `mc-page-id` —— 平台导出的页面两个地方都写同一个值
  （实测 `pages\BOM管理\BOM上传-模板2\`：`page.json` 的 `uuid` = `index.html` 的 `mc-page-id`
  = `aaaabbbbccccddddeeeeffff00001111`）。
- **服务器地址**取 `.env` 的 `SERVER_URL`（`platformBaseOf(config)`），尾斜杠先削掉；没有就退回当前绑定
  档案的 `serverUrl`。两处都空就提示「先在「脚本」页签里选一个服务器档案」，不硬凑一个地址出来。
- **新标签是先开空页再导航的**：读 `page.json` 是异步的，等 `await` 回来再 `window.open` 已经不是
  「用户点出来的」了，浏览器会当弹窗拦掉。所以先 `window.open("", "_blank")` 占住位置，
  拿到 uuid 再写 `win.location.href`；真读不到 uuid 就 `win.close()` 并给提示。
- **「源码」按钮没动**（`openSnippet` → `openLocal(entry, "code")`）—— 面板里照样能看这个页面的代码，
  只是「点行」换了个去处。`page.css` / `page.js` 也照旧。

### 开过去之前先登录

平台那个预览页要 `SESSION`，没登录的话落到的还是登录页。麻烦在**谁去登**：

- **`host` 登不了**。它 `POST` 平台确实能拿到响应里的 `Set-Cookie` 文本，但 cookie 必须由**浏览器**
  在它自己发起的请求里收下 —— 一串文本递进页面没用。
- **而 `projectGetConfig` 有意不下发密码**（注释写着「绝不返回密码」，只给 `hasUsername` / `hasPassword`）。
  于是另开了一个只服务这件事的口子：`projectPlatformAuth`（host 半边），读的是**服务器档案**
  （见下节），返回 `{hasEnv, hasServer, serverUrl, tenantName, userName, password}` —— 曾经还返一个
  `projectUuid`（取 `.env` 的 `PROJECT_UUID`），后来发现登录要的是**平台常量**而不是任何项目 uuid，
  客户端也再没用过它，就把这个字段删了（留着只会让人以为「登录该用当前项目」）。
  路径照旧 `requirePath` + `ownerOf` 卡在工作区里。**这是全插件唯一一处把密码交给页面的地方**，
  别的 RPC 的脱敏行为都没动。

页面这边（`loginOnBrowser`）：

- 用的是**第三套**登录：`POST <服务器>/youyaboot-admin/magical_lowcode/web_user/login`，
  body `{projectUuid, username, password}`，`credentials: "include"`。平台实测回了
  `Access-Control-Allow-Credentials: true` + `Access-Control-Allow-Origin: http://127.0.0.1:3080`，
  所以这个跨域请求带得动凭据、也收得下 cookie。
- **三套登录接口，谁都换不来谁**（这是整件事最绕的地方，前后踩了两轮）：

  | 接口 | 谁在用 | body |
  |---|---|---|
  | `…/magical_lowcode/server/web/login` | 设计器登录，`scaffold/source-*.js` 拉取 / 推送 | `{userName, password}` |
  | `…/magical_lowcode/manager/web/login` | 后台管理 | `{tenantName, username, password, projectUuid}` |
  | `…/magical_lowcode/web_user/login` | **预览页（`publish.html`）要的就是它** | `{projectUuid, username, password}` |

  三个接口下发的 cookie **同名**（`SESSION`），后登的顶掉先登的 —— 所以「都登一遍」没有用，
  只能登对的那一条。
- **症状链**：`publish.html` 是纯静态外壳，但它加载的 `magicalcoder-ui.js` 一进来就调
  `GET …/magical_lowcode/web_user/check-login`；返回 `code -20` 时 `magicaltool.js` 的响应拦截器
  会把页面跳到 `magicalcoder/webuser/index.html` —— 用户看到的就是「登录信息已超时,请重新登录」。
  **实测：`manager/web/login` 与 `server/web/login` 下发的 `SESSION` 都不被 `check-login` 认**
  （都回 `{"flag":false,"code":-20,"desc":"请先登录"}`），只有 `web_user/login` 的认。
  所以早期那个「登录明明成功、预览页还是进不去」不是密码错，是登错了接口。
  后来拿**平台后台登录页真正在用的那对账号**又复了一遍，还特意在登录之后多走了一趟它跳转到的
  `magicalcoder/admin/index.html`（16375 字节那个首页）——结论不变，`check-login` 照样 `-20`。
  所以「先走后台登录页、再去开预览页」这条路是**不通的**，跟账号对不对没关系，是接口不对。
- **凭据用哪套**：`web_user/login` 实测**设计器账号和后台账号都收**（两套都试通了）。
  设计器账号在档案里必然存在，后台账号可能压根没维护，所以定成**设计器优先、后台兜底** ——
  `projectPlatformAuth` 于是返回两套：`devUserName` / `devPassword`（档案 `username` / `password`）
  与 `userName` / `password`（档案 `adminUsername` / `adminPassword`）。
- 判成功看 `flag === true || code === 0 || code === 200`（与 `scaffold/utils.js` 同款），
  失败把平台的 `desc` 原样端出来 —— 那个描述挺准。
  成功时响应长这样：`{"flag":true,"code":0,"desc":"成功"}` +
  `Set-Cookie: SESSION=…; Path=/; HttpOnly; SameSite=Lax`。
- 顺序是**先读 uuid、再登录**：uuid 读不到就没必要再折腾登录，直接把占位的空标签关掉并提示
  （预览页地址里要 `id`、「登录后跳回哪儿」也要它，所以它得先到手）。
- **`projectUuid` 用页面真实所属的项目**（`pageProjectOf` 算出来的那个），预览页地址里的 `pid` 也是它 ——
  两处终于是同一个值了。`web_user/login` 对这个字段不挑（实测平台常量 `beddb82e…` 也收），
  但平台自己的登录页（`webuser/index.html`）是从 `?pid=` 里把它取出来的，插件跟着它走。

  > 早期版本的坑（记着别再走回去）：那时用的是 `manager/web/login`，它的 `projectUuid` **必须**是
  > 平台常量 `beddb82e95d14952b7a80c014c4c19c7`，拿项目自己的 uuid 去登会得到「用户名或密码错误」。
  > 那个常量现在只服务**脚本侧**的后台登录（写进 `.env` 的 `ADMIN_LOGIN_PID`），client 里已经删掉了。

**跨站这一层绕不过去，两条路都试过了**：

- **表单 POST + 顶层导航**：表单提交是第一方导航，浏览器不会拦它收到的 `Set-Cookie`，
  本想用这招彻底绕开第三方 cookie 限制。但平台**只认 `application/json`**，实测
  `application/x-www-form-urlencoded` 和 `multipart/form-data` 都被打回：

  ```
  {"success":false,"message":"Content type 'application/x-www-form-urlencoded' not supported","code":500}
  ```

  （`multipart` 同理）而 HTML 表单发不了 JSON —— 这条路到此为止。
- **跨站 `fetch` + JSON**：这是唯一能用的形态，但它收到的那把 `SESSION` **不一定存得下来** ——
  请求会老老实实回 `200` / `code 0`，`Set-Cookie` 却被丢掉（Chrome 的「阻止第三方 Cookie」等策略），
  预览页于是照样报「登录信息已超时」。**光看返回码分辨不出来。**

**`check-login` 这个探针本身也是跨站的，所以它的结论只有一半可信** —— 平台的 `SESSION`
带 `SameSite=Lax`，插件页面发出的任何请求都是跨站，**Lax cookie 根本不会带上**：

| 探测结果 | 能推出什么 |
|---|---|
| 命中（`code 0`） | 会话确实好好的 —— 省掉一次登录，直接进 |
| 未命中（`code -20`） | **什么也推不出**：可能没会话，也可能会话好好的、只是 cookie 带不出来 |

**最后一步不是跳平台登录页，而是直接开预览页**（`win.location.href = publishUrl`），把判断权
交回平台。理由有两条，第二条才是关键：

1. 那条路本来就通：真没会话时，预览页自己的 `magicaltool.js` 拦截器会跳
   `magicalcoder/webuser/index.html?from=<当前地址>`，登完自己跳回来 —— 平台早写好了这套。
2. **`check-login` 这个探针本身也是跨站的**：浏览器拦 cookie 时它连「已登录」都问不出来
   （cookie 带不出这次请求），于是每次都判成「没会话」。可预览页对自己的域是**第一方**，
   会话在不在它一清二楚。要是照探针的结论去跳登录页，用户就会**每次都被要求登一遍**，
   哪怕平台那边会话好好的。

早期版本把「未命中」当成「没会话」，在上面盖了两层逻辑，**两层都错**：登完再查一次
`check-login`「才算数」，以及「记下这个服务器被拦了、以后不再登」（`localStorage` 键
`dsh-project-panel:webuser-login-blocked:<base>`，按天保鲜）。前者会把好会话判成坏会话，
后者会让用户**每次都被要求登一遍** —— 实际症状就是：用户重启后点 `index.html` 依然报超时，
面板还理直气壮地说「这个服务器以后不再问」。**现在两套都删了**，`openOnPlatform` 只剩三步：
查一次 →（未命中就）登一次 → **无论成败都直接开预览页**。

**这一切都按服务器分开**：探测、登录、那个记住键，全都以 `base` 为参数 / 后缀，cookie 本身也按域存。
所以**同一台服务器**上登录过一次之后，点这台服务器下任何项目的 `index.html` 都直接进
（开头的 `check-login` 命中就省掉登录）；换一台服务器则各走各的登录，互不顶替、也不共用会话。

**平台的登录 cookie 30 分钟就过期**（平台侧定的），这条决定了整个流程的形状：

- 「先查会话」不是优化而是常态：30 分钟内连点几个页面命中一次，其余每次都得重登。
- 自动登录因此是**主力路径**，不是兜底 —— 浏览器放行时用户基本无感：点 → 探测未命中 → 自动重登 → 进。
- 浏览器拦下 `Set-Cookie` 时自动登录就白登，只能由用户在预览页**手动登一次**（第一方，
  cookie 存得进去），之后 30 分钟内都畅通。

**想彻底免掉手动登录，只有一条路：让插件页和平台同站。** `SameSite=Lax` 的分界线是「站点
（eTLD+1）」而不是端口 —— 如果 `dsh web` 也通过平台那台机器的域名 / IP 访问（例如同域反代到
`:3080`），插件的请求就成了**同站**请求，Lax cookie 照带，探测、登录、预览页整条链全自动。
用 `127.0.0.1:3080` 访问时做不到这一点。

> **实际定型（用户实测后的结论）**：这条同站的路走不了 —— `dsh web` 固定跑在本机
> `127.0.0.1:3080`，也不方便为它单独配反代；浏览器里放行第三方 Cookie 同样不可行。
> 所以**用户侧就按「手登一次」用**：第一次（以及每次会话过期后）在平台自己的登录页登一次，
> 之后 30 分钟内点任何页面都直接进。插件这边不再为「免登录」做任何额外动作，
> 那句「自动登录」只是**跨站条件允许时**才会生效的加分项，不是承诺。

> **踩过的坑：`Number.isFinite` 不做类型转换。** `localStorage.getItem` 回来的是**字符串**，
> `Number.isFinite("1759…")` **恒为 false** —— 上面那段「记住这个服务器」的记忆因此从未生效，
> 每次点击都白试一次自动登录（功能上看不出来，只是多打一个请求），必须先 `Number(raw)` 再判。
> 探针必须**注入 `raw`（字符串 / null）而不是数字**才抓得到这条。那段记忆现在整个删了
> （前提就不成立），但下次再往 `localStorage` 里存数字时，这条教训照样适用。

### 后台账号密码存在服务器档案里

`.env` 里那对 `USERNAME` / `PASSWORD` 是**设计器**账号（`scaffold/source-*.js` 拉取 / 推送一直用它）。
后台那套账号是**另一回事**：`manager/web/login` 只认后台账号，拿设计器账号去登会得到「用户名或密码错误」，
症状看起来像「密码填错了」。一套凭据服务不了两件事，所以后台那套单独存 ——
不过**预览页那次登录（`web_user/login`）两套都收**（见上），插件按设计器优先挑。

- **存在服务器档案里**（`project-config.json` 的 `servers[]`），字段 `adminUsername` / `adminPassword`
  / `adminTenant`，就在原有 `username` / `password` 旁边。「脚本」页签点档案的**「编辑」**，
  表单最后三行是「后台租户」/「后台账号」/「后台密码」。
- **后来还是写进 `.env` 了**（`ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_TENANT` / `ADMIN_LOGIN_PID`，
  见下面「脚本也该用后台会话」那一节）。原先这里写的是「不往 `.env` 写 —— 脚本用不到它，少一处密码落盘」，
  那句随着脚本改用后台会话就作废了：**脚本恰恰需要它**。取舍见新那节。
- **`publicServer` 只放行 `adminUsername`**，密码那边和设计器密码一样只给 `hasAdminPassword`
  （client 靠它决定密码框是「留空即不改」还是「后台登录密码」）。`projectPlatformAuth` 是唯一的例外，
  它当真把密码给页面 —— 因为浏览器得自己去做那次登录。
- **保存的规矩和设计器密码一模一样**（`projectSaveServer`）：`adminPassword` 不是字符串就**保留原值**；
  是字符串（含空串）才覆盖。面板那边点「清空」会传空串，于是清得掉。
- **没维护时的提示分两种**（`openOnPlatform` 里看 `hasServer`）：绑了档案但两套账号都没有 →
  「服务器档案里还没维护账号密码 —— 打开平台预览页得先登一次平台自己的会话，用「设计器账号 / 密码」
  或「后台账号 / 密码」都行。到「脚本」页签点这个档案的「编辑」补上」；压根没绑 →「这个工作区
  还没绑服务器档案……」。别把这两种混成一句，不然用户不知道该去哪儿。
- **`tenantName` 也在这里了**：档案的 `adminTenant` 优先于 `.env` 的 `TENANT_NAME`，都没有才用 `admin`。
  和两个密码同一套保存规矩 —— 不给这个字段就保留原值，给了（含空串）才覆盖，`envValue(...).trim()`
  顺手把两侧空格去掉（从平台那边复制租户名常带空格）。
- **`adminTenant` 为空串是正常状态**，不是「没填错」：host 侧读的时候 `"" || env || "admin"` 逐级兜底，
  所以「留空即 admin」这句话在表单占位符、保存、读取三处是一致的。新建档案的初值也是空串
  （`lib/client.js:4606`），别写成 `"admin"` —— 那样占位符永远显示不出来，还会把默认值硬写进磁盘。

探针（临时工作区 + 假值，跑完即删）：**13/13** —— 档案里填了租户就用它、档案留空回落到 `.env` 的
`TENANT_NAME`、两处都没有给 `admin`、没绑档案时 `hasServer=false` 但仍给 `admin`（好让页面先把
「去补账号」的提示说完）、更新时不传 `adminTenant` **保留原值**、显式传新值生效、两侧空格被 trim。
最早那版这里有个真 bug：`server.adminTenant = envValue(source.adminTenant ?? "").trim();` 不传就写成
空串，把档案里已有的租户悄悄抹掉 —— 探针第 9 条抓到的，改成 `if (typeof source.adminTenant === "string")`
后转绿。**凡是「编辑表单回填 → 保存」的字段，host 侧都要想清楚「不传」到底是不是「清空」。**

旧探针（后台账号密码那次）：22/22 —— 档案里有账号时取到那对值、`.env` 的 `TENANT_NAME`
覆盖默认、绑了空档案时 `hasServer=true` 但账号为空、没绑档案时 `hasServer=false`、新建档案落盘
两个字段、更新时不传密码保留原值、显式传空串清空、`projectGetConfig` 不吐明文密码。

## 脚本也该用后台会话：业务接口只认它

起因是一份交接清单 `后台登录改造说明.md`（用户原话：「之前描述的后台登录有问题」）。核心一条：
**平台把「项目包同步」和「业务接口」拆成了两套鉴权。**

| | 接口 | body | 能干什么 |
| --- | --- | --- | --- |
| 设计器 | `…/magical_lowcode/server/web/login` | `{userName, password}` | 拉 / 推项目包（`local-export`、`local-import` 这类） |
| 后台 | `…/magical_lowcode/manager/web/login` | `{tenantName, username, password, projectUuid}` | 以上全部 **+ openapi / crud 等业务接口** |

`scaffold/source-*.js` 一直用的是**前者**。所以只要脚本里开始调业务接口（比如按条件查一张表），
就会撞上 `{"flag":false,"code":-20,"desc":"请重新登录"}` —— 而**登录那一步明明是成功的**。
这种「半好不坏」最难查：报错说的是会话，实际是会话的**种类**不对。

### 后台凭据怎么到脚本手里：方案 A

两条路，清单强调只能选一条：

- **A（选它）**：`applyConfigToEnv` 把 `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_TENANT` /
  `ADMIN_LOGIN_PID` 一并写进工作区 `.env`。
- B：只在 `projectRunScript` 的 `spawnEnv` 里注入，不落盘。

选 A 的理由不是「方便」，是 **B 会退化**：不落盘的话，用户在终端手动 `node source-page-pull.js`
时环境里没有那四个变量，`resolveLogin` 就悄悄退回设计器登录 —— 于是同一个脚本「在面板里跑没问题、
在终端跑就报请重新登录」。**同样的输入给出不同的行为，比多一处密码落盘糟得多**，
何况 `.env` 里本来就躺着设计器密码，备份机制（`project-env-backups`）也是一视同仁。

### `resolveLogin` 是个纯函数，没有全局状态

`scaffold/utils.js` 里新增 `resolveLogin(serverUrl)`，把「选哪套接口」收成一处：

```js
ADMIN_USERNAME && ADMIN_PASSWORD 都在且非空
  → { mode: 'manager', url: …/manager/web/login,
      body: { tenantName: ADMIN_TENANT || TENANT_NAME || 'admin',
              username, password,
              projectUuid: ADMIN_LOGIN_PID || PLATFORM_LOGIN_PROJECT } }
否则
  → { mode: 'server', url: …/server/web/login,
      body: { userName: process.env.USERNAME || '', password: process.env.PASSWORD || '' } }
```

- **判据是「两个都在且非空」**，不是「有一个就算」—— 只填了账号没填密码时退回设计器，
  好过拿着半套凭据去后台接口那儿换个看不懂的报错。
- `login()` 跟着改成 `curl … --data-binary @-` + `execSync(cmd, { input: JSON.stringify(cfg.body) })`。
  顺手解掉一个老毛病：**密码以前是拼进命令行**的，会出现在进程列表里，含 `"` 或 `$` 时还会把命令拼坏。
- 五个脚本（`source-page-pull` / `source-api-pull` / `source-db-pull` / `source-page-push` /
  `source-api-push`）改叫 `utils.resolveLogin(SERVER_URL)`，url 和 body 都从 `cfg` 取。
- `source-db-pull.js` / `source-clone.js` / `source-push.js` 原先**各抄了一份 `loadEnv`**，
  一起删掉改用 `utils.loadEnv()` —— 三份抄本漂移过一次（抄成 `if (!process.env[key])`「不覆盖」，
  于是 Windows 自带的 `USERNAME`＝当前账户名会顶掉 `.env` 里的登录名），没有理由再留三份。
- `ensureLogin` 只是转发参数给 `login`，没动。`utils.js:88` 那处硬编码的 `server/web/login`
  是**回退分支**，应当保留 —— 全库就剩这一处。

### `PLATFORM_LOGIN_PROJECT` 是两处同源

同一个常量在两个地方出现，改一处就得改另一处（注释里互相指了路）：

- `lib/index.js` 的 `PLATFORM_LOGIN_PROJECT` —— 写 `.env` 的 `ADMIN_LOGIN_PID`。
- `scaffold/utils.js` 的 `PLATFORM_LOGIN_PROJECT` —— 脚本侧的兜底（`ADMIN_LOGIN_PID` 没给时用）。

> `lib/client.js` 里**曾经**也有一份，那是预览页还在用 `manager/web/login` 的时候。
> 现在预览页走 `web_user/login`，那条接口的 `projectUuid` 传项目真实 uuid，所以 client 那份删了。

`scaffold` 那一份不能从插件 import（`link:` 装法不装传递依赖，脚本又是拷到工作区里独立跑的），
所以只能是硬编码常量 —— 好在它是个**平台约定**，不是某个客户的配置。

### 两个把值读成 `undefined` 的老坑

`loadEnv` 以前是 `line.match(/^([^=]+)=(.*)$/)`。两个坑都能让 `.env` 静默失效：

1. **CRLF。** JS 里 `.` **不匹配行终止符**，而 `(.*)$` 要一路吃到行尾 —— 行尾站着 `\r`，
   于是**整行匹配不上**，所有键变 `undefined`。最阴的是 `USERNAME`：它退化成 Windows 自己的
   同名环境变量（当前账户名），打印出来像模像样，只是登录名不对。
2. **BOM。** 记事本「另存为 UTF-8」会在开头加 `EF BB BF`，第一个键变成 `"\uFEFFSERVER_URL"`，
   症状和上面一模一样。

现在两头都堵上：`readFileSync(...).replace(/^\uFEFF/, '')` + `line.trim().match(...)`。
探针里留了一条**反向断言**（「旧写法确实读不到」）—— 否则「修好了」可能只是因为测试数据恰好是 LF。

### `projectSaveServer` 的「不传」语义终于统一了

`adminUsername` 一直是无条件覆盖（`envValue(source.adminUsername ?? "")`），
调用方漏传就把已有的后台账号**悄悄清空**。`adminTenant` 和两个密码早就是
「`typeof source.X === "string"` 才动」，只有它漏了。改成同一套规矩：

- 不传（`undefined`）→ 保留原值；传空串 → 清空；传新值 → 覆盖。

面板表单照旧（它总是带上 `adminUsername`，所以「清空」按钮照常工作）。**通用教训**：
凡是「编辑表单回填 → 保存」的字段，host 侧都得想清楚「不传」到底是「保留」还是「清空」。

### 验证

三个一次性探针（跑完即删，`DSH_HOME` 指向临时目录）：

| 探针 | 覆盖 | 结果 |
| --- | --- | --- |
| `_probe-resolve-login.cjs` | `resolveLogin` 的分支：无 `ADMIN_*` / 两个都给 / 租户三级回退 / `ADMIN_LOGIN_PID` 覆盖 / 只给一个仍走设计器 / 空串仍走设计器 / CRLF 能解析 | 13/13 |
| `_probe-admin-env.mjs` | `applyConfigToEnv` 写 `.env`：四个键、`ADMIN_TENANT` 空值兜 `admin`、设计器三键不受影响、已有自定义键与注释保留、密码里的 `\r\n` 被摘掉 | 12/12 |
| `_probe-e2e-pull.mjs` | **端到端**：真档案 → `applyConfigToEnv` → 临时工作区铺 scaffold → `node source-db-pull.js` | 10/10 |

端到端那一跑是真正的证据（它走的是业务接口 `local-export`）：

```
服务器地址: http://<服务器地址>:28080      ← 不再是 (undefined)，CRLF 修复生效
✓ 登录成功
下载URL: …/magicalcoder/user/project/local-export?projectUuid=…&includeTypes=database
✓ 项目已下载: 255.47 KB
✓ 处理了 10 个数据库配置 / ✓ 生成了 157 个表文件 / ✅ 拉取成功!
```

`_probe-e2e-pull.mjs` 会在 `finally` 里把 `project-config.json` **还原成跑之前的样子** ——
`applyConfigToEnv` 会往档案里加一条临时工作区的绑定，不还原就是把垃圾留在用户配置里。

**这个改动动过 host 半边（`lib/index.js`），要重启 `dsh web` 才生效。**

### 为什么这条路值得走一遍

用户最初报的是「打开这个页面打不开，我用的账号密码是没问题的」。查下去发现是**平台把
「项目 ID 不对」报成了「用户名或密码错误」** —— 一句谎报把排查方向整个带偏。清单里那套
「两套接口、两套凭据、两个 uuid」的说法是对的，只是原来的实现把「登录用哪个项目」
和「预览页看哪个项目」混成了一个变量。**报错文案会骗人，只有实测的请求-响应矩阵不会。**



## 同一个 uuid，两台服务器：目录得按来源分开放

用户报的：「拉取数据的时候，根据服务器区分项目，现在项目id一致服务器不一致的拉下来会把其他服务器下相同项目的数据覆盖掉」。

项目 uuid 只在一台服务器内唯一，可本地目录名一直就是裸的 `<uuid>/` —— 于是两台服务器上
撞了同一个 uuid 时，两边往同一个目录里写：后拉的盖掉先拉的，**连 `.cookies` 也是共用的**
（同一个文件，后登的会话顶掉先登的，推的时候还会把 A 的会话带到 B 上去）。`db-pull` 更狠，
它是整包下载再解压，`databases/` 直接重建。

### 怎么分

规则写在 `scaffold/utils.js` 的 `resolveProjectDir(projectUuid, { serverUrl?, create? })`：
**先按来源服务器分文件夹，再放工程** —— `<工作区>/<主机-端口>/<uuid>/`。

| 情况 | 落到哪个目录 |
| --- | --- |
| 还没有 | `<主机-端口>/<uuid>/` |
| 老结构 `<uuid>/`（没有标记） | 迁移过去 |
| 老结构 `<uuid>/`，标记属于当前 `SERVER_URL` | 迁移过去 |
| 老结构 `<uuid>/`，标记属于另一台 | 不动它，按当前服务器另建 |
| 上一版的 `<uuid>@主机-端口/`（属于当前服务器） | 迁移过去 |

文件夹名就是 `serverKey()`：`http://203.0.113.10:28080` → `203.0.113.10-28080`。上一版用的是
「撞名才加 `@主机-端口` 后缀」，问题是同一个工程在两台服务器上时，一个叫 `<uuid>/`、
一个叫 `<uuid>@…/`，看着像两个不相干的目录；分文件夹之后「服务器」成了结构层，面板里能按
档案备注名显示（没维护备注就显示文件夹名），推送状态扫描也按 `<服务器>/<uuid>` 两级下去。

迁移是 `mkdir serverDir` + `fs.renameSync(old, target)`。**rename 失败就原地返回老目录并补标记**，
不让「搬不动」（编辑器占着文件）演变成推送失败。

判据是工程目录里的 `.project-source.json`（`{"serverUrl","projectUuid","serverKey"}`）。写成文件而不是
从 `.env` 现推，是因为**同一个工作区会换绑定服务器**，目录自己在哪儿、属于谁，得它自己说了算。

`writeSource` 内容没变就不落盘 —— 每个脚本都要调一次 resolve，每次都重写文件会让 mtime 一直动，
推送账本会把标记文件当成「刚改过」，整片目录永远显示待推送。

### 两个容易漏掉的点

- **推送不能造空目录**。`resolveProjectDir` 默认 `create: true`，推送脚本一律传
  `{ create: false }`：目录不存在就让原来的「请先运行 source-pull.js」报错照旧生效，
  否则推一个从没拉过的项目会先在本地凭空建一堆空目录，看着像推成功了。
- **面板侧要认两级**。`lib/client.js` 的 `PROJECT_DIR_RE` / `isProjectDir` 现在认两种：
  `<根>/<uuid>`（老）与 `<根>/<服务器>/<uuid>`（新）；`isStructurePath`、`pageProjectOf`
  用同一个 `base` 下标往下走。`lib/index.js` 的推送状态扫描也改成两级：根下目录先试
  `L1_PROJECT_NAME_RE`，不匹配再按 `SERVER_DIR_NAME_RE` 当服务器文件夹，读一层子目录。
  `pageProjectOf` 返回的仍是**纯 uuid**（预览页地址里的 `pid` 认的是项目 uuid）。

备注（`.dsh-project-names.json`）和推送账本都按**完整目录名**记，所以两台服务器上的同名工程
各记各的，不会互相串。

### 验证

- `scaffold/utils.js` 的 `resolveProjectDir` 探针 **22/22**：新工作区建 `<服务器>/<uuid>`、
  老 `<uuid>/` 无标记时迁移、老目录标记属于别的服务器时不迁移且另建、上一版 `@` 后缀目录
  同服务器时迁移、`create: false` 不建目录、同服务器第二个工程共用服务器文件夹、`serverKey`
  四种输入。
- 实跑：`D:\project\PythonWorkSpace\AI\本地工作区` 里拉一个页面，老目录
  `5c6b7a8d…/` 消失、新目录 `203.0.113.10-18080\5c6b7a8d…\` 出现，`.project-source.json` 内容正确。
- 探针都在临时目录里跑（复制一份 `utils.js` 过去、`NODE_PATH` 指插件根），跑完删掉。

### 老目录的局限

认领规则只能保证「以后不再撞」，判不出历史上那个目录到底是从哪台拉的 —— 它没有标记。
第一次拉取时 `.env` 指向哪台，就记成哪台。要是某个目录其实来自另一台，切到那台之后**重新拉一次**
最省事。

---

## 0.1.6：文件树推送按钮 / 气泡提示 / 隐藏点文件 / 两处根因（2026-11-03）

用户在一次反馈里提了五条（原话见对话记录），其中三条是面板交互，两条是「为什么别人遇到我没遇到」
的根因修复。

### 1. 子项推完了父节点还是橙的

根因不在面板记账，而在**拉取脚本把父分组的 `meta.json` 重写了一一遍**：

- `scaffold/source-api-pull.js` 的 `pullApi(api)` 会顺手 `writeJson(parentPath/meta.json, parentDir)`，
  哪怕内容一个字没变，`fs.writeFileSync` 也会刷新 mtime。
- 面板这边（`lib/client.js:1854`）单推/单拉只把**当前单元**记成已推送（`noAncestors: true`），
  父分组快照里那一截没跟着更新 —— 于是子项全绿、分组橙、`apis` 聚合也橙。

修法是让写入幂等：`writeJson` / `writeText` 写之前先比内容，一样就 `return false` 不落盘。
`source-page-pull.js` 的 `writeJson` 同样处理，`copyDir` 里的 `filterJson` 结果也改走它。

实测：对 `apis\上传下载` 下的某个 API 跑 `source-api-pull.js`，父分组 `meta.json` 的 mtime
前后一致；同一条命令再跑第二遍，两个文件的 mtime 全都没变。

### 2. 待推送旁边加推送按钮

`renderPushBadge` 里在徽章之后加 `inlinePush`：`usable === true && pushed !== true &&
node.aggregate !== true` 时渲染一个「推送」小按钮，`onClick` 里 `event.stopPropagation()` 再
`startUnit(node, "push", false)`。聚合节点（只有子项、自己没有 uuid 的目录）不给按钮 —— 它没有
可推的目标，点了只能报错。

### 3. 成功只弹气泡，失败才跳「脚本」页

原来 `startUnit` 无条件 `setView("run")`，等于每次推一个页面都把用户从文件树拽走。

- `startUnit` 去掉 `setView("run")`。
- `pollRun` 收尾按退出码分流：成功 → `setNotice("✅ 推送完成：「页面名」")`，失败 →
  `setNotice("❌ …，输出见「脚本」页签")` + `setView("run")`。
- `notice` 原来是页签上方一行常驻文案，改成 `position: fixed` 的底部气泡（`CSS.toast`），
  `useEffect` 里 4 秒后自动清空。

### 4. 按服务器分文件夹

见上面「工程目录怎么摆」一节，`<主机-端口>/<uuid>/` + 旧目录自动迁移。

顺带把「在文件树里对某个工程跑脚本时用哪台服务器」修对了：`lib/index.js` 的 `applyConfigToEnv`
新增第 4 参 `override = { serverUrl, projectUuid }`，只对这一趟生效、不改工作区绑定；
`projectRunScript` 用 `findProjectSource(root, projectPath)` 从目标目录往上找 `.project-source.json`。
不这么改的话，在 `A 服务器/<uuid>` 目录里点推送，实际写进 `.env` 的仍是面板当前绑定的那台。

### 5. 隐藏 `.` 开头的文件

`listProjectEntries` 一直有返回 `hidden` 字段（`dirent.name.startsWith(".")`），但客户端没人用。
`loadLevel` 里把 `entry.hidden === true` 的过滤掉即可。`.env`、`.project-source.json`、
`.cookies` 都从文件树消失 —— 它们还在磁盘上，只是不进树（「源码」页签里也看不到了，
需要时用「脚本」或外部编辑器打开）。

铺脚手架时写进工作区根的那十个文件也一样藏掉（`package.json`、`package-lock.json`、
`source-api-pull.js` 等七个脚本、`utils.js`）—— 用户原话：「铺脚手架的时候这几个文件也不要显示吧」。
判定放在 host 的 `listProjectEntries`（`SCAFFOLD_ROOT_FILES`）：只有路径正好是**工作区根**
时才给这些名字标 `hidden`，工程目录里同名的 `utils.js` 是页面自己的代码，照常显示。
它们不能靠「点开头」那条规则 —— 名字都是正常名字，所以加在同一个 `hidden` 字段上，客户端不用改。
想看它们：脚本类去「脚本」页签，`package.json` / `package-lock.json` 用外部编辑器。
探针验过：根上可见只剩 `AGENTS.md` / `help.md` / `project-rules.md` / `node_modules` /
两个服务器文件夹，进到服务器层一个都不藏。

### 6. 一键整理老目录（「整理」按钮）

用户实测「测试工作区」工作区时，根上同时躺着 `<uuid>/`（28080 的标记）和
`<uuid>@203.0.113.10-18080/`：脚本的自动迁移一次只认领 `.env` 里那一台，另一台永远挂在根上，
看起来就像重复的垃圾。用户原话：「这是另一个服务器的文件…不能自动整理吗？」「我不是想跑脚本
的时候自动整理，而是想加一个一键整理的功能」。

所以做成面板顶栏的「整理」按钮 + host 的 `projectTidyDirs` RPC，**不挂在脚本的 `loadEnv()`
上**：脚本根本不知道根上那些目录各自属于哪台服务器，而面板能逐个读 `.project-source.json`。

- 归位规则：有标记按标记里的 `serverUrl`；没标记先看面板绑定的服务器、再看工作区 `.env`
  的 `SERVER_URL`（老工作区没绑定过，但 `.env` 一直在用）；两边都没有就跳过 —— 猜错服务器比不搬更糟。
- 目标已存在：比两边的目录 `mtime`，新的一方留在 `<主机-端口>/<uuid>/`，旧的一方改名成
  `<uuid>.旧-<时间戳>` 放在同一个服务器文件夹里。**全程只 `rename`，不删任何文件。**
- 搬不动（占用 / 没权限）记进 `errors` 继续搬下一个，不整个中断。
- 备份名和 `@主机-端口` 后缀不匹配整理用的 `LEGACY_PROJECT_DIR_RE`，所以整理完再点一次是空结果，
  不会把 `.旧-*` 又搬一遍。

验证：临时工作区构造四种情况（无标记无 `.env` → 跳过；`@18080` 后缀 + 标记 → 搬进 18080；
根上新、目标旧 → 换入并备份旧的；`.旧-*` 备份名 → 不处理），三轮跑完结果与磁盘状态全都符合预期。
工具复用了 `sameServerUrl` / `readSourceMark` / `readProjectEnv`，时间戳用本地时间（`stampNow()`，
不用 `toISOString()` —— 那是 UTC，用户在目录名里看到的时间会差 8 小时）。

### 7. 点文件看源码 / 搜索里定位目录 / 气泡挪到右上

用户实测后连着提了三条体验问题，都是「多绕了一步」：

- **点文件默认看源码**：以前树里点文件走 `openFile()` → 官方预览器（HTML / Markdown 被渲染成页面，
  想看代码还得再点一次行尾的「源码」）。现在树行与搜索命中行的点击都改成
  `openSnippet()`（`openLocal(entry, "code")` → `openShotTab` 里 `setView("code")`）。
  唯一保留平台预览的是页面 `index.html`：`pageProjectOf(path, dir) !== ""` 时仍走 `openFile()`
  —— 本地这份是导出镜像，平台组件渲染不出来，只能去平台自己的 `publish.html`。
- **搜索命中的目录能定位了**：以前 `revealHit()` 对目录只 `setExpanded()`，可搜索视图和文件树是
  互斥渲染分支，展开根本看不见，用户点了像没反应。现在目录命中走新的 `openInTree(path)`：
  清空搜索 → 切回 `tree` → 逐级展开祖先并 `loadLevel()` → `setSelected(path)` →
  280ms 后按 `[data-path]` 找到那一行 `scrollIntoView({ block: "center" })`。
  用 DOM 查询而不是 ref，是因为行是每次渲染现拼的，拿不到稳定引用。
- **气泡挪到右上角**：`CSS.toast` 原来是 `left:50% / bottom:56 / translateX(-50%)`，正好压在会话
  输入框和脚本日志上；回退色还是 `rgba(32,32,36,.94)` 半透明，浅色主题下文字糊。改成
  `top:8 / right:12`、`maxWidth:min(520px,62vw)`、实色回退 `#202024`、加边框与更重的阴影、
  字号 12.5 / 行高 19。`pointerEvents:"none"` 保留，盖住按钮也点得动。

顺带查清用户报的「整理失败：主机侧 RPC projectTidyDirs 失败：HTTP 404」：不是代码问题。
`lib/client.js` 是每次请求现读磁盘的，所以**旧 host 进程 + 新 client 文件**这个组合下按钮会先出现，
但 host 的 RPC 表是启动时注册的，点下去就是 404。`Get-NetTCPConnection -LocalPort 3080` 确认
重启后由新进程监听（启动时间晚于 `lib/index.js` 的 mtime），刷新页面即恢复。

### 8. 临时文件规范（`.ai-tmp/`）

AI 改工程时会在工作区根上留下 `_patch_html.js`、`_probe_*.js`、`_query/` 这类一次性文件，
和源码混在一起。规范写进 `scaffold/AGENTS.md`（速查）与 `scaffold/project-rules.md`（完整条款）：
一律放工作区根下的 `.ai-tmp/`，命名带用途和日期，做完就删；**绝不放进 `pages/` / `apis/` /
`databases/` 这些会被打包推送的目录**。`.ai-tmp/` 以点开头，正好被「隐藏点文件」一起盖住。

### 9. 账本键带上工程目录（同 uuid 的两台服务器不再互相踩）

用户实测：在 `203.0.113.10-18080/1f2e3d4c…/pages/生产管理` 点「推送」/「拉取」，气泡说
「完成（状态已更新）」，可这行徽章还是「● 待推送」；隔壁 `注塑报工(分摊版)` 同样。

根因不是记账没跑，是**账本键撞了**：页面 uuid 是服务器发的，而同一个工作区里可以躺着
**同一个工程在两台服务器上的副本**（`<主机-端口>/<uuid>/`，这正是 0.1.6 刚做的目录隔离）。
两个副本里 `pages/生产管理/page.json` 的 `uuid` 一模一样（实测都是 `9b2e5f7a…`），
账本键却只有 `工作区|page:<uuid>` —— 于是：

- 在 18080 上推完 → 写进去的是 18080 那份的快照（195 个文件）；
- 面板扫到 28080 那一份时读同一条记录 → 文件集合、mtime 全对不上 → 永远「待推送」；
- 反过来推 28080 又踩回 18080。

修法：`pushProjectOf(relPath)` 从相对路径里认出「工程目录」那一段（新结构 `主机-端口/uuid`，
老结构 `uuid`），账本键变成 `工作区|<工程目录>|page:<uuid>`。`projectPushStatus` 扫描时按每个
单元自己的 relPath 算，`projectMarkPushed` 按传入的 relDir 算，两边同一个规则。

升级兼容：`computePushStatus` 收一个 `legacyKey` 兜底 —— 新键没有记录时先读旧的
「不带工程目录」的键，**只读不写回**。不这么兼容的话，升级后所有单元都会因为「新键没记录」
被登记成已推送，把用户真实的「改了没推」一把抹平。`projectResyncPush` 则新旧两种键一起清
（它的语义就是「这一片重记」，留着旧键当兜底反而会一直脏）。

验证（探针，构造两个服务器文件夹、同名页面同 uuid）：首次扫描两台都 pushed → 只改 18080
→ 它 dirty、28080 仍 pushed → 标记 18080 → 两台都 pushed → 只改 28080 → 它 dirty、18080
仍 pushed。五条全过。

顺带修了一个「点了没反应」的观感问题：行内「推送」按钮点下去只是把脚本拉起来，脚本跑完
之前界面不会有任何变化（不跳页签、不 loading），用户会以为没点上。现在点击立刻把按钮换成
「推送中…」并置灰，气泡同时说「⏳ 正在推送「…」…」；`runRunning` 回到 false 时自动摘掉。

### 10. clone 下来一整片「待推送」

用户报：刚克隆下来的工程，`apis` / `pages` 都是橙的。

两个原因叠在一起：

1. **`projectResyncPush` 按 `join(root, project)` 找工程目录** —— 这只在「工程目录就叫 uuid」
   时成立。新版把工程放在 `<主机-端口>/<uuid>/`，拼出来的路径根本不存在，函数直接
   `"项目目录不存在，没动账本"` 返回。于是 clone 完成后那一步「清账重记」静默失效，拉下来的
   文件 mtime 全是新的，一进去整片橙。改成 `findProjectDirs()`：按 uuid 在根下（最多 3 层）
   找 `<uuid>` / `<uuid>@主机-端口` / `<主机-端口>/<uuid>`，找到几个清几个。
2. **账本键原来只认「uuid 命名的工程目录」**（`pushProjectOf` 里查 `LEGACY_PROJECT_DIR_RE`）。
   可工程目录也可能叫项目名，认不出来就退回工作区级键，跟别的副本共用一条记录。
   现在判据改成「`pages` / `apis` / `databases` 之前的所有目录段」，不看目录叫什么名字。
   老键（`工作区|page:<uuid>`）只在「那段工程目录确实是 uuid 命名」时当兜底读 ——
   clone 出来的新目录、两台服务器各自的副本都不会去读别人的账。

验证（探针）：新结构 `<主机-端口>/<uuid>/pages/<页面>`，首次扫描 pushed → 改 mtime → dirty →
`projectResyncPush(zone:"*", project:uuid)` 返回 `targets:1, dropped:1` → 再扫描全 pushed。
另一个探针验了「项目名目录」：同一 uuid 两份副本（`测试工作区/示例项目` 与
`测试工作区/203.0.113.10-18080/<uuid>`），账本里预置老键 → 项目名那份是 pushed（不读老键）、
uuid 那份是 dirty（保守读老键），两份的键互不相同。

再补一处：上一版 `pushProjectIsUuid` 只取路径**最后一段**判断（`project.split("/").pop()`），
`<主机-端口>/<uuid>` 的最后一段仍然是 uuid，于是新结构也被当成老结构、继续读
`工作区|page:<uuid>` —— 两台服务器同 uuid 又会串在一起（现象：先 clone 的那份显示已推送，
后 clone 的那份整片待推送）。现在只有「根下直接一层目录」才认老结构
（`project.indexOf("/") >= 0` 直接返回 false）。实测 2838 个节点：正式库 1419 全 pushed、
测试库 1419 全 pushed，两侧 `apis` / `pages` 聚合节点也都是 pushed。

### 11. 最后一级文件夹按类型上色；完成提示挪到顶部居中

用户要「最后一个层级的文件夹用其他颜色显示区分」：API 橙、databases 蓝、pages 绿。

- `lib/client.js` 新增 `unitTint(entry)`：只有目录参与。先看推送状态里认出来的单元
  （`node.pushable === true` 且 `scope === "api"` → 橙、`"page"` → 绿）；分组的 scope 是
  `aggregate`、坏清单是 `broken`，都不会变色。`databases` 底下没有清单文件，按
  「`databases` 之后正好一层」认库目录 → 蓝。
- 颜色只染名字（加粗 600）与色值本身，图标、徽章、行底色都不动；色值取中等明度，
  浅色主题不刺眼、深色主题也压得住。
- 顺手把完成气泡从右上角挪到**顶部居中**（右上角会被滚动条和顶部工具条挤掉，窄面板里
  尤其容易被挡），停留 4 秒 → 6 秒，文案前面加 `✅`。

验证：`node --check lib/client.js` 通过；实际渲染等用户刷新页面看。

## 0.1.9：AI / 终端推的也算数（推送戳）

### 12. 别人推的，面板看不见

用户报：「我让 ai 帮忙推送的话这边显示的就还是待推送」。AI 会话（或自己）在终端里跑
`node source-page-push.js …` 是能推成功的，但面板的账本只在**经由面板发起的运行**结束时
逐单元刷新，所以那条目录一直停在「待推送」—— 徽章在说假话，越看越不敢信。

试过的几条路：

- 让面板定时去问服务器「这个页面最新版本是什么」—— 平台没有这种比对接口，而且每个单元
  都问一次，代价太大。
- 让脚本直接写面板的账本（`~/.dsh/project-push-state.json`）—— 脚本不知道 `DSH_HOME`，
  而且两个进程同时写同一个 JSON 会互相覆盖。
- **落到「留个戳」**：脚本推送成功后，往工作区根 `.push-log.jsonl` 追加一行
  `{ at, zone, dir }`；面板扫描时补账。

判定用时间戳而不是文件清单，正好对上语义：一个单元里**所有文件的 mtime 都不晚于这个戳**，
说明「现在磁盘上这一版就是推上去的那一版」；之后谁再改文件，mtime 变新，自动又变回待推送。
戳允许落在父目录上（整片 `pages` 推过一次，就覆盖它下面所有单元）。

实现：

- `scaffold/utils.js` 新增 `appendPushMark(zone, absPath)` + `prunePushLog()`：相对路径用
  正斜杠（跟账本里 relPath 同一套），工作区外的目录不记（`..` 开头、跨盘符时
  `path.relative` 会直接给绝对路径，用 `path.isAbsolute` 一并挡掉）；日志只留最近 30 天、
  最多 5000 行。写失败不影响推送结果。
- `scaffold/source-page-push.js` / `source-api-push.js` 在「✓ 上传成功」之后各调一次。
  `source-push.js` 只是串行调度子脚本，子脚本自己会写，不用重复。
- `lib/index.js` 新增 `readPushLog(root)` / `pushMarkOf(log, rel)`；`projectPushStatus`
  每个请求读一次日志，在 `computePushStatus` 之前补一笔：
  `state[key] = { files: current.files, pushedAt: markAt }`，并且只在
  `markAt > 已记的 pushedAt` 时写，避免每次扫描都把账本刷一遍。

验证（探针 `_tmp_mark_probe.mjs`，临时 `DSH_HOME` + 临时工作区，跑完已删）：首次扫描
pushed → 改文件 dirty → 写戳（整 `pages`）pushed → 戳之后又改文件 dirty → 只戳单元目录
也 pushed。5 条全过，账本键形如
`…\.tmp-ws-mark|203.0.113.10-28080/1f2e3d4c…|page:9b2e5f7a…`。

已同步到三个真实工作区的 `utils.js` / `source-page-push.js` / `source-api-push.js`
（覆盖前各留了一份 `.scaffold-backup-<时间戳>`）。


## 0.1.11：卡片区自己选项目 / 配置不再被写丢 / 切换即写 .env（2026-11-05）

起因是四个问题连在一起的。用户先说「点击运行的时候克隆的到底是示例工程还是某工程」，
然后指出「这片区域应该改成全部都要先选项目，然后拉取的是这个指定服务器下的」「项目下拉
就只是项目管理了相当于」，接着配置文件被清空、最后是「切换服务器后还需要手动点击写入 .env
太麻烦了」。

### 1. 四张卡片各自挂项目下拉

`RUN_CATALOG` 里「拉取全部 API」「拉取全部页面」补上 `project: true`（原来只有「克隆整个项目」
「拉取数据库」有），`lib/client.js` 的卡片渲染统一多一行小字「目标项目：」。

难点是脚本参数口径不一致：

- `source-clone.js` / `source-db-pull.js` 是 `process.argv[2] || process.env.PROJECT_UUID`，
  项目 uuid 可以直接塞 argv[2]；
- `source-api-pull.js` / `source-page-pull.js` 的 argv[2] 是「`-a` 或单个 id」，
  塞不下 uuid —— 项目只认 `.env`。

所以带 `-a` 的卡片走 `.env`：`startRun` 里判断 `args.indexOf("-a") >= 0` 就不往 argv 里
塞项目，改成把 `projectUuid` 传给 host，由 `projectRunScript` 调
`applyConfigToEnv(root, "", pickedUuid, projectMark)` 落到 `.env`。四张卡片的参数口径就此统一。

服务器下拉 onChange 里顺手 `setRunProject("")`：否则会出现「新服务器地址 + 上一台的项目 uuid」。

### 2. 配置文件被清空 —— 两道保护

事故现场：`~/.dsh/project-config.json` 只剩 267 字节，`servers: []`、`workspaces` 只剩一条
空绑定（3 个档案 + 4 个工作区绑定全丢），文件 mtime 与那次重启同一分钟。

成因链：旧 `readConfig()` 把「读失败」和「文件本来就不存在」当成同一件事，都返回
`normalizeConfig(null)`；而 `updateConfig` 是「读 → 改 → 写」，拿着这份空配置整份覆盖。
于是只要文件里出现半截 JSON（写盘中断、或重启时新旧两个进程撞在一起），下一次任何写操作
都会把档案清空。

- `writeConfig()` 改原子写：先写 `project-config.json.tmp-<pid>`，再 `rename` 覆盖。
- `readConfig()` 分两步：`readFile` 与 `JSON.parse` 分开 catch，只有 `ENOENT` 算正常，
  其它失败记 `configBrokenAt`。
- `updateConfig()` 在 `mutate` 之后拦一道：`configBrokenAt !== 0 && config.servers.length === 0`
  时把原文件 `copyFile` 成 `project-config.broken-<时间戳>.json`，抛 `config-unreadable`，
  **不覆盖**。

验证（探针 `_tmp_guard_probe.mjs`，临时 `DSH_HOME` + 临时工作区，跑完已删）：正常写入 OK →
把配置文件写成 `{"servers": [` → `projectBindWorkspace` 返回 `config-unreadable`、原文件
一个字节没动、生成 1 个 broken 备份 → 换成合法空配置后写入恢复正常。

数据恢复：用 `~/.dsh/project-env-backups` 里最新那份 `.env` 的账号密码重建了 3 个档案
（某客户 / 正式服务器 / 测试服务器）与 5 个工作区绑定，坏文件先备份再重写；另外清掉了一条
只差大小写、永远命不中的重复绑定键。

### 3. 切换服务器 / 项目就直接写 .env

`bindWorkspace(serverId, projectUuid, writeEnv)` 新增第三参，四个调用点（换服务器、换项目、
删掉当前项目、新增项目后自动绑定）都传 `true`，里面 `await applyConfigRef.current?.()`
落 `.env`。「写入 .env」按钮保留，用于 `.env` 被手改乱后手动重写。

`applyConfigRef` 这一层是为绕开「`applyConfig` 定义在 `bindWorkspace` 之后」——
把它的名字写进 `useCallback` 依赖数组会撞上「const 还没初始化」，之前为这个白屏过一次。

成功不再弹气泡（用户：「手动切换项目和点击『写入 .env』按钮的时候不需要这个提示」），
只剩失败时提示；备份文件照样生成，只是不报路径了。

### 4. 服务器下拉不再混一个「（未选）」

那个 `value=""` 的占位项是用来解绑的，不是档案，混在真档案里会被当成第四台服务器
（用户原话：「这边只维护了 3 个服务器的配置信息，多出来的这个未选是哪来的」）。
现在只有「一个档案都没有」或「当前工作区确实没绑服务器」时才渲染它。

### 验证与发布

`node --check lib/client.js`、`lib/index.js` 均通过；改动里对真实服务器地址、工程 uuid、
客户名、账号做了一遍扫描，0 命中。四张卡片的 `.env` 落盘路径先用探针验过
（假 `source-api-pull.js` 打印 argv 与 `PROJECT_UUID`，确认 `cmd` 里 argv 一个字没变、
`.env` 换成了卡片选的项目）。

## 0.1.12：拉取/克隆也留同步戳 / 同一个 uuid 的两个目录不再互相踩（2026-11-10）

用户原话：「某工程模块我刚刚从云端拷贝下来的，应该显示的都是已推送才对的啊」。
现象是整片橙，展开却发现每个子页面各自都是「已推送」，只有父目录（`任务清单`、`质检管理`）
和它们上面的 `pages` 聚合橙着。

### 1. 戳的含义从「推送过」改成「这一刻和服务端一致」

0.1.9 只在推送后写 `.push-log.jsonl`。可拉取/克隆更冤：它把本地换成服务端那一版，
**所有文件 mtime 都变成新的**，账本里还留着上次推送的旧 mtime → 面板一律判「改过没推」。
拉取从来没有「我知道它现在是干净的了」这条信息。

于是：

- `scaffold/utils.js` 里 `appendPushMark` 的注释重写，另导出语义化别名 `appendSyncMark`；
  文件名 `prunePushLog` 的上限 5000 → 20000 行（一次「拉取全部 API」就一千多行）。
- `source-page-pull.js`（拉单页 + 拉一批）、`source-api-pull.js`（单 API、分组目录、
  递归子分组）、`source-db-pull.js`（整片重建后一条戳）都补上 `appendSyncMark`。
- `source-clone.js` 不用动：它是串行调上面几个脚本，戳由子脚本落。

### 2. 补账时把祖先的「切片」也对齐

`snapshotDir` 是递归的：子页面的文件一换，父目录那一份快照就对不上。原来只有
`projectMarkPushed` 会向上刷祖先，而「脚本自己推/拉完、面板补账」这条路不刷 —— 于是
子页面绿、父目录永远橙。

抽了个模块级的 `alignAncestors(state, root, rel, selfFiles, stamp)`：从 `rel` 往上逐层找祖先，
把它快照里 `子目录/` 开头的那一截删掉、用当前子单元的 `selfFiles` 拼回去，`pushedAt` 取
`Math.max(旧, 新)`。`projectMarkPushed` 与 `projectPushStatus` 的补账分支都调它。

坑：第一版把它插进了 `HANDLERS` 对象字面量里 → `SyntaxError: Unexpected identifier`；
第二版传的是 `scanZone` 闭包里的 `pushKeyPrefix(resolved)`（**不带工程目录段**），
祖先的 key 因此算错、写进一条不存在的键上，探针里父目录照旧 dirty。改成每个祖先
自己 `pushScopePrefix(root, ancestorRel)` 才对 —— 账本键里的工程目录段是按「那个单元
自己」的路径推出来的，不能拿子单元的前缀套上去。

### 3. 两个目录同一个 uuid → 不再互相踩

`任务清单/注塑报工-员工-废弃` 与 `任务清单/注塑报工-员工复制` 的 `page.json` 里 `uuid`
一模一样（`9b2e5f7a…`，名字不同）。两个目录共用一个账本键，谁后写谁赢，另一个必然
「待推送」，父目录再被这条拖橙 —— 无论推哪个、标记哪个都没用。

扫描时用 `unitSeen` 记下这轮见过的单元键：第二次遇到同一个键的目录，产出一个
`duplicate: true` 的节点 —— 不记账、不参与聚合、徽章显示「⚠ 重复 uuid」（悬停提示
「只能留一个，删掉多余那个目录」）。重复节点当作 `pushed`，父目录就不会被它拖累。

### 验证

- 临时工作区探针（父页面快照里子切片写成 5 天前、再写一条指向子页面的戳）：
  写戳前父 `dirty` → 写戳后父 `pushed`，父快照里的子切片全部换成新值。
- 真实账本（复制 `project-config.json` + `project-push-state.json` 到临时 `DSH_HOME`）：
  给 `注塑报工-员工-废弃` 补一条戳 → `任务清单` 立刻变绿，`注塑报工-员工复制` 显示
  「⚠ 重复 uuid」；再给刚克隆的那个工程整片写戳 → 1062 个节点里未推送 0，`pages` 聚合绿。
- 三个真实工作区
  的 `utils.js` / 三条拉取脚本已同步，各自留了 `.scaffold-backup-*` 备份；
  9 个文件 `node --check` 全过。

## 0.1.13：克隆按云端整片重记账本 / 删目录顺手清账（2026-11-10）

用户原话：「还是不行，刚克隆下来的智家排程模块显示的还是待推送」。0.1.12 那套补账
是**按文件猜**：拿 mtime 和戳比、再给 5 秒余量兜住「目录先记账、文件后落盘」的时差。
可克隆的语义不是「我猜你改没改」，而是「本地就是云端那一版」—— 猜得再准，克隆之后
本地被覆盖的文件 mtime 全会变，逐文件比就可能漏，一漏就整片橙。

### 1. 整片戳：`whole: true`

戳从「某次推送的时刻」扩展成两种语义，用字段区分，老数据不用迁移：

- `appendPushMark(zone, absPath, options)` 多了第三参，`options.whole === true` 时多写一个
  `whole: true`；新增语义化入口 `appendSyncScope(zone, absDir)`，就是「这一片现在与云端
  完全一致」。
- 写方：`source-page-pull.js`（`-a` 拉完全部页面后）、`source-api-pull.js`（`-a` 拉完全部
  API 后）各写一条 zone 级整片戳；`source-db-pull.js` 本来就是整片删除重建，把原来那条
  `appendSyncMark` 换成 `appendSyncScope`；`source-clone.js` 在三种都拉成功时写一条工程根
  整片戳（`pulledAllZones`）。
- host：`readPushLog` 保留 `whole` 字段；新增 `pushScopeMarkOf(log, rel)`，与 `pushMarkOf`
  同构但**只认整片戳**；`scanZone` 里同时取 `markAt` 与 `scopeMark`。

判定顺序是「整片优先」：

```
byScope = scopeMark !== null && newest <= scopeMark
byScope 命中 → 整片重记（same !== true || recorded < scopeMark 才写）
否则      → 落回 0.1.12 的 byMark / byHeal 那套逐文件兜底
```

命中 `byScope` 时直接 `state[key] = { files: current.files, pushedAt: Math.max(recorded, scopeMark) }`
再 `alignAncestors(...)`，**不看 missing / changed** —— 这就是「以云端为主」。之后本地再改，
新文件的 mtime 会晚于这条戳，照旧显示待推送。

### 2. 删目录时把账一起清掉

用户原话：「删掉文件夹后账本也清掉」。原来面板删目录只动磁盘，账本里那几条 `page:<uuid>` /
`api:<id>` 还留着：下次克隆回来，键是老的、文件是新的 → 判「改过没推」，正是这次要修的现象。

新增 `async function forgetPushUnder(root, dir)`，在 `projectDeleteEntry` 里 `rm` **之前**调用
（键要靠 `page.json` / `meta.json` 算出来，目录一删就查不到 id 了）：

- 每层目录 `pushKeyOf(abs, pushScopePrefix(base, relPath))` 命中就 `delete state[key.key]`，
  老结构（uuid 命名的工程目录）顺带删 `pushKeyPrefix(base) + scope + ":" + target`；
- 祖先目录的**切片**也要摘：从 `record.files` 里删掉 `文件名 === name` 或 `文件名.startsWith(name + "/")`
  的项，否则父分组会拿着「已经不在盘上的文件」去比，永远橙着；
- 跳过 `.` 开头的临时件与 `PUSH_SKIP_DIRS`；只有真的删掉了东西才 `writePushState`。

单个文件删除**不动账本** —— 文件少了本来就该显示待推送，那是要推的改动。

### 验证

- 整片戳探针 6 个场景全绿：首扫全绿 → 改本地文件变待推送 → 写整片戳回绿 → 克隆后又改
  （mtime 推到戳之后）变待推送 → 再写戳回绿 → 工程根整片戳同样生效。
- 删账探针 5 个场景全绿：首扫 3 个单元全绿、给页面写的 `page:p1` 键删后消失、按云端重建
  后直接绿、删分组子目录后分组仍绿；对照组（绕开面板直接 `rm`、不清账再重建）稳定复现
  「待推送」—— 正是用户遇到的那条路。
- 真实工作区回归（宏一测试库，副本账本）：5392 个节点、待推送 0。
- 三个真实工作区的 `utils.js` + 四条脚本已同步（备份 `.scaffold-backup-20261110-115852`），
  5 个文件 `node --check` 全过。

### 生效方式（本地 link 安装）

`lib/index.js` 是宿主模块，改完**必须重启 `dsh web`**；`lib/client.js` 由 DSH 的 `client-hmr`
每 500ms 比对 mtime/ctime/size 后重读并广播，刷新或等几秒即可；`scaffold/*.js` 是工作区里的
普通脚本，直接生效。

## 0.1.14：克隆完还是「待推送」—— 扫描太慢 + 结果互相覆盖（2026-11-16）

用户报了两次同一个现象：克隆完 `pages` 还是橙的，`apis` 是绿的。第二次查实账本**早就对了**
（该工程 1060 条记录，最新 `pushedAt` = 09:28:15，正好是克隆写完工程根整片戳那一刻；拿副本
账本扫真实工作区：3910 个节点、待推送 0）。橙的是**面板停在克隆中途的那一帧**：那次扫描跑
的时候 `apis` 的戳（09:27:25）已经写了、`pages` 的戳（09:28:15）还没写 —— 于是 api 绿、page
橙，正好对上截图。克隆结束后面板不会再扫，就一直停在那一帧。

三个原因叠在一起：

1. 一次扫描 **15.7 秒**，这期间点别的动作全在排队；
2. `loadPushStatus` 没有请求序号：克隆期间发起的慢扫描可能比克隆后的新扫描**晚返回**，把绿盖回橙；
3. 面板不知道终端 / AI 会话里跑过脚本，没有理由重扫。

### 1. 日志从「每次线性扫」改成目录索引

`node --cpu-prof` 采样（18439 个样本）里 **`pushMarkOf` 占 63%**：每个单元都从头扫一遍
`.push-log.jsonl`（真机 9785 行），3900 多个单元 × 两次查询 ≈ 七千万次字符串比较，而纯 IO
（5431 个目录 / 13512 个文件的遍历 + stat）只要 1.5 秒。

`readPushLog` 之后先 `buildPushIndex(log)`，折成两张表：`any: Map<目录, 最新戳>` 与
`whole: Map<目录, 最新戳>`（只收 `whole === true`）。`pushMarkOf` / `pushScopeMarkOf` 改成
`newestUnder(index, rel)`：沿 `rel` 自己 → 父 → 祖父逐级查表取最大。同一工程 15.7s / 15.9s
→ **3.2s / 3.7s**，判定逻辑一行没改（整片戳探针 5 个场景复跑全绿）。

### 2. 只认最后一次扫描

`loadPushStatus` 加 `pushScanRef` 序号：进函数先自增并记下本次序号，`await` 回来发现序号
已经变了就直接丢弃（不落地、也不碰 `pushBusy`）。克隆后发起的新扫描不会再被旧的慢结果覆盖。

### 3. 面板自己发现「外面动过了」

新增只读接口 `projectPushLogStamp` → `.push-log.jsonl` 的 `mtimeMs`（文件不存在返回 0）。面板
每 **10 秒**问一次（`document.visibilityState === "visible"` 时才问，切回标签页立即问一次）：

```
戳比上次扫描「开始」还晚 → 扫描之后又有人写过戳（克隆 / 拉取）→ 重扫
```

比的是**开始**时间而不是结束时间，扫描途中写下的戳也会被看见，不会漏。

### 验证

- 端到端探针 5 个场景：首扫全绿 → 改文件变待推送 → 写整片戳回绿 → 戳后再改（mtime 推到戳后）
  变待推送 → 工程根整片戳回绿。
- 真实工作区（宏一测试库）：3910 个节点、待推送 0；扫描 3.2s / 3.7s / 3.2s。
- `node --check` 两个文件均通过。

### 生效方式

`lib/index.js` 与 `lib/client.js` 都改了：**重启 `dsh web`** 后刷新面板，3 秒左右扫完。

## 0.1.15：点目录一直「读取中」—— 首屏扫描把什么都挡住了（2026-11-20）

用户报（原话）：「这里为什么等了十几秒了还是加载中啊，这是在加载什么东西啊这样子太影响使用了啊」，
并补了一句「页面刷新后现在点击又是马上就有数据了」—— 这句把方向钉死了：不是接口慢，是**首屏那一次
扫描正在跑**。

现场：面板一进来就 `useEffect([dir, loadPushStatus])` → `loadPushStatus(dir)`，而这一次扫描在真机上
是 **6326ms、5540 个节点、3.00MB 响应**。用户第一下点目录就落在这个窗口里，那一行只好一直挂着
「读取中…」。另外 `.push-log.jsonl` 已经涨到 **20000 行**（`prunePushLog` 的上限），每次扫描都要
整份解析一遍。

### 1. 徽章晚 1.5 秒，树先出来

换工作区那个 `useEffect` 末尾不再直接 `void loadPushStatus(dir)`，改成 `setTimeout(…, 1500)`，
并把 `clearTimeout` 作为 cleanup 返回（切走就取消，旧目录的扫描本来也没意义）。

### 2. 扫描时明确说一声

新增 `renderPushScanHint()`：`pushBusy === true` 时在树上头挂一条
「正在后台扫描推送状态（大工程要几秒），期间可以正常展开目录、看源码」。
原来这时候界面一声不吭，用户没法区分「在忙」和「卡死」。

### 3. 日志只解析尾部

`readPushLog` 只读最后 `PUSH_LOG_TAIL_LINES = 4000` 行。补账只关心最近的戳（`prunePushLog`
保留 30 天），更早的对「今天该不该亮」没有意义。拿 200000 行（全量）跑同一份工作区对比过，
待推送结果一模一样。

### 4. 响应体瘦身

节点不再返回 `key`（`<前缀>:page:<uuid>` 那种，里面含完整绝对路径），面板侧本来也是用 `dir`；
去重从 `key + "|" + relPath` 改成直接按 `relPath`（同一个 relPath 不可能既是 broken 又是单元）。
响应 3.00MB → **2.59MB**，扫描 6326ms → **1463–2292ms**。

### 5. 校验数字改成「后补」

原来状态和校验挤在一次请求里：`lintCached` 走完全部单元才有响应。现在：

```
projectPushStatus(path, lint=false) → 节点 + 待补校验的 relPath 列表，状态先到
projectPushLint(path, rels)         → 每批最多 800 个单元的 errors/warns
```

面板每批 300 个送（`refinePushLint` 里循环），每批回来 `mergeLintInto` 就地合并，聚合节点
（`apis` / `pages` 那层）的 `errors/warns/lintedUnits/totalUnits` 沿 `relPath` 逐级往上累加重算。
徽章先出来、X16 稍后到。

### 顺带：全局规范「移除」不再报「对不上」

面板提示「模板已更新，可以移除再安装」，但 `projectRemoveGlobalRules` 只删与模板**逐字节相同**
的那份 —— 老安装（2933 字节）永远撞 `reason:"modified"`，用户照提示点必然失败。

现在支持 `force`：对不上时先把现有文件备份成 `AGENTS.md.bak-<时间戳>` 再删，返回 `backup` 路径；
面板侧用 `window.confirm` 问一次（文案里带上备份路径），确认后才带 `force`。

### 验证

- 分段一致性：状态段（`lint:false`）+ 分批补校验，合并后与一次跑完（`lint:true`）逐节点比对
  5540 个节点，`errors/warns/linted` **完全一致**。
- 回归探针（整片戳 + 删目录清账）：首扫全绿 → 改文件变待推送 → `pages` 整片戳回绿 → 戳后再改变
  待推送 → 工程根整片戳回绿 → 删目录后账本 `page:p1` 消失 → 重建后直接绿，7 项全过。
- 坏单元 / 重复 uuid 探针：broken 节点 `pushable=false`、重复的那个标 `duplicate` 且不参与聚合，
  补校验对坏单元返回 `json-invalid`。
- `projectPushLint` 一次送 1000 个单元会被拒（`too-many`，上限 800）。
- `node --check` 两个文件均通过。

### 生效方式

`lib/index.js` 改了 host 侧逻辑：**重启 `dsh web`**；`lib/client.js` 刷新即可（HMR 每 500ms 轮询）。

## 0.1.16：脚本登录先试后台、失败自动换业务账号 + 安装别再走 SSH（2026-11-26）

### 1. 登录：后台账号错不该拖死整条链

现象：面板跑 `node source-db-pull.js`，第一行就
`✗ 登录失败: {"flag":false,"code":-1,"desc":"用户名或密码错误"}`，可配置里业务账号密码是对的
（面板上「账号 有 | 密码 有」）。

拿 `~/.dsh/project-config.json` 里的真实凭据实测：

- `server/web/login`（业务账号 15105878621）→ `{"flag":true,"code":0}`
- 用它的会话调 `local-export` → 200、`application/octet-stream`、154365 字节、前 4 字节 `PK\x03\x04`
  ⇒ 业务会话完全够用
- `manager/web/login`（后台账号 80022）→ `{"flag":false,"code":-1,"desc":"用户名或密码错误"}`

即：`.env` 里有 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 时脚本先走 manager，后台密码一错整条就死，
而真正干活要的只是业务会话。

改法（`scaffold/utils.js`）：

```
loginCandidates(url) → [先 manager（有 ADMIN_* 时）, 再 server]
resolveLogin(url)    → loginCandidates(url)[0]   // 老调用点行为不变
isLoginOk(data)      → code 0/200 或 flag === true
login()              → 逐个试，全失败抛最后一条
```

`source-db-pull.js`、`source-api-pull.js`、`source-page-pull.js`、`source-api-push.js` 都改成拿
candidates 逐个来；从 manager 掉到 server 时打一行 `· 后台账号登录没通过，已改用业务账号登录`。
`source-page-push.js` **不动** —— page-import 不认 manager 会话，它本来就固定走业务账号。

`help.md` 里「两套登录接口，别搞混」那张表同步改成「有 ADMIN_* → 先试 manager → 失败自动改用 server」。

### 2. 三张整片推送卡收起来

`source-push.js`、`source-api-push.js`、`source-page-push.js` 各加 `hidden: true`，`project: true` 留着
（以后去掉 `hidden` 就直接带项目下拉）。11-23 放出来过、11-24 又全部要回去、11-26 再收起来 —— 来回三轮，
这次把注释一并写明白。

### 3. 目录「读取中」自愈

`levelHealRef` 原来是「只兜底树根」的单个字符串，现在换成 `Map`：`expanded` 里任何 `loading` 或缺失的
目录，1.5 秒后仍没数据就补一次 `loadLevel`（每个路径最多 2 次）。收起再展开不会重发，所以只能靠这个兜底。

### 4. 安装说明：`github:` 简写要走 SSH

`github:lzqzm/dsh-project-panel` 是 npm / pnpm 的简写，会被展开成 `git+ssh://git@github.com/…`，
没配 SSH key 的机器直接报「git 无法在无人值守的情况下完成 SSH 认证」。README 里改了三处：

1. 主推 `dsh plugin --profile web add https://github.com/lzqzm/dsh-project-panel.git`；
2. 补一条兜底 `git config --global url."https://github.com/".insteadOf "git@github.com:"`
   （公开仓库走 https 不需要任何凭据）；
3. 再补一条**完全不碰 git** 的：GitHub 给每个 tag 自动打源码包，直接装它即可
   `dsh plugin --profile web add https://github.com/lzqzm/dsh-project-panel/archive/refs/tags/v0.1.16.tar.gz`。

市场目录里那条同样是 `github:` 简写（本机市场缓存的键就是 `github:https://github.com/lzqzm/dsh-project-panel`，
别人的卡片上还标着 `v0.1.10` / `#b79a…`），作者侧改不到，只能等市场方换源。

> 顺带把两个「别人装不上」的真实报错也记下来：一条是上面这句 SSH；另一条是桌面端市场的
> 「已装在 profile 里，因此在运行 pnpm 之前就拒绝（`already-installed`）+ 更新前的构建未能验证恢复」——
> 那条是桌面端管理器的保护叠上了一次被打断的 remove→install，profile 没被改动，重启一次让它收尾，
> 不行就在市场里先卸载再装。

### 验证

- 回退实测（`ADMIN_PASSWORD` 故意写成 `wrong!`）：db-pull 输出
  `· 后台账号登录没通过，已改用业务账号登录` → `✓ 登录成功` → `✓ 项目已下载: 150.75 KB` →
  `✓ 处理了 3 个数据库配置` → `✓ 生成了 81 个表文件` → `✅ 拉取成功!`
- 五个工作区（`localdev`、`宏一`、`宏一测试库`、`岱美`、`低代码插件测试`）各同步 `utils.js` 与四个脚本，
  旧版备份在各自的 `.scaffold-backup-20261126-125732`。
- 卡片表：`.probe/catalog.mjs` 现在只回 4 张（api-pull / clone / db-pull / page-pull），全部 `project: true`。
- `node --check` 五个脚本 + 两个 lib 文件全过。

### 生效方式

脚本改动是磁盘文件，直接生效；`lib/index.js`（卡片表）要**重启 `dsh web`**；`lib/client.js` 刷新即可。
## 0.1.17：模板依赖不进 dependencies —— 桌面端市场装不上的真正原因（2026-11-27）

### 报错

桌面端从市场装 0.1.16 时，pnpm 明明跑完了、也 promote 过了，最后被 DSH 自己的
generation 校验拦下：

```
generation-install: installed in 65852ms
generation-install: promoted to dsh-project-panel+0.1.16+1c7571253022
generation-install: generation peer validation failed: readable-stream: string_decoder
resolves outside the generation and installation closure; string_decoder; …
```

### 原因

`dependencies` 里那四个包（axios / archiver / form-data / unzipper）插件自己一行都不
import，只给铺到工作区的脚本用，但它们的传递依赖一路带下来：

- `unzipper@0.10` → `readable-stream@~2.3.6` → `string_decoder`
- `archiver@6` → `readable-stream@^3.6.0` → `string_decoder`

pnpm 把依赖摊到 generation 目录外，DSH 的闭包校验就把 `string_decoder` 判成「解析到
闭包外」，整个安装回滚。这不是我们代码的 bug，但只有我们能避开。

### 改法

**把四个包从 `dependencies` 挪到 `devDependencies`**，插件本体回到真正的零运行时依赖；
改在用到时装到 `DSH_HOME/scaffold-deps`（所有工作区共用一份），跑脚本时照旧用
`NODE_PATH` 指过去：

- `scaffoldModules()` 先查 `~/.dsh/scaffold-deps/node_modules`，再查插件目录（`link:` 开发用），
  最后才往上找 profile 的 `node_modules`；
- `startScaffoldInstall()` 改成 `npm install --no-audit --no-fund --omit=dev axios archiver
  form-data unzipper`，`cwd` 是那个目录；
- `hasScaffoldDeps()` 从「目录存在」改成「`<包>/package.json` 存在」—— 装的途中被打断会
  留下空壳目录，只看目录会误判成装好了（这次真遇到，空壳摆了 12 秒）；
- 客户端那句「只装一次，装在插件目录里」的注释同步改掉。

### 验证

- `npm pack` 出来的包 `pnpm add file:<tgz>` 后，`node_modules` 里只有 `dsh-project-panel` +
  `.pnpm`，**没有** readable-stream / string_decoder / fstream / bluebird。
- 临时 `DSH_HOME` 里跑真安装：`projectScaffoldDeps` 回 `busy:true` → 4 秒装齐四个包 →
  再调一次回 `reused:true`，`modules` 指向 `…\scaffold-deps\node_modules`；
  `NODE_PATH` 指过去 `require('axios'|'archiver'|'form-data'|'unzipper')` 全过。
- 空壳目录（只建了四个空目录）不再被误判：会重新装一遍。
- `node --check lib/index.js` / `lib/client.js` 通过。

### 生效方式

`lib/index.js` 要**重启 `dsh web`**；`lib/client.js` 刷新即可。桌面端市场装 0.1.17 应该就能过
generation 校验 —— 装完第一次点「装依赖」会把四个包装到 `~/.dsh/scaffold-deps`。

---

# 0.1.18：客户机器没有 npm —— 依赖改成随包自带

## 现象

客户现场（Windows，DSH 桌面端）在面板里跑 `node source-clone.js`，退出码 1：

```
code: 'MODULE_NOT_FOUND'
at Object.<anonymous> (...\utils.js:18:18)
requireStack: [ '...\utils.js', '...\source-clone.js' ]
```

`utils.js:18` 是 `const archiver = require('archiver');`。客户工作区里没有 `node_modules`；
面板里的「装依赖」点了没反应，有两个原因：

1. 桌面端内置的 Node 不带 npm，`npmCli()` 找不到 `npm-cli.js`，直接抛 `no-npm`；
2. 就算抛了也看不见：`client.js` 先 `setNotice("…装依赖失败…")`，下一行又
   `setNotice("铺好了 N 个文件…")` 把它盖掉了。

## 做法：esbuild 打一个 0.8MB 的兜底包

把 `axios` / `archiver` / `form-data` / `unzipper` 用 esbuild 打成单个 CJS：

```
node scripts/build-vendor.mjs   # → scaffold/vendor/deps.cjs + 四个转发包
```

- `scaffold/vendor/deps.cjs`（834KB，`--format=cjs --platform=node --target=node22 --minify --legal-comments=eof`）；
- `scaffold/vendor/<name>/{package.json,index.js}`：让 `NODE_PATH=<vendor>` 时 `require('axios')` 解析到 bundle；
- 产物随 `scaffold/` 一起发（`files` 已含 scaffold），`scripts/` 不进包（`npm pack` 实测 0 个）。

为什么不用全量 node_modules：四个包的闭包 177 个文件、17.24MB，进仓库太重。

## 运行链路

1. `scaffoldModules()` 最先返回 `SCAFFOLD_VENDOR`（`hasScaffoldDeps` 认四个转发包的
   `package.json`），于是 `projectGetConfig` 的 `scaffold.ready` 恒为 true，界面不再显示「装依赖」；
2. `projectRunScript` **始终**注入 `NODE_PATH = vendor + delimiter + 原有 NODE_PATH`。
   以前只在工作区没有 `node_modules` 时才设 —— 平台拉过的目录有 `node_modules` 却缺
   archiver，照样炸。Node 自己先查脚本目录的 `node_modules`，所以工作区那份仍然优先；
3. `scaffoldCopy` 把 bundle 铺到工作区根的 `.mc-deps/deps.cjs`（按大小判断，变了才覆盖）；
4. `scaffold/utils.js` 新增 `loadDep(name)`，其余 5 个脚本改用它：
   `require(name)` 失败 → `require(<工作区>/.mc-deps/deps.cjs)[name]`（form-data 兼容
   `FormData` 键）→ 都没有才抛中文提示。手动在终端跑脚本（没有 NODE_PATH）靠的就是这条；
5. 客户端「装依赖」失败的提示改成拼进最后那条 `setNotice`，不再被覆盖。

## 验证

- `node scripts/build-vendor.mjs` → 0.80MB；`NODE_PATH=vendor` 下
  `require('axios'|'archiver'|'form-data'|'unzipper')` 全过；
- 模拟客户目录（无 `node_modules`）：
  - 只给面板注入的 NODE_PATH → `utils.js` 加载成功，`createZip`/`extractZip` 往返内容正确；
  - 只给 `.mc-deps/deps.cjs`（终端手跑场景）→ 同样通过；
  - 两者都没有 → 抛「缺少依赖 archiver，也没找到内置依赖包 …」，不再是 `MODULE_NOT_FOUND` 栈；
- `npm pack --dry-run` 清单里 `scaffold/vendor/*` 10 个文件都在；
- `node --check lib/index.js` / `lib/client.js`、`new Function` 检查 8 个 CJS 脚本全过。

## 生效方式

`lib/index.js` 要重启 `dsh web`；`lib/client.js` 刷新即可。客户那边**不需要 Node 工程 / npm**，
换成 0.1.18 后重铺一次脚手架（会铺 `.mc-deps`）就能直接跑。

## 维护

改 `devDependencies` 里这四个包的版本后，重跑 `npm run build:vendor` 并把
`scaffold/vendor/` 一起提交 —— 它是产物，不要手改。

## 怎么发版（发布到插件市场）

市场**不读 npm**：条目里的安装地址是
`https://github.com/lzqzm/dsh-project-panel/releases/latest/download/dsh-project-panel.tgz`，
站点按仓库「最新 release」判断有没有新版。所以**发一个 GitHub Release 就是发布**，
不用 `npm publish`（npm 上那条 0.1.1 是早期遗留，跟市场无关），也不用改市场索引。

```bash
# 1. 改 package.json 版本号 → 提交 → 打 tag → push（tag 必须是远端有的，否则市场点进去 404）
git add -A && git commit -m "feat: …（0.1.19）" && git tag v0.1.19 && git push origin main --tags

# 2. 发 release：自动 npm pack、改名、建 release、传资产（凭据取本机 Git Credential Manager）
node scripts/publish-release.mjs --notes 发布说明.md
node scripts/publish-release.mjs --dry-run        # 只打包，不碰 API
```

要点：

- 资产名必须**正好** `dsh-project-panel.tgz`（市场 URL 里写死了这个名字）；
  脚本会把 `dsh-project-panel-<version>.tgz` 改好名再传；
- `releases/latest/download/…` 在 release 建好的瞬间就指向新版，市场卡片上的
  版本号 / 更新按钮由 awesome-dsh-plugin.com 定时抓取，通常一天内刷新；
- 脚本会挡住两类事故：远端没这个 tag、同 tag 的 release 已经存在；
- 发版前跑一次 `npm run build:vendor`（若动了那四个依赖），确认 `scaffold/vendor/` 是新的。

---

## 名字撞车：npm 上的 `dsh-project-panel` 不是本插件

2026-11-27 有客户在桌面端「添加插件」里把安装源切成 **npm 官方源**、输入 `dsh-project-panel`，
装出来的是 **0.1.1**，界面/功能全不对。

查 npm registry：`dsh-project-panel` 属于账号 `kialajin`（kialajin@hotmail.com），
2026-10-27 先发 `0.0.0-stage` 占位、两分钟后再发 `0.1.1`（描述是
"Project progress panel: aggregates status.json anchors…"）。我们**从没往 npm 发布过**这个包
（市场条目里 `npm: null`，安装地址一直是 GitHub Release tarball），所以「npm 源 + 裸包名」这条路
永远装到别人的包。名字在对方手里，我们没权限覆盖，也发不了同名。

因此采取「把正确路径写显眼、把错误路径标出来」：

- `README.md` 顶部和「一、安装」里写明 npm 上的同名包与本插件无关，并给出市场 / Release tarball 两种装法；
- `scaffold/help.md` 顶部同样加一句（工程脚本常被单独转发给客户）；
- `package.json` 的 `description` 末尾补一句提示（会出现在市场卡片和数据接口里）。

要彻底让「npm 源」也能装对，只能用自己的账号发**新包名**（如 `@lzqzm/dsh-project-panel`），
再把市场条目的 `npm` 字段指过去 —— 裸名 `dsh-project-panel` 收不回来。

---

## 0.1.19：加 npm 官方镜像包，并把「别用 npm 裸名装」写进文档

配合上一节的撞名问题，这版做了两件事：

1. **文档层面**：README 顶部与「一、安装」、`scaffold/help.md` 顶部、`package.json` description
   都写明了「npm 上的 `dsh-project-panel` 不是本插件」，正确装法指向市场与 Release tarball。
2. **npm 官方镜像**：新增 `scripts/publish-npm.mjs`，把同一份代码发布成
   `@lzqzm/dsh-project-panel` —— npm 源里填这个名字才能装到本插件。
   脚本从 `npm pack` 产物里解一份副本，只改 `package.json` 的 name 和
   `cordis.patch.yml` 的 id/name，源仓库、tag、Release 资产（`dsh-project-panel.tgz`）都不动，
   所以市场安装与已装用户的升级路径完全不受影响。

`ash
npm login --registry=https://registry.npmjs.org   # 账号 lzqzm
npm run publish:npm                                # 或 node scripts/publish-npm.mjs --dry-run
`

注意：裸名 `dsh-project-panel` 在 npm 上属于别人，收不回来；`@lzqzm/dsh-project-panel`
只是给「必须走 npm 源」的场景一个正确入口，市场安装仍然以 Release tarball 为准。

## 0.1.19 已发布到 npm：三道门禁都踩了一遍

`@lzqzm/dsh-project-panel@0.1.19` 已经公开（https://www.npmjs.com/package/@lzqzm/dsh-project-panel），
tarball 801.5 kB，`latest` 指向它。发版过程比预想麻烦，记下来免得下次重踩：

1. **2FA 是硬门禁**。账号原先没开 2FA，`npm publish` 直接 **`E403 ... Two-factor authentication
   ... is required to publish packages`**。新版向导只给 Security key 一种方式（Windows Hello
   指纹 / PIN、passkey、USB 密钥），**没有 TOTP 认证器选项**；本机 `npm config get auth-type`
   已经是 `web`。
2. **用安全密钥时发布是浏览器流程**。`npm publish` 打印
   `Authenticate your account at: https://www.npmjs.com/auth/cli/...` 然后等回车；回车后在已登录
   npm 的浏览器里用 Windows Hello 确认，CLI 才继续上传。`--otp` 对这种模式没有意义。
3. **发布后不是立刻可查**。打印 `+ @lzqzm/dsh-project-panel@0.1.19` 之后几分钟内，
   `npm view` 和直接 `curl registry.npmjs.org` 全是 404；搜索索引里先出现的是 npm 给「新包首版」
   建的占位 **`0.0.0-stage`**（描述 "Temporary package placeholder for staged publishing"），
   而 `npm stage list` 又是空的 —— 别据此判定被暂存卡住，等几分钟再查就 200 了。
4. **镜像源的坑**。本机默认 `registry` 是 npmmirror，`npm stage` / `npm view` / 发布这类官方源
   操作必须显式 `--registry=https://registry.npmjs.org`；用镜像跑 `npm stage list` 会
   `404 [NOT_FOUND] /-/stage not found`。
5. **脚本不再走 shell**。Node 24 下 `spawnSync('npm', args, { shell: true })` 会报 DEP0190
   （参数不转义）；`scripts/publish-npm.mjs` 改成直接执行 `node_modules/npm/bin/npm-cli.js`。

## 0.1.20：npm 页面文案对齐

0.1.19 的 tarball 里 README 还是「本插件没有发布到 npm」的旧说法，而 npm 包页面直接展示 tarball
里的 README，所以页面文案会自相矛盾。0.1.20 只改文档与 `description`：

- README 顶部 ⚠️ 与「一、安装」把「本插件没发布到 npm」改成「本插件在 npm 上是
  `@lzqzm/dsh-project-panel`，裸名 `dsh-project-panel` 属于别人」；
- 新增「方式二：npm（记得带 `@lzqzm/` 前缀）」；
- `package.json` 的 `description` 同步。

功能与 0.1.19 完全一致。

## 0.1.21：一轮外部缺陷报告的修复

外部同学拿 v0.1.15 做了一轮 34 个 RPC 入口、233 条断言的接口测试，报回 3 条；加上自己复查出的
同类问题，0.1.21 一起修掉。按严重度分三批，这是第一批（安全性 + 数据损坏）：

**A1 软链接能带读写穿出工作区**（`lib/index.js` ownerOf）。判断路径归属时只比字面路径，
工作区里一个指向 `C:\Windows` 的软链接 / junction 就能读任意文件、写任意文件。现在比**真实路径**：
新增 `realpathLoose`（逐级 `realpathSync`，不存在的尾段回退成字面拼接）与 `isLink`；`ownerOf`
先用真实路径命中，只有「操作链接节点本身」的入口（删除 / 改名 / 移动）才额外放行字面路径。
删除入口先 `lstat`：是链接就只删链接，不跟到目标去。

**A2 删服务器档案不清 projectUuid**（`projectDeleteServer`）。注释说「引用它的工作区绑定一并清空」，
代码只把 `serverId` 置空，`projectUuid` 留着 —— 换服务器后旧的工程 uuid 还会被套用。现在一并清掉。

**A3 保存服务器无条件覆盖 username**（`projectSaveServer`）。同段其它字段都是「不给就保留」，
只有 username 会被空串顶掉（用户只改密码时登录名就没了）。改成 `typeof === "string"` 才写。

**B1 db-pull 先删后写**（`scaffold/source-db-pull.js`）。原来先删本地 `databases/` 再写；服务端
返回空清单时，本地表结构被清空、循环一次不执行，还打印「处理完成」。现在先把清单完整解析出来，
空清单直接报错退出、本地一个文件都不动；只有解析出内容才删旧目录。

**B2/B3/B5 拉取失败却报成功**。`source-page-pull.js`：`fetchPageTree` 失败返回 `null`（和「真的
没有页面」的空数组分开），`pullNode` 失败累加 `pullFailures`，有失败就不写「pages 整片已同步」
的戳、退出码置 1。`source-clone.js`：只要有一片没拉到就 `process.exitCode = 1`（面板按退出码判
成败）。`source-db-pull.js`：服务端包里没有 `databases/` 时不再 `return true`。

**B4 目录丢祖先路径**（`source-page-pull.js`）。拉单个目录时 `localDir` 只拼了 `pages/<name>`，
多层目录会被拍平到根、甚至误删同名根目录；其余分支都带着 `ancestorPath`，只有这里漏了。现在统一。

**B6 子脚本用 PATH 里的 node**。`source-clone.js` / `source-push.js` 用 `execSync("node ...")`：
PATH 里的 node 是哪个版本不确定，客户机器可能压根没装（桌面端用的是内置那份）。改成
`execFileSync(process.execPath, [script, ...args])`，顺带解决文件名带空格要拼引号的问题。

**B10 解压不防 zip-slip**。`scaffold/utils.js` 新增 `safeJoin(base, entryPath)`：拼之前按
`path.relative` 判一次，`..` / 绝对路径一律返回 `null`；`extractZip` 与两个脚本里各自的解压循环
全部改走它，越界条目丢弃并计数告警。库名 / 表名（来自服务端 JSON）写盘前也过一遍。

验证：`lib/index.js` / `scaffold/*.js` 全部 `node --check` 通过；伪造 ctx 的端到端脚本里，工作区
内的文件照常读写、链接指向外部的读 / 写 / 列举全部被拒、删链接只删链接且目标文件还在、重命名
链接节点成功；`safeJoin` 对 `../x`、`a/../../x`、`/abs/x`、`C:\Windows\x` 全返回 `null`，正常
相对路径照拼。

### 同版本第二批（复查里剩下的）

**B7 校验的路径越界**（`projectPushLint`）。原来只挡 `rel.startsWith("..")`，而 `pages/../../..`
开头是正常目录名，拼完已经跑到工作区外面去递归快照了。现在先 `resolve` 再 `relative` 判一次，
越界就跳过。

**B8 `..` 当服务器文件夹名**（`serverDirKeyOf` / `serverKey`）。`http://..` 这种地址算出来的目录名
就是 `..`，`projectTidyDirs` 会把工程目录 mkdir / rename 到工作区外面。两侧都改成：全由点组成的
名字返回 `unknown`。

**B9 跑脚本先改 `.env` 再问**（`projectRunScript`）。原来先把面板档案写进 `.env`，再判「这是外网，
要确认」—— 用户点取消时地址已经被改掉了。现在先判要不要确认（看 `.env` 现有 SERVER_URL 与工程
自己记的地址），确认通过才写 `.env`。

**B13 平台地址不校验协议**（`lib/client.js` `platformBaseOf`）。`.env` 里写 `javascript:...`，点
「在平台打开」就是往 about:blank 里执行脚本；同一个 base 还会被带去 POST 明文账号密码。现在只认
`http(s)://`，其它一律当「没有地址」并提示。

**B14 切工程后旧响应盖上来**（`loadConfig` / `loadScripts`）。加请求序号 + 当前目录比对，迟到的
响应直接丢掉（否则脚本页签会显示上一个工程的档案，跑起来连错服务器）。

**B15 空目录不复位推送扫描**（`loadPushStatus("")`）。空目录分支现在也递增扫描序号、收掉 busy 状态，
在飞的旧扫描回来不会把上个目录的账本写进空状态。

**B11 依赖升级**。`package.json` 加 `overrides: { "follow-redirects": "^1.16.3" }`（axios 的传递依赖，
1.16.1 有 GHSA-mrwp-f3q8-3g9p），重装后 `npm run build:vendor` 重打了一份 0.80MB 的兜底包。

**B12 发布脚本先建正式 release 再传资产**（`scripts/publish-release.mjs`）。传资产失败就会留下
「市场点得到、下载 404」的空 release。现在先建**草稿**、传完资产再 `PATCH draft:false` 转正，失败
时删掉草稿；另外加了「HEAD 必须就是 tag」「工作区必须干净」两道检查（`--dry-run` 只告警）。

**B16/B17 配置与账本的原子写**。新增 `atomicWriteJson`（临时名带随机后缀 + rename），
`writeConfig` / `writePushState` 都走它；`updateConfig` 改成排队执行（读-改-写不再互相覆盖）。

**B18 JSON 不剥 BOM**。`readJsonIn`、页面 / API 的 page.json / meta.json、`.dsh-project-names.json`
解析前统一 `stripBom`（Windows 记事本另存的 BOM 会让合法 JSON 被判成坏文件）。

**B19 读取没有上限**。`readOpt` 超过 2MB 当「读不到」；`readPushLog` 改成只读文件尾部 4MB（原来
整份读进来再截断，日志涨到几十 MB 时白白吃内存），从中间切进去的第一行半截 JSON 丢掉。

**B20 `.env` 明文可被面板读**。`projectReadFile` 拒绝读 `.env`（页面上的地址 / 账号摘要走
`projectListScripts`，那里已脱敏）；要看原文请用编辑器打开。

**B21 `.env` 值不转义**。`envWrite` 对带首尾空格 / `#` / 引号的值加双引号并转义，host 的
`parseEnvText` 与 scaffold 的 `loadEnv` 两侧都按同一套规则还原 —— 密码首尾空格不再被 `.trim()`
吃掉。

**卫生**：`scaffold/` 里 20 行「调试:」日志与配套的 `printDir` 删掉；`scripts/build-vendor.mjs`
改成先打到 `scaffold/.vendor-build`、全部成功再整体替换（中途失败不会把现有 vendor 删空）。

验证：以上文件全部 `node --check`；`lib/index.js` 作为模块可正常 import（`apply/inject/name` 三个
导出齐）；`node scripts/build-vendor.mjs` 重打后 `require('./scaffold/vendor/deps.cjs')` 四个包都在。

## 0.1.22：把剩下的一层卫生问题收掉

0.1.21 之后那份复查清单里还剩一批「不致命但迟早难受」的项，这一版一起清掉。

**改名只改大小写会被静默吞掉**（`projectRenameEntry`）。判断「名字没变」原来走
`normalizeForCompare`，Windows 上它把 `Foo` 和 `foo` 当同一个，用户真想要的大小写改名直接被
return 成「未改动」。现在只有字面完全相同才跳过；目标已存在时用 `realpathLoose` 判是不是同一条目
（是就继续 rename，不是才报「已经有同名的了」）。

**校验缓存只进不出**（`lintCache`）。加 `LINT_CACHE_MAX = 600`，超了按插入顺序丢最早的一条 ——
面板开一整天，每个展开过的祖先目录都会留下一份完整校验结果。

**杀进程树的 taskkill 没有 error 监听**（`killTree`）。`spawn` 失败会发 `'error'`，没人接就是
未捕获异常。补一个空监听，下面还有 `child.kill()` 兜底。

**`.env` 备份互相删**（`backupEnvFile`）。备份名前缀是 `basename(root) + "-"`，工作区 `a` 与
`a-b` 会互相 `startsWith`，清理 `a` 时顺手删掉 `a-b` 的备份；同一毫秒两次写还会重名覆盖。
现在名字末尾加 4 位随机串，清理时只认「时间戳-随机串.env」这一种形态。

**RPC 请求体没有上限**（`readArgs`）。本地端口谁都能连，真有人灌几十兆 JSON 能把内存顶满。
`content-length` 与读到的正文都限 8MB。

**临时文件清理漏了新名字**（`projectRunScript`）。原来只清 `.temp_page_push_*` / `.temp_api_push_*`，
脚本后来改用 `.temp-push-api-*.zip` / `.temp-page-*.zip` / `.temp-extract-page-*` 这一套命名，
被杀掉之后就留在工程根下。改成按「`.temp` + 分隔符 + 已知词」统一清，文件和目录都删。

**目录加载会永久停在「读取中」**（`loadLevel`）。8 秒兜底有两个毛病：`setTimeout` 从不
`clearTimeout`（每次加载留一个定时器）；第二次重发是裸 `await`，它不回就永远 loading。现在两次
都带超时、`finally` 里清定时器，最后一次仍不回就落成错误状态。

**`readPageUuid` 硬编码反斜杠**（`readPageUuid`）。`folder + "\\page.json"` 在非 Windows 的 host
永远读不到 page.json。改成 `/` 拼接。

**✗ 提示每次渲染都全表扫描**（`badIssuesOf`）。原来每个聚合节点都遍历一遍整张 pushMap；现在按
`dir -> 子孙 issues` 建索引，用 `WeakMap` 以 pushMap 快照为键，快照换新才重建。

**每个工程目录都留一份整树状态**（`dirStatesRef`）。加 `DIR_STATE_MAX = 8` 的 LRU，命中时把条目
挪到队尾。

**两个定时器/监听器的泄漏**：`openInTree` 的 280ms 滚动定时器改成 ref 保存（连点互相取消、卸载
清理）；控制台高度拖拽的 `mousemove`/`mouseup` 与 `body.cursor` 改成可从卸载路径清理
（`gripCleanupRef`）。

**脚手架脚本的判定与清理**
- `utils.js` 新增并导出 `readJsonFile`（读 JSON 前剥 BOM）；`loginCandidates` 不再用
  `process.env.USERNAME` 兜底（Windows 会把它设成当前账户名，没配 `.env` 的人会拿
  `Administrator` 去登录，报「用户名或密码错误」）；`login` 统一用 `isLoginOk` 判定（原来只认
  `"code":0`，设计器登录返回 `code:200` 会被当失败）、curl 加 20 秒超时、没有可用账号时直接
  说清「.env 里缺 USERNAME」。
- `source-api-push.js`：删掉无用的 `chcp` 死代码块与空 catch；登录循环加 `try/catch` +
  `isLoginOk` + 超时；上传 curl 加 `--max-time 300`；清理临时文件挪到「确认上传成功」之后，
  `unlink`/`rm` 各自吞错 —— 原来文件被占用时清理抛错，直接报「推送失败」，可线上其实已经传上去了
  （`page-push.js` 同样处理）。`rmdirSync{recursive}` 换成 `rmSync`。
- 各脚本读 `meta.json` / `page.json` / `manifest.json` 统一走 `utils.readJsonFile`（api-push 4 处、
  page-push 5 处、page-pull / db-pull / api-pull 各 1 处）。
- 暂时没改：`source-api-push.js` 用「目录深度」区分 API 与目录（顶层 meta 当目录、子层当 API）。
  这是平台自己的导出约定，改成按字段猜反而容易推错，先保留。

**打包与发布**
- `package.json` 加 `prepack`：`build:vendor && build:editor`，避免忘记重打 vendor / 编辑器产物。
- `scripts/publish-npm.mjs` 支持 `--tag`（预发版本挂 beta/next，别顶掉 latest）。
- `lib/client.editor.js` 用当前 esbuild 重打（651.6kb）。

验证：13 个改动文件 `node --check` 全过；`require('./scaffold/utils.js')` 的 `readJsonFile` /
`safeJoin` / `isLoginOk` 都是函数；`node scripts/build-vendor.mjs` 重打 0.80MB、四个转发包齐全；
`npm run build:editor` 正常产出。


## 0.1.23：性能和交互上的最后一层

0.1.21 / 0.1.22 把「会不会出错、会不会把数据弄坏」收完了，这一版只动「大工程里会不会卡」。

- **补校验分批回来不再每批换整张节点表**：`mergeLintInto` 返回的是新 Map，一换引用，
  依赖 pushMap 的 memo（图标染色、聚合徽章、整棵展开树）全部失效。现在攒 4 批
  （1200 个单元）合并一次，几千个单元的工程少几十次整树重渲染。
- **拖选高亮按帧合并**：原来鼠标每进一行就 `setSnippet` 一次，一次就是整段代码（几千行）
  重渲染。改成 requestAnimationFrame 合并到最新一行，一帧最多渲染一次。
- **脚本跑完重读标签页改成并行**：原来对每个已打开的标签页串行 `await projectReadFile`，
  开五六个标签的用户跑完脚本要干等好几秒。
- **剪贴板按真实结果提示**：`navigator.clipboard.writeText` 返回 Promise，被拒时原来
  `void` 掉、提示照样说「已复制」，粘出来是上一次的内容。现在失败会明说，并提示手动复制。
- **openResource 的失败有出口**：宿主回调同步抛错或返回 rejected Promise 时给一条提示，
  不再是控制台里一条没人看的 unhandled rejection。
- **API 推送的「API / 目录」判型看内容不看层级**：原来顶级目录 = 目录、子级 = API，
  API 直接放在 `apis/` 下会被当目录推丢，多一层分组目录又会被当 API。现在按 meta 里
  有没有 `method` / `fullPath` 判（见 project-rules.md），与放在第几层无关。
- **子脚本执行加超时**：`source-clone.js` / `source-push.js` 的 execFileSync 加 30 分钟、
  `source-api-push.js` 上传的 execSync 加 6 分钟兜底 —— 服务器不回包时脚本会明确失败，
  而不是永远停在「执行中」。

验证：改动文件全部 `node --check` 通过；`node scripts/build-vendor.mjs` 与
`npm run build:editor` 重打正常；`utils.classifyApiMeta` 的判型用例 6 项断言全过
（method API / fullPath API / 目录对象 / 空值 / 空 method / readJsonFile 剥 BOM）。

## 0.1.24：请求不再无限挂住，键盘导航不再扫 DOM

两处都不影响业务逻辑，只解决「卡住」和「卡顿」。

- **拉取/推送脚本的 HTTP 请求加超时**（4 个脚本、10 处调用）：
  - 登录 / 目录列表 / API 列表 / 页面树：`timeout: 30000`；
  - 下载页面包、数据库包：`timeout: 120000`；
  - 页面推送上传：`timeout: 300000`。
  语义要说清楚：axios 在 Node 下用的是 `req.setTimeout`，即 **socket 空闲超时**，
  不是「总时长」——只要数据还在流，计时器就一直重置。所以 60MB 的包在 1MB/s 下要下
  一分多钟也不会被打断；只有「连续 120 秒一个字节都没回来」才判失败。没加 retry：
  POST 重试有重复提交风险，GET 重试收益也盖不过多一份状态。
- **文件树键盘导航改读渲染快照**：原来每次按键都 `querySelectorAll("[data-path]")`、
  逐行 `getAttribute` 拿路径/类型，几千节点的工程连按方向键会掉帧。现在 `renderLevel`
  递归时顺手把可见行顺序和 `{kind, name}` 记进 `treeRowsRef`，按键 O(1) 查表；滚动只
  按路径查单个元素（属性选择器带转义）。行为、键位、输入框里不接管，全部不变。

验证：
- 改动文件 `node --check` 全过（lib/client.js + 4 个 source-*.js）；
- `.ai-tmp/verify-timeout.mjs` 起本地 HTTP 服务实测 axios 语义：静默连接 1 秒被打断
  （`ECONNABORTED`，实际 1018ms）；持续 3 秒慢速传输（总时长远超 1 秒 timeout）正常收完
  15360 字节 —— 证明给下载加 120s 不会误杀大文件。

## 0.1.25：脚本页签白屏、serverUrl 带路径导致登录 405

- **修复：点「脚本」标签整片白屏（React #310）**。0.1.22 给控制台拖拽加的
  `gripCleanupRef` + 卸载 `useEffect` 写在了 `renderScripts` 里 —— 它是按页签条件
  调用的渲染函数，不是组件。停在文件树页签时它不执行，切到脚本页签多出 2 个 hook，
  两次渲染 hook 数量不一致 → `React error #310`，没有 Error Boundary，整页白。
  现在这两个 hook 移回组件主体（`runPushDoneRef` 后面），所有渲染路径都会执行；
  `renderScripts` 里只留纯渲染代码，并加了注释说明原因。

- **修复：`.project-source.json` 的 serverUrl 带路径时，跑脚本前原样写回 `.env`**。
  客户的 serverUrl 是 `http://host:18080/youyaboot-admin/magicalcoder/index.html#/dashboard`，
  脚本拼 `${SERVER_URL}/youyaboot-admin/...` 就叠成两段路径，登录 405；手改 `.env`
  又会被下一次运行覆盖。现在统一过 `normalizeServerUrl()` 砍到「协议 + 主机 + 端口」，
  用在 `projectSaveServer`、`applyConfigToEnv`、`readSourceMark`（存量脏数据自动规整）、
  `writeSourceMark`、`projectRunScript` 五处；非 http/https 或解析不出主机 → `bad-server-url`
  （回显原值 + 正确示例）；老的无协议 `host:port/...` 按 `http://` 补上再认。
  工程目录的 `.project-source.json` 本身不静默改写。

- **性能：日志轮询下沉到 `RunLogView` 组件**。原来 `runJob.log` 在父组件 state 里，
  每 500ms 追加一段输出就让整个面板组件重跑（文件树、配置、菜单全部重建元素）。现在
  轮询与日志文本都在子组件内部，父组件只在「启动 / 结束 / 清空」时更新；收尾记账
  （`markUnitPushed` / `resyncPush` / `loadPushStatus` / 重扫）仍留父组件，由子组件
  通过 `onFinish` 回调通知。

验证：
- `node --check lib/client.js`、`node --check lib/index.js` 通过；
- `.ai-tmp/load-check.mjs` 用 ModuleLoader 桩实际执行整份 client.js → 模块正常注册；
- `.ai-tmp/verify-url.mjs` 11 项断言全过：保存/写 .env/读标记/跑脚本五处规整，
  `ftp://` 与 `C:\Windows` 被拒，脏标记跑脚本后登录地址只有一段 `/youyaboot-admin/`。


## 0.1.26：推送前 hook、手改 .env 确认、四件套校验、错误信息带下一步

这一版按客户《平台插件改进建议》里的 P0-1 / P0-4 / P1-3 / P1-4 / P2-1 做。

修复项：

- **推送前钩子**：工程根放一个 `source-page-guard.js`（或 `source-guard.js`）就能在
  所有推送脚本（`source-page-push.js` / `source-api-push.js` / `source-push.js`）
  启动前先跑它。cwd = 工程根，环境变量与推送脚本一致，stdout/stderr 原样进控制台
  并带 `[guard]` 前缀；非 0 退出直接中止，推送脚本根本不启动。超时读 `.env` 的
  `GUARD_TIMEOUT_MS`（1000–600000，默认 60000），超时按失败处理。文件名固定，给 AI
  自动生成 guard 用的就是这个名字。拉取类脚本不触发。
- **手改 `.env` 不再被静默覆盖**：面板跑脚本前拿「`.env` 里的 SERVER_URL」和
  「工程目录 `.project-source.json` 的 serverUrl」比一次，两边都写了但主机端口不一致
  时会要求确认。树上的按钮直接问「覆盖 / 保留」；脚本页签卡片会显示两个地址，给
  「覆盖 .env 并运行」「保留 .env 运行」两个按钮。保留时整个运行过程不写 `.env`。
- **页面四件套校验**：`page.json` 存在、但同目录缺 `index.html` / `page.css` /
  `page.js` 时报 `page-file-missing`（error，逐个文件报）。`dir: true` 的容器节点
  本来就只有 `page.json`，跳过。
- **登录错误带下一步**：`utils.login()` 原来把 HTTP 状态码和响应体一起塞进
  `JSON.parse`，405 时只会得到一句「Unexpected token」之类。现在 curl 带
  `-w "\\n%{http_code}"` 先拆状态码，再按 404 / 405 / 401 / 403 / 5xx 分类给下一步：
  405 明确指向「SERVER_URL 带了路径」这个最常见原因（客户就是 `.env` 里写了
  `.../youyaboot-admin/...`）；网络层失败单独给「请求没跑通」。
- **文档**：README「工程目录结构」里「新建目录就生成四件套」那条改成实际情况
  （文件夹只建目录，页面四件套目前要自己建或从平台导出）；新增「十一、错误码与
  下一步」表，把面板会报的 12 类错误码和对应动作列清楚，原来的「十一、开发」顺延
  为「十二」。

行为变化：

- 推送类脚本多了一次 guard 探测（`stat` 一次，没有 guard 时零开销）；有 guard 时
  是同步等它跑完再决定是否启动推送。
- 跑脚本传了 `projectPath` 且两边地址不一致时，第一次一定会收到
  `needs-confirm`（以前是直接覆盖）。脚本页签之前点「仍要运行」会一直覆盖，现在
  会弹两个按钮；树上的右键推送同理。
- 发布包不跑 `prepack`（0.1.22 起 `publish-npm` 已去掉解包目录的 scripts），本次
  没有改构建产物，`scaffold/vendor/deps.cjs` 与 `lib/client.editor.js` 都不变。

兼容性：

- 没有 guard、没有手改 `.env` 的工程，行为与 0.1.25 完全一致；新增的
  `envAcknowledged` / `keepEnv` 参数都是可选的，老客户端不传照样能跑。
- `page-file-missing` 是新的校验规则，老工程如果本来就没有 `page.css`，这次会开始
  报错 —— 属于「一直缺失、现在才说」的情况，按提示补文件即可。

验证：

- `node --check`：`lib/index.js`、`lib/client.js`、`scaffold/utils.js` 全过；
- `.ai-tmp/verify-026.mjs` 用伪造 ctx + 真 RPC 跑 23 项断言，全部通过：
  guard 失败时 RPC 仍返回 runId 且 `guardFailed: true`、日志带 `[guard]` 与脚本输出、
  推送脚本没启动、退出码非 0；guard 通过后推送脚本照常启动；没有 guard 时拉取脚本
  不受影响且 `guard === ""`；手改 `.env` 收到 `needs-confirm` 且
  `detail.envHandEdited === true`；`keepEnv` 跑完 `.env` 字节不变；确认覆盖后
  `SERVER_URL` 变成工程地址；缺三个文件各报一条 `page-file-missing`；本地 405 服务
  下登录错误带 `HTTP 405`、实际 URL 与 `SERVER_URL` 提示。

## 0.1.27：新建页面直接生成四件套、平台层检查

问题：

- 客户报「新建页面后，面板只给了一个空文件夹」：面板的「新建文件夹」只做 `mkdir`，
  页面需要的 `page.json` / `index.html` / `page.css` / `page.js` 得自己挨个建，
  少了哪个都要等到推送时才报错。
- 另一个是「本地已推、平台改过」只能靠人工比对：徽章只回答「本地有没有未推改动」，
  平台侧改了什么完全看不见。

改法：

- 右键「🧩 新建页面（带四件套）」：插件生成一个 uuid，一次写四个文件 ——
  `page.json`（uuid + name）、`index.html`（根节点带 `mc-page-id`）、
  `page.css`（首行 `/*mc-page-id=...*/`）、`page.js`（第二行同 id +
  `myMethod / myData / myWatch / myComputed` 骨架）。
- uuid 是插件自己生成的，平台那边还没这一页：写进 `<工程>/.panel-pending-pages.json`，
  树上徽章显示蓝色「◷ 待平台建页」，推之前会提醒。推送后再扫描时，账本里的推送时间
  晚于建页时间就自动把标记清掉。
- 新增 `scaffold/source-page-check.js`（`node source-page-check.js <pageUuid>`）：
  登录 → 下载平台导出的页面包（`page-export`）→ 和本地 `index.html` / `page.css` /
  `page.js` 比对，stdout 末行 JSON 给 `{uuid, exists, changed, files, localDir}`。
  退出码 0 一致 / 2 不一致 / 3 平台没有这一页 / 1 失败。只读不写。
- 右键菜单「🌐 检查平台（页面有没有被改过）」：host 对每个页面单元跑上面的脚本，
  一次最多 40 个，结果落成紫色「⟳ 平台已改」徽章（悬停看是哪个文件不一致）。
  只报不一致，不猜方向 —— 本地账本干净而不一致，就是平台改过。

行为变化：

- 新建页面目录会多四个文件；不想要就删。
- `.panel-pending-pages.json` 是插件自己的账，别手改；平台建好页、推送一次后它自动清空。
- 「检查平台」要登录 + 逐页下载，几十个页面会等几十秒；失败原因带脚本输出尾部
  （比如登录 405 会直接说 SERVER_URL 别带路径）。

兼容性：

- 老工程不受影响：没有 `page.json` 的目录照旧只是文件夹，不会被当成页面单元。
- 检查功能需要 `.env` 里有可用账号；没有就按老规矩报登录失败。
- 面板内部调用 `source-page-check.js` 时可能用插件自带的副本，`utils.loadEnv`
  现在支持传路径（脚本目录没有 .env 时退回进程工作目录），别的脚本调用方式不变。

验证：

- `node --check`：`lib/index.js`、`lib/client.js`、`scaffold/utils.js`、
  `scaffold/source-page-check.js` 全过。
- `.ai-tmp/verify-page.mjs`：伪造 ctx 建页面 → 16 项断言全过（uuid 32 位、四件套内容、
  page.css/page.js 的 id、标记文件、platformPending 徽章标记、推完自动清标记）。
- `.ai-tmp/verify-check.mjs`：页面单元 + 连不上的平台地址 → 8 项断言全过
  （RPC 返回 `status: "error"`、错误带脚本输出尾部、不改本地文件、只查指定 rels）。

补记（同版本，客户实测反馈）：

- 首版把「还没检查过平台」写成了 `platformDiff === null ? null : ...`，
  而徽章后面的判断是 `platform !== undefined` —— 从未点过「检查平台」时
  platform 是 `null`，展开任何一个页面目录都会抛
  `Cannot read properties of null (reading 'status')`，整片面板白屏（客户截图）。
  已改成空值时落 `undefined`，并在 `renderPushBadge` 里同时判 `null`。
- 顺带给面板加了渲染兜底（`PanelErrorBoundary`）：以后再有渲染异常只坏面板
  这一段，显示原因 + 「重试」，会话和输入框不受影响，不再整片空白。

- 新建页面后徽章要等手动「刷新推送状态」才变（客户实测）：`submitNew` 只刷了树，
  没重扫推送状态。现在新建页面时先在 `pushMap` 里放一个临时节点（`platformPending: true`），
  徽章立刻显示「◷ 待平台建页」，同时触发一次 `loadPushStatus` 把真实快照补上。

补记（同版本，客户实测反馈 2）：

- 「新建页面推送后平台没有」彻底查明：`page-import` **只处理 zip 根层的页面目录**，
  嵌在下面的页面会被忽略；而且它只更新、不创建（客户日志 `{"new":0,"updated":1}`）。
  现在推送单个页面时，先查页面树；平台没有这一页，就调平台自己的
  `POST /youyaboot-admin/magical_lowcode/user/page/save`（body 带 `catalogUuid` = 父目录
  的 uuid、`dir: false`、`name`）把页面建到正确父目录下，拿平台返回的新 uuid 再推内容。
  zip 里的 `page.json`、`index.html / page.css / page.js` 的 `mc-page-id` 一并换成平台 uuid。
- 推送成功后把本地 uuid 同步成平台 uuid（`page.json`、三件套里的 id、
  `.panel-pending-pages.json` 的键），否则下次推送又拿旧 uuid 去平台查、永远对不上。
- 工作区里的脚手架脚本以前「已存在就跳过」，升级插件后客户跑的仍是旧脚本
  （页面推不上去的直接原因之一）。现在 `scaffoldCopy` 对 `source-*.js` 与 `utils.js`
  按内容比对，不同就覆盖，结果里多一个 `updated` 字段，提示「更新了 N 个脚本」。
  `AGENTS.md / project-rules.md / help.md / package.json` 仍不覆盖。
- 右键菜单按位置收敛：工程目录（含 `.project-source.json` 或本工作区下的工程层）不给
  「新建文件 / 新建文件夹」；`pages` 下第 1 层模块目录可以新建页面/文件夹；页面目录
  （第 2 层及以下、或账本里的页面单元）不能再建；`databases/<库名>` 与 API 接口单元
  也不再显示「新建文件夹」。判断依据是 `entry.path` 里 `/pages/`、`/databases/`、`/apis/`
  之后的层数，不依赖当前浏览目录。
- 服务器档案被删光后，连接配置区不再显示「选中的档案是 ，.env 里还是 …」这种半句话：
  没有档案时改为「还没有服务器档案，.env 里还留着 X —— 新建档案后点『写入 .env』会覆盖它」。
- 执行「拉取这个页面 / 这个目录」成功后，清掉该单元在「检查平台」结果里的记录，
  紫色「⟳ 平台已改」角标会立刻消失（以前要等下一次检查）。
- `source-page-check.js` 是内部脚本（要带 uuid 与本地目录两个参数），已在 `RUN_CATALOG`
  登记为 `hidden: true`：不再出现在「脚本」页签，也不再显示黄色「未登记」。

验证（同版本补记）：

- `node --check`：`lib/index.js`、`lib/client.js`、`scaffold/source-page-push.js` 全过；
  ModuleLoader 桩加载 `lib/client.js` → LOAD OK。
- 端到端：本地起一个模拟平台（`page-tree` / `page/save` / `page-import`），造
  `pages/需求管理-试例/测试2` 的工程目录，真跑 `source-page-push.js` → 12 项全过：
  先建页、`catalogUuid` 是父目录、`dir: false`、import 用平台 uuid、页面树确认、
  本地 `page.json` 与 `index.html` 的 id 换新、待建标记键迁移、临时目录清理。

## 0.1.28：登录状态、拉取预演、账本入口、批量护栏

客户《平台插件改进建议》里剩下的四项，都是「少一次误操作」类的小改动：

- **连接配置显示登录状态**（P2-2）：`.env` 那一行下面多一行，写成「先用后台账号 admin，失败再用业务账号 15105878621；
  上次登录 今天 13:28（凭据还有效）」。数据来自 `projectGetConfig` 的 `login` 字段（`adminSet` / `adminUser` /
  `userSet` / `user` / `hasCookie` / `cookieAt`），只带账号名、不带密码；不为显示去真登一次 ——
  每刷新一次面板打一次登录接口太重。两套都没配时用橙色提示填 `USERNAME / PASSWORD` 或 `ADMIN_USERNAME / ADMIN_PASSWORD`。
  切换服务器时 `.env` 会自动重写，这行的账号也跟着变；`.env` 还没重写时后面补一句「这是 .env 里的账号」——
  否则客户会以为这行坏了（客户实测反馈过）。
- **拉取预演**（P1-1）：右键页面 →「🔍 拉取预演（只比对，不改文件）」。复用 `projectCheckPlatform`
  的逐页比对，先报「N 页 —— 一致 X，会更新 Y，平台没有 Z，没查到 W」；有要更新的才弹 confirm，
  确认后按平台内容覆盖本地。避免「点了拉取才发现本地改动被盖掉」。
- **最近一次推送**（P1-2）：右键 →「🕘 最近一次推送」，从账本里取 `pushedAt` 最大的一条，
  显示时间 + 路径。账本仍是唯一状态源，脚本日志只作审计。
- **批量推送护栏**（P2-3）：对目录点「⬆️ 推送这个页面/API」时先按账本数该子树里可推单元，
  超过 1 个就 confirm「这次会推送 N 个单元（含子目录），继续吗？」。
  这里踩过一个坑：`pushMap` 的 key 是 `pathKey(item.dir)`（绝对路径），数子树必须用 `node.dir` 对齐；
  拿 `relPath` 去比永远数出 0，护栏一次都不会弹（客户实测反馈「这个没有唉」）。
- **推送后立刻变绿**（0.1.27 遗留）：`applyPushedNow` 也用错了同一套口径（`relPath` 比绝对路径），
  所以「推完不用等重扫」其实一直没生效；这次一并改成 `node.dir`。

验证：`node --check lib/client.js`、`lib/index.js` 通过；ModuleLoader 桩加载 `lib/client.js` → LOAD OK。

## 0.1.29：把行业规范并进脚手架

客户那边维护了一份《低代码平台使用说明》，里面不少条款比我们的 `project-rules.md` 细。这次把
能落地的部分并进来，但**一条都没照抄**——照抄会教错 API，见下面「不照抄的地方」。

- `scaffold/project-rules.md`（857 → 1082 行）新增 / 重写六节：
  - 「命名规范（数据层）」：表 / 主键 / 外键 / 布尔 / 金额 / 时间 / 快照 / 索引的命名表。
  - 「建表规范」：标准 5 字段 + 主键按 `pkType`（IDENTITY / UUID）+ 7 条硬要求 + 建表自检 10 项。
  - 「引用主数据（避免编造）」：有登记按登记，没有就写【待确认】。
  - 「页面跳转与事件」：`MC.url_param` / `MC.url_set` / `openNewTabByIframe({title, href})` /
    `mc-dialog-iframe` / `parent.MC.vdata`；事件签名与 `$set`。
  - 「属性与样式红线」6 条。
  - 「权限与角色」：真实写法 `<el-button :disabled="!MC.auth(['global']) && !!MC.auth(['gab3'])">`。
  - 另外扩充「内置组件库」（三类组件 + `mc-new-vxe-table` 属性表 + 四条规则）和
    「Script.js 脚本规范」（运行环境与语法坑、SQL 注入红线、`db.*` / `Pager` / Excel）。
- `scaffold/AGENTS.md`、`scaffold/AGENTS.global.md`：加「开发流程（7 步）」「权限」
  「页面与组件红线」三段速查。
- `lib/index.js` `scaffoldCopy`：`AGENTS.md` / `project-rules.md` 现在随插件更新
  （内容不同才覆盖）；`project-rules.md` 覆盖前把旧内容另存 `project-rules.local.md`
  （只在备份不存在时写），用户自己的改动不会丢。`help.md` / `package.json` 仍不覆盖。
- `lib/client.js`：铺脚手架提示「更新了 N 个插件自带的文件」，确认框说明「旧规范另存 .local」。

不照抄的地方（都在真实工程里核对过）：

| 外部文档写法 | 真实平台 | 证据 |
|---|---|---|
| `MC.auth(keys, true)`，五级编码 `dele/s/so/som/som1` | `MC.auth(['global'])` / `MC.auth(['gab3'])`，KEY 由「权限管理」生成 | `pages/入库单生成/page.js` 等真实页面 |
| `MC.url('id')` / `MC.wrapUrl('/x')` | `MC.url_param('id')`（`url_set` 存在，`wrapUrl` 0 命中） | 全工程 grep |
| `openNewTabByIframe({ title, url })` | `{ title, href }` | `pages/追溯管理/入站/page.js` |
| `db.delete` | 没有这个函数（用 CRUD 接口或 `db.update`） | `script.js` 全工程 grep |
| 「主键一律 bigint，禁止 UUID」 | 真实表是 `pkType: "IDENTITY"` + `javaType: "Integer"`；UUID 表也存在 | `databases/demand/demand.json` |
| 「`is_` 开头就是布尔」 | `is_status` 是 String 枚举 | `databases/*/*.json` |

验证：`node --check lib/index.js`、`lib/client.js` 通过；`.ai-tmp/verify-scaffold2.mjs` 9 项
ALL PASS（两个规范文件被更新、`keep.txt` 不动、内容是模板、`.local` 备份生成、二次铺设不重复、
备份不被覆盖）。

顺带修的一个死路：面板「移除」全局开发规范时，host 对「跟模板对不上」的文件默认不动（怕删掉
用户自己写的），而前端调移除**从来没带过 `force`** —— 插件升级换过模板后，状态栏明明写着
「模板已更新」，用户照提示点「移除」却永远只回一句「没有动它」。现在前端遇到 `modified` 会先
弹确认（说明可能是模板变了、也可能是自己改过、移除前会备份），确认后带 `force` 再调一次，
host 先 `copyFile` 备份成 `AGENTS.md.bak-<时间戳>` 再删，成功提示里带备份路径。

## 0.1.30：执行输出不再依赖脚本页签

0.1.27 为了少做整面板 diff，把执行输出的轮询搬进了 `RunLogView`。它只在「脚本」页签挂载 ——
可推送是从文件树发的，不切过去就没人取输出：host 侧脚本早跑完了，左上角气泡还一直显示
「正在推送页面」，停在文件树页签永远不会消失。客户就是这么报的。

- 轮询从视图组件搬回父组件：新增 `runStreamRef`（`createRunStream(runId)`：文本 + `live` +
  订阅者 + 2MB 上限），父组件一个**始终挂载**的 effect 每 500ms 取增量 `push` 进 stream；
  `RunLogView` 只剩展示与订阅，不再自己发 RPC。
- 顺带修正「清空」的语义：以前只清界面上的文字、面板还挂着（显示「（等待输出…）」），
  现在按用户预期**把输出面板关掉**，轮询随之停。
- 子进程还在跑时清空，host 侧继续跑完，结果进账本；再执行时面板重新出现。

## 0.1.31：API 推送改用设计器会话

用户反馈：`.env` 配了能登录的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 时，面板里推 API
（`node source-api-push.js <apiId>`，推目录或单个都复现）登录、打包都成功，上传阶段报
`✗ 上传失败: 导入失败: 业务异常[-2]登录已超时，请重新登录`。其实登录没过期：脚本按
`utils.loginCandidates()` 的顺序先试后台管理登录，拿到 manager 会话就停下去上传；
而 `api-import` 只认设计器（server）会话，平台把 manager 会话当未登录处理。
旁边的 `source-page-push.js` 早就注释说明 `page-import` 不认后台会话，并固定走 server 登录。

- `scaffold/source-api-push.js`：登录候选只保留 `mode === 'server'` 的设计器会话；
  不改 `utils.loginCandidates()` 的全局顺序（拉取等脚本还要用后台管理会话）。
- 没有设计器账号或设计器登录失败时，提示写明「API 推送只认设计器会话，请在 .env 里填
  设计器账号 USERNAME / PASSWORD；ADMIN_* 是后台管理账号，不能用来导入 API」。
- `scaffold/help.md`：登录说明补充 API 推送也是例外，固定用设计器账号。
- 本地用模拟平台回归（manager 会话调 api-import 回 `业务异常[-2]登录已超时，请重新登录`，
  server 会话成功）：改前「后台+设计器账号」场景复现原报错；改后 4/4 通过 —— 配了后台账号
  时 API 推送成功、只有设计器账号时成功、只有后台账号时不再报登录已超时而是提示补设计器账号、
  页面推送不受影响。真实平台待用户在测试服务器上验收。
- 同一版顺带带上 2026-12-28 的改动：把 `RUN_CATALOG` 里「推送整个项目」「推送全部 API」
  「推送全部页面」三张整片推送卡的 `hidden: true` 去掉，重新显示在「脚本」页签。
  发到 npm / GitHub 的 0.1.30 还藏着这三张卡，所以用户装的版本看不到，本地工作区能看到。

## 0.1.32：文件树读取超时不再显示异常，静默重试

用户反馈：文件树展开「基础建档」时，目录行下面显示一行红色/灰色提示 `读取超时：主机两次都没回应`，
其它文件夹和文件也迟迟不出来。实际上主机没宕机，是切工程时推送状态全量扫描（几千个文件递归遍历 +
校验）与文件树 `listProjectEntries` 的 readdir 抢主机线程池和并发闸门：目录读取 8s + 15s 两次都
没排上，客户端 `loadLevel` 直接把节点落成 `status: "error"` 并把条目清空，界面就只剩这行提示。

- `lib/client.js`
  - `call` 拆出 `callRpc(method, args, signal)`，给目录读取传 `AbortSignal`；超时不只是放弃 Promise，
    会真正中止请求。
  - `loadLevel` 改成后台重试循环：8s 首次超时后每 15s 再试，失败按 2s 起、上限 10s 退避，**永远不落
    error 状态**；读取期间保留已有条目照常显示，成功后无缝更新；切工程 / 刷新 / 组件卸载时使循环
    失效并中止请求，旧循环不会再覆盖新目录。
  - 渲染层更宽容：`node` 只要有 `entries` 就渲染；根目录和子目录未拿到条目时只显示 `读取中…`，
    不再显示 `读取失败：` / `读取超时` 文本；删除子目录的 error 分支。
  - 推送状态扫描与文件树解耦：`loadPushStatus` 先等文件树没有在飞请求且安静 500ms 再请求
    `projectPushStatus`；状态请求失败时清空徽章并**静默**，不再 `setNotice("推送状态扫描失败：...")`，
    不再影响文件树与操作提示。
- `lib/index.js`：主机侧给文件树读取让路 —— 推送状态扫描 / 搜索等后台任务通过 `scanSlot` 分片，
  每段之间让出事件循环；`SCAN_LIMIT` 降到 4；新增 `listProjectEntries` 的排队标记，扫描让路时
  文件树请求优先执行，避免大工程扫描把目录读取饿死。
- 验证：主机侧用 900 页模拟工程在 status 扫描进行中并发 12 次目录读取，全部成功（max 6ms）；
  客户端用假 RPC 回归：根连续超时→恢复、子目录 hang→error→ok→恢复、刷新恢复、状态扫描失败
  静默且不挡树、隐藏文件仍过滤，断言均通过（`node --check` 两个文件均通过）。临时脚本放在
  `.ai-tmp/tree-timeout/`，不属于发布内容。真实 DSH 面板端到端待用户测试确认。
