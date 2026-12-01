# 项目开发规则

本文件是工作区指令入口，支持 `AGENTS.md` 的编码助手会自动加载它。
使用 Trae 时，可在 `.trae/rules/` 下放一份同源副本。

## 工作区结构

本工作区是低代码平台工程的**本地镜像容器**，可以同时存放多个工程：

```
<工作区>/
├── <主机-端口>/             # 按来源服务器分文件夹，http://1.2.3.4:28080 → 1.2.3.4-28080
│   └── <projectUuid>/       # 每个 uuid 目录 = 一个低代码工程
│       ├── apis/            # 每个 API 一个目录：meta.json + script.js
│       ├── databases/       # 每个数据库一个目录，每张表一个 .json
│       └── pages/           # 每个页面一个目录：index.html / page.css / page.js / page.json
├── project-rules.md         # 完整开发规范（详细条款看这里）
├── help.md                  # source-*.js 同步 / 推送脚本说明
└── source-*.js              # 拉取、推送脚本
```

动任何文件之前，先确认它属于哪个 `<主机-端口>/<projectUuid>/` —— 路径写错就会改到别的工程。

## 必读规范文件

在开始任何代码编写任务前，必须先读取以下规范文件并严格遵守：

- **低代码平台开发规范**：`project-rules.md`（工作目录根下）
- **同步 / 推送脚本说明**：`help.md`

## 关键规则速查

> 以下仅为提醒，完整规范见 `project-rules.md`。

### 开发流程（7 步）
1. 需求确认 → 2. 建表（`databases/` 先看现有表）→ 3. 页面（`pages/`）→ 4. 接口（`apis/`）→ 5. **配权限**（最容易漏；改完要重新登录）→ 6. 测试 → 7. 发布。

跑通的顺序不能跳：表没保存/接口没生效/权限没配，页面看着对，业务一点就坏。

### 数据库操作
- 编写数据库相关代码前，必须先读取目标工程 `databases/` 下的表结构 JSON（每个文件对应一张表）
- 严禁伪造不存在的表名或字段名

### API 调用
- **调用平台内部接口**：必须使用 `api.post(path, {'body': {...}})`
- **调用外部接口**：必须使用 `http.post({url, param})`
- 禁止混用两种方式
- 严禁伪造 API 路径，必须基于目标工程 `apis/` 下实际定义的接口调用（读该接口 `meta.json` 的 `path` / `method` / `fullPath`）

### script.js 脚本
- 日志输出必须使用 `MC.log()`，禁止使用 `console.log`
- SQL 返回的下划线字段会自动转为驼峰，使用时必须用驼峰格式

### 权限
- 页面里用 `MC.auth(['global'])` / `MC.auth(['gab3'])` 判断，数组表示任一命中；KEY 由平台「权限管理」生成，**不要自己编**
- 父级授权由平台按层级继承，前端不要再自己拼前缀
- 按钮没权限用 `:disabled` 置灰，不要直接隐藏
- 开发者账号 / 超管（`global`）默认放行，**测不出权限问题**，要用普通业务账号测；改完权限要重新登录

### 禁止修改
- 平台系统核心资源（`magicalcoder/` 目录及其内置组件源码）**由平台运行时提供，不在本工作区内**；若在别处遇到该目录，严禁修改或删除其中任何文件
- 功能扩展一律写在 `pages/` 下的页面代码里
- 严禁伪造 API 路径，必须基于 `apis/` 目录下实际定义的接口调用

### 页面与组件红线
- **属性里不能出现双引号**（`name="a"b"`），字符串一律写单引号，否则页面白屏
- `el-` 开头的 Element 组件**不支持**平台数据源（`mc-query-url` 无效），只能用本地数组或自己请求；`mc-` 官方组件与 `echarts` 才支持
- 事件绑定写成 `@click="myEvent($event, scope)"`，事件编辑器生成的 `p0` / `p1` 与 `scope` 必须一一对应、`scope` 放最后
- 给数组 / 对象改值用 `$set`，直接下标赋值视图不刷新
- 页面根节点的 `mc-page-id` 与 `before-create` / `created` / `before-mount` / `mounted` 不要删
- 只改 `page.js` 的用户区（`myMethod` / `myData` / `myWatch` / `myComputed`）

### 本地同步与推送
- 同步 / 推送脚本说明详见 `help.md`

### 临时文件与调试产物
- 开发过程中产生的**一次性文件**——探测脚本、对比输出、抓包记录、备份、截图、运行日志——**一律放进工作区根下的 `.ai-tmp/`**，不要散在根目录、工程目录或 `pages/` / `apis/` 里面。
- 命名带上用途和日期：`.ai-tmp/probe-page-tree-20261103.js`、`.ai-tmp/diff-api-out.txt`。同一件事的中间产物放同名子目录。
- 任务结束就收尾：一次性的**删掉**，需要留档的留在 `.ai-tmp/` 里。不要留在项目内冒充源码，更不要塞进 `<projectUuid>/pages/` 这类会被推送的目录（推上去平台会报错或污染工程）。
- `.ai-tmp/` 以点开头，面板文件树默认不显示（点开关的文件/目录本来就隐藏），也不参与推送状态比对。
- 如果这个工作区是 git 仓库，把 `.ai-tmp/` 写进 `.gitignore`。
- 反面例子（别这么干）：`_patch_html.js`、`_probe_xxx.js`、`_query/`、`.tmp/` 直接躺在工作区根上。

## 平台侧资源（本地不存在，不要去找）

以下几项属于平台运行时资源，由服务平台维护，**不包含在本地工作区镜像中**。`project-rules.md` 里已逐处标注，这里再列一次以免误读：

- `magicalcoder/apis/API-FUNCTIONS.md`
- `magicalcoder/pages/PAGES-GUIDE.md`
- `magicalcoder/pages/COMPONENTS-GUIDE.md`
- `magicalcoder/magicalcoder-ui/components/McNewVxeTable.vue`
- `magicalcoder/magicalcoder-ui/components/McNewVxeTableColumn.vue`
- `template-project/pages/p0/`

需要 API 或组件用法时，以目标工程 `apis/` 下真实的 `script.js`、`pages/` 下真实的页面代码为准；不要凭记忆编造组件名、插槽或方法。
