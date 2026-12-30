/**
 * dsh-project-panel — 客户端半边（web 端「工程面板」）。
 *
 * 为什么是手写的经典 script 而不是打包产物：
 *   React、cordis、UI 基元都由 shell 的种子表（PLATFORM_MODULES）提供，本插件
 *   客户端代码没有第三方依赖需要内联，所以 esbuild 这一环纯属多余。手写省掉一个
 *   devDependency 与一个必须在发布前跑到的构建步骤。
 *
 * 契约（来自对宿主 @deepseek-ai/dsh-client-modules 与 dsh-web-frontend 种子表的实测）：
 *   - 产物必须是经典 <script> payload，形如
 *     window.__ModuleLoader__.load({ id: <包名>, factory: (require) => exports })；
 *     id 必须逐字等于 npm 包名，宿主靠它把 bundle 与 boot graph 行对上。
 *   - 只能 require 种子表那 9 个说明符：react、react/jsx-runtime、react-dom、
 *     react-dom/client、@deepseek-ai/cordis、@deepseek-ai/dsh-client-store、
 *     @deepseek-ai/dsh-client-ui-slots、@deepseek-ai/dsh-client-ui-primitives、
 *     @deepseek-ai/dsh-client-ui-dockkit。别的说明符运行时直接抛错。
 *   - 入口必须具名导出 apply 与 inject，没有 default export；
 *     inject 是 cordis 服务键数组，不是包名数组。
 *   - 所有 slot 注册都走 slots.inject(key, () => slots.register(...))，
 *     让 disposer 落在本插件 fiber 上，插件卸载时 UI 才不会悬挂。
 *   - 不能注册 'root' slot（single 且被 shell 独占，注册会 shadow 整个 AppFrame）。
 *   - 不能在模块体做副作用：整个文件只定义函数并调用一次 load()，apply 才做挂载。
 *
 * 席位（**只用两个空闲的 list 席位，绝不碰 single 席位**）：
 *   - sidebar.footer.action —— list，侧栏底部的开合按钮。
 *   - shell.overlay         —— list，框架级浮层，自己定位成左侧一列。
 *
 *   历史教训（2026-10-10）：早先的版本注册了 sidebar.panellist + main，
 *   点图标会让 ctx.layout.selectPanel(ENTRY_ID) 把**中栏整块**换成工程浏览器，
 *   会话界面连同底部输入框一起消失 —— 用户就再也无法把问题发给 AI。已废弃。
 *   同样不能碰 sidebar.workspaces（single，被 ui-workspace 占，抢它会顶掉会话列表）。
 *
 *   另外：**浏览工作区文件这件事官方已经内置**，见
 *   @deepseek-ai/dsh-client-ui-sidebar-files（右侧栏工作区文件树，走 workspaceFiles
 *   Remote 命名空间，天然只在工作区内）+ @deepseek-ai/dsh-client-ui-sidebar-documentpreview
 *   （代码/Markdown/图片/PDF 预览）。本插件只补充官方没有的工程语义
 *   （推送状态、脚本运行、工程体检、预设包导入导出）。
 *
 * 数据面：本插件**自带** host 半边（lib/index.js），自建
 * POST /api/desktopProject/<method> 路由，不依赖任何已装的第三方插件。
 */
window.__ModuleLoader__.load({
	id: "dsh-project-panel",
	factory: (require) => {
		"use strict";

		/** 包名；__ModuleLoader__ 信封 id 与 RPC 的 rpcId 前缀都用它。 */
		const PACKAGE_NAME = "dsh-project-panel";
		/** host 半边 super(ctx, "desktopProjectController", { namespace: "desktopProject" }) 的 namespace。 */
		const NAMESPACE = "desktopProject";
		/** 本插件在两个 list 席位（sidebar.footer.action / shell.overlay）里的注册 id。 */
		const ENTRY_ID = "project-panel";
		/** 右侧栏 tab 的类型名与实例 id（id 用包名，与官方 files tab 同风格）。 */
		const TAB_KIND = "dsh-project-panel:project";
		const TAB_ID = "dsh-project-panel";
		/** 工程目录的记忆键。 */
		const DIR_KEY = "dsh-project-panel:dir";
		/** 旧的 web 重实现用过的键：自己没有记忆时借它的目录，省得用户重填一遍。 */
		const LEGACY_DIR_KEY = "dsh-magical-lowcode-project:dir";
		/** 脚本输出控制台拖出来的高度。全局一份 —— 这是看日志的习惯，不是某个目录的属性。 */
		const CONSOLE_KEY = "dsh-project-panel:console-height";
		/** 控制台高度下限；以及拖高时上方至少要给卡片区留出的高度。 */
		const CONSOLE_MIN = 120;
		const CONSOLE_RESERVE = 160;

		/** html / htm 共用一份骨架。 */
		const HTML_SKELETON =
			'<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n\t<meta charset="utf-8">\n\t<meta name="viewport" content="width=device-width, initial-scale=1">\n\t<title>新页面</title>\n</head>\n<body>\n\t\n</body>\n</html>\n';

		/**
		 * 新建文件时按扩展名套的骨架。
		 *
		 * 刻意短：模板该省掉的是「每次都得敲的那几行」，而不是替用户决定结构 ——
		 * 塞进一整套目录约定，用户第一步就是先删掉一半。**没列出的扩展名一律
		 * 按空文件处理**，不要为了凑数往里塞写上去就被删掉的样板。
		 *
		 * 值是字符串，或者接收「去掉扩展名的文件名」的函数（`.md` 要用它当标题）。
		 */
		const FILE_TEMPLATES = {
			html: HTML_SKELETON,
			htm: HTML_SKELETON,
			vue: "<template>\n\t<div></div>\n</template>\n\n<script setup>\n</script>\n\n<style scoped>\n</style>\n",
			json: "{}\n",
			sh: "#!/usr/bin/env bash\nset -euo pipefail\n\n",
			bash: "#!/usr/bin/env bash\nset -euo pipefail\n\n",
			svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24">\n\t\n</svg>\n',
			/* 拿文件名当一级标题 —— 省掉每次都要重敲一遍标题。 */
			md: (stem) => "# " + stem + "\n",
			markdown: (stem) => "# " + stem + "\n",
		};

		/**
		 * 按扩展名取模板；没有就返回 null（新建空文件）。
		 *
		 * `.env`、`.gitignore` 这种「点开头、后面再没有点」的整名不算扩展名 ——
		 * `cut <= 0` 把它们挡掉，和 host 的 `freeName()` 判断有没有扩展名是同一个口径。
		 */
		function templateFor(name) {
			const text = String(name);
			const cut = text.lastIndexOf(".");
			if (cut <= 0 || cut === text.length - 1) return null;
			const ext = text.slice(cut + 1).toLowerCase();
			if (Object.prototype.hasOwnProperty.call(FILE_TEMPLATES, ext) !== true) return null;
			const entry = FILE_TEMPLATES[ext];
			return typeof entry === "function" ? entry(text.slice(0, cut)) : entry;
		}

		/**
		 * 种子表给的是模块命名空间还是裸实例，取决于 shell 怎么注册；
		 * 两种形状都认（先看本体有没有要的键，再看 default 上有没有）。
		 */
		function pickModule(value, keys) {
			const has = (target) => {
				if (target === null || (typeof target !== "object" && typeof target !== "function")) return false;
				for (const key of keys) if (key in target) return true;
				return false;
			};
			if (has(value)) return value;
			if (value !== null && typeof value === "object" && has(value.default)) return value.default;
			return value;
		}

		const React = pickModule(require("react"), [
			"createElement",
			"useState",
			"useCallback",
			"useEffect",
			"useRef",
		]);
		const h = React.createElement;

/** 把时间戳说成「今天 13:28」「昨天 09:10」「2026-11-30 10:12」。 */
function relativeTime(at) {
	const stamp = Number(at);
	if (Number.isFinite(stamp) !== true || stamp <= 0) return "";
	const when = new Date(stamp);
	const now = new Date();
	const clock = when.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
	const sameDay = when.getFullYear() === now.getFullYear() && when.getMonth() === now.getMonth() && when.getDate() === now.getDate();
	if (sameDay === true) return "今天 " + clock;
	const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
	if (stamp >= yesterday) return "昨天 " + clock;
	return when.toLocaleString("zh-CN", { hour12: false });
}
		const { useState, useCallback, useEffect, useRef } = React;

		/**
		 * 一次运行的输出流。
		 *
		 * 为什么要有这层：轮询必须**跟页签无关**地跑。0.1.27 把定时器搬进了
		 * `RunLogView`，而它只在「脚本」页签挂载 —— 人停在文件树时没人取输出，
		 * 任务就一直「运行中」：左上角的气泡永远「正在推送页面…」，只有切到
		 * 脚本页签才收尾。客户就是踩的这个。
		 *
		 * 现在轮询留在父组件，只把每段输出 push 进这个流；`RunLogView` 订阅它
		 * 显示。父组件因此**不需要**每个 500ms 换一份 state，日志再多也只重渲染
		 * 那一个 `<pre>`；不在脚本页签时没人订阅，输出照样攒在 `text` 里，切回来
		 * 能看全量。
		 */
		function createRunStream(runId) {
			return {
				runId: runId,
				text: "",
				/* 还在跑？收尾时父组件置 false，订阅者据此把「等待输出…」换掉。 */
				live: true,
				listeners: new Set(),
				push(chunk) {
					if (chunk === "") return;
					this.text = this.text + chunk;
					/* 输出几十 MB 时浏览器会卡死，超出部分丢最前面的。 */
					if (this.text.length > RUN_LOG_MAX) this.text = this.text.slice(this.text.length - RUN_LOG_MAX);
					this.notify();
				},
				notify() {
					this.listeners.forEach((fn) => fn());
				},
				finish() {
					this.live = false;
					this.notify();
				},
				subscribe(fn) {
					this.listeners.add(fn);
					return () => this.listeners.delete(fn);
				},
			};
		}

		/* 保留多少字符：2 MB 足够看，也不至于把标签页拖死。 */
		const RUN_LOG_MAX = 2 * 1024 * 1024;

		/**
		 * 「脚本」页签底部的输出区：纯展示，订阅父组件的输出流。
		 *
		 * 轮询不在这儿了（见 `createRunStream` 的注释）——这里只负责把文本画出来、
		 * 有新输出就滚到底。
		 */
		function RunLogView(props) {
			const { stream, height } = props;
			const [text, setText] = useState(stream === null || stream === undefined ? "" : stream.text);
			const boxRef = useRef(null);
			useEffect(() => {
				if (stream === null || stream === undefined) {
					setText("");
					return undefined;
				}
				setText(stream.text);
				return stream.subscribe(() => setText(stream.text));
			}, [stream]);
			/* 有新输出就滚到底 —— 这种地方人永远只想看最后几行。拖过高度也要贴底。 */
			useEffect(() => {
				const node = boxRef.current;
				if (node !== null) node.scrollTop = node.scrollHeight;
			}, [text, height]);
			const live = stream !== null && stream !== undefined && stream.live === true;
			const empty = text.trim() === "";
			return h(
				"pre",
				{ ref: boxRef, style: CSS.runLog },
				empty === true ? (live === true ? "（等待输出…）" : "（没有输出）") : text,
			);
		}

		/* ------------------------------------------------- 主机侧 RPC */

		/**
		 * 每个方法在 wire 上收的是**具名参数对象**，不是位置实参。
		 * 上游原版 DSH Desktop 补丁就是这么调的：desktopProjectRpc("listProjectEntries", { path })。
		 * 这里只列本插件真正用到的几个。
		 */
		const METHOD_PARAMS = {
			listProjectEntries: ["path"],
			projectReadFile: ["path"],
			projectWriteFile: ["path", "content"],
			projectCreateEntry: ["parent", "name", "kind", "content"],
			projectRenameEntry: ["path", "name"],
			projectMoveEntry: ["path", "parent"],
			projectDeleteEntry: ["path"],
			projectSearchEntries: ["path", "query"],
			projectGrepFiles: ["path", "query", "ignoreCase"],
			projectPushStatus: ["path", "lint"],
			projectPushLint: ["path", "rels"],
			projectPushLogStamp: ["path"],
			projectMarkPushed: ["path", "relDir", "scope", "target", "noAncestors"],
			projectResetPushState: ["path"],
			projectLint: ["path"],
			projectListScripts: ["path"],
			projectRunScript: ["path", "script", "args", "confirm", "projectPath", "projectUuid", "keepEnv", "envAcknowledged"],
			projectRunScriptPoll: ["runId", "since"],
			projectRunScriptStop: ["runId"],
			projectResyncPush: ["path", "zone", "project"],
			projectCheckPlatform: ["path", "rels"],
			projectTidyDirs: ["path"],
			projectGetConfig: ["path"],
			projectPlatformAuth: ["path"],
			projectSaveServer: ["id", "label", "serverUrl", "username", "password", "adminTenant", "adminUsername", "adminPassword", "env"],
			projectDeleteServer: ["id"],
			projectBindWorkspace: ["path", "serverId", "projectUuid"],
			projectSetProjects: ["serverId", "projects"],
			projectApplyConfig: ["path", "serverId", "projectUuid"],
			projectScaffold: ["path"],
			projectScaffoldDeps: [],
			projectRemoveGlobalRules: ["force"],
		};

		/** wire 信封里的 rpcId 序号。 */
		let rpcSeq = 0;

		/** 位置实参 → wire 具名参数。 */
		function namedArgs(method, args) {
			const names = METHOD_PARAMS[method] ?? [];
			const payload = {};
			for (let index = 0; index < names.length; index += 1) {
				if (args[index] !== undefined) payload[names[index]] = args[index];
			}
			return payload;
		}

		/**
		 * 调用 host 半边的 desktopProject/* Remote。
		 *
		 * 走**浏览器 fetch 信封**（POST /api/desktopProject/<method>），与上游原版
		 * DSH Desktop 补丁逐字同构。**不能改用 ctx.remote.$mount**：那条路要的是
		 * 构建期生成的 typed contribution（带 codec / schema / parameters 与
		 * sourceLocation），插件在运行期手写不出来 —— 真实浏览器里会在 apply 阶段以
		 * `descriptor.parameters is not iterable` 崩掉，面板根本挂不起来。
		 *
		 * 同源 fetch 自带会话 cookie，连接认证由 shell 负责。
		 * 业务失败与传输失败都折成 { ok:false, error }（不 reject），调用方统一处理。
		 */
		async function callRpc(method, args, signal) {
			if (typeof fetch !== "function") {
				return { ok: false, error: "当前环境没有 fetch，无法调用主机侧 RPC。" };
			}
			const endpoint = NAMESPACE + "/" + method;
			const rpcId = PACKAGE_NAME + "-" + (rpcSeq += 1) + "-" + Date.now();
			let response;
			try {
				response = await fetch("/api/" + endpoint, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						type: "client-request",
						rpcId: rpcId,
						method: endpoint,
						payload: { args: namedArgs(method, args) },
					}),
					signal: signal ?? undefined,
				});
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			if (response.ok !== true) {
				return {
					ok: false,
					error: "主机侧 RPC " + method + " 失败：HTTP " + response.status,
					code: "http-" + response.status,
				};
			}
			let body;
			try {
				body = await response.json();
			} catch (error) {
				return { ok: false, error: "主机侧 RPC " + method + " 返回了非 JSON 响应。" };
			}
			/* 网关可能把信封裹在 result 里，也可能直接就是信封，两种形状都认。 */
			const envelope =
				body !== null && typeof body === "object" && body.result !== undefined ? body.result : body;
			if (envelope === null || typeof envelope !== "object" || envelope.ok !== true) {
				const failure = envelope !== null && typeof envelope === "object" ? envelope.error : undefined;
				if (failure !== null && typeof failure === "object") {
					const message = failure.message ?? failure.code ?? JSON.stringify(failure);
					return { ok: false, error: String(message), code: failure.code };
				}
				if (typeof failure === "string") return { ok: false, error: failure };
				return { ok: false, error: "主机侧 RPC " + method + " 返回了无法识别的信封。" };
			}
			return { ok: true, value: envelope.value };
		}

		async function call(method, ...args) {
			return callRpc(method, args, undefined);
		}

		/* ------------------------------------------------- 路径记忆 */

		function readStored(key) {
			try {
				const value = window.localStorage.getItem(key);
				return typeof value === "string" ? value : "";
			} catch (error) {
				return "";
			}
		}

		/** 写记忆（隐私模式、桩环境下静默失败 —— 记忆是锦上添花，不该影响主流程）。 */
		function writeStored(key, value) {
			try {
				window.localStorage.setItem(key, value);
			} catch (error) {
				/* 忽略 */
			}
		}

		/** 首次打开时的目录：先用自己的记忆，没有就借旧实现留下的那一份。 */
		function initialDir() {
			const own = readStored(DIR_KEY).trim();
			if (own !== "") return own;
			return readStored(LEGACY_DIR_KEY).trim();
		}

		/* ------------------------------------------------- 资源地址 */

		/*
			把绝对路径变成右侧栏认得的 `dsh-resource://file/…` 地址，交给官方
			documentpreview 预览。逻辑逐字取自
			@deepseek-ai/dsh-client-ui-sidebar-files/lib/client.js 的 file-address 段，
			因为插件只能 require 种子表那 9 个说明符，拿不到那个包的运行时导出。
		*/
		const FILE_ADDRESS_PREFIX = "dsh-resource://file/";

		/** 逐段编码，但保留 `:` 字面量（Windows 盘符）。 */
		function encodeSegment(segment) {
			return encodeURIComponent(segment).replace(/%3A/gi, ":");
		}

		function encodePath(path) {
			return path.split("/").map(encodeSegment).join("/");
		}

		/**
		 * 绝对路径 → 会话作用域的文件地址。
		 * @param {string} sessionId 右侧栏注入的当前会话 id
		 * @param {string} cwd 该会话的工作区根（已知时），根内的路径会被折成相对路径
		 * @param {string} path 绝对路径
		 */
		function fileAddressFor(sessionId, cwd, path) {
			const normalized = String(path).replace(/\\/g, "/");
			const root = typeof cwd === "string" ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
			const isAbsolute =
				normalized.startsWith("/") || /^[A-Za-z]:[/\\]/.test(normalized) || normalized.startsWith("//");
			let relative = normalized;
			if (isAbsolute && root !== "" && normalized.startsWith(root + "/")) {
				relative = normalized.slice(root.length + 1);
			}
			relative = relative.replace(/^(?:\.\/)+/, "");
			return FILE_ADDRESS_PREFIX + "session/" + encodeSegment(sessionId) + "/" + encodePath(relative);
		}

		/**
		 * useTabInfo 是 slot 运行时注入的 prop；hook 不能被条件调用，所以拿不到时
		 * 给一个恒等函数兜底，而不是在组件里写 if。
		 */
		const EMPTY_TAB_INFO = () => ({});
		/** useSessions 拿不到时的兜底：选择器统一返回 undefined。 */
		const EMPTY_SESSIONS = () => undefined;

		/** child 是否等于 parent 或位于其下（两侧都归一化分隔符与大小写）。 */
		function isUnder(child, parent) {
			const a = String(child).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			const b = String(parent).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			if (b === "" || a === "") return false;
			return a === b || a.startsWith(b + "/");
		}

		/**
		 * 路径的查表键：统一分隔符 + 折成小写（Windows 上大小写不敏感）。
		 * 推送状态的 Map 用它做 key，免得 host 返回的反斜杠路径和树里的正斜杠对不上。
		 */
		function pathKey(value) {
			return String(value).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
		}

		/**
		 * 把 projectPushLint 补回来的校验数字并进已扫好的节点表。
		 *
		 * 两级都要动：单元自己的 errors / warns 换成新的；聚合节点的数字本来就是
		 * 「子孙之和」，不重算的话树上那条「校验 X16」会一直停在 0。
		 *
		 * 聚合不重新遍历整张表：单元沿自己的相对路径往上逐级查一次聚合表就够了
		 * （深度只有几层），比「每个聚合扫一遍所有单元」便宜一个数量级。
		 */
		function mergeLintInto(previous, units) {
			const byRel = new Map();
			for (const unit of units) {
				if (unit === null || typeof unit !== "object" || typeof unit.relPath !== "string") continue;
				byRel.set(unit.relPath, unit);
			}
			if (byRel.size === 0) return previous;
			const next = new Map(previous);
			/* 1. 单元自己的数字。 */
			for (const [key, node] of next) {
				if (node === null || typeof node !== "object" || node.aggregate === true) continue;
				const unit = byRel.get(node.relPath);
				if (unit === undefined) continue;
				const merged = Object.assign({}, node, {
					errors: Number(unit.errors ?? 0),
					warns: Number(unit.warns ?? 0),
					linted: unit.linted === true,
				});
				if (Array.isArray(unit.issues) === true) merged.issues = unit.issues;
				next.set(key, merged);
			}
			/* 2. 聚合节点重新加总。 */
			const aggregates = new Map();
			for (const [key, node] of next) {
				if (node === null || typeof node !== "object" || node.aggregate !== true) continue;
				aggregates.set(node.relPath, { key: key, errors: 0, warns: 0, lintedUnits: 0, totalUnits: 0 });
			}
			if (aggregates.size === 0) return next;
			for (const node of next.values()) {
				if (node === null || typeof node !== "object" || node.aggregate === true) continue;
				if (node.lintable !== true) continue;
				const errors = Number(node.errors ?? 0);
				const warns = Number(node.warns ?? 0);
				let cursor = node.relPath;
				for (;;) {
					const bucket = aggregates.get(cursor);
					if (bucket !== undefined) {
						bucket.totalUnits += 1;
						bucket.errors += errors;
						bucket.warns += warns;
						if (node.linted === true) bucket.lintedUnits += 1;
					}
					const cut = cursor.lastIndexOf("/");
					if (cut < 0) break;
					cursor = cursor.slice(0, cut);
				}
			}
			for (const bucket of aggregates.values()) {
				const node = next.get(bucket.key);
				if (node === null || typeof node !== "object") continue;
				next.set(bucket.key, Object.assign({}, node, {
					errors: bucket.errors,
					warns: bucket.warns,
					lintedUnits: bucket.lintedUnits,
					totalUnits: bucket.totalUnits,
					linted: bucket.lintedUnits > 0,
				}));
			}
			return next;
		}


		/*
			文件夹形状的 SVG，只当遮罩用（颜色由 backgroundColor 给）。
			emoji 📁 的颜色是字体自带的，CSS 改不动，所以「按类型染图标」得靠它。
		*/
		const FOLDER_SVG =
			"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'>" +
			"<path d='M1.7 3.9h3.9l1.2 1.9h7.5c.5 0 .9.4.9.9v6.2c0 .5-.4.9-.9.9H1.7c-.5 0-.9-.4-.9-.9V4.8c0-.5.4-.9.9-.9z'/>" +
			"</svg>";

		/* 每行都要用一次，encode 一次就够（原来放在渲染函数里，每行都 encode）。 */
		const FOLDER_MASK_URL = "url(\"data:image/svg+xml," + encodeURIComponent(FOLDER_SVG) + "\")";

		/*
			类型色不能一套写死。同一个 #3f9e63，深色主题下发闷（用户反馈：「深色背景下
			就不明显了，很难看出效果」）、浅色主题下又偏灰。所以按当前主题给两套色：
			深色主题用提亮过的，浅色主题用压深的，两边都跟背景拉得开。

			接口用紫色，不用橙：📁 这个 emoji 本身就是黄橙色，橙色图标跟它糊成一团
			（用户原话：「橙色和文件夹本身的颜色太相似了」）。紫 / 绿 / 蓝三个色系
			跟黄底文件夹、跟「已推送/待推送」的绿橙徽章都拉得开。
		*/
		const TINTS = {
			api: { light: "#7c3aed", dark: "#c08bff" },
			page: { light: "#1a7f4b", dark: "#46d98a" },
			db: { light: "#1d4ed8", dark: "#5fb0ff" },
		};

		/* 主题判定有成本（getComputedStyle），一秒内复用同一个结论。 */
		let themeDarkCache = { at: 0, dark: false };

		/**
		 * 当前主题是不是深色。判定顺序：
		 * 1. `color-scheme` 里写着 dark / light（最准，浏览器自己算的）；
		 * 2. 正文背景色的亮度（body 背景常是透明的，连着 html 一起看）；
		 * 3. 系统偏好。
		 */
		function themeIsDark() {
			const now = Date.now();
			if (now - themeDarkCache.at < 1000) return themeDarkCache.dark;
			let dark = null;
			try {
				const style = globalThis.getComputedStyle(document.body);
				const rootStyle = globalThis.getComputedStyle(document.documentElement);
				const scheme = String(style.colorScheme || "") + " " + String(rootStyle.colorScheme || "");
				if (scheme.indexOf("dark") >= 0) dark = true;
				else if (scheme.indexOf("light") >= 0) dark = false;
			} catch (error) {
				dark = null;
			}
			if (dark === null) {
				/* 有些主题只挂 data-theme / class，不写 color-scheme。 */
				try {
					const root = document.documentElement;
					const marker = (String(root.getAttribute("data-theme") || "") + " " + String(root.getAttribute("data-color-mode") || "") + " " + String(root.className || "")).toLowerCase();
					if (marker.indexOf("dark") >= 0) dark = true;
					else if (marker.indexOf("light") >= 0) dark = false;
				} catch (error) {
					dark = null;
				}
			}
			if (dark === null) {
				try {
					const samples = [globalThis.getComputedStyle(document.body).backgroundColor, globalThis.getComputedStyle(document.documentElement).backgroundColor];
					for (const sample of samples) {
						const match = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(String(sample || ""));
						if (match === null) continue;
						const alpha = match[4] === undefined ? 1 : Number(match[4]);
						if (alpha <= 0.5) continue;
						const lum = (0.2126 * Number(match[1]) + 0.7152 * Number(match[2]) + 0.0722 * Number(match[3])) / 255;
						dark = lum < 0.45;
						break;
					}
				} catch (error) {
					dark = null;
				}
			}
			if (dark === null) {
				try {
					dark = globalThis.matchMedia("(prefers-color-scheme: dark)").matches === true;
				} catch (error) {
					dark = false;
				}
			}
			themeDarkCache = { at: now, dark };
			return dark;
		}

		/** kind ∈ api / page / db，返回当前主题下看得清的那一档颜色。 */
		function tintColor(kind) {
			const pair = TINTS[kind];
			if (pair === undefined) return "";
			return themeIsDark() === true ? pair.dark : pair.light;
		}

		/**
		 * 相对路径（一律 `/` 分隔），基准是会话工作目录。
		 *
		 * 输入框里的 `@` 引用、右侧栏预览地址都用这个基准，两处必须一致，
		 * 否则 lexicon 装饰匹配不上、预览也会指向不存在的文件。
		 */
		function relativeUnder(base, full) {
			const b = String(base).replace(/\\/g, "/").replace(/\/+$/, "");
			const f = String(full).replace(/\\/g, "/");
			if (b === "") return f.replace(/^\/+/, "");
			if (f.toLowerCase() === b.toLowerCase()) return "";
			if (f.toLowerCase().startsWith(b.toLowerCase() + "/")) return f.slice(b.length + 1);
			return f.replace(/^\/+/, "");
		}

		/**
		 * 打开编辑器时要落在哪一行；0 表示从头看。
		 * 搜索结果带来的 1 基行号存在标签的 `caret` 上，没有这条就是 0。
		 */
		function caretOf(shot) {
			if (shot === null || shot === undefined) return 0;
			return Number(shot.caret) > 0 ? Math.floor(Number(shot.caret)) : 0;
		}

		/**
		 * 取父目录。纯字符串裁剪 —— host 只收绝对路径，我们这边没有 node:path。
		 * 已经是盘根（如 `D:\`）时原样返回，调用方据此判断"改不了了"。
		 */
		function parentOf(path) {
			const text = String(path).replace(/[\\/]+$/, "");
			const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
			if (cut <= 0) return text;
			const head = text.slice(0, cut);
			/* `D:\` 这种盘根裁完会剩 `D:`，补回分隔符。 */
			return /^[a-zA-Z]:$/u.test(head) ? head + "\\" : head;
		}

		/** 路径最后一段（`parentOf` 的反面）。 */
		function baseNameOf(path) {
			const text = String(path).replace(/[\\/]+$/, "");
			const cut = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
			return cut < 0 ? text : text.slice(cut + 1);
		}

		/**
		 * 项目页面目录里的 index.html —— `<工作区>\<项目 uuid>\pages\<…>\index.html`。
		 *
		 * 命中返回项目 uuid，不是页面就返回空串。判的是「位置」而不是「内容」：
		 * 本地这份 index.html 只是平台导出的镜像，真正渲染它的是平台运行时，
		 * 所以点它就该去平台自己的预览页看效果。
		 */
		function pageProjectOf(path, dir) {
			/* 分隔符先归一化：两个路径来自不同地方，混着斜杠也要认。 */
			const root = String(dir ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
			const full = String(path ?? "").replace(/\\/g, "/");
			if (root === "" || full.length <= root.length + 1) return "";
			if (full.slice(0, root.length).toLowerCase() !== root.toLowerCase()) return "";
			if (full[root.length] !== "/") return "";
			const parts = full.slice(root.length + 1).split("/").filter((part) => part !== "");
			/*
				项目目录可能在根下（老结构），也可能在 `<服务器文件夹>/` 下（新结构）——
				先定项目目录是第几段。目录名还可能带服务器后缀（`<uuid>@主机-端口`），
				那是同一个项目 uuid 在两台服务器上并存时的老区分手段，详见 NOTES.md。
			*/
			const PROJECT_AT_RE = /^[0-9a-f]{32}(?:@[A-Za-z0-9._-]+)?$/i;
			let base = 0;
			if (PROJECT_AT_RE.test(parts[0]) !== true) base = 1;
			/* 至少要有 `<项目>\<pages>\<页面…>\index.html` 这几段。 */
			if (parts.length < base + 4) return "";
			if (PROJECT_AT_RE.test(parts[base]) !== true) return "";
			if (parts[base + 1].toLowerCase() !== "pages") return "";
			if (parts[parts.length - 1].toLowerCase() !== "index.html") return "";
			/* 返回纯 uuid：平台地址里的 pid 认的是项目 uuid，后缀只是本地目录的区分。 */
			return parts[base].split("@")[0];
		}

		/** 平台预览页的固定路径，拼在服务器地址后面。 */
		const PUBLISH_PREVIEW_PATH = "/youyaboot-admin/magicalcoder/editor/publish.html";

		/**
		 * 平台地址只认 http(s)。
		 *
		 * 地址来自工作区里的 `.env` / 档案，而工作区可能是别人给的 —— 一个
		 * `javascript:` 地址进来，打开预览窗口就等于在这台机器上执行脚本
		 * （同一个 base 还会被拿去做登录 POST，把明文账号密码送出去）。
		 * 不是 http(s) 的一律当没有。
		 */
		function platformUrlOrEmpty(value) {
			const text = String(value ?? "").trim().replace(/\/+$/, "");
			if (text === "") return "";
			return /^https?:\/\/[^/]+/i.test(text) === true ? text : "";
		}

		/**
		 * 这个工作区连的平台地址：`.env` 的 SERVER_URL 优先，没有就用当前绑定档案的地址。
		 * 尾斜杠先削掉，拿来直接拼路径。取不到就返回空串（调用方负责提示）。
		 */
		function platformBaseOf(config) {
			if (config === null || typeof config !== "object") return "";
			const env = config.env !== null && typeof config.env === "object" ? config.env : null;
			const fromEnv = env === null ? "" : String(env.SERVER_URL ?? "").trim();
			if (fromEnv !== "") return platformUrlOrEmpty(fromEnv);
			const binding = config.binding !== null && typeof config.binding === "object" ? config.binding : null;
			if (binding === null) return "";
			const servers = Array.isArray(config.servers) ? config.servers : [];
			const chosen = servers.find((item) => String(item.id ?? "") === String(binding.serverId ?? ""));
			return chosen === undefined ? "" : platformUrlOrEmpty(chosen.serverUrl);
		}

		/**
		 * 页面的 uuid —— 平台地址里的 `id`。
		 *
		 * 路径里没有它，得读同目录的 `page.json`；那份缺失或读不动时，
		 * 退回 index.html 上的 `mc-page-id`（平台导出的页面两个地方都写）。
		 */
		async function readPageUuid(folder, indexPath) {
			/* 用 `/` 拼：面板连的 host 可能不是 Windows，硬编码 `\page.json` 在那边永远读不到。 */
			const base = folder.replace(/[\\/]+$/, "");
			const json = await call("projectReadFile", base + "/page.json");
			if (json.ok === true) {
				try {
					const parsed = JSON.parse(String((json.value ?? {}).content ?? ""));
					const uuid = String(parsed.uuid ?? "").trim();
					if (uuid !== "") return uuid;
				} catch (error) {
					/* page.json 不合法就往 index.html 退。 */
				}
			}
			const html = await call("projectReadFile", indexPath);
			if (html.ok === true) {
				const hit = /mc-page-id\s*=\s*"([0-9a-fA-F-]+)"/.exec(String((html.value ?? {}).content ?? ""));
				if (hit !== null) return hit[1];
			}
			return "";
		}

		/**
		 * 平台预览页页要的登录接口 —— **既不是**后台那条，也不是设计器那条。
		 *
		 * `publish.html` 自己不带任何鉴权逻辑（纯静态外壳），但它加载的
		 * `magicalcoder-ui.js` 一进来就调 `GET /magical_lowcode/web_user/check-login`；
		 * 一旦返回 `code -20`，`magicaltool.js` 的响应拦截器就把页面跳到
		 * `magicalcoder/webuser/index.html`，用户看到的就是「登录信息已超时,请重新登录」。
		 *
		 * 实测（2026-10-11，某测试库）：`manager/web/login`（后台）与
		 * `server/web/login`（设计器）下发的 `SESSION` **都不被** `check-login` 认，
		 * 只有这条的认。三个接口下发的 cookie 同名，后登的顶掉先登的 ——
		 * 想进预览页，就只能登这一条。
		 */
		const WEB_USER_LOGIN_PATH = "/youyaboot-admin/magical_lowcode/web_user/login";

		/** 查这个会话到底成没成 —— 预览页自己用的就是这一条。 */
		const WEB_USER_CHECK_PATH = "/youyaboot-admin/magical_lowcode/web_user/check-login";

		/**
		 * 让**浏览器自己**登录平台的 web_user 会话，把 `SESSION` 收进它的 cookie 罐。
		 *
		 * 为什么不让 host 去登：host 拿得到的只有响应里的 `Set-Cookie` 文本，而
		 * cookie 必须由浏览器在它自己的请求里收下 —— 递不过去。所以这一处只能
		 * 让页面亲自发这个请求（`credentials: "include"` + 平台回了
		 * `Access-Control-Allow-Credentials: true`，跨域也收得下）。
		 *
		 * `projectUuid` 用被点页面真实所属的项目 —— 平台自己那个登录页
		 * （`webuser/index.html`）也是从 `?pid=` 里取它。
		 *
		 * 返回空串表示成功，否则是给人看的原因。
		 */
		async function loginOnBrowser(base, userName, password, projectUuid) {
			let response;
			try {
				response = await fetch(base + WEB_USER_LOGIN_PATH, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					credentials: "include",
					body: JSON.stringify({
						projectUuid: projectUuid,
						username: userName,
						password: password
					})
				});
			} catch (error) {
				const reason = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : String(error);
				return "连不上 " + base + "（" + reason + "）";
			}
			if (response.ok !== true) return "平台回了 HTTP " + response.status;
			let payload = null;
			try {
				payload = await response.json();
			} catch (error) {
				return "平台回的不是 JSON";
			}
			if (payload !== null && (payload.flag === true || payload.code === 0 || payload.code === 200)) return "";
			const desc = payload !== null && typeof payload === "object" ? payload.desc : undefined;
			return typeof desc === "string" && desc !== "" ? desc : "平台拒了这个账号";
		}

		/**
		 * 确认这把会话真的落进了浏览器的 cookie 罐 —— 预览页进来第一件事就是查它。
		 *
		 * 光看 `login` 接口回没回 `code 0` 不够：跨站 fetch 拿到的 `Set-Cookie` 会被
		 * 浏览器的第三方 cookie 策略丢掉（请求成功、`code 0`、cookie 却没存下），
		 * 于是预览页照样报「登录信息已超时」。再查一次这条就能把两种情况分开。
		 *
		 * 返回空串表示会话可用。
		 */
		async function checkBrowserSession(base) {
			let response;
			try {
				response = await fetch(base + WEB_USER_CHECK_PATH, { credentials: "include" });
			} catch (error) {
				const reason = error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : String(error);
				return "连不上 " + base + "（" + reason + "）";
			}
			if (response.ok !== true) return "平台回了 HTTP " + response.status;
			let payload = null;
			try {
				payload = await response.json();
			} catch (error) {
				return "平台回的不是 JSON";
			}
			if (payload !== null && (payload.code === 0 || payload.flag === true)) return "";
			return "平台没认下这把会话（cookie 没存进浏览器）";
		}

		/**
		 * child 是不是 parent 本身或它底下的东西。比的是绝对路径，
		 * Windows 上大小写不敏感，两边都折成小写。
		 */
		function under(parent, child) {
			const p = String(parent).replace(/[\\/]+$/, "").toLowerCase();
			const c = String(child).replace(/[\\/]+$/, "").toLowerCase();
			if (p === "" || c === "" || c === p) return c === p;
			return c.startsWith(p + "\\") || c.startsWith(p + "/");
		}

		/**
		 * 把一条路径格式化成输入框里的引用文本 —— 逐字照抄官方 grammar 的
		 * `formatFileMention`（`@deepseek-ai/dsh-client-ui-reference/lib/client.js:17-23`），
		 * 这样我们插进去的 token 和官方 `@` 菜单自己插出来的完全同形，装饰器才认。
		 *
		 * - 目录一律补尾斜杠：`@src/`
		 * - 含空白就走引号语法：文件 `@"a b.ts"`；目录 `@"a b/`（**故意不闭合**，
		 *   官方靠这个让光标停在下钻位置，用户接着打字就能补全目录内的文件）
		 * - 路径含控制字符或引号 → undefined（编辑器表示不了，调用方应放弃插入）
		 */
		function formatMention(path, isDir) {
			const text = isDir === true ? String(path) + "/" : String(path);
			if (/[\u0000-\u001f\u007f-\u009f"]/u.test(text)) return undefined;
			if (!/\s/u.test(text)) return "@" + text;
			if (isDir === true) return '@"' + text;
			return '@"' + text + '"';
		}

		/** 按扩展名猜一个 markdown 代码块语言标识；猜不出就留空（空着也是合法的代码块）。 */
		function languageOf(path) {
			const name = String(path).toLowerCase();
			const dot = name.lastIndexOf(".");
			if (dot < 0) return "";
			const ext = name.slice(dot + 1);
			const table = {
				js: "js", jsx: "jsx", mjs: "js", cjs: "js",
				ts: "ts", tsx: "tsx", mts: "ts", cts: "ts",
				py: "python", rb: "ruby", go: "go", rs: "rust",
				java: "java", kt: "kotlin", php: "php", cs: "csharp",
				c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp",
				swift: "swift", sh: "bash", bash: "bash", ps1: "powershell",
				sql: "sql", css: "css", scss: "scss", less: "less",
				html: "html", htm: "html", xml: "xml", vue: "vue",
				json: "json", jsonc: "json", yml: "yaml", yaml: "yaml",
				toml: "toml", ini: "ini", md: "markdown", markdown: "markdown",
			};
			const hit = table[ext];
			return hit === undefined ? "" : hit;
		}

		/**
		 * 把「某个文件的一段行区间」拼成能贴进输入框的文本。
		 *
		 * 只给行号时，官方引用芯片投喂的是整份文件，AI 得自己数行，常常数不准；
		 * 所以勾了「带行内容」就把这几行的原文一起贴成代码块。
		 * 返回 undefined 表示这个路径表达不成引用（工作区根、或含编辑器表示不了的字符）。
		 */
		function rangePromptText(shot, cwd) {
			const relative = relativeUnder(cwd, shot.path);
			if (relative === "") return undefined;
			const mention = formatMention(relative, false);
			if (mention === undefined) return undefined;
			const lo = Math.min(shot.anchor, shot.focus);
			const hi = Math.max(shot.anchor, shot.focus);
			const range = lo === hi ? "L" + lo : "L" + lo + "-" + hi;
			let text = mention + " " + range + " ";
			if (shot.withBody === true) {
				const body = String(shot.content ?? "").split("\n").slice(lo - 1, hi).join("\n");
				text += "\n\n```" + languageOf(relative) + "\n" + body + "\n```\n";
			}
			return text;
		}

		/**
		 * 从浏览器自己的选区算出它盖住了哪几行（行元素上带着 `data-line`）。
		 *
		 * 自己维护的 anchor/focus 在「先拉选区、再按住选区拖」时会被那次按下重置，
		 * 所以拖放要用原生选区算，才拿得到用户真正选中的范围。拿不到就返回 null。
		 */
		function selectionLines() {
			try {
				const selection = window.getSelection();
				if (selection === null || selection.isCollapsed === true || selection.rangeCount === 0) return null;
				const range = selection.getRangeAt(0);
				const pick = (node) => {
					let element = node === null || node === undefined ? null : node.nodeType === 1 ? node : node.parentElement;
					while (element !== null && element !== undefined) {
						const raw = typeof element.getAttribute === "function" ? element.getAttribute("data-line") : null;
						if (raw !== null && raw !== undefined) return Number(raw);
						element = element.parentElement;
					}
					return null;
				};
				const from = pick(range.startContainer);
				const to = pick(range.endContainer);
				if (from === null || to === null || !Number.isFinite(from) || !Number.isFinite(to)) return null;
				return { lo: Math.min(from, to), hi: Math.max(from, to) };
			} catch (error) {
				return null;
			}
		}

		/**
		 * 只读视图里哪些行可以折叠 —— 纯按缩进算。
		 *
		 * 为什么不用括号配对：这里的文件 HTML / JS / JSON / CSS 混着来，括号大量出现在
		 * 字符串、注释、属性值里，硬配对只会折错；而「后面紧跟着缩进更深的行」这一条
		 * 对这几种写法都成立，算错了顶多少折一块，不会把内容藏错。
		 *
		 * 空行算作上一块的一部分（不然每块末尾都会断在半空，展开时多出几行空白）。
		 * 返回 [{ start, end }]：行号 1-based，start 是带标记的那行，end 是块后第一行。
		 */
		function foldRanges(lines) {
			const indents = lines.map((text) => {
				let i = 0;
				while (i < text.length && (text[i] === " " || text[i] === "\t")) i += 1;
				return text.trim() === "" ? -1 : i;
			});
			const out = [];
			for (let i = 0; i < lines.length; i += 1) {
				if (indents[i] < 0) continue;
				let j = i + 1;
				while (j < lines.length && (indents[j] < 0 || indents[j] > indents[i])) j += 1;
				/*
					块尾那个闭合标记（`}` `]` `)` 或 `</xxx>`）缩进和开头一样，光按缩进
					算会把它留在外面 —— 折起来看着像被切掉一半。所以后面紧跟同缩进的
					闭合标记时一并吃进来。

					必须限定「同缩进」：缩进更浅的闭合标记属于更外层的块，内层要是把它
					一起吞了，就会在每一行旁边多画一个「折起来只有半个括号」的标记。
				*/
				if (j < lines.length && indents[j] === indents[i] && /^(?:\s*[}\]\)]|\s*<\/)/.test(lines[j])) j += 1;
				/* 后面一行都没深进去的行没有块可折，别在它旁边画个点不到的标记。 */
				if (j > i + 1) out.push({ start: i + 1, end: j });
			}
			return out;
		}

		/* ------------------------------------------------- 样式 */

		const BORDER = "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.22))";

		/*
			等宽字体栈。优先用宿主给的 --dsw-font-mono：CodeMirror 分片、选行视图、
			脚本输出三处必须字面一致，否则在同一个面板里切换视图会看到字距跳动。
		*/
		const MONO = "var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)";

		const CSS = {
			root: {
				display: "flex",
				/* flex 与 height 都留着：父容器是 flex 就靠 flex 撑，是块级就靠 height。 */
				flex: 1,
				flexDirection: "column",
				height: "100%",
				minHeight: 0,
				/* 内部各段自己滚，整块绝不往外长。 */
				overflow: "hidden",
				fontSize: 13,
				color: "var(--dsw-alias-label-primary, inherit)",
			},
			bar: {
				display: "flex",
				alignItems: "center",
				gap: 8,
				padding: "10px 14px",
				borderBottom: BORDER,
				flex: "0 0 auto",
			},
			input: {
				flex: 1,
				minWidth: 0,
				height: 28,
				padding: "0 8px",
				borderRadius: 6,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				background: "var(--dsw-alias-bg-base, transparent)",
				color: "inherit",
				font: "inherit",
				outline: "none",
			},
			button: {
				height: 28,
				padding: "0 10px",
				borderRadius: 6,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				cursor: "pointer",
				flex: "0 0 auto",
			},
			/* 右侧栏是窄列：树与详情区上下排，不做左右分栏。 */
			body: { display: "flex", flex: 1, minHeight: 0, flexDirection: "column", position: "relative" },
			/* 文件树与源码各占一个页签：一次只看一个，源码区就能吃满整列高度。 */
			tabs: {
				display: "flex",
				alignItems: "stretch",
				gap: 2,
				padding: "0 10px",
				borderBottom: BORDER,
				flex: "0 0 auto",
			},
			tab: {
				height: 30,
				padding: "0 12px",
				border: "none",
				borderBottom: "2px solid transparent",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				cursor: "pointer",
				maxWidth: "60%",
				overflow: "hidden",
				textOverflow: "ellipsis",
				whiteSpace: "nowrap",
			},
			/* 选中的页签：底下压一道主题色。追加到 CSS.tab 上。 */
			tabOn: { borderBottom: "2px solid var(--dsw-alias-brand-primary, #4d6bfe)" },
			tree: {
				flex: 1,
				minHeight: 0,
				overflow: "auto",
				padding: "6px 0",
			},
			row: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				padding: "3px 10px 3px 0",
				cursor: "pointer",
				whiteSpace: "nowrap",
				userSelect: "none",
			},
			/*
				detail：页签正文的通用外壳。只管纵向排列，滚动交给各自的子容器。
			*/
			detail: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
			/*
				「脚本」页签里控制台**上方**那一坨（路径栏 / 规范条 / 连接配置 / 卡片网格）的容器。
				控制台现在是固定高度（默认占一半），余下的空间全归它：内容多时它收缩、把滚动条留给自己，
				内容少时它就长高、把控制台顶到该在的位置（否则底部会空一截）。
				没有它的时候，控制台的 height 只会让内容从底部溢出、上沿纹丝不动 —— 看着就是「拖了没反应」。
			*/
			detailScroll: { flex: "1 1 auto", minHeight: 0, overflow: "auto" },
			/* 源码页签的外壳：标签条 + 正文。标签多了让它横向滚动，不挤正文。 */
			codePane: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column" },
			/* 源码页签里的标签条。名字带 code 前缀 —— 别和上面页签的 tabs/tab/tabOn 撞键。 */
			codeTabs: {
				display: "flex",
				alignItems: "center",
				gap: 2,
				padding: "0 8px",
				borderBottom: BORDER,
				flex: "0 0 auto",
				overflowX: "auto",
			},
			codeTab: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				maxWidth: 180,
				padding: "6px 6px 6px 10px",
				borderRadius: 6,
				cursor: "pointer",
				whiteSpace: "nowrap",
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,1))",
			},
			codeTabOn: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				maxWidth: 180,
				padding: "6px 6px 6px 10px",
				borderRadius: 6,
				cursor: "pointer",
				whiteSpace: "nowrap",
				background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.14))",
			},
			tabX: {
				flex: "0 0 auto",
				padding: "0 2px",
				borderRadius: 3,
				opacity: 0.6,
				fontSize: 13,
				lineHeight: 1,
			},
			detailBar: {
				display: "flex",
				alignItems: "center",
				gap: 8,
				padding: "8px 14px",
				borderBottom: BORDER,
				flex: "0 0 auto",
			},
			code: {
				flex: 1,
				minHeight: 0,
				margin: 0,
				padding: 14,
				overflow: "auto",
				fontFamily: MONO,
				fontSize: 13,
				lineHeight: 1.6,
				whiteSpace: "pre",
			},
			editor: {
				flex: 1,
				minHeight: 0,
				margin: 0,
				padding: 14,
				overflow: "auto",
				resize: "none",
				border: "none",
				outline: "none",
				background: "transparent",
				color: "inherit",
				fontFamily: MONO,
				fontSize: 13,
				lineHeight: 1.6,
			},
			/*
				CodeMirror 的宿主容器。CM 用 height:100% 撑满 + 内部滚动，
				所以这里得是「高度确定的 flex 列」，光有 flex:1 不够。
			*/
			editorHost: {
				flex: 1,
				minHeight: 0,
				display: "flex",
				flexDirection: "column",
				overflow: "hidden",
			},
			muted: {
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,.95))",
				padding: 14,
				lineHeight: 1.8,
			},
			/* 选行视图：文件按行渲染，行号 + 行文本，按住拖动选一个行区间。 */
			lines: {
				flex: 1,
				minHeight: 0,
				overflow: "auto",
				padding: "6px 0",
				fontFamily: MONO,
				fontSize: 13,
				lineHeight: 1.6,
				cursor: "text",
			},
			line: {
				display: "flex",
				alignItems: "flex-start",
				gap: 10,
				padding: "0 14px",
				whiteSpace: "pre",
			},
			lineOn: {
				display: "flex",
				alignItems: "flex-start",
				gap: 10,
				padding: "0 14px",
				whiteSpace: "pre",
				background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.16))",
				/* 左侧一条品牌色：和 CodeMirror 的当前行一样，一眼看出「现在是这行」。 */
				boxShadow: "inset 2px 0 0 0 var(--dsw-alias-brand-primary, #4d6bfe)",
			},
			gutter: {
				flex: "0 0 auto",
				width: 44,
				textAlign: "right",
				paddingRight: 6,
				/*
					用颜色而不是 opacity 压暗行号：opacity 会把行号连同它的底色一起变透明，
					选中行高亮透出来时看着发灰。这里让底色彻底透明、只把字色降一级。
				*/
				color: "var(--dsw-alias-label-tertiary, rgba(128,128,128,.62))",
				userSelect: "none",
			},
			/*
				选行视图的折叠列：行号左边那一窄条，有可折叠块的行才显示 `⌄` / `›`。

				这里不能沿用等宽字体 —— `⌄`（U+2304）在 ui-monospace / Consolas 里普遍
				没有字形，浏览器会画成豆腐块或者干脆留白，看起来就像没有折叠功能。
			*/
			foldGutter: {
				flex: "0 0 auto",
				width: 14,
				textAlign: "center",
				cursor: "pointer",
				userSelect: "none",
				fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
				fontSize: 12,
				lineHeight: 1.6,
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,.92))",
			},
			/* 折起来以后行尾那个「⋯ 12 行」，点一下展开。 */
			foldHint: {
				marginLeft: 8,
				padding: "0 5px",
				borderRadius: 3,
				cursor: "pointer",
				userSelect: "none",
				fontSize: 12,
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,.95))",
				background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.18))",
			},
			lineText: { flex: "1 1 auto", minWidth: 0 },
			/*
				推送状态徽章：✔ 已推送 / ● 待推送。
				用绿/橙两色区分，色值优先取主题变量，取不到再退回硬编码。
			*/
			badgeOk: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "var(--dsw-alias-label-success, #2e9e5b)",
				background: "rgba(46,158,91,.14)",
			},
			badgeDirty: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "var(--dsw-alias-label-warning, #c8811a)",
				background: "rgba(200,129,26,.16)",
			},
			/* 「待平台建页」：不是待推送（推了也大概率失败），用信息蓝和橙绿都拉开。 */
			badgePending: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "var(--dsw-alias-brand-primary, #4d6bfe)",
				background: "rgba(77,107,254,.14)",
			},
			/* 「平台已改」：本地是干净的，平台那边变了 —— 紫色，跟橙（本地脏）区分开。 */
			badgePlatform: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "#8a5cf6",
				background: "rgba(138,92,246,.16)",
			},
			/* 推送徽章 + 校验计数并排时不换行、彼此留一点缝。 */
			badgeGroup: {
				flex: "0 0 auto",
				display: "inline-flex",
				alignItems: "center",
				gap: 4,
			},
			/* 「待推送」旁边那个行内推送按钮：比徽章高一点，别让它看起来像又一个标签。 */
			pushInline: {
				flex: "0 0 auto",
				height: 18,
				padding: "0 6px",
				borderRadius: 4,
				border: "1px solid var(--dsw-alias-brand-primary, #4d6bfe)",
				background: "transparent",
				color: "var(--dsw-alias-brand-primary, #4d6bfe)",
				font: "inherit",
				fontSize: 11,
				lineHeight: "16px",
				cursor: "pointer",
			},
			/*
				气泡提示：跑完推 / 拉之后从底部浮一下就走。

				以前那些提示是页面上的一行文字，挤在页签上方，任务一跑完就往「脚本」页签
				跳，人的注意力已经被甩走了。浮层摆在视口里，不动地方也看得见。
			*/
			toast: {
				position: "fixed",
				/*
					顶部**居中**：右上角会被滚动条和顶部工具条挤，窄面板里尤其容易被挡。
					居中一条横贯视线，「推送完成」这种一句话提示扫一眼就能看见。
				*/
				top: 10,
				left: "50%",
				transform: "translateX(-50%)",
				maxWidth: "min(560px, 82vw)",
				padding: "9px 14px",
				borderRadius: 8,
				fontSize: 12.5,
				lineHeight: "19px",
				/*
					背景和字色必须成对取主题变量，不能一边用「浮层」一边用「反色」：
					浅色主题里 label-primary 本身是深色，再配 bg-inverse 的深底就是深底深字，
					整条提示全糊掉。背景跟 CSS.menu 一样分两层铺：bg-base 打实色底，
					bg-elevated 叠上去 —— 浮层色本身是半透明的，单用一层会透出下面的内容。
				*/
				color: "var(--dsw-alias-label-primary, #1f1f1f)",
				backgroundColor: "var(--dsw-alias-bg-base, #1f1f1f)",
				backgroundImage:
					"linear-gradient(var(--dsw-alias-bg-elevated, transparent), var(--dsw-alias-bg-elevated, transparent))",
				backdropFilter: "blur(16px) saturate(140%)",
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				boxShadow: "0 8px 28px rgba(0,0,0,.28)",
				zIndex: 60,
				pointerEvents: "none",
				whiteSpace: "pre-wrap",
				wordBreak: "break-word",
			},
			/*
				文件树里「最后一层」的文件夹按类型上色：接口橙、页面绿、库蓝。
				具体色值不写在这张表里 —— 深色主题和浅色主题不能用同一组（用户反馈
				「深色背景下不明显」），见模块级 TINTS + tintColor()。
			*/
			/* 校验有错：跟「推送状态」无关，是这个单元推上去会失败。 */
			badgeError: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "var(--dsw-alias-label-error, #c4342c)",
				background: "rgba(196,52,44,.14)",
			},
			/* 记不了账的单元（缺 uuid / id）：它不是「待推送」，是「推不了」。 */
			badgeBroken: {
				flex: "0 0 auto",
				padding: "0 4px",
				borderRadius: 3,
				fontSize: 11,
				lineHeight: "16px",
				color: "var(--dsw-alias-label-error, #c4342c)",
				background: "rgba(196,52,44,.18)",
			},
			/* ---- 「脚本」页签：跑工作区根下的 source-*.js ---- */
			/* 一张卡一个脚本，横向铺开。 */
			runGrid: {
				flex: "0 0 auto",
				display: "flex",
				flexWrap: "wrap",
				gap: 8,
				padding: "10px 14px",
				borderBottom: BORDER,
			},
			runCard: {
				display: "flex",
				flexDirection: "column",
				gap: 4,
				width: 208,
				padding: "8px 10px",
				borderRadius: 8,
				border: BORDER,
			},
			/* 卡里的脚本名 + 默认参数：等宽、压一行、太长省略。 */
			runName: {
				fontFamily: MONO,
				fontSize: 11,
				opacity: 0.65,
				overflow: "hidden",
				textOverflow: "ellipsis",
				whiteSpace: "nowrap",
			},
			/* 「确认运行」和外网地址下的运行按钮：颜色上先跟普通按钮区分开。 */
			dangerButton: {
				borderColor: "var(--dsw-alias-label-error, #c4342c)",
				color: "var(--dsw-alias-label-error, #c4342c)",
			},
			/* 项目下拉：占满卡片一行，字号跟脚本名一档。 */
			runSelect: {
				width: "100%",
				minWidth: 0,
				marginTop: 2,
				fontSize: 12,
			},
			/* 「脚本」页签顶部的连接配置区：档案 + 项目 + 写入 .env。 */
			configBox: {
				flex: "0 0 auto",
				display: "flex",
				flexDirection: "column",
				gap: 6,
				padding: "0 12px 10px",
				borderBottom: BORDER,
			},
			configRow: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				minWidth: 0,
			},
			/* 配置行左侧的字段名：定宽，右边控件才对得齐。 */
			field: {
				flex: "0 0 52px",
				opacity: 0.6,
				fontSize: 12,
				whiteSpace: "nowrap",
			},
			/*
				控制台上沿的拖拽区：一条透明的带子（14px 高，比看起来好按），中间一行小字当抓手。
				字里顺带写着当前高度 —— 它同时是三个问题的肉眼答案：新代码到没到、按下有没有
				反应、state 有没有真的变。更早的版本这里是一整条淡色长条，没有任何字。
			*/
			consoleGrip: {
				flex: "0 0 auto",
				height: 14,
				cursor: "ns-resize",
				userSelect: "none",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
			},
			consoleGripLabel: {
				fontSize: 11,
				lineHeight: "14px",
				color: "rgba(128,128,128,.7)",
			},
			runConsole: {
				/* 高度由 renderScripts 里的 consoleStyle 决定：没拖过 = 容器的 50%，拖过 = 具体的 px。 */
				flex: "0 0 auto",
				/* 面板很矮时 50% 连一行标题栏都放不下，兜一个下限。 */
				minHeight: CONSOLE_MIN,
				display: "flex",
				flexDirection: "column",
			},
			/* 脚本输出：等宽、可滚、贴底。行高必须写死，继承下来会糊成一片。 */
			runLog: {
				flex: "1 1 auto",
				minHeight: 0,
				margin: 0,
				padding: 12,
				overflow: "auto",
				fontFamily: MONO,
				fontSize: 12,
				lineHeight: "18px",
				whiteSpace: "pre-wrap",
				wordBreak: "break-all",
			},
			/* 树里每个文件行右侧的「引用」小按钮。 */
			refButton: {
				flex: "0 0 auto",
				height: 20,
				padding: "0 6px",
				borderRadius: 4,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				background: "transparent",
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,.95))",
				font: "inherit",
				fontSize: 11,
				lineHeight: "18px",
				cursor: "pointer",
				opacity: 0.7,
			},
			/* 文件树页签顶部的新建工具条。 */
			tools: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				flex: "0 0 auto",
				padding: "6px 10px",
				borderBottom: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22))",
			},
			/* 工具条和行内改名共用的小按钮。 */
			miniButton: {
				flex: "0 0 auto",
				height: 22,
				padding: "0 8px",
				borderRadius: 5,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				fontSize: 11,
				lineHeight: "20px",
				cursor: "pointer",
			},
			/* 渲染兜底（PanelErrorBoundary）的提示块。 */
			crashBox: {
				flex: "1 1 auto",
				display: "flex",
				flexDirection: "column",
				gap: 8,
				alignItems: "flex-start",
				padding: 14,
				margin: 8,
				borderRadius: 8,
				border: "1px solid rgba(220,80,80,.45)",
				background: "rgba(220,80,80,.08)",
			},
			crashTitle: {
				fontSize: 13,
				fontWeight: 600,
				color: "rgba(220,80,80,.95)",
			},
			crashText: {
				fontSize: 12,
				lineHeight: "18px",
				wordBreak: "break-all",
				opacity: 0.9,
			},
			crashHint: {
				fontSize: 11,
				lineHeight: "16px",
				opacity: 0.7,
			},
			/* 搜索框旁边那两个「文件名 / 内容」切换按钮的选中态。 */
			modeOn: {
				background: "var(--dsw-alias-bg-module-platform, rgba(128,128,128,.16))",
				borderColor: "var(--dsw-alias-brand-primary, #4d6bfe)",
				color: "var(--dsw-alias-brand-primary, #4d6bfe)",
			},
			toolInput: {
				flex: 1,
				minWidth: 0,
				height: 24,
				padding: "0 8px",
				borderRadius: 5,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				background: "var(--dsw-alias-bg-base, transparent)",
				color: "inherit",
				font: "inherit",
				fontSize: 12,
				outline: "none",
			},
			toolHint: {
				flex: "0 1 auto",
				marginLeft: "auto",
				minWidth: 0,
				opacity: 0.55,
				fontSize: 11,
				whiteSpace: "nowrap",
				overflow: "hidden",
				textOverflow: "ellipsis",
			},
			/*
				文件树顶上那条提示（比如「全局开发规范还没装」）。
				它是页签级的常驻条：**不能挂在树里面** —— 树一进搜索模式就整块换成
				结果列表，挂在树里的提示会跟着一起消失。
			*/
			hintBar: {
				flex: "0 0 auto",
				display: "flex",
				alignItems: "center",
				gap: 8,
				padding: "8px 10px",
				borderBottom: BORDER,
				background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.10))",
				fontSize: 12,
				color: "var(--dsw-alias-label-secondary, rgba(128,128,128,.95))",
			},
			/*
				右键菜单。absolute 定位，坐标相对 body（body 自己 position: relative）。

				背景**分两层写**：先铺一层 `bg-base` 实色，再把 `bg-elevated` 叠上去。
				原来只用 `bg-elevated` 一个值，可 DSH 的浮层色是半透明的（深色主题下
				尤其明显）—— 菜单盖在文件树上时，下面那些「已推送」的文字直接透过来，
				跟菜单字叠成一团（用户截图报的）。两层都来自主题变量，不写死颜色：
				浅色主题是白底 + 浅灰浮层，深色主题是深底 + 深灰浮层，都跟当前主题走。

				`backdrop-filter` 只在变量缺失、退回半透明时才起作用；有实色底时它没副作用。
			*/
			menu: {
				position: "absolute",
				zIndex: 40,
				minWidth: 128,
				padding: "4px 0",
				borderRadius: 6,
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.32))",
				backgroundColor: "var(--dsw-alias-bg-base, #1f1f1f)",
				backgroundImage:
					"linear-gradient(var(--dsw-alias-bg-elevated, transparent), var(--dsw-alias-bg-elevated, transparent))",
				color: "var(--dsw-alias-label-primary, #1f1f1f)",
				backdropFilter: "blur(16px) saturate(140%)",
				boxShadow: "0 8px 24px rgba(0,0,0,.28)",
			},
			menuItem: {
				display: "flex",
				alignItems: "center",
				height: 26,
				padding: "0 12px",
				fontSize: 12,
				lineHeight: "26px",
				whiteSpace: "nowrap",
				cursor: "pointer",
			},
			/* 点不动的菜单项（比如没选服务器档案时的「修改备注」）。 */
			menuItemDisabled: {
				opacity: 0.45,
				cursor: "not-allowed",
			},
			menuSep: {
				height: 1,
				margin: "4px 0",
				background: "var(--dsw-alias-border-l1, rgba(128,128,128,.22))",
			},
			/* 菜单里那句不能点的说明（确认推拉时写清楚要连到哪个地址）。 */
			menuNote: {
				padding: "6px 12px 4px",
				maxWidth: 260,
				fontSize: 11,
				lineHeight: "16px",
				opacity: 0.62,
				whiteSpace: "normal",
			},
			/* 行尾 ⋯ 展开的操作条，缩进跟着树的层级走。 */
			menuRow: {
				display: "flex",
				alignItems: "center",
				gap: 6,
				flex: "0 0 auto",
				padding: "4px 10px 4px 0",
				background: "var(--dsw-alias-bg-layer-2, rgba(127,127,127,.10))",
			},
			/* 选行视图工具条上的「带行内容」勾选框。 */
			check: {
				display: "flex",
				alignItems: "center",
				gap: 5,
				whiteSpace: "nowrap",
				fontSize: 11,
				opacity: 0.75,
				cursor: "pointer",
			},
			/* 侧栏底部的「工程」按钮（sidebar.footer.action 席位）。 */
			footerAction: {
				display: "flex",
				alignItems: "center",
				gap: 8,
				width: "100%",
				height: 30,
				padding: "0 8px",
				borderRadius: 6,
				border: "1px solid transparent",
				background: "transparent",
				color: "inherit",
				font: "inherit",
				cursor: "pointer",
				textAlign: "left",
			},
		};

		/* --------------------------------------------- 侧栏底部按钮 */

		/** apply 时抓到的 ctx：按钮回调在组件里跑，需要一个稳定入口来 openTab。 */
		let panelCtx;

		/**
		 * 侧栏底部的「工程」按钮：一键展开右侧栏并跳到工程 tab。
		 * `ctx.sidebarRight.openTab(kind)` 自己会展开面板（用户看不到的内容不算打开）。
		 *
		 * **刻意不注册 sidebar.panellist / main**：那一路会让
		 * ctx.layout.selectPanel(id) 把中栏（会话 + 底部输入框）整块换成插件面板，
		 * 用户就再也发不出消息 —— 这是上一版的教训。
		 */
		function ProjectToggleButton() {
			const open = useCallback(() => {
				const right = panelCtx === undefined ? undefined : panelCtx.get("sidebarRight");
				if (right === undefined || right === null || typeof right.openTab !== "function") return;
				try {
					right.openTab(TAB_KIND);
				} catch (error) {
					console.warn("[dsh-project-panel] openTab 失败：", error);
				}
			}, []);
			return h(
				"button",
				{ type: "button", title: "工程面板", style: CSS.footerAction, onClick: open },
				h(ProjectIcon, { size: 16 }),
				h("span", null, "工程"),
			);
		}

		/** 图标按钮（开合按钮与浮层标题都用它）。 */
		function ProjectIcon(props) {
			const size = props !== null && props !== undefined && typeof props.size === "number" ? props.size : 16;
			const active = props !== null && props !== undefined && props.active === true;
			return h(
				"svg",
				{
					width: size,
					height: size,
					viewBox: "0 0 16 16",
					fill: "none",
					stroke: "currentColor",
					strokeWidth: 1.3,
					strokeLinecap: "round",
					strokeLinejoin: "round",
					style: { display: "block", opacity: active === true ? 1 : 0.8 },
				},
				h("path", {
					d: "M1.9 4.3a1.4 1.4 0 0 1 1.4-1.4h2.9l1.4 1.7h5.1a1.4 1.4 0 0 1 1.4 1.4v5.7a1.4 1.4 0 0 1-1.4 1.4H3.3a1.4 1.4 0 0 1-1.4-1.4z",
				}),
			);
		}

		/* ------------------------------------------------- 工程面板正文 */

		/**
		 * 渲染兜底。
		 *
		 * 文件树里只要有一条数据形状不对（客户撞到过：点过「检查平台」之前，
		 * 徽章拿到的平台对象是 null），React 就会把整棵面板卸掉 —— 用户看到
		 * 一片空白，真实原因只留在控制台。这个边界把失败关在面板内部：
		 * 显示原因 + 重试，会话、输入框都不受影响。
		 */
		class PanelErrorBoundary extends React.Component {
			constructor(props) {
				super(props);
				this.state = { error: null };
			}
			static getDerivedStateFromError(error) {
				return { error: error };
			}
			componentDidCatch(error, info) {
				console.error("[dsh-project-panel] 面板渲染出错", error, info);
			}
			render() {
				const error = this.state.error;
				if (error === null || error === undefined) return this.props.children;
				const message = String(error !== null && error.message !== undefined ? error.message : error);
				return h(
					"div",
					{ style: CSS.crashBox },
					h("div", { style: CSS.crashTitle }, "⚠ 面板这一段渲染出错了"),
					h("div", { style: CSS.crashText }, message),
					h("div", { style: CSS.crashHint }, "文件和配置都没有被改动。点「重试」重新渲染；还不行就收起这一层再展开，或重启面板。"),
					h(
						"button",
						{ type: "button", style: CSS.miniButton, onClick: () => this.setState({ error: null }) },
						"重试",
					),
				);
			}
		}

		/**
		 * 右侧栏 tab 的正文。
		 *
		 * props 由 slot 运行时注入：`sessionId`（当前会话）、`useTabInfo`（拿 tab
		 * 自己的 actions）。点文件时优先把 `dsh-resource://file/…` 地址交给官方
		 * documentpreview；只有拿不到 actions 时才退回内置详情区。
		 */
		function ProjectBody(props) {
			const useTabInfo = typeof props.useTabInfo === "function" ? props.useTabInfo : EMPTY_TAB_INFO;
			const info = useTabInfo();
			const tab = info !== null && typeof info === "object" ? info.tab : undefined;
			const actions = tab !== null && typeof tab === "object" ? tab.actions : undefined;
			const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
			/*
				会话工作目录。这是官方 ui-sidebar-files 用的同一个基准 —— 预览地址里
				的相对路径必须以它为根，否则 dsh-resource://file/… 解析不到文件。
			*/
			const useSessions = typeof props.useSessions === "function" ? props.useSessions : EMPTY_SESSIONS;
			const cwd = useSessions((sessions) => {
				const byId = sessions !== null && sessions !== undefined ? sessions.byId : undefined;
				const entry = byId !== null && byId !== undefined ? byId[sessionId] : undefined;
				return entry !== null && entry !== undefined ? entry.cwd : undefined;
			});
			/*
				inputActions 是 ui-conversation 提供给**所有 session scope slot 组件**
				的公开输入面（契约原文："The public input action face provided to every
				session-scope slot component"）。右侧栏 tab 的 scope 正是 session，
				所以这里拿得到：captureInsertion() 取当前插入点，insertText(text, span)
				在一个撤销步里插入纯文本，且不会顶掉用户已经插好的引用芯片。
			*/
			const inputActions = props !== null && props !== undefined ? props.inputActions : undefined;
			return h(PanelErrorBoundary, null, h(ProjectPanel, { sessionId, actions, cwd, inputActions }));
		}

		function ProjectPanel(props) {
			const sessionId = typeof props.sessionId === "string" ? props.sessionId : "";
			const actions = props !== null && props !== undefined ? props.actions : undefined;
			const cwd = props !== null && props !== undefined && typeof props.cwd === "string" ? props.cwd : "";
			const inputActions = props !== null && props !== undefined ? props.inputActions : undefined;
			const [dir, setDir] = useState(initialDir);
			/*
				顶部只有一个模糊搜索框：树是逐层展开的，想找深层文件只能靠它。
				留空就是普通树视图，有内容就切成搜索结果列表。
			*/
			const [search, setSearch] = useState("");
			const [searchHits, setSearchHits] = useState(null);
			const [searchBusy, setSearchBusy] = useState(false);
			/*
				`name` 搜文件名（子序列模糊匹配），`content` 搜文件里的文字（按行列出）。
				两件事的受众完全一样，但代价差一个量级 —— 内容搜索要真读文件，所以
				不自动降级，让用户自己按那个 `文` 开关说话。
			*/
			const [searchMode, setSearchMode] = useState("name");
			/* 内容搜索结果：{ hits, files, matched, skipped, truncated }。 */
			const [grep, setGrep] = useState(null);
			const [nodes, setNodes] = useState(() => new Map());
			const [expanded, setExpanded] = useState(() => new Set());
			const [selected, setSelected] = useState(null);
			/*
				键盘光标落在哪一行。和 selected 分开：selected 是「当前打开的那个文件」
				（写回、标签都认它），cursor 只是键盘走到哪儿了 —— 合成一份的话，
				上下走一圈就会顺手把开着的标签全换掉。
			*/
			const [cursor, setCursor] = useState(null);
			/* 行内改名：正在改哪一条、草稿是什么。 */
			const [editPath, setEditPath] = useState(null);
			const [editName, setEditName] = useState("");
			/*
				行内编辑这一行改的是「名字」还是「项目备注」。
				两者共用同一个输入框（同一组 editPath / editName），只是提交的去处不同：
				改名打的是 `projectRenameEntry`（真去动磁盘上的文件名），改备注写的是项目清单
				（只动 `project-config.json` 里的 `name`，目录名一个字节都不碰）。
			*/
			const [editIsNote, setEditIsNote] = useState(false);
			/* 右键菜单：{ x, y, entry }。entry 为 null 表示右键落在空白处，落点算工程根。 */
			const [menu, setMenu] = useState(null);
			/*
				「移动到…」选中了源、正等用户点目标目录；null = 不在这个模式里。
				存的是**源路径**（原本是多选后的一整片，多选撤掉后就是一条）。
			*/
			const [moveList, setMoveList] = useState(null);
			/* 拖着东西悬停到哪个目录上（只用来画高亮，值和上次相同时不触发重渲染）。 */
			const [dragOver, setDragOver] = useState("");
			/*
				拖拽中的条目路径。不能指望在 dragover 里读 dataTransfer ——
				浏览器只在 drop 时才让读，所以另存一份。
			*/
			const dragPathRef = useRef(null);
			/* 正在新建：{ parent, kind } 配上草稿名，那一层的开头长出输入行。 */
			const [newAt, setNewAt] = useState(null);
			const [newName, setNewName] = useState("");
			/*
				打开的源码标签，每项是：
				{ mode: "code"|"edit", status, path, name, content, error, withBody, anchor, focus, dragging }
				"code" 是选行视图（拖选行区间、只引用那几行），"edit" 是可写回的文本编辑器。
			*/
			const [shots, setShots] = useState([]);
			/* 当前激活的标签下标；-1 表示一个都没开。 */
			const [shotAt, setShotAt] = useState(-1);
			/* 当前页签：文件树 / 源码。点「源码」或拖文件行时自动切过去。 */
			const [view, setView] = useState("tree");
			const [notice, setNotice] = useState("");
			/* 「一键整理」正在跑：按钮置灰，避免连点把同一批目录搬两遍。 */
			const [tidyBusy, setTidyBusy] = useState(false);
			/*
				正在推 / 拉的那个单元（键是节点自己的 key）。行内「推送」按钮点下去只是
				把脚本拉起来，几秒到几十秒里都没有任何界面变化 —— 用户会以为没点上，
				于是再点一次（这次被「已经有一个任务在跑」挡回来）。按钮就地变成「推送中…」
				是最直接的反馈。
			*/
			const [busyUnit, setBusyUnit] = useState("");

			/*
				气泡自己会走：4 秒后清掉。用户点别的操作时 setNotice 会换内容，
				定时器按内容重挂，所以不会被上一条的计时提前吞掉。
			*/
			useEffect(() => {
				if (notice === "") return undefined;
				/*
					「⏳ 正在推送…」是**进行态**：任务没结束之前不能让它自己消失，否则用户
					看到的只是「气泡飘走了，然后就没了」。正常提示 6 秒；进行态兜底 120 秒
					（真遇到卡死的脚本也不至于一直挂着）。
				*/
				const timer = setTimeout(() => setNotice(""), notice.startsWith("⏳") ? 120000 : 6000);
				return () => clearTimeout(timer);
			}, [notice]);

			/* 右键菜单的定位基准（body）和它自己的容器（判断点击在不在菜单里）。 */
			const bodyRef = useRef(null);
			const menuRef = useRef(null);
			/* 「最后一层 / 倒数第二层分别是哪些目录」按 pushMap 身份缓存，别让树每次渲染都全表扫一遍。 */
			const leafParentRef = useRef({ for: null, tint: { leaves: new Map(), parents: new Set() } });

			/*
				推送状态账本：绝对目录路径（小写归一）→ 扫描节点
				{ key, scope, target, name, relPath, dir, status, aggregate }。
				只有带 page.json / meta.json 的目录才有条目，普通工程的 Map 是空的，
				树里也就不显示徽章 —— 不打扰跟推送无关的项目。
			*/
			const [pushMap, setPushMap] = useState(new Map());
			/*
				「最近一次推送」：账本里 pushedAt 最大的一条。账本只有这一本 —— 脚本日志
				是给人排查用的，界面上的状态一律以它为准。
			*/
			const showRecentPush = () => {
				let best = null;
				for (const unit of pushMap.values()) {
					const at = Number(unit.pushedAt ?? 0);
					if (at > 0 && (best === null || at > best.at)) best = { at, unit };
				}
				if (best === null) {
					setNotice("推送账本里还没有推送记录");
					return;
				}
				const when = new Date(best.at).toLocaleString("zh-CN", { hour12: false });
				setNotice("最近一次推送：" + when + " · " + String(best.unit.relPath ?? ""));
			};
			/* 目录推送前算一下会带上几个单元（只数可推的）。pushMap 的 key 是绝对路径，用 dir 对齐。 */
			const countPushable = (node) => {
				const base = pathKey(String(node.dir ?? ""));
				if (base === "") return 0;
				let total = 0;
				for (const [key, unit] of pushMap) {
					if (unit.pushable === false) continue;
					if (key === base || key.startsWith(base + "/")) total += 1;
				}
				return total;
			};
			const [pushBusy, setPushBusy] = useState(false);
			/*
				扫描序号：一次扫描可能跑十几秒（大工程真的会），这期间很容易被别的动作
				再叫一次 —— 比如克隆还在跑时用户点开了某个目录，克隆结束又会自动重扫。
				两次结果谁先回来不确定，**只有最后一次的结果能落地**：否则先发起、后返回的
				那次旧扫描会把刚重记好的绿盖回橙（用户报过「克隆完还是待推送」）。
			*/
			const pushScanRef = useRef(0);
			/* 上一次扫描的**开始**时刻：用来判断外面的新戳有没有可能没被那次扫描读到。 */
			const pushScanAtRef = useRef(0);
			/*
				扫描的「附件」：{ remote, targetLabel, scripts }。
				树上的右键菜单要拿 scripts 判断「脚本真的在不在」（不在就别摆入口），
				拿 remote / targetLabel 决定要不要走二次确认、确认文案里写哪个地址。
			*/
			const [pushInfo, setPushInfo] = useState(null);
			/*
				「检查平台」结果：null = 还没查过（徽章只看本地层），否则是
				Map<relPath, { status: same|changed|missing|skipped|error, files, error }>。
				只由右键「检查平台」手动触发 —— 每一页都要登录 + 下载一次，不能跟着扫描跑。
			*/
			const [platformDiff, setPlatformDiff] = useState(null);
			const [checkBusy, setCheckBusy] = useState(false);

			/*
				推送前静态校验的结果：null = 这次会话还没校验过（页签不给切），
				否则是 { dir, kind, issues } 或 { dir, failed: "错误信息" }。
				跟 pushMap 一样按目录走，换工作区就作废。
			*/
			const [lint, setLint] = useState(null);
			const [lintBusy, setLintBusy] = useState(false);

			/*
				「脚本」页签：工作区根下那批 source-*.js（推送 / 拉取 / 克隆）。
				scripts 是 host 给的清单（null = 还没读过），runJob 是当前 / 最近一次运行，log 是拼起来的输出。
			*/
			const [scripts, setScripts] = useState(null);
			const [scriptsBusy, setScriptsBusy] = useState(false);
			const [runJob, setRunJob] = useState(null);
			/* 目标地址不是本机时点「推送」的二次确认：{ name, label }，null = 没在问。 */
			const [runAsk, setRunAsk] = useState(null);
			/* startRun 自己要在 needs-confirm 确认之后「再跑一次」，引用自己得走 ref。 */
			const startRunRef = useRef(null);
			/* 项目下拉选中的 uuid（"" = 不传，让脚本回落到 .env 的 PROJECT_UUID）。 */
			const [runProject, setRunProject] = useState("");

			/*
				面板自己维护的配置（服务器档案 + 本项目绑定）。workspace 是空目录也能拉项目的前提 ——
				那种目录里根本没有 .env，凭据只能从这儿来。
				null = 还没读过；edit 是正在编辑的档案（{ id, label, serverUrl, username,
				password, cleared }，id 为空就是新建，cleared 表示「要把密码清掉」）；
				password 只在用户刚敲进去时非空，读回来的档案永远是掩码。ENV 不在里面 ——
				它恒写 local，不给用户改。
			*/
			const [config, setConfig] = useState(null);
			const [configBusy, setConfigBusy] = useState(false);
			const [configEdit, setConfigEdit] = useState(null);
			const [configOpen, setConfigOpen] = useState(true);
			/*
				正在手动维护的项目：{ uuid, name }，null = 那张小表单没开着。
				新建时 uuid 为空；改名时 uuid 是原来那个（全量替换靠 uuid 认人）。
			*/
			const [projectEdit, setProjectEdit] = useState(null);

			/*
				全局工作区指令（DSH_HOME/AGENTS.md）的安装状态。
				它跟工作区**无关** —— 路径固定在 DSH_HOME 下，任何工作区看到的是同一份 ——
				所以单独一份状态、不跟着 `dir` 走：文件树页签也要拿它弹提示条，
				而 config 只在「脚本」页签里才读。
			*/
			const [globalRules, setGlobalRules] = useState(null);
			const [globalBusy, setGlobalBusy] = useState(false);

			/*
				编辑器分片（lib/client.editor.js —— esbuild 打出来的 CodeMirror 6）。
				状态机 idle → loading → ready / error；error 时「编辑」退回内置 textarea，
				只是没有高亮和多光标，别的照旧。
			*/
			const [editorMod, setEditorMod] = useState({ status: "idle", mod: null, error: "" });
			const editorViewRef = useRef(null);
			/* 文件树容器：键盘导航得按 DOM 顺序数可见行，从这里捞。 */
			const treeRef = useRef(null);
			/*
				可见行登记表：渲染时按 depth-first 顺序收集，键盘导航直接查内存。
				以前每次按键都 querySelectorAll + 逐行读 data-*，大树上连按方向键会明显掉帧。
			*/
			const treeRowsRef = useRef({ paths: [], index: new Map(), info: new Map() });
			/*
				脚本输出控制台的高度：null = 自适应（默认，跟以前一样）。
				拖过之后才固定成像素值并记进 localStorage；双击手柄可以退回自适应。
				记忆是全局一份 —— 这是看日志的习惯，不是某个工作区的属性。
			*/
			const [consoleHeight, setConsoleHeight] = useState(() => {
				const stored = Number(readStored(CONSOLE_KEY));
				return Number.isFinite(stored) && stored >= CONSOLE_MIN ? Math.round(stored) : null;
			});
			/* 控制台容器：拖着量高度、算上限都要问它。 */
			const consoleRef = useRef(null);
			/* 拖拽途中的当前高度：mouseup 时 state 还没落地，留一份同步值给记忆用。 */
			const consoleHeightRef = useRef(consoleHeight);
			consoleHeightRef.current = consoleHeight;
			/* 运行中的任务：轮询回调只能依赖稳定的身份，最新值从这里读。 */
			const runJobRef = useRef(null);
			runJobRef.current = runJob;
			/*
				当前这次运行的输出流。轮询写在父组件里（跟页签无关），
				每段输出 push 进来；「脚本」页签的 RunLogView 订阅它。
			*/
			const runStreamRef = useRef(null);
			/* 这一次运行的「推送完了顺手重扫徽章」已经做过没有，防止每轮轮询都重扫。 */
			const runPushDoneRef = useRef("");
			/*
				输出区拖拽期间 window 上挂着 mousemove/mouseup，body 上还改着光标与选区。
				若拖到一半组件被卸载（切页签、关掉详情），这些监听会留到下一次挂载之后
				才被误触发，光标还会一直卡成 ns-resize。用 ref 存一份清理函数，卸载时补一次。

				必须写在组件主体：`renderScripts` 是渲染函数（按页签条件调用），
				hook 放那儿会让切到「脚本」页签时 hook 数量变化 —— React #310，整页白。
			*/
			const gripCleanupRef = useRef(null);
			useEffect(
				() => () => {
					if (gripCleanupRef.current !== null) gripCleanupRef.current();
				},
				[],
			);

			/**
			 * 在鼠标位置弹出右键菜单。
			 *
			 * 坐标换算成相对 body 的偏移，这样 body 滚动、面板宽度变化都不会让菜单飘走
			 * （用 fixed + clientX 的话，外层一旦有 transform 就会偏）。
			 */
			const openMenu = useCallback((event, entry) => {
				const host = bodyRef.current;
				if (host === null) return;
				const rect = host.getBoundingClientRect();
				setMenu({
					x: Math.max(0, Math.min(event.clientX - rect.left, host.clientWidth - 168)),
					/*
						最长的菜单（页面单元：新建两项 + 引用 + 推送前校验 + 重命名 / 移动 / 删除
						+ 推 / 拉这个页面 + 标记已推送 + 刷新 / 重置）有 12 项加两条分隔线
						≈ 360px。贴底时往上顶，别被面板裁掉。
					*/
					y: Math.max(0, Math.min(event.clientY - rect.top, host.clientHeight - 372)),
					entry,
				});
			}, []);

			/* 点到别处就把菜单收掉。capture 阶段监听，免得被行自己的 onClick 先吃掉。 */
			useEffect(() => {
				if (menu === null) return undefined;
				const close = (event) => {
					const node = menuRef.current;
					if (node !== null && node.contains(event.target) === true) return;
					setMenu(null);
				};
				window.addEventListener("mousedown", close, true);
				window.addEventListener("resize", close, true);
				return () => {
					window.removeEventListener("mousedown", close, true);
					window.removeEventListener("resize", close, true);
				};
			}, [menu]);

			const snippet = shotAt >= 0 && shotAt < shots.length ? shots[shotAt] : null;

			/* setShots 的回调里读不到最新的 shotAt，用 ref 带一份（和 nodesRef 一个路数）。 */
			const shotAtRef = useRef(shotAt);
			shotAtRef.current = shotAt;

			/*
				脚本跑完的收尾在别处的 useEffect 轮询里，那个闭包看不见新的 shots —— 同样用
				ref 带一份，否则「重读已打开的标签页」永远只认得这一轮开始时开着的那几个。
			*/
			const shotsRef = useRef(shots);
			shotsRef.current = shots;

			/**
			 * 改当前标签；传 null 等于把它关掉。
			 *
			 * 包成和原来的 useState setter 一样的形状，拖选、勾选、编辑器输入这些调用点就不用挨个改。
			 */
			const setSnippet = useCallback((updater) => {
				setShots((prev) => {
					const at = shotAtRef.current;
					if (at < 0 || at >= prev.length) return prev;
					const next = typeof updater === "function" ? updater(prev[at]) : updater;
					const copy = prev.slice();
					if (next === null || next === undefined) {
						copy.splice(at, 1);
						return copy;
					}
					copy[at] = next;
					return copy;
				});
			}, []);

			/*
				拖选高亮：按住往下拉时每进入一行都会触发一次 setSnippet，一次就是整段
				代码（几千行）重渲染。按帧合并到最新那一行 —— 一帧最多渲染一次。
			*/
			const dragFrameRef = useRef(null);
			const dragFocusRef = useRef(0);
			const queueDragFocus = useCallback((line) => {
				dragFocusRef.current = line;
				if (dragFrameRef.current !== null) return;
				dragFrameRef.current = window.requestAnimationFrame(() => {
					dragFrameRef.current = null;
					const target = dragFocusRef.current;
					setSnippet((prev) =>
						prev === null || prev.dragging !== true || prev.focus === target
							? prev
							: Object.assign({}, prev, { focus: target }),
					);
				});
			}, [setSnippet]);
			useEffect(
				() => () => {
					if (dragFrameRef.current !== null) window.cancelAnimationFrame(dragFrameRef.current);
					dragFrameRef.current = null;
				},
				[],
			);

			/*
				回调 ref 里读的是最新的 snippet / editorMod，但它自己的身份必须稳定 ——
				身份一变 React 就会先 ref(null) 再 ref(节点)，等于每渲染一次就把编辑器
				销毁重建一遍（撤销栈、滚动位置全丢）。所以状态经 ref 转发，不写进依赖。
			*/
			const snippetRef = useRef(snippet);
			snippetRef.current = snippet;
			const editorModRef = useRef(editorMod);
			editorModRef.current = editorMod;

			/*
				挂 CodeMirror 的容器。**必须是回调 ref**，不能是 useRef + useEffect。

				切走页签（源码 → 校验 / 文件树）时 renderDetail() 整个被换掉，容器从 DOM
				上卸了，可实例还在 editorViewRef 里没销毁 —— 因为那个 effect 的依赖
				（snippet / editorMod）一个都没变，它根本不跑。切回来时新容器是空的，
			而 effect 就算跑了也会被 `editorViewRef.current !== null` 挡回去，
				于是源码页签只剩一片空白。回调 ref 跟着 DOM 的挂载/卸载走，没这个空档。
			*/
			const editorHostRef = useCallback((node) => {
				const previous = editorViewRef.current;
				if (previous !== null) {
					previous.handle.destroy();
					editorViewRef.current = null;
				}
				if (node === null) return;
				const target = snippetRef.current;
				const mod = editorModRef.current;
				/* 容器只在「编辑态 + 分片就绪」时才渲染，这两条是防手滑的兜底。 */
				if (target === null || target.mode !== "edit") return;
				if (mod.status !== "ready") return;
				const caret = caretOf(target);
				try {
					const handle = mod.mod.createEditor(node, {
						path: target.path,
						doc: target.content,
						line: caret,
						onChange: (text) => {
							setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { content: text })));
						},
					});
					editorViewRef.current = { path: target.path, caret, handle };
					handle.focus();
				} catch (error) {
					setEditorMod({
						status: "error",
						mod: null,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}, []);

			/*
				按需拉编辑器分片：require.async 走宿主的分片协议，第一次真要用编辑器才发请求。
				拉不到不算致命 —— 编辑态退回内置 textarea，只是没有高亮和多光标。
			*/
			useEffect(() => {
				let alive = true;
				setEditorMod((prev) => (prev.status === "idle" ? { status: "loading", mod: null, error: "" } : prev));
				require.async("./client.editor.js").then(
					(mod) => {
						if (alive) setEditorMod({ status: "ready", mod, error: "" });
					},
					(error) => {
						if (alive) {
							setEditorMod({
								status: "error",
								mod: null,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					},
				);
				return () => {
					alive = false;
				};
			}, []);

			/*
				同一个文件里又点了一条命中行：不重建编辑器（那会丢掉滚动位置和撤销栈），
				只把光标挪过去。`current.caret` 记着已经跳过的行，重复点同一行不折腾。

				换文件不用管：容器的 key 是路径，路径一变 React 就换节点，
				重建交给上面的回调 ref。
			*/
			useEffect(() => {
				const current = editorViewRef.current;
				if (current === null || snippet === null || snippet.mode !== "edit") return;
				if (current.path !== snippet.path) return;
				const caret = caretOf(snippet);
				if (caret === 0 || current.caret === caret) return;
				current.handle.revealLine(caret);
				current.caret = caret;
				current.handle.focus();
			}, [snippet]);

			/* 面板整个被卸载时（比如关掉工程 tab）别把编辑器实例和它的监听留在那儿。 */
			useEffect(
				() => () => {
					if (editorViewRef.current !== null) {
						editorViewRef.current.handle.destroy();
						editorViewRef.current = null;
					}
				},
				[],
			);

			/** 按路径改某个标签：读取是异步的，回来时下标可能已经被别的操作挪过了。 */
			const patchShot = useCallback((path, patch) => {
				setShots((prev) => {
					const at = prev.findIndex((shot) => shot.path === path);
					if (at < 0) return prev;
					const copy = prev.slice();
					copy[at] = Object.assign({}, copy[at], patch);
					return copy;
				});
			}, []);

			/* 标签被关掉后把下标夹回合法范围；一个都不剩就退回文件树。 */
			useEffect(() => {
				if (shots.length === 0) {
					if (shotAt !== -1) setShotAt(-1);
					if (view === "code") setView("tree");
					return;
				}
				if (shotAt < 0 || shotAt >= shots.length) setShotAt(shots.length - 1);
			}, [shots.length, shotAt, view]);

			/** 展开前查「这一层拉过没有」需要读到最新的 nodes，又不该进依赖数组。 */
			const nodesRef = useRef(nodes);
			nodesRef.current = nodes;

			const dirRef = useRef(dir);
			dirRef.current = dir;

			/* 读脚本清单 / 配置的请求序号：切工程后用来丢掉上一工程的迟到响应。 */
			const scriptsSeqRef = useRef(0);
			const configSeqRef = useRef(0);

			/* 拖选时松开鼠标就结束：mouseup 可能落在任何元素上，所以挂在 window 上。 */
			useEffect(() => {
				const stop = () =>
					setSnippet((prev) => (prev !== null && prev.dragging === true ? Object.assign({}, prev, { dragging: false }) : prev));
				window.addEventListener("mouseup", stop);
				return () => window.removeEventListener("mouseup", stop);
			}, []);

			/*
				Esc 退出「移动到…」模式：这个模式里点哪儿都是在指目标，得留个出口。
			*/
			useEffect(() => {
				if (moveList === null) return undefined;
				const onKey = (event) => {
					if (event.key !== "Escape") return;
					setMoveList(null);
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [moveList]);

			/*
				默认根：用户上次打开过的目录优先（initialDir 已从 localStorage 读过），
				但它必须落在**当前会话的 cwd** 之下 —— 必须与官方文件树同一个基准，
				预览地址里的相对路径才解析得到文件。
				cwd 是异步到位的，所以单独跟着它走；记忆已失效（比如记着别的工作区）
				时直接改落到 cwd。
			*/
			useEffect(() => {
				if (cwd === "") return;
				const remembered = dirRef.current.trim();
				if (remembered !== "" && isUnder(remembered, cwd)) return;
				if (remembered === cwd) return;
				writeStored(DIR_KEY, cwd);
				setDir(cwd);
			}, [cwd]);

			/** 拉某一层的目录清单。 */
			/*
				文件树的目录清单是交互请求，记下「有没有在飞 / 最后一次活动多久前」，
				推送状态扫描（loadPushStatus）据此让路，等树安静下来再开始扫。
			*/
			const treeActivityRef = useRef({ inFlight: 0, lastAt: 0 });
			/*
				同一个目录同一时间只有一条加载循环；目录换了、卸载了或者被 refresh 顶掉，
				旧循环凭 seq / 目录对不上自行退出，迟到的回包不会再写进树里。
			*/
			const levelSeqRef = useRef(new Map());
			const levelActiveRef = useRef(new Map());
			const levelAbortRef = useRef(new Map());
			const levelAliveRef = useRef(true);
			useEffect(() => {
				levelAliveRef.current = true;
				return () => {
					levelAliveRef.current = false;
					for (const controller of levelAbortRef.current.values()) controller.abort();
					levelAbortRef.current.clear();
				};
			}, []);
			const loadLevel = useCallback((path) => {
				/*
					已有循环在跑（同一层正在重试）就别再开一条：旧实现每次重发都会把前一次
					的回包作废，慢一点的服务器会陷入「刚回就被新请求顶掉」的循环。
				*/
				if (levelActiveRef.current.has(path) === true && levelAliveRef.current === true) {
					return Promise.resolve();
				}
				const seq = (levelSeqRef.current.get(path) ?? 0) + 1;
				levelSeqRef.current.set(path, seq);
				levelActiveRef.current.set(path, seq);
				const ownerDir = dirRef.current;
				const stale = () =>
					levelAliveRef.current !== true ||
					levelSeqRef.current.get(path) !== seq ||
					dirRef.current !== ownerDir;
				/*
					第一次加载才摆「读取中」占位；已经有条目时刷新只做静默重拉，旧条目
					一直留在树上可点可看，直到新清单回来替换。失败不清空、不落 error 行。
				*/
				setNodes((prev) => (prev.has(path) ? prev : new Map(prev).set(path, { status: "loading", entries: [] })));

				const requestOnce = async (ms) => {
					const controller = typeof AbortController === "function" ? new AbortController() : null;
					if (controller !== null) levelAbortRef.current.set(path, controller);
					const activity = treeActivityRef.current;
					activity.inFlight += 1;
					activity.lastAt = Date.now();
					let timer = null;
					try {
						return await Promise.race([
							callRpc("listProjectEntries", [path], controller === null ? undefined : controller.signal),
							new Promise((resolve) => {
								timer = setTimeout(() => {
									if (controller !== null) controller.abort();
									resolve(null);
								}, ms);
							}),
						]);
					} finally {
						/* 定时器必须清掉：不清的话每次加载都留一个过很久才醒的 timer。 */
						if (timer !== null) clearTimeout(timer);
						if (controller !== null && levelAbortRef.current.get(path) === controller) {
							levelAbortRef.current.delete(path);
						}
						activity.inFlight = Math.max(0, activity.inFlight - 1);
						activity.lastAt = Date.now();
					}
				};

				return new Promise((resolve) => {
					(async () => {
						let attempt = 0;
						try {
							for (;;) {
								if (stale()) return;
								/*
									主机慢、线程池被扫描占满时，第一次 8 秒、之后每次 15 秒就放弃
									这一趟并换一条新请求；但不把失败画到树上，隔一会儿自动再来。
									只要目录还开着、面板还在，就一直重试到读出来为止。
								*/
								const result = await requestOnce(attempt === 0 ? 8000 : 15000);
								if (stale()) return;
								if (result !== null && result.ok === true) {
									const value = result.value ?? {};
									/*
										以 `.` 开头的一律不摆上树：`.env`、`.cookies`、`.project-source.json`、
										`.dsh-project-names.json`、`.temp_*` 这些是脚本自己的账本和临时物，
										对「看代码」的人只是噪音（用户原话：「图2这种 . 开头的文件不要显示」）。

										过滤放在 loadLevel 这一层，展开、搜索、拖拽全都跟着干净；host 那边
										照旧把 hidden 标出来，想加「显示隐藏文件」的开关时不用再改协议。
									*/
									const visible = (Array.isArray(value.entries) ? value.entries : []).filter(
										(entry) => entry !== null && typeof entry === "object" && entry.hidden !== true
									);
									setNodes((prev) => {
										if (levelSeqRef.current.get(path) !== seq) return prev;
										return new Map(prev).set(path, {
											status: "ready",
											entries: visible,
											truncated: value.truncated === true,
											error: "",
										});
									});
									return;
								}
								/* 超时后的退避长一点，给主机缓一口气；其它失败（重启中、断线）短一点。 */
								const timedOut = result === null;
								const delay = Math.min(
									(timedOut ? 2000 : 800) * Math.pow(2, Math.min(attempt, 3)),
									timedOut ? 8000 : 5000
								);
								attempt += 1;
								await new Promise((done) => setTimeout(done, delay));
							}
						} finally {
							if (levelActiveRef.current.get(path) === seq) levelActiveRef.current.delete(path);
							resolve();
						}
					})();
				});
			}, []);

			/**
			 * 补校验数字：把 host 端跳过的那些单元单独算一遍，再并进节点表。
			 *
			 * 这一趟只影响徽章上的「校验 ✗N」，和「哪一行能不能推」无关，所以它晚到
			 * 就晚到 —— 期间用户已经能点、能展开、能推送了。它同时受扫描序号保护：
			 * 期间又发起过新扫描就丢掉这次结果，别把旧数字盖回去。
			 */
			const refinePushLint = useCallback(async (root, pending, scan) => {
				/*
					分批送：几千个单元一次算完要十几秒，等于把刚才省下来的时间又还回去。
					每批回来就合并一次，徽章一批批补齐；中途有新扫描（序号变了）就停手。

					但**不要每批都 setPushMap**：mergeLintInto 返回的是新 Map，一换引用，
					依赖 pushMap 的 memo（tints、聚合徽章、整棵展开树）全部失效重算；
					几十批下来就是几十次整树重渲染。先攒着，每 4 批（1200 个单元）刷一次。
				*/
				const BATCH = 300;
				const FLUSH_EVERY = 4;
				let staged = [];
				const flush = () => {
					if (staged.length === 0) return;
					const units = staged;
					staged = [];
					setPushMap((prev) => mergeLintInto(prev, units));
				};
				for (let index = 0; index < pending.length; index += BATCH) {
					if (pushScanRef.current !== scan) return;
					const chunk = pending.slice(index, index + BATCH);
					const result = await call("projectPushLint", root, chunk);
					if (pushScanRef.current !== scan) return;
					if (result.ok !== true) return;
					const units = (result.value ?? {}).units;
					if (Array.isArray(units) !== true || units.length === 0) continue;
					for (const unit of units) staged.push(unit);
					if (Math.floor(index / BATCH) % FLUSH_EVERY === FLUSH_EVERY - 1) flush();
				}
				flush();
			}, []);

			/**
			 * 拉一次推送状态账本。
			 *
			 * 分两段：先要状态（host 端跳过校验，快），徽章先出来；校验数字随后由
			 * refinePushLint 补，补到了再合并进同一张表。真项目上一次扫描要好几秒，
			 * 全压在一次请求里的话，树会一直空着等 —— 用户看到的就是「什么都点不动」。
			 *
			 * 换工作区、跑完脚本、右键「刷新推送状态」都会走这里。
			 */
			const loadPushStatus = useCallback(async (target) => {
				const root = String(target ?? "").trim();
				if (root === "") {
					/* 让在飞的扫描作废、把忙碌状态收掉：否则旧扫描回来时会把上一个目录的账本写进空状态。 */
					pushScanRef.current += 1;
					setPushBusy(false);
					pushScanAtRef.current = 0;
					setPushMap(new Map());
					setPushInfo(null);
					return;
				}
				pushScanRef.current += 1;
				const scan = pushScanRef.current;
				const scanStartedAt = Date.now();
				/*
					先让文件树：等正在进行的清单请求都结束、并且安静约半秒，再开始扫推送状态。
					否则用户刚切进工程 / 刚展开目录，扫描就挤进主机的 fs 线程池，第一下点目录
					就撞在扫描窗口里。等待期间被更新的扫描或换目录顶掉就直接退出。
				*/
				for (;;) {
					if (pushScanRef.current !== scan || String(dirRef.current ?? "").trim() !== root) return;
					const activity = treeActivityRef.current;
					if (activity.inFlight <= 0 && Date.now() - activity.lastAt >= 500) break;
					await new Promise((done) => setTimeout(done, 120));
				}
				/* 扫描开始时间先记下：等待期间不会再被同一份推送日志反复触发重扫。 */
				pushScanAtRef.current = scanStartedAt;
				setPushBusy(true);
				/*
					第三个实参是 lint:false —— 先不算校验，状态这一半回来得早得多。
					返回里带 pendingLints（被跳过的单元），紧接着补第二段。
				*/
				const result = await call("projectPushStatus", root, false);
				/* 期间又发起过更新的扫描：这次的结果已经过时，交给最新那次收尾。 */
				if (pushScanRef.current !== scan) return;
				setPushBusy(false);
				if (result.ok !== true) {
					/*
						扫不动（比如根本不是低代码工程）就当没有账本，树里不显示徽章。
						状态只是锦上添花，拿不到就静默降级 —— 不弹异常，更不影响展开目录。
					*/
					setPushMap(new Map());
					setPushInfo(null);
					return;
				}
				const value = result.value ?? {};
				const next = new Map();
				for (const item of Array.isArray(value.nodes) ? value.nodes : []) {
					if (item === null || typeof item !== "object" || typeof item.dir !== "string") continue;
					next.set(pathKey(item.dir), item);
				}
				setPushMap(next);
				pushScanAtRef.current = scanStartedAt;
				setPushInfo({
					path: root,
					remote: value.remote === true,
					targetLabel: String(value.targetLabel ?? ""),
					scripts: Array.isArray(value.scripts) ? value.scripts.map((name) => String(name)) : [],
				});
				/* 第二段：只补校验数字，不挡任何操作。 */
				const pending = Array.isArray(value.pendingLints) ? value.pendingLints : [];
				if (pending.length > 0) void refinePushLint(root, pending, scan);
			}, [refinePushLint]);


			/*
				外面有没有人刚克隆 / 拉过？面板不知道终端和 AI 会话里跑了什么，只能问
				`.push-log.jsonl` 的 mtime —— 脚本写戳时才会动它，平时一直安静，所以
				这个探针很便宜（一次 stat），而整份重扫要两三秒，绝不能拿来定时轮。
				只有「戳比上次扫描开始得还晚」才重扫：那种戳很可能没被上次扫描读到。
			*/
			useEffect(() => {
				const root = String(dir ?? "").trim();
				if (root === "") return undefined;
				let stopped = false;
				const tick = async () => {
					if (stopped === true) return;
					if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
					const result = await call("projectPushLogStamp", root);
					if (stopped === true || result.ok !== true) return;
					const mtimeMs = Number((result.value ?? {}).mtimeMs ?? 0);
					if (Number.isFinite(mtimeMs) !== true || mtimeMs <= 0) return;
					if (mtimeMs > pushScanAtRef.current) await loadPushStatus(root);
				};
				const timer = setInterval(() => { void tick(); }, 10000);
				const onVisible = () => {
					if (document.visibilityState === "visible") void tick();
				};
				document.addEventListener("visibilitychange", onVisible);
				return () => {
					stopped = true;
					clearInterval(timer);
					document.removeEventListener("visibilitychange", onVisible);
				};
			}, [dir, loadPushStatus]);

			/**
			 * 标记某个节点为已推送，然后重扫一遍刷新徽章。
			 *
			 * 右键「标记已推送」走默认那套（祖先、自己、子孙全刷）；跑完单个页面 / API 的
			 * 推拉之后自动记账传 `noAncestors: true` —— 推一个子页面并没有把父页面**自己的
			 * 内容**推上去，把父页面也点绿就是撒谎。子孙那一半照刷，因为推一个目录
			 * 确实会把里面所有页面一起推上去（`source-page-push.js` 就是这么干的）。
			 */
			const markPushed = useCallback(
				async (node, noAncestors) => {
					if (node === null || node === undefined) return;
					const relDir = relativeUnder(dir, node.dir);
					const result = await call("projectMarkPushed", dir, relDir, node.scope, node.target, noAncestors === true ? true : undefined);
					setNotice(
						result.ok === true
							? "已标记为已推送：" + String(node.name ?? node.relPath ?? "")
							: "标记失败：" + (result.error ?? ""),
					);
					await loadPushStatus(dir);
				},
				[dir, loadPushStatus],
			);

			/**
			 * 「检查平台」：手动问一遍平台，看哪些页面和本地不一致（P0-3 的平台层）。
			 *
			 * 只查「可推送的页面单元」，一页一次登录 + 一次下载，所以：
			 * - 一次最多让 host 查 40 个（`MAX_CHECK_UNITS`），剩下的下一次接着查；
			 * - 结果只影响徽章，不写账本、不动文件。
			 */
			/**
			 * 手动检查平台上的页面有没有被改过。
			 *
			 * 给了 `onlyRel`（右键点的那一行）就只查它和它下面那一片；不给才查全树。
			 * 之前一律查全树，客户点「检查平台」结果把 741 个页面全排上队、一次只查 40 个，
			 * 看起来像「检查的不是当前页面，而是全部了」。
			 */
			const checkPlatform = useCallback(async (onlyRel) => {
				if (checkBusy === true) return;
				const rels = [];
				let scopeLabel = "";
				if (typeof onlyRel === "string" && onlyRel.trim() !== "") {
					const rel = relativeUnder(dir, onlyRel).replace(/\\/g, "/");
					if (rel !== "") rels.push(rel);
					scopeLabel = rel === "" ? "" : "「" + rel + "」";
				} else {
					for (const node of pushMap.values()) {
						if (node.pushable !== true || String(node.scope ?? "") !== "page") continue;
						rels.push(String(node.relPath ?? ""));
					}
				}
				if (rels.length === 0) {
					setNotice("这个位置没有可检查的页面（要有 page.json 的单元）。");
					return;
				}
				setCheckBusy(true);
				setNotice(
					scopeLabel === ""
						? "🌐 正在检查 " + rels.length + " 个页面在平台上的状态…（每页要登录 + 下载一次，稍等）"
						: "🌐 正在检查" + scopeLabel + "在平台上的状态…（要登录 + 下载一次，稍等）",
				);
				const result = await call("projectCheckPlatform", dir, rels);
				setCheckBusy(false);
				if (result.ok !== true) {
					setNotice("检查平台失败：" + (result.error ?? ""));
					return;
				}
				const value = result.value ?? {};
				const map = new Map();
				for (const one of Array.isArray(value.results) ? value.results : []) map.set(String(one.relPath ?? ""), one);
				if (map.size === 0) {
					setNotice("这个位置没有可检查的页面（要有 page.json 的单元）。");
					return;
				}
				setPlatformDiff(map);
				let same = 0;
				let changed = 0;
				let failed = 0;
				let skipped = 0;
				for (const one of map.values()) {
					if (one.status === "same") same += 1;
					else if (one.status === "changed") changed += 1;
					else if (one.status === "skipped") skipped += 1;
					else failed += 1;
				}
				setNotice(
					"🌐 检查完：" +
						same +
						" 个一致，" +
						changed +
						" 个和平台不一致" +
						(failed > 0 ? "，" + failed + " 个查不了（悬停徽章看原因）" : "") +
						(skipped > 0 ? "，" + skipped + " 个留到下一批（一次最多查 40 个）" : ""),
				);
			}, [checkBusy, dir, pushMap]);

			/**
			 * 先把界面上的徽章改过来，再让后台重扫校准。
			 *
			 * `projectMarkPushed` 只写账本；界面要等 `loadPushStatus` 把几百上千个
			 * 单元重新扫完才变 —— 客户实测反馈「推送完成后得等一段，状态才会变成
			 * 已推送」。这里在 RPC 成功后立刻把该单元（连同子孙）在内存里标成已推送，
			 * 重扫结果回来再覆盖一次；真失败了会回弹成「待推送」。
			 */
			const applyPushedNow = useCallback((node) => {
				/*
					pushMap 的 key 是 pathKey(item.dir)（绝对路径、小写、正斜杠）——
					之前这里拿 relPath 去比，口径对不上，整段永远扫不到任何一条，
					所以「推送完立刻变绿」实际没生效（客户报的「要等一段」就是它）。
				*/
				const absKey = pathKey(String(node.dir ?? ""));
				if (absKey === "") return;
				setPushMap((prev) => {
					if (prev === undefined) return prev;
					let touched = false;
					const next = new Map(prev);
					for (const [key, one] of prev) {
						if (key !== absKey && key.startsWith(absKey + "/") !== true) continue;
						if (one.status === "pushed" && one.platformPending !== true) continue;
						touched = true;
						next.set(key, Object.assign({}, one, { status: "pushed", platformPending: false }));
					}
					return touched === true ? next : prev;
				});
			}, []);

			/**
			 * 单个页面 / API 跑完（退出码 0）之后，把它记成已推送。
			 *
			 * 不这么做的话徽章永远停在跑之前那个样子，两个方向都解释得通、都错：
			 * 推送**不改本地文件**，所以重扫一遍快照还是旧的、照样是「待推送」；
			 * 拉取改了本地文件，但通用重扫只在推送类脚本跑完才触发——连扫都不扫。
			 *
			 * `noAncestors: true`：不连带祖先。子孙照记 —— 推 / 拉一个目录会把里面所有
			 * 页面一起带上去，只记目录自己会让子页面挂着「待推送」（用户实测报过）。
			 */
			const markUnitPushed = useCallback(
				async (node, wasPush) => {
					if (node === null || node === undefined) return;
					const relDir = relativeUnder(dir, node.dir);
					const result = await call("projectMarkPushed", dir, relDir, node.scope, node.target, true);
					if (result.ok !== true) {
						setNotice("这一步跑完了，但状态没记上：" + (result.error ?? ""));
						return;
					}
					applyPushedNow(node);
					setNotice(
						(wasPush === true ? "✅ 推送完成：" : "✅ 拉取完成：") +
							String(node.name ?? node.relPath ?? "") +
							"（状态已更新）",
					);
					/* 校准而已，别把收尾的其他重扫堵在后面。 */
					void loadPushStatus(dir);
				},
				[applyPushedNow, dir, loadPushStatus],
			);

			/**
			 * 拉取类脚本跑完（退出码 0）之后，把刚被服务器盖过的那一片重记成「已推送」。
			 *
			 * 为什么不能只重扫：账本记的是**本地文件的 mtime**，而徽章回答的是「本地有没有
			 * 服务器上还没有的改动」。刚拉下来时本地 == 服务器 —— 答案是「没有」，可文件
			 * 是重写的、mtime 全变了。不重记的话，删掉本地重新拉一次，一进去就是整片橙。
			 *
			 * `zone` 由 host 在脚本清单里给（`syncZone`）：`pages` / `apis` / `databases`，
			 * 或 `*` 表示整个项目目录（clone 用）。`project` 是项目下拉选中的 uuid，
			 * 空串就让 host 回落到 `.env` 里生效的那条。
			 */
			const resyncPush = useCallback(
				async (zone, project) => {
					const result = await call("projectResyncPush", dir, zone, project);
					if (result.ok !== true) {
						setNotice("拉取完成，但推送状态没跟着重记：" + (result.error ?? ""));
						return;
					}
					const dropped = Number((result.value ?? {}).dropped);
					setNotice(
						"拉取完成，本地内容已与服务器一致" +
							(Number.isFinite(dropped) && dropped > 0 ? "（同步了 " + dropped + " 个单元的推送状态）" : "") +
							"。",
					);
					await loadPushStatus(dir);
				},
				[dir, loadPushStatus],
			);

			/**
			 * 清空**这个工作区**的推送账（账本按工作区隔离，别的工作区那几份不动）。
			 * 下次扫描会把现存单元重新登记成「已推送」。
			 */
			const resetPushState = useCallback(
				async () => {
					const result = await call("projectResetPushState", dir);
					if (result.ok !== true) {
						setNotice("重置失败：" + (result.error ?? ""));
					} else {
						const dropped = Number((result.value ?? {}).dropped);
						setNotice(Number.isFinite(dropped) ? "已清掉这个工作区的 " + dropped + " 条推送记录。" : "这个工作区的推送记录已清空。");
					}
					await loadPushStatus(dir);
				},
				[dir, loadPushStatus],
			);

			/**
			 * 对一个目录（页面目录 / API 目录）跑推送前静态校验，结果送去「校验」页签。
			 *
			 * 不在这里拦「这目录有没有 page.json」：host 会把 not-a-page-or-api 当
			 * 正常失败报回来，那本身就是要给用户看的一句话，界面上说清楚比在这里沉默好。
			 */
			const runLint = useCallback(async (target) => {
				const root = String(target ?? "").trim();
				if (root === "") return;
				setLintBusy(true);
				const result = await call("projectLint", root);
				setLintBusy(false);
				if (result.ok === true) {
					setLint(Object.assign({ issues: [] }, result.value ?? {}));
				} else {
					/* 校验本身没跑起来（不是「发现了问题」），页签里如实报这一条。 */
					setLint({ dir: root, kind: "", issues: [], failed: String(result.error ?? "校验失败") });
				}
				setView("lint");
			}, []);

			/**
			 * 拉工作区根下那批脚本（推送 / 拉取 / 克隆的 source-*.js）。
			 *
			 * 清单里带 .env 的 SERVER_URL 与「是不是外网」：地址在外网时跑推送类脚本，
			 * host 会用 needs-confirm 拒回来，得用户在界面上再点一次才带 confirm 重来 ——
			 * 「发到外面」不该是一次点击的事。另外顺带把 .env 注释里那批项目 uuid 收成
			 * 候选清单，界面上给带 project 标记的脚本渲染项目下拉。
			 */
			const loadScripts = useCallback(async (target) => {
				const root = String(target ?? "").trim();
				if (root === "") return;
				/*
					切工程之后上一次的响应可能才回来：不认序号就会把上一个工程的脚本清单
					盖到当前工程上（页签显示别人的档案，跑起来连错服务器）。
					只认最后一次请求，且必须仍是当前目录。
				*/
				const seq = scriptsSeqRef.current + 1;
				scriptsSeqRef.current = seq;
				setScriptsBusy(true);
				const result = await call("projectListScripts", root);
				if (seq !== scriptsSeqRef.current || dirRef.current.trim() !== root) return;
				setScriptsBusy(false);
				if (result.ok === true) {
					setScripts(
						Object.assign(
							{ path: root, env: "", remote: false, targetLabel: "", projectUuid: "", projects: [], scripts: [] },
							result.value ?? {},
						),
					);
				} else {
					setScripts({
						path: root,
						env: "",
						remote: false,
						targetLabel: "",
						projectUuid: "",
						projects: [],
						scripts: [],
						failed: String(result.error ?? "读取脚本清单失败"),
					});
				}
			}, []);

			/**
			 * 跑一个脚本。host 不等它跑完（推送要好几分钟），只回一个 runId，
			 * 之后靠 projectRunScriptPoll 一段段把输出取回来。
			 *
			 * confirmed === true 才把 confirm 传上去；目标是外网时的推送类脚本不传会被 host 拒。
			 */
			const startRun = useCallback(
				async (item, confirmed) => {
					const root = String(dir ?? "").trim();
					if (root === "" || item === null || item === undefined || typeof item.name !== "string") return;
					setRunAsk(null);
					/*
						卡片上的项目下拉：**所有** project: true 的卡片都认它，选中的 uuid
						一律作为 `projectUuid` 传给 host，由 host 写进 `.env` 的 PROJECT_UUID。

						为什么不统一塞 argv：`source-api-pull.js` / `source-page-pull.js` 的
						argv[2] 是「`-a` 或单个 id」，塞 uuid 会被当成 id 用坏；而
						`source-db-pull.js` / `source-clone.js` 读的是
						`process.argv[2] || process.env.PROJECT_UUID` —— 两条路都能落进
						PROJECT_UUID，写 `.env` 是唯一对四个脚本都成立的做法。
						所以带 `-a` 的卡片 extra 原样不动，只有不带 `-a` 的老式卡片仍把
						uuid 放在 argv[2]（保持外面手敲 `node source-clone.js <uuid>` 的等价行为）。
					*/
					const picked = item.project === true ? String(runProject ?? "").trim() : "";
					const baseArgs = Array.isArray(item.args) ? item.args : [];
					const keepArgs = baseArgs.indexOf("-a") >= 0;
					const extra = picked === "" || keepArgs === true ? baseArgs : [picked];
					/* 从树上的单元发起时带上它的目录，host 据此按工程自己的服务器跑。 */
					const projectPath = typeof item.projectPath === "string" ? item.projectPath : "";
					const result = await call("projectRunScript", root, item.name, extra, confirmed === true, projectPath, picked, item.keepEnv === true, item.envAcknowledged === true);
					const label = String(item.label ?? item.name);
					if (result.ok === true) {
						const value = result.value ?? {};
						/* 新任务 = 新输出流；父组件的轮询会往它里面 push。 */
						runStreamRef.current = createRunStream(String(value.runId ?? ""));
						setRunJob({
							runId: String(value.runId ?? ""),
							script: String(value.script ?? item.name),
							label,
							cmd: String(value.cmd ?? ""),
							push: item.mode === "push",
							/* 从树右键发起的单单元运行会带上节点；跑完要凭它记账（见 finishRun）。 */
							unit: item.unit === undefined ? null : item.unit,
							/* 拉取类才有：跑完要把这一片重记一遍（`""` = 不用重记）。 */
							syncZone: item.syncZone === undefined ? "" : String(item.syncZone),
							project: item.project === true ? picked : "",
							/* 输出和游标不在这儿：`RunLogView` 自己拿 runId 从头取。 */
							running: true,
							code: null,
							killed: false,
							truncated: false,
							error: "",
						});
						return;
					}
					/*
						needs-confirm = 手里这份清单过期了，或者这次要连的不是本机。
						「脚本」页签的卡片上有 `runAsk` 那一屏二次确认，但**从树上发起时
						那张卡根本没渲染** —— 以前这里只 setRunAsk，用户看到的就是「点了
						推送、气泡飘走、什么都没发生、状态还是待推送」。
						所以：树发起的（`item.unit` 非空）就地用原生确认框问一次；脚本页签
						发起的仍然走卡片上那一屏（那是它原本的交互）。
					*/
					if (result.code === "needs-confirm") {
						setBusyUnit("");
						const detail = result.detail ?? {};
						const unit = item.unit === undefined ? null : item.unit;
						const verbWord = item.mode === "push" ? "推送" : "拉取";
						if (unit !== null && typeof window.confirm === "function") {
							const where = String(detail.serverUrl ?? "");
							/*
								.env 被手改过：先问「覆盖还是保留」。点「取消」不是不跑 ——
								而是保留 .env 里那份值继续跑（客户要的就是这个语义），
								所以文案必须把两条路写清楚。
							*/
							let nextItem = item;
							if (detail.envHandEdited === true) {
								const envUrl = String(detail.envServerUrl ?? "");
								const panelUrl = String(detail.panelServerUrl ?? "");
								const askEnv =
									"检测到 .env 里的 SERVER_URL 和面板配置不一样（可能被手改过）：\n\n" +
									"  .env：  " + (envUrl === "" ? "（空）" : envUrl) + "\n" +
									"  面板： " + (panelUrl === "" ? "（空）" : panelUrl) + "\n\n" +
									"点「确定」＝ 用面板配置覆盖 .env 后运行；点「取消」＝ 保留手改值继续运行。";
								nextItem = window.confirm(askEnv) !== true
									? Object.assign({}, item, { keepEnv: true, envAcknowledged: true })
									: Object.assign({}, item, { envAcknowledged: true });
							}
							const ask =
								"这次运行会连到 " + (where === "" ? "外部服务器" : where) + "（不是本机）。\n\n" +
								label + "：确认" + verbWord + "吗？";
							if (window.confirm(ask) === true) {
								/* 确认之后任务才算真的起来：按钮重新进「推送中…」，别让它看起来像没点上。 */
								/*
									节点不再带账本 key 了（响应体省一份重复的工作区绝对路径），
									忙不忙按目录绝对路径比就够 —— 一个目录只会有一个推送单元。
								*/
								setBusyUnit(String(unit.dir ?? ""));
								setNotice("⏳ 正在" + verbWord + "「" + label + "」…");
								void startRunRef.current?.(nextItem, true);
								return;
							}
							setNotice("⏹ 已取消：" + label);
							return;
						}
						setRunAsk({
							name: item.name,
							label,
							/* 脚本页签那屏也要知道「.env 被手改过」，好把两条路都给出来。 */
							envHandEdited: detail.envHandEdited === true,
							envServerUrl: String(detail.envServerUrl ?? ""),
							panelServerUrl: String(detail.panelServerUrl ?? ""),
						});
						void loadScripts(root);
						setView("run");
						return;
					}
					setBusyUnit("");
					setNotice("❌ 启动失败：" + String(result.error ?? "未知原因") + "（详情见「脚本」页签）");
					setView("run");
					runStreamRef.current = null;
					setRunJob({
						runId: "",
						script: item.name,
						label,
						cmd: "",
						push: item.mode === "push",
						unit: item.unit === undefined ? null : item.unit,
						syncZone: item.syncZone === undefined ? "" : String(item.syncZone),
						project: item.project === true ? picked : "",
						/* 启动失败没有输出可看，status() 会把 error 摊在标题上。 */
						running: false,
						code: null,
						killed: false,
						truncated: false,
						error: String(result.error ?? "启动失败"),
					});
				},
				[dir, loadScripts, runProject],
			);
			/* needs-confirm 确认后要「再跑一次」，useCallback 里引用不到自己，走 ref。 */
			startRunRef.current = startRun;

			/**
			 * 一次运行的收尾：`RunLogView` 轮询到「不再运行」时把结果交回来。
			 *
			 * 输出本身归 `RunLogView` 管，这里只更新状态徽章、记账、刷树 ——
			 * 这些事都要改父组件的 state，留在子组件里会再把父组件的重渲染
			 * 拉回每个 500ms。
			 */
			const finishRun = useCallback(
				async (outcome) => {
					const job = runJobRef.current;
					if (job === null || job.runId === "") return;
					/* 迟到的结果：人已经清空、或者换了另一条任务。 */
					if (outcome === null || outcome.runId !== job.runId) return;
					if (outcome.ok !== true) {
						/*
							取输出失败（host 重启过、runId 过期、工作区被换掉…）：以前只把
							error 塞进 runJob，界面上一声不吭 —— 用户看到的是「点了推送、
							气泡飘走、状态还是待推送」，完全不知道发生了什么。
						*/
						setNotice("❌ 取输出失败：" + String(outcome.error ?? "未知原因") + "（详情见「脚本」页签）");
						setView("run");
						setBusyUnit("");
						setRunJob((prev) =>
							prev === null || prev.runId !== job.runId
								? prev
								: Object.assign({}, prev, { running: false, error: String(outcome.error ?? "取输出失败") }),
						);
						return;
					}
					const value = outcome.value === undefined || outcome.value === null ? {} : outcome.value;
					setRunJob((prev) => {
						if (prev === null || prev.runId !== job.runId) return prev;
						return Object.assign({}, prev, {
							running: value.running === true,
							code: typeof value.code === "number" ? value.code : prev.code,
							killed: value.killed === true,
							truncated: value.truncated === true,
						});
					});
					/*
						跑完一波，只对这一次 runId 做一遍收尾。

						- 单个页面 / API 的推或拉：退出码 0 就把它（连同子孙）记成已推送
						  （`markUnitPushed` 自己会重扫）。不记的话徽章永远停在跑之前那样 ——
						  推送不改本地文件，重扫也看不出差异。
						- 拉取类脚本（脚本页签发的整片拉取）：退出码 0 就把这一片重记一遍
						  （`resyncPush`）。拉下来的内容跟服务器一致，本地没有「服务器上还没有
						  的改动」，可 mtime 全变了 —— 不重记就会整片显示「待推送」。
						- 其余情况（推送类脚本）：重扫一遍就够了。
						  被停掉（killed）和输出超限（truncated）都不算成功，不记账。
					*/
					if (value.running !== true && value.killed !== true && runPushDoneRef.current !== job.runId) {
						runPushDoneRef.current = job.runId;
						const unit = job.unit === undefined ? null : job.unit;
						const zone = typeof job.syncZone === "string" ? job.syncZone : "";
						const verb = job.push === true ? "推送" : "拉取";
						const what =
							unit !== null
								? "「" + String(unit.name ?? unit.target ?? "") + "」"
								: "「" + String(job.label ?? job.script ?? "脚本") + "」";
						if (value.code === 0) {
							/* 成功只用气泡说一声 —— 别把人从文件树上拽走。 */
							setNotice("✅ " + verb + "完成：" + what);
							/*
								拉取之后本地就是平台上那一版了：之前「平台已改」的判断作废，
								不清掉的话刷新多少次徽章都还挂在那个紫色角标上。
							*/
							if (job.push !== true && unit !== null) {
								const relKey = pathKey(String(unit.relPath ?? ""));
								setPlatformDiff((prev) => {
									if (prev === null || prev.size === 0) return prev;
									const next = new Map(prev);
									let dropped = false;
									for (const one of Array.from(next.keys())) {
										if (one === relKey || one.startsWith(relKey + "/")) {
											next.delete(one);
											dropped = true;
										}
									}
									return dropped === true ? next : prev;
								});
							}
							if (unit !== null) {
								await markUnitPushed(unit, job.push === true);
							} else if (zone !== "") {
								await resyncPush(zone, typeof job.project === "string" ? job.project : "");
							} else if (job.push === true) {
								void loadPushStatus(String(dir ?? ""));
							}
						} else {
							/* 失败才切「脚本」页签：退出码和最后几行输出就在那儿，人正要这个。 */
							setNotice("❌ " + verb + "失败（退出码 " + String(value.code) + "）：" + what + "，输出见「脚本」页签");
							setView("run");
							void loadPushStatus(String(dir ?? ""));
						}
						/*
							脚本会往工作区里写文件（拉取、克隆都会，推送也会碰工程目录），
							跑完把**已经展开过的**每一层重扫一遍 —— 不然新拉下来的目录得手动点
							「刷新」才看得见。没展开过的层不用管，等用户点开时自然是最新的。
						*/
						if (value.code === 0) {
							for (const path of Array.from(nodesRef.current.keys())) void loadLevel(path);
							/*
								脚本是直接改磁盘的：拉取会把线上版本覆盖下来，克隆、推送也会碰工程
								目录。已经打开的源码标签页里还是跑之前那一份（`openLocal` 有意不重读，
								怕冲掉用户的编辑），不重读的话面板上显示的是旧内容 —— 照着它按「保存」，
								就把刚拉下来的版本又写回去了。
								这里一律重读，用户改过但没写回的内容会丢：这是当初定的口径（宁可丢一次
								未写回的编辑，也不能让「旧内容」冒充最新版本）。
							*/
							const opened = Array.from(shotsRef.current).filter((shot) => shot.status !== "loading");
							/* 串行 await 会让标签多的用户跑完脚本后干等好几秒，直接并行读。 */
							await Promise.all(
								opened.map(async (shot) => {
									const loaded = await call("projectReadFile", shot.path);
									if (loaded.ok !== true) return;
									const loadedValue = loaded.value === undefined || loaded.value === null ? {} : loaded.value;
									const text = typeof loadedValue.content === "string" ? loadedValue.content : "";
									patchShot(shot.path, { status: "ready", content: text, saved: text, error: "" });
								}),
							);
						}
					}
				},
				[dir, loadLevel, loadPushStatus, markUnitPushed, patchShot, resyncPush, setView],
			);

			/*
				finishRun 的依赖会随目录 / 状态变；把它塞进轮询 effect 的依赖数组会让
				定时器重建、`next` 游标归零（同一段输出会被再取一遍）。用 ref 取最新。
			*/
			const finishRunRef = useRef(null);
			finishRunRef.current = finishRun;

			/**
			 * 运行中的输出轮询。
			 *
			 * 必须放在父组件、不能放进「脚本」页签的子组件：那个页签不打开时就没人
			 * 取输出，任务会一直显示「运行中」—— 左上角的气泡永远「正在推送页面…」，
			 * 只有切到脚本页签才收尾（客户实测踩到）。
			 *
			 * 每段输出 push 进 `runStreamRef`，不碰 runJob 的 state：日志再长，
			 * 每个 500ms 也只重渲染脚本页签那一个 `<pre>`。
			 */
			const pollRunId = runJob !== null && runJob.running === true ? String(runJob.runId ?? "") : "";
			useEffect(() => {
				if (pollRunId === "") return undefined;
				const stream = runStreamRef.current;
				let next = 0;
				let stopped = false;
				const timer = setInterval(() => {
					if (stopped === true) return;
					void (async () => {
						const result = await call("projectRunScriptPoll", pollRunId, next);
						if (stopped === true) return;
						if (result.ok !== true) {
							stopped = true;
							clearInterval(timer);
							if (stream !== null) stream.finish();
							finishRunRef.current({ ok: false, runId: pollRunId, error: String(result.error ?? "取输出失败") });
							return;
						}
						const value = result.value === undefined || result.value === null ? {} : result.value;
						if (stream !== null) stream.push(String(value.chunk ?? ""));
						const got = Number(value.next);
						if (Number.isFinite(got) === true && got >= 0) next = got;
						if (value.running !== true) {
							stopped = true;
							clearInterval(timer);
							if (stream !== null) stream.finish();
							finishRunRef.current({ ok: true, runId: pollRunId, value: value });
						}
					})();
				}, 500);
				return () => {
					stopped = true;
					clearInterval(timer);
				};
			}, [pollRunId]);

			const stopRun = useCallback(async () => {
				const job = runJobRef.current;
				if (job === null || job.runId === "") return;
				const result = await call("projectRunScriptStop", job.runId);
				if (result.ok !== true) setNotice("停止失败：" + (result.error ?? ""));
				/*
					不在这里把 running 改掉，也不自己去取一次输出：host 报
					running:false 才算真结束，`RunLogView` 的定时器下一拍就会看到，
					再由 `finishRun` 收尾。
				*/
			}, []);

			/* ------------------------------------------------- 面板自己维护的配置 */

			/**
			 * 读面板自己维护的配置（服务器档案 + 本工作区的绑定）。
			 *
			 * 为什么要有这个东西：凭据原本只从工作区的 .env 来，可是**空目录里根本没有 .env** ——
			 * 想在一个空白文件夹里拉服务器上的项目，地址 / 账号 / 项目 id 就没处填。
			 * 现在存在 DSH_HOME 下的 project-config.json 里，由面板维护；跑脚本前 host 再
			 * 合并写进工作区的 .env（脚本只认 .env 和 process.env）。
			 *
			 * 密码读回来永远是掩码：host 只给 hasPassword，值留在磁盘上，界面上看不见也不需要看见。
			 */
			const loadConfig = useCallback(async (target) => {
				const root = String(target ?? "").trim();
				/* 同 loadScripts：切工程后迟到的旧响应不能盖掉当前工程的档案。 */
				const seq = configSeqRef.current + 1;
				configSeqRef.current = seq;
				setConfigBusy(true);
				const result = await call("projectGetConfig", root);
				if (seq !== configSeqRef.current || dirRef.current.trim() !== root) return;
				setConfigBusy(false);
				if (result.ok !== true) {
					setNotice("读取配置失败：" + (result.error ?? ""));
					return;
				}
				setConfig(
					Object.assign(
						{
							path: root,
							servers: [],
							binding: { serverId: "", projectUuid: "" },
							hasEnv: false,
							env: null,
							scaffold: { modules: "", ready: false, busy: false, code: null, error: "", log: "" },
						},
						result.value ?? {},
					),
				);
			}, []);

			/**
			 * 存一个服务器档案（draft.id 为空是新建）。密码不是字符串就不传 —— host 会保留原来的。
			 *
			 * 后台登录那套（`adminUsername` / `adminPassword`）同理，密码只有真的改了才传。
			 *
			 * ENV **不读 draft.env，恒传 `local`** —— 这是面板级的约定（没有本地 / 线上的环境之分，
			 * 见 NOTES「再往前一步：ENV 也删了」）。写死在这一处而不是让调用方带：哪天有人从别处
			 * 调 saveServer 忘了带，档案就存成空串，而 host 那边空串 = 不写 ENV 行。
			 */
			const saveServer = useCallback(
				async (draft) => {
					const result = await call(
						"projectSaveServer",
						String(draft.id ?? ""),
						String(draft.label ?? ""),
						String(draft.serverUrl ?? ""),
						String(draft.username ?? ""),
						typeof draft.password === "string" ? draft.password : undefined,
						String(draft.adminTenant ?? ""),
						String(draft.adminUsername ?? ""),
						typeof draft.adminPassword === "string" ? draft.adminPassword : undefined,
						"local",
					);
					if (result.ok !== true) {
						setNotice("保存档案失败：" + (result.error ?? ""));
						return false;
					}
					setConfigEdit(null);
					await loadConfig(dir);
					return true;
				},
				[dir, loadConfig],
			);

			const deleteServer = useCallback(
				async (id) => {
					const result = await call("projectDeleteServer", String(id ?? ""));
					if (result.ok !== true) {
						setNotice("删除档案失败：" + (result.error ?? ""));
						return;
					}
					await loadConfig(dir);
				},
				[dir, loadConfig],
			);

			/*
				换档案 / 换项目：改配置里的绑定。

				`writeEnv === true` 时顺手把 `.env` 落盘 —— 用户原话：「切换服务器后还需要手动
				点击写入 .env 太麻烦了，直接切换了自动写入就行了」。applyConfig 定义在本函数
				之后，直接把它的名字写进依赖数组会撞上「const 还没初始化」（白屏过一次），
				所以走 ref 转一道。
			*/
			const applyConfigRef = useRef(null);
			const bindWorkspace = useCallback(
				async (serverId, projectUuid, writeEnv) => {
					const root = String(dir ?? "").trim();
					if (root === "") return;
					const result = await call("projectBindWorkspace", root, String(serverId ?? ""), String(projectUuid ?? ""));
					if (result.ok !== true) {
						setNotice("绑定失败：" + (result.error ?? ""));
						return;
					}
					await loadConfig(root);
					if (writeEnv === true) await applyConfigRef.current?.();
				},
				[dir, loadConfig],
			);

			/**
			 * 全量存某个档案下的项目清单（改名 = 用同一个 uuid 再存一次）。
			 *
			 * 这是「空目录也能拉项目」缺的最后一块：可选项目原先只从 `.env` 注释里捡，
			 * 新铺的 `.env` 一条注释都没有，下拉是空的，脚本就没得拉。
			 */
			const saveProjects = useCallback(
				async (serverId, list) => {
					const id = String(serverId ?? "");
					if (id === "") return false;
					setConfigBusy(true);
					const result = await call("projectSetProjects", id, Array.isArray(list) ? list : []);
					setConfigBusy(false);
					if (result.ok !== true) {
						setNotice("保存项目失败：" + (result.error ?? ""));
						return false;
					}
					setProjectEdit(null);
					await loadConfig(dir);
					return true;
				},
				[dir, loadConfig],
			);

			/**
			 * 把当前绑定写进工作区的 .env。host 会先备份、注释行一行不动。
			 *
			 * 成功不弹提示 —— 用户原话：「手动切换项目和点击「写入 .env」按钮的时候不需要
			 * 这个提示」。写没写成看上面那行 `.env：地址 … 项目 …` 就够了，弹窗只在失败时出现。
			 */
			const applyConfig = useCallback(async () => {
				const root = String(dir ?? "").trim();
				if (root === "") return;
				setConfigBusy(true);
				const result = await call("projectApplyConfig", root, "", "");
				setConfigBusy(false);
				if (result.ok !== true) {
					setNotice("写入 .env 失败：" + (result.error ?? ""));
					return;
				}
				await loadConfig(root);
				await loadScripts(root);
				/* 新写的 .env 得在左边的文件树里露头。 */
				await loadLevel(root);
			}, [dir, loadConfig, loadScripts, loadLevel]);
			applyConfigRef.current = applyConfig;

			/** 把插件自带的脚手架铺到工作区根下 —— 空目录要能拉项目，先得有那几个 source-*.js。 */
			const scaffoldWorkspace = useCallback(async () => {
				const root = String(dir ?? "").trim();
				if (root === "") return;
				setConfigBusy(true);
				const result = await call("projectScaffold", root);
				if (result.ok !== true) {
					setConfigBusy(false);
					setNotice("铺脚手架失败：" + (result.error ?? ""));
					return;
				}
				const value = result.value ?? {};
				/*
					依赖兜底包随插件发布（scaffold/vendor），正常情况下 needDeps 恒为 false，
					这一段根本不会进。只有插件里少了 vendor 时才会去装；装失败的提示必须
					拼进最后那条 setNotice —— 以前先 setNotice 失败、下一行再 setNotice 成功，
					用户只看到「铺好了」，以为按钮没反应。
				*/
				let problem = "";
				if (value.needDeps === true) {
					const deps = await call("projectScaffoldDeps");
					if (deps.ok !== true) problem = "；模板依赖没装上（" + (deps.error ?? "") + "），运行脚本会报 MODULE_NOT_FOUND";
				}
				setConfigBusy(false);
				const updatedCount = Array.isArray(value.updated) ? value.updated.length : 0;
				setNotice(
					"铺好了 " +
						(Array.isArray(value.copied) ? value.copied.length : 0) +
						" 个文件（跳过 " +
						(Array.isArray(value.skipped) ? value.skipped.length : 0) +
						" 个已存在的" +
						(updatedCount > 0 ? "，更新了 " + updatedCount + " 个插件自带的文件" : "") +
						"）" +
						problem,
				);
				await loadConfig(root);
				await loadScripts(root);
				/* 铺进来的 source-*.js 得在左边的文件树里露头，否则用户以为没生效。 */
				await loadLevel(root);
			}, [dir, loadConfig, loadScripts, loadLevel]);

			/* 装依赖是在 host 那边后台跑的，装的时候每秒看一眼进度。 */
			const scaffoldBusy = config !== null && config.scaffold !== null && config.scaffold.busy === true;
			useEffect(() => {
				if (scaffoldBusy !== true) return undefined;
				const timer = setInterval(() => {
					void loadConfig(dir);
				}, 1000);
				return () => clearInterval(timer);
			}, [scaffoldBusy, dir, loadConfig]);

			/* 读一次全局规范的状态。与工作区无关，安装 / 移除之后再读一次。 */
			const refreshGlobalRules = useCallback(async () => {
				const result = await call("projectGlobalRules");
				setGlobalRules(result.ok === true && result.value !== null && typeof result.value === "object" ? result.value : {});
			}, []);

			/* 面板一挂出来就问一次：文件树是默认页签，提示条得当场看得见。 */
			useEffect(() => {
				void refreshGlobalRules();
			}, [refreshGlobalRules]);

			/**
			 * 把插件自带的全局规范装到 DSH_HOME/AGENTS.md。
			 *
			 * host 那边**只在文件不存在时创建**：那是用户级的指令基线，里面完全可能
			 * 已经有别的内容，插件没有覆盖它的权限。已存在时回 installed:false + reason:"exists"。
			 */
			const installGlobalRules = useCallback(async () => {
				setGlobalBusy(true);
				const result = await call("projectInstallGlobalRules");
				setGlobalBusy(false);
				if (result.ok !== true) {
					setNotice("安装全局规范失败：" + (result.error ?? ""));
					return;
				}
				const value = result.value ?? {};
				setGlobalRules(value);
				if (value.installed === false && String(value.reason ?? "") === "exists") setNotice(String(value.path ?? "") + " 已经存在，没有覆盖它");
				else setNotice("已装到 " + String(value.path ?? ""));
			}, []);

			/**
			 * 移除全局规范。host 只删**内容与插件模板逐字节相同**的那份 ——
			 * 用户改过或本来就是自己的内容时回 removed:false，面板据此说清楚为什么没删。
			 */
			/*
				force：host 对「跟模板对不上」的文件默认不动（可能是用户自己改的）。
				插件升级换过模板时字节数也会对不上，用户照提示点「移除」就会被挡。
				所以第一次被挡时问一句，确认后带 force 再调一次，host 会先备份再删。
			*/
			const removeGlobalRules = useCallback(async (force) => {
				setGlobalBusy(true);
				const result = await call("projectRemoveGlobalRules", force === true);
				setGlobalBusy(false);
				if (result.ok !== true) {
					setNotice("移除全局规范失败：" + (result.error ?? ""));
					return;
				}
				const value = result.value ?? {};
				setGlobalRules(value);
				if (value.removed !== true) {
					const reason = String(value.reason ?? "");
					if (reason === "modified" && force !== true) {
						const go = window.confirm(
							"这份全局规范和插件模板对不上。\n\n" +
							"可能是插件升级换过模板，也可能是你自己改过。\n" +
							"移除前会自动备份到同目录 AGENTS.md.bak-<时间戳>。\n\n" +
							"要移除吗？"
						);
						if (go === true) void removeGlobalRules(true);
						return;
					}
					setNotice(
						reason === "modified"
							? "那份文件跟插件模板对不上（可能你自己改过），没有动它"
							: reason === "missing"
								? "本来就没装过"
								: "没有移除",
					);
					return;
				}
				const backup = String(value.backup ?? "");
				setNotice("已移除 " + String(value.path ?? "") + (backup === "" ? "" : "（旧文件备份在 " + backup + "）"));
			}, []);

			/*
				进了「脚本」或「文件树」页签就读配置。

				文件树这一条是后加的：根那层的 uuid 目录要显示成备注名，而备注存在配置里
				（档案名下的项目清单）—— 不读配置就只能一路显示 uuid，非得切一趟「脚本」
				页签才认得出。早先只认「脚本」是怕页签外麻烦 host，这条让位给显示正确。

				已经有同一份（`config.path` 就是当前目录）就不再问一次。
			*/
			useEffect(() => {
				if (view !== "run" && view !== "tree") return;
				if (config !== null && String(config.path ?? "") === String(dir ?? "")) return;
				void loadConfig(dir);
			}, [view, config, dir, loadConfig]);

			/*
				输出轮询在 `RunLogView` 里（按 runId 自己起停），这里只留一条
				「有没有任务在跑」的布尔值 —— 行内按钮、「脚本」页签标题要用。
			*/
			const runRunning = runJob !== null && runJob.running === true;

			/*
				任务一收尾就把行内按钮上的「推送中…」摘掉。
				**必须写在这儿**：它读 `runRunning`，而 `runRunning` 是上面刚算出来的
				—— 挪到前面（挨着 notice 那个 effect）会在声明前引用，直接 TDZ 报错，
				整个面板白屏。
			*/
			useEffect(() => {
				if (runRunning !== true) setBusyUnit("");
			}, [runRunning]);

			/**
			 * 在树上直接推 / 拉**一个**页面或 API（不是整个项目）。
			 *
			 * 这四个脚本本来就吃一个 uuid / id 当第一个参数（`source-page-push.js <uuid>`），
			 * 面板只是把树上这一颗的 `target` 递下去 —— 脚本一行都不用改。
			 *
			 * `confirmed` 只有 `.env` 的 SERVER_URL 指向外网时才有意义：那边一律要二次
			 * 确认（推和拉一样），而确认是在**菜单里**问的（`menu.confirm` 那一屏），
			 * 问完才带着 `true` 进来。所以这里不再自己弹东西。
			 *
			 * 放在这个位置是有原因的：它要用 `runRunning`，而 `runRunning` 在
			 * `startRun` 后面才声明 —— 塞进 `startRun` 的依赖数组会踩 TDZ。
			 */
			const startUnit = useCallback(
				async (node, verb, confirmed) => {
					if (runRunning === true) {
						setNotice("已经有一个任务在跑 —— 等它结束，或者先去「脚本」页签把它停掉");
						return;
					}
					const kind = String(node === null || node === undefined ? "" : node.scope ?? "");
					if (kind !== "page" && kind !== "api") return;
					const noun = kind === "page" ? "页面" : "API";
					const name = String(node.name ?? node.target ?? "");
					/*
						平台还没这一页（uuid 是插件新建时自己造的）：先说清楚再跑，不然
						用户看着「推送中…」等半天，最后收到一个平台报的「页面不存在」。
						不拦死 —— 平台可能刚建好、只是标记还没清。
					*/
					if (verb === "push" && node.platformPending === true) {
						setNotice("⚠ 平台还没有这一页（uuid 是插件新建时生成的）—— 如果平台里已经建好，直接继续；否则先在平台建页再推内容");
					}
					/*
						点了立刻给反馈：按钮换成「推送中…」，气泡说一句在干什么。脚本跑完
						（几十秒）之前界面本来不会有任何变化，不给反馈的话用户会以为没点上。
					*/
					setBusyUnit(String(node.dir ?? ""));
					setNotice("⏳ 正在" + (verb === "push" ? "推送" : "拉取") + noun + "「" + name + "」…");
					/*
						不跳「脚本」页签了：跑起来就被人甩到另一个页签上，成功与否还得自己
						翻回去看 —— 用户的原话是「成功返回气泡弹窗提示就行了」。

						失败才跳（见 finishRun 的收尾分支），那时候人正需要看完整输出。
					*/
					await startRun(
						{
							name: (kind === "page" ? "source-page-" : "source-api-") + verb + ".js",
							label: (verb === "push" ? "推送" : "拉取") + noun + "「" + name + "」",
							args: [String(node.target ?? "")],
							mode: verb,
							project: false,
							/* 跑完要凭这个节点记账，见 finishRun / markUnitPushed。 */
							unit: node,
							/* 这个单元在哪个工程目录里 —— host 按它的来源服务器跑（见 findProjectSource）。 */
							projectPath: String(node.dir ?? ""),
						},
						confirmed === true,
					);
				},
				[runRunning, startRun],
			);

			/*
				拉取预演：先问「平台这几页跟本地差在哪」，不下载覆盖。
				复用 projectCheckPlatform 的逐页比对（登录 + 下载 + 比 page.json 里的
				html/css/js），只是把结果翻译成「会更新 N 页 / 平台没有 M 页」。
			*/
			const previewPull = useCallback(
				async (node) => {
					const rel = String(node.relPath ?? "");
					if (rel === "") return;
					setNotice("🔍 正在预演拉取「" + String(node.name ?? "") + "」…");
					const result = await call("projectCheckPlatform", dir, [rel]);
					if (result.ok !== true) {
						setNotice("预演失败：" + (result.error ?? ""));
						return;
					}
					const value = result.value ?? {};
					const results = Array.isArray(value.results) ? value.results : [];
					if (results.length === 0) {
						setNotice("预演：这个位置下没有可比的页面");
						return;
					}
					const same = results.filter((one) => one.status === "same").length;
					const changed = results.filter((one) => one.status === "changed").length;
					const missing = results.filter((one) => one.status === "missing").length;
					const failed = results.filter((one) => one.status === "error" || one.status === "skipped").length;
					const head =
						"预演：" + results.length + " 页 —— 一致 " + same + "，会更新 " + changed +
						(missing > 0 ? "，平台没有 " + missing : "") +
						(failed > 0 ? "，没查到 " + failed : "");
					if (changed === 0) {
						setNotice(head + "。本地已是最新，不用拉。");
						return;
					}
					setNotice(head + "。确认后按平台内容覆盖本地。");
					if (window.confirm(head + "\n\n拉取会用平台内容覆盖本地这 " + changed + " 页，继续吗？") !== true) return;
					await startUnit(node, "pull", true);
				},
				[dir, startUnit],
			);

			/*
				运行中的输出轮询已经搬进 `RunLogView`（见文件顶上那个组件）：
				日志留在这里每 500ms 就要 `setRunJob` 一次，整个面板跟着重渲染。
			*/

			/* 进了「脚本」页签（或在这个页签上换了工作区）才去读清单，不进就不麻烦 host。 */
			useEffect(() => {
				if (view !== "run") return;
				if (scripts !== null || scriptsBusy === true) return;
				void loadScripts(dir);
			}, [view, scripts, scriptsBusy, dir, loadScripts]);

			/** 换工程目录时清掉行内编辑态、新建输入行、右键菜单、校验结果，并重拉推送状态。 */
			useEffect(() => {
				setNewAt(null);
				setNewName("");
				setEditPath(null);
				setEditIsNote(false);
				setEditName("");
				setMenu(null);
				/* 校验结果属于上一个工作区，留着会误导；页签自己会退化成不可点。 */
				setLint(null);
				setView((prev) => (prev === "lint" ? "tree" : prev));
				/* 脚本清单同理：跟上一条工作区绑定，换目录后由页签里那个 effect 重新拉。 */
				setScripts(null);
				setRunJob(null);
				/* 换工作区 = 旧任务的输出流也没人要了。 */
				runStreamRef.current = null;
				setRunAsk(null);
				/* 项目下拉的选中项也属于上一条工作区的 .env，跟着清掉。 */
				setRunProject("");
				/* 配置属于上一条工作区（绑定是按工作区存的）；页签里那个 effect 会重新拉。 */
				setConfig(null);
				setConfigEdit(null);
				setProjectEdit(null);
				/*
					推送状态扫描往后挪一拍：它要遍历整个工程、跑好几秒，一进面板就跟
					文件树的请求抢资源的话，用户第一下点目录就撞在扫描窗口里（「一直读取中」）。
					先让树出来、让人能点，再在 1.5 秒后补状态。
					换工作区时同理：旧目录的扫描没有意义了，定时器跟着这一轮走。
				*/
				const nextDir = String(dir ?? "");
				if (nextDir.trim() === "") {
					void loadPushStatus(nextDir);
					return undefined;
				}
				const timer = setTimeout(() => {
					void loadPushStatus(nextDir);
				}, 1500);
				return () => clearTimeout(timer);
			}, [dir, loadPushStatus]);

			/** 改名或删除之后，路径已经作废的源码标签直接关掉，别留悬空引用。 */
			const dropShotsUnder = useCallback((path) => {
				const stem = String(path).replace(/[\\/]+$/, "");
				const back = stem + "\\";
				const forward = stem + "/";
				setShots((prev) => {
					const next = prev.filter((shot) => shot.path !== stem && !shot.path.startsWith(back) && !shot.path.startsWith(forward));
					return next.length === prev.length ? prev : next;
				});
			}, []);

			/** 工具条那一行（新建）回车 / 点「创建」。 */
			const submitNew = useCallback(async () => {
				if (newAt === null) return;
				const name = newName.trim();
				if (name === "") {
					setNotice("先给个名字。");
					return;
				}
				/* 目录与页面都不预填内容（页面四件套由 host 生成）；文件按扩展名套一份骨架，没命中（null）就传空串。 */
				const body = newAt.kind === "file" ? templateFor(name) : null;
				const result = await call("projectCreateEntry", newAt.parent, name, newAt.kind, body === null ? "" : body);
				if (result.ok !== true) {
					setNotice("新建失败：" + (result.error ?? ""));
					return;
				}
				const created = result.value ?? {};
				const shown = typeof created.path === "string" ? created.path : name;
				if (created.pending === true) {
					setNotice("已新建页面 " + shown + "（uuid " + String(created.uuid ?? "") + "）—— 平台还没有这一页，推送到平台建页后再推内容");
				} else {
					/* 套了模板才提这一句 —— 空文件本来就是这个面板一贯的行为，不用报。 */
					setNotice(body === null ? "已新建 " + shown : "已新建 " + shown + "（套用了 ." + name.slice(name.lastIndexOf(".") + 1) + " 模板）");
				}
				setExpanded((prev) => new Set(prev).add(newAt.parent));
				void loadLevel(newAt.parent);
				/*
					新建页面只刷树还不够：徽章（尤其是「待平台建页」）来自推送扫描。
					先塞一个临时节点让徽章立刻正确，再让扫描把真实快照补上 ——
					否则要等用户手动点「刷新推送状态」才变（客户实测报过）。
				*/
				if (created.pending === true) {
					const rel = relativeUnder(dir, created.path);
					const key = pathKey(created.path);
					setPushMap((prev) => {
						const next = new Map(prev);
						next.set(key, {
							relPath: rel,
							dir: String(created.path),
							scope: "page",
							target: String(created.uuid ?? ""),
							status: "dirty",
							pushable: true,
							platformPending: true,
							aggregate: false,
							duplicate: false
						});
						return next;
					});
					void loadPushStatus(dir);
				}
				setNewAt(null);
				setNewName("");
			}, [dir, loadLevel, loadPushStatus, newAt, newName]);

			/** 行内改名的输入框回车 / 点「确定」。 */
			const submitRename = useCallback(
				async (entry) => {
					const name = editName.trim();
					if (name === "") {
						setNotice("先给个名字。");
						return;
					}
					if (name === entry.name) {
						setEditPath(null);
						return;
					}
					const result = await call("projectRenameEntry", entry.path, name);
					if (result.ok !== true) {
						setNotice("改名失败：" + (result.error ?? ""));
						return;
					}
					setEditPath(null);
					setEditName("");
					setNotice("已改名为 " + name);
					dropShotsUnder(entry.path);
					if (selected === entry.path) setSelected(null);
					/* 光标还钉在旧路径上的话，接下来按方向键会找不到它。 */
					if (cursor === entry.path) setCursor(null);
					void loadLevel(parentOf(entry.path));
					/* 改名改了 relPath，账本里的位置与快照都得重算。 */
					void loadPushStatus(dir);
				},
				[dir, editName, selected, cursor, dropShotsUnder, loadLevel, loadPushStatus],
			);

			/**
			 * 行内改「项目备注」。
			 *
			 * 改的是项目清单里那条 `{ uuid, name }` 的 `name`（存在 `project-config.json`
			 * 的档案名下），和「脚本」页签里的「改名」是**同一份数据** —— 按 uuid 认人，
			 * 同号再存一次就是改名。
			 *
			 * **目录名（= 项目 uuid）一动不动**：那是服务器上认项目的凭据，改了就对不上号。
			 * 备注清空 = 存一个空名字（这一层显示回 uuid），条目本身保留 —— 下拉里还认得出它。
			 */
			const submitNote = useCallback(
				async (entry) => {
					const uuid = String(entry.name);
					const note = editName.trim();
					const conf = config;
					const binding =
						conf === null || conf.binding === null || typeof conf.binding !== "object" ? { serverId: "" } : conf.binding;
					const serverId = String(binding.serverId ?? "");
					if (serverId === "") {
						setNotice("先在「脚本」页签里选一个服务器档案 —— 项目备注是挂在档案名下的。");
						return;
					}
					if (conf === null || Array.isArray(conf.servers) !== true) return;
					const chosen = conf.servers.find((item) => item !== null && typeof item === "object" && item.id === serverId);
					/* 全量替换：先把这条摘出来，再把新名字补回去（清单里本来没有就是新增一条）。 */
					const rest = (chosen === undefined || Array.isArray(chosen.projects) !== true ? [] : chosen.projects)
						.filter((item) => item !== null && typeof item === "object" && String(item.uuid ?? "") !== uuid)
						.map((item) => ({ uuid: String(item.uuid ?? ""), name: String(item.name ?? "") }));
					const saved = await saveProjects(serverId, rest.concat([{ uuid, name: note }]));
					if (saved !== true) return;
					setEditPath(null);
					setEditIsNote(false);
					setEditName("");
					setNotice(note === "" ? "备注已清空，这一层显示回 uuid" : "备注已改成「" + note + "」");
				},
				[config, editName, saveProjects],
			);

			/**
			 * 删除。目录会连着里面的东西一起没，所以必须先问一句。
			 */
			const removeEntry = useCallback(
				async (entry) => {
					if (typeof window.confirm === "function") {
						const ask =
							"删掉这个" + (entry.kind === "directory" ? "文件夹（连同里面的全部内容）" : "文件") + "？\n\n" + entry.path;
						if (window.confirm(ask) !== true) return;
					}
					const result = await call("projectDeleteEntry", entry.path);
					if (result.ok !== true) {
						setNotice(result.error ?? "删除失败");
						return;
					}
					dropShotsUnder(entry.path);
					if (selected === entry.path) setSelected(null);
					if (cursor === entry.path) setCursor(null);
					setNotice("已删除 " + entry.name);
					/*
						删掉的若是页面 / 接口单元，账本里那一条（以及祖先的聚合状态）
						都不会自己消失 —— 客户报过「删掉新建页面后父目录还是待推送」。
						先在内存里摘掉这棵子树，让徽章立刻消失，再重扫把真实状态补上。
					*/
					const goneKey = pathKey(entry.path);
					setPushMap((prev) => {
						const next = new Map(prev);
						let changed = false;
						for (const one of next.keys()) {
							if (one === goneKey || one.startsWith(goneKey + "/")) {
								next.delete(one);
								changed = true;
							}
						}
						return changed === true ? next : prev;
					});
					void loadLevel(parentOf(entry.path));
					void loadPushStatus(dir);
				},
				[dir, selected, cursor, dropShotsUnder, loadLevel, loadPushStatus],
			);

			/**
			 * 把开着源码标签的路径跟着搬家一起挪。
			 *
			 * 不挪的话标签还挂在旧路径上 —— 点「写回」会往一个已经不存在的位置写，
			 * 轻则报错，重则把文件在旧地方重新创建出来（那才是最糟的）。
			 */
			const remapShots = useCallback((from, to) => {
				const stem = String(from).replace(/[\\/]+$/, "");
				setShots((prev) => {
					if (!prev.some((shot) => under(stem, shot.path))) return prev;
					return prev.map((shot) => {
						if (!under(stem, shot.path)) return shot;
						const moved = to + shot.path.slice(stem.length);
						return Object.assign({}, shot, { path: moved, name: baseNameOf(moved) });
					});
				});
				/*
					编辑器实例自己也记着一份路径。不跟着改的话，挂载 effect 会以为
					「换文件了」，把实例销毁重建 —— 内容还在（shots 里留着），
					但滚动位置和撤销栈就没了。
				*/
				const view = editorViewRef.current;
				if (view !== null && under(stem, view.path)) view.path = to + view.path.slice(stem.length);
			}, []);

			/**
			 * 把一个条目搬进另一个目录（文件树右键「移动到…」和拖拽都走这里）。
			 *
			 * 搬完要刷新源和目标**两边的**层级 —— 只刷一边的话，
			 * 旧位置会留下一行幽灵（盘上已经没了，界面上还挂着）。
			 */
			const moveEntry = useCallback(
				async (path, parent) => {
					setMoveList(null);
					setDragOver("");
					const from = typeof path === "string" ? path : "";
					if (from === "") return;
					const want = String(parent);
					/* 已经在目标目录里的先剔掉：搬到原地是白跑，还会刷出一堆没用的报错。 */
					if (parentOf(from).toLowerCase() === want.toLowerCase()) {
						setNotice("它已经在那个目录里了。");
						return;
					}
					const result = await call("projectMoveEntry", from, want);
					if (result.ok !== true) {
						setNotice(result.error ?? "移动失败");
						return;
					}
					const value = result.value !== null && typeof result.value === "object" ? result.value : {};
					const moved = typeof value.path === "string" && value.path !== "" ? value.path : want + "\\" + baseNameOf(from);
					remapShots(from, moved);
					if (selected === from) setSelected(moved);
					if (cursor === from) setCursor(moved);
					setNotice("已移动到 " + moved);
					/* 目标目录可能是收着的，展开它，不然看不出东西搬进去了。 */
					setExpanded((prev) => new Set(prev).add(want));
					void loadLevel(parentOf(from));
					void loadLevel(want);
					/* 搬家会改 relPath 与快照，账本里的位置也得跟着重算。 */
					void loadPushStatus(dir);
				},
				[dir, selected, cursor, remapShots, loadLevel, loadPushStatus],
			);

			/**
			 * 每个工程目录各留一份浏览状态（展开的目录、拉过的层级、开着的源码标签）。
				切走再切回来就直接接上，不用重新点一遍。
			*/
			const dirStatesRef = useRef(new Map());
			/*
				最多记这么多个工程目录。每个条目里装着整棵文件树（nodes）与源码快照
				（shots），切十个工程就顶到几十兆；超了按「最久没用的」丢一条。
			*/
			const DIR_STATE_MAX = 8;
			/*
				故意从 null 起步，不能写成 useRef(dir)。
				写成 useRef(dir) 的话首屏那次 effect 里 prev === dir 直接 return，
				第一次永远发不出请求，树就卡在「读取中」，非要点一下打开/刷新才行。
			*/
			const prevDirRef = useRef(null);

			/** 换目录：能接上缓存就接上，接不上才整棵树推倒重来。 */
			useEffect(() => {
				const prev = prevDirRef.current;
				/* loadLevel 换了个身份也会跑到这里，那种情况什么都不该动。 */
				if (prev === dir) return;
				prevDirRef.current = dir;
				/*
					换目录先停掉上一目录所有在飞的清单请求并换一代序号：旧循环下一次检查
					就凭 seq / 目录对不上自行退出，不会再往新目录的树里写东西。
				*/
				for (const controller of levelAbortRef.current.values()) controller.abort();
				levelAbortRef.current.clear();
				levelSeqRef.current = new Map();
				levelActiveRef.current = new Map();
				/* 存旧的（此刻闭包里还是旧目录的状态，还没被下面的 set 冲掉）。 */
				if (prev !== null) {
					const states = dirStatesRef.current;
					/* 先删再插：Map 的迭代顺序按首次插入，这样「刚用过的」自然排到队尾。 */
					states.delete(prev);
					states.set(prev, { expanded, nodes, selected, shots, shotAt, view });
					while (states.size > DIR_STATE_MAX) {
						const oldest = states.keys().next();
						if (oldest.done === true) break;
						states.delete(oldest.value);
					}
				}
				const saved = dirStatesRef.current.get(dir);
				if (saved !== undefined) {
					/* 命中也挪到队尾，常切的两个目录才不会被别的目录挤掉。 */
					dirStatesRef.current.delete(dir);
					dirStatesRef.current.set(dir, saved);
					setExpanded(saved.expanded);
					setNodes(saved.nodes);
					setSelected(saved.selected);
					setShots(saved.shots);
					setShotAt(saved.shotAt);
					setView(saved.view);
					if (dir.trim() === "") setNotice("先在上面填工程目录的绝对路径，回车打开。");
					else setNotice("");
					return;
				}
				setExpanded(new Set());
				setNodes(new Map());
				setSelected(null);
				setCursor(null);
				setShots([]);
				setShotAt(-1);
				if (dir.trim() === "") {
					setNotice("先在上面填工程目录的绝对路径，回车打开。");
					return;
				}
				setNotice("");
				void loadLevel(dir);
			}, [dir, loadLevel, expanded, nodes, selected, shots, shotAt, view]);

			/*
				兜底：展开的目录或根目录迟迟没有条目（缓存恢复出来的「读取中」、状态被
				别处清掉），1.5 秒后补发一次。已经在重试的目录有活跃循环（levelActiveRef），
				这里不重复发请求，免得把正在路上的回包顶掉。
			*/
			useEffect(() => {
				if (dir.trim() === "") return undefined;
				/*
					只盯根目录和已经展开的目录：没展开的缺数据是正常的（收起时根本不显示）。
				*/
				const waiting = [];
				const candidates = new Set([dir, ...expanded]);
				for (const path of candidates) {
					const state = nodes.get(path);
					if (state !== undefined && state.status === "ready") continue;
					if (levelActiveRef.current.has(path)) continue;
					waiting.push(path);
				}
				if (waiting.length === 0) return undefined;
				const timer = setTimeout(() => {
					for (const path of waiting) {
						const state = nodesRef.current.get(path);
						if (state !== undefined && state.status === "ready") continue;
						if (levelActiveRef.current.has(path)) continue;
						void loadLevel(path);
					}
				}, 1500);
				return () => clearTimeout(timer);
			}, [dir, expanded, nodes, loadLevel]);

			/*
				模糊搜索：250ms 防抖，输入停下来才扫盘 —— 每敲一个字就全量遍历一遍
				目录会明显卡手。搜索结果是独立于树的一套视图，互不干扰。
			*/
			useEffect(() => {
				const query = search.trim();
				if (query === "" || dir.trim() === "") {
					setSearchHits(null);
					setGrep(null);
					setSearchBusy(false);
					return;
				}
				setSearchBusy(true);
				let alive = true;
				const timer = setTimeout(() => {
					const pending =
						searchMode === "content"
							? call("projectGrepFiles", dir, query, true).then((result) => {
									if (alive === false) return;
									if (result.ok !== true) {
										setNotice("搜索失败：" + (result.error ?? ""));
										setGrep({ hits: [], files: 0, matched: 0, skipped: 0, truncated: false });
										return;
									}
									const value = result.value !== null && typeof result.value === "object" ? result.value : {};
									const hits = Array.isArray(value.hits) ? value.hits : [];
									setGrep({
										hits,
										files: Number(value.files) || 0,
										matched: Number(value.matched) || 0,
										skipped: Number(value.skipped) || 0,
										truncated: value.truncated === true,
									});
									setNotice(
										value.truncated === true
											? "结果太多，只显示了前 " + hits.length + " 条，把关键字写细一点。"
											: "",
									);
								})
							: call("projectSearchEntries", dir, query).then((result) => {
									if (alive === false) return;
									if (result.ok !== true) {
										setNotice("搜索失败：" + (result.error ?? ""));
										setSearchHits([]);
										return;
									}
									const value = result.value !== null && typeof result.value === "object" ? result.value : {};
									const hits = Array.isArray(value.hits) ? value.hits : [];
									setSearchHits(hits);
									setNotice(
										value.truncated === true
											? "结果太多，只显示了前 " + hits.length + " 条，把关键字写细一点。"
											: "",
									);
								});
					void pending.finally(() => {
						if (alive === true) setSearchBusy(false);
					});
				}, 250);
				return () => {
					alive = false;
					clearTimeout(timer);
				};
			}, [search, searchMode, dir]);

			const refresh = useCallback(() => {
				if (dir.trim() === "") return;
				const openPaths = Array.from(expanded);
				/* 手动刷新 = 不要旧的在飞请求了：全部作废，从磁盘重新拉。 */
				for (const controller of levelAbortRef.current.values()) controller.abort();
				levelAbortRef.current.clear();
				levelSeqRef.current = new Map();
				levelActiveRef.current = new Map();
				setNodes(new Map());
				void loadLevel(dir).then(() => {
					for (const path of openPaths) {
						if (path !== dir) void loadLevel(path);
					}
				});
				/*
					徽章和文件树是两套数据：树来自 readdir，徽章来自 host 侧的推送账本 + 校验。
					只重扫树的话，「AI 在会话里改了文件」「别的工具改了文件」这类变化在树上看不出来 ——
					徽章还是旧的。点「刷新」的语义就是「以磁盘为准重来一遍」，所以账本一起重读。
				*/
				void loadPushStatus(dir);
			}, [dir, expanded, loadLevel, loadPushStatus]);

			/*
				一键整理：把工作区根上那些 `<uuid>/`、`<uuid>@主机-端口/` 老目录，按各自
				的来源服务器搬进 `<主机-端口>/<uuid>/`。

				以前这类老目录只能等脚本跑到那一台服务器时才被认领一个，剩下的挂在根上
				看着像重复的垃圾（用户原话：「这是另一个服务器的文件…不能自动整理吗？」）。

				只 rename 不删文件，所以不做二次确认；结果用气泡报告，太长就只报前三条，
				剩下的条数带上，想细看可以去根目录自己核对。
			*/
			const tidyDirs = useCallback(async () => {
				if (dir.trim() === "" || tidyBusy === true) return;
				setTidyBusy(true);
				try {
					const result = await call("projectTidyDirs", dir);
					if (result.ok !== true) {
						setNotice("整理失败：" + (result.error ?? ""));
						return;
					}
					const value = result.value ?? {};
					const lines = [];
					for (const item of Array.isArray(value.moved) ? value.moved : []) lines.push("✅ " + item.text);
					for (const item of Array.isArray(value.swapped) ? value.swapped : []) lines.push("🔀 " + item.text);
					for (const item of Array.isArray(value.skipped) ? value.skipped : []) lines.push("⏭ " + item.text);
					for (const item of Array.isArray(value.errors) ? value.errors : []) lines.push("❌ " + item.text);
					if (lines.length === 0) {
						setNotice("✅ 目录已经是新的结构，没有需要整理的老目录");
					} else {
						const head = lines.slice(0, 3).join("；");
						setNotice(lines.length > 3 ? head + "；等 " + lines.length + " 项" : head);
					}
					/* 目录结构变了，老的展开路径全失效，直接回到根重读。 */
					setExpanded(new Set());
					setNodes(new Map());
					void loadLevel(dir);
					void loadPushStatus(dir);
				} catch (error) {
					setNotice(
						"整理失败：" + (error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : String(error))
					);
				} finally {
					setTidyBusy(false);
				}
			}, [dir, tidyBusy, loadLevel, loadPushStatus]);

			const toggle = useCallback(
				(path) => {
					setExpanded((prev) => {
						const next = new Set(prev);
						if (next.has(path)) next.delete(path);
						else next.add(path);
						return next;
					});
					if (nodesRef.current.has(path) === false) void loadLevel(path);
				},
				[loadLevel],
			);

			/**
			 * 开一个源码标签（已经开过就切过去），并把面板切到源码页签。
			 *
			 * 这里只管「哪个标签是当前的」，内容由调用方去拉：它要能同时应付
			 * 树里点「源码」（选行视图）和委托不出去时的降级编辑器两种来路。
			 */
			const openShotTab = useCallback(
				(entry, mode, line) => {
					setSelected(entry.path);
					setNotice("");
					setView("code");
					/*
						搜索命中带来的 1 基行号（没有就是 0）。它只决定「打开后滚到哪一行」，
						和选行视图里的 anchor/focus 是两回事 —— 后者是用户要引用哪几行。
					*/
					const wanted = Number(line) > 0 ? Math.floor(Number(line)) : 0;
					const at = shots.findIndex((shot) => shot.path === entry.path);
					if (at >= 0) {
						/* 开过的标签只切过去：用户改过的内容、选好的行区间都留着。 */
						setShotAt(at);
						setShots((prev) => {
							const copy = prev.slice();
							copy[at] = Object.assign(
								{},
								copy[at],
								{ mode, name: entry.name },
								/* 又点了同一个文件里的另一条命中时，把落点挪过去。 */
								wanted > 0 ? { caret: wanted } : null,
							);
							return copy;
						});
						return;
					}
					/* 「带行内容」跟着上一个标签走，省得每换一个文件都要重勾一次。 */
					const carried = shots.length > 0 && shots[shots.length - 1].withBody === true;
					setShotAt(shots.length);
					setShots((prev) => {
						if (prev.some((shot) => shot.path === entry.path)) return prev;
						return prev.concat([
							{
								mode,
								status: "loading",
								path: entry.path,
								name: entry.name,
								content: "",
								saved: "",
								error: "",
								withBody: carried,
								anchor: 1,
								focus: 1,
								/* 打开编辑器时要落在哪一行（0 = 从头看）；搜索结果带过来的。 */
								caret: wanted,
								dragging: false,
							},
						]);
					});
				},
				[shots],
			);

			/** 开标签 + 拉内容。已经开过且读好了就只切过去，不重读（用户可能改过内容）。 */
			const openLocal = useCallback(
				async (entry, mode, line) => {
					const known = shots.find((shot) => shot.path === entry.path);
					openShotTab(entry, mode, line);
					if (known !== undefined && known.status === "ready") return;
					const result = await call("projectReadFile", entry.path);
					const value = result.ok === true ? result.value ?? {} : {};
					patchShot(entry.path, {
						status: result.ok === true ? "ready" : "error",
						content: typeof value.content === "string" ? value.content : "",
						/* 刚读回来的内容和盘上一致，先记一份做「有没有改过」的基准。 */
						saved: typeof value.content === "string" ? value.content : "",
						error: result.ok === true ? "" : result.error ?? "读取失败",
					});
				},
				[shots, openShotTab, patchShot],
			);

			/**
			 * 项目里的 index.html 交给平台自己的预览页：新标签页打开
			 * `<服务器>/youyaboot-admin/magicalcoder/editor/publish.html?pid=<项目>&id=<页面>`。
			 *
			 * 页面 uuid 不在路径里，得先读文件 —— 等异步回来再 `window.open` 会被浏览器
			 * 当成弹窗拦下，所以先把空标签开出来占位，拿到 uuid 再导航过去，拿不到就关掉它。
			 *
			 * 开过去之前先让浏览器登一次 **web_user** 会话（见 `WEB_USER_LOGIN_PATH`）——
			 * 预览页只认那一套。地址里的 `pid`、以及登录用的 `projectUuid`，都用被点页面
			 * 真实所属的项目。
			 */
			const openOnPlatform = useCallback(
				async (entry, projectUuid) => {
					const base = platformBaseOf(config);
					if (base === "") {
						setNotice("平台地址不可用（.env 里没有 SERVER_URL，或它不是 http/https 地址）—— 先在「脚本」页签里选一个服务器档案。");
						return;
					}
					const win = window.open("", "_blank");
					if (win === null || win === undefined) {
						setNotice("浏览器把新标签页拦下来了 —— 允许本站弹窗之后再点一次。");
						return;
					}
					/* 关掉占位的空标签。关不掉就算了，别把提示也吞了。 */
					const giveUp = (message) => {
						try {
							win.close();
						} catch (error) {
							/* 忽略 */
						}
						setNotice(message);
					};
					const auth = await call("projectPlatformAuth", dir);
					const credential = auth.ok === true ? auth.value ?? {} : {};
					/*
						设计器账号优先：它在档案里必然存在，而 web_user 那套接口实测两套账号都收。
						后台那套可能是空的（不是每个工作区都维护），所以只当兜底。
					*/
					const designUser = String(credential.devUserName ?? "");
					const designPassword = String(credential.devPassword ?? "");
					const useDesign = designUser !== "" && designPassword !== "";
					const userName = useDesign ? designUser : String(credential.userName ?? "");
					const password = useDesign ? designPassword : String(credential.password ?? "");
					if (userName === "" || password === "") {
						giveUp(
							credential.hasServer === true
								? "服务器档案里还没维护账号密码 —— 打开平台预览页得先登一次平台自己的会话，用「设计器账号 / 密码」或「后台账号 / 密码」都行。到「脚本」页签点这个档案的「编辑」补上。"
								: "这个工作区还没绑服务器档案 —— 先在「脚本」页签里选一个，再点「编辑」把账号密码补上。"
						);
						return;
					}
					/*
						页面 uuid 得先读到 —— 预览页地址、以及「登录后跳回哪儿」都要它。
						读不到就没必要再折腾登录了。
					*/
					const pageUuid = await readPageUuid(parentOf(entry.path), entry.path);
					if (pageUuid === "") {
						giveUp("读不到这个页面的 uuid（同目录 page.json 里没有，index.html 上也没有 mc-page-id），去了平台也打不开。");
						return;
					}
					const publishUrl =
						base + PUBLISH_PREVIEW_PATH + "?pid=" + encodeURIComponent(projectUuid) + "&id=" + encodeURIComponent(pageUuid);

					/*
						平台的登录 cookie **30 分钟就过期**，而且它带 `SameSite=Lax` ——
						插件页面发出的任何请求都是跨站，**Lax cookie 根本不会带上**。
						所以下面这个探测的结论只有一半可信：

						  · 命中（`code 0`）→ 会话确实好好的，省掉一次登录；走这条直接进。
						  · 未命中 → **不能断定没登录**：cookie 可能好好的，只是带不出来。

						正因为它不可信，这里既不再复查、也不记「这个平台用不了」——
						那两下都建立在「查不到 = 没会话」上，会得出错误的结论。
						登一次就把预览页开出来，判断权交给平台（预览页对自己的域是第一方，
						会话在不在它最清楚：不在，它会自己跳登录页，登完跳回 `publishUrl`）。
						浏览器允许存跨站 cookie 时，这次登录就是用户要的那次自动登录；
						不允许时，用户手登一次，之后 30 分钟内都畅通。
					*/
					const alive = await checkBrowserSession(base);
					if (alive === "") {
						win.location.href = publishUrl;
						return;
					}
					/*
						每次都登：一个跨站 POST 的成本，换「会话一定是新鲜的」—— cookie 30 分钟
						就过期，点击本来就多半发生在过期之后。它顺手顶掉旧会话，不留半死状态。
					*/
					const failure = await loginOnBrowser(base, userName, password, projectUuid);
					if (failure !== "") {
						setNotice("登录 " + base + " 失败：" + failure + " —— 预览页照样开着，可以在那儿手动登一次。");
					}
					win.location.href = publishUrl;
				},
				[config, dir],
			);

			/**
			 * 点一个文件。
			 *
			 * 首选把 `dsh-resource://file/…` 地址交给 tab 自己的 actions，
			 * 官方 documentpreview 会接管渲染（高亮、折行、图片、Markdown 全都有）。
			 * 只有在拿不到 actions（比如组件被单独挂在别处）时才在面板里开一个可写回的标签。
			 */
			const openFile = useCallback(
				async (entry, line) => {
					setSelected(entry.path);
					setNotice("");
					/*
						项目页面里的 index.html 去平台自己的预览页：本地这份只是导出的镜像，
						平台组件在这儿渲染不出该有的样子。其它文件照旧走官方预览器。
					*/
					const pageProject = pageProjectOf(entry.path, dir);
					if (pageProject !== "") {
						await openOnPlatform(entry, pageProject);
						return;
					}
					/*
						交给官方预览器的前提：有 actions、有 sessionId，且**当前根位于
						会话 cwd 之下** —— 预览端拿 cwd 拼相对路径，根跑到 cwd 外面就会
						指向一个不存在的文件（"文件不存在，可能已被移动或删除"）。
					*/
					const canDelegate =
						actions !== undefined &&
						actions !== null &&
						typeof actions.openResource === "function" &&
						sessionId !== "" &&
						cwd !== "" &&
						isUnder(dir, cwd);
					if (canDelegate === true) {
						/*
							params.line 是文件资源唯一认得的导航参数（1 基），预览器会把那
							一行滚进视野；不传就维持原来的位置。
						*/
						const at = typeof line === "number" && line > 0 ? { params: { line } } : undefined;
						/*
							openResource 是宿主注入的回调，同步抛错和返回 rejected Promise 都可能 ——
							原来既不 await 也不 catch，失败就是控制台里一条没人看的 unhandled rejection。
						*/
						try {
							const pending = actions.openResource(fileAddressFor(sessionId, cwd, entry.path), at);
							if (pending !== undefined && pending !== null && typeof pending.then === "function") {
								pending.catch((error) => {
									setNotice("打开预览失败：" + String(error?.message ?? error));
								});
							}
						} catch (error) {
							setNotice("打开预览失败：" + String(error?.message ?? error));
						}
						return;
					}
					/* 委托不出去（在工作区外面，或这个 tab 没给 actions）就在面板里开一个可写回的标签。 */
					await openLocal(entry, "edit");
				},
				[actions, sessionId, dir, cwd, openLocal, openOnPlatform],
			);

			const saveShot = useCallback(async () => {
				if (snippet === null || snippet.status !== "ready") return;
				const content = snippet.content;
				const result = await call("projectWriteFile", snippet.path, content);
				setNotice(result.ok === true ? "已写回 " + snippet.path : "写回失败：" + (result.error ?? ""));
				/* 写成了才认，否则「未写回」标记不能消。 */
				if (result.ok === true) {
					patchShot(snippet.path, { saved: content });
					/*
						文件内容变了，它所属推送单元的快照就对不上了，徽章会一直停在
						「已推送」。立刻重扫一遍，用户写完就能看见它翻成 ●。
					*/
					void loadPushStatus(dir);
				}
			}, [snippet, patchShot, loadPushStatus, dir]);

			/**
			 * 把一个文件引用进会话输入框。
			 *
			 * 走官方输入面：captureInsertion() 取当前插入点（带 draft 修订号做 CAS），
			 * insertText(引用文本, span) 在一个撤销步里插入短文本。插入的是纯文本，
			 * 官方 ui-reference 的 lexicon 会把它装饰成可点击的引用芯片 —— 点芯片就在
			 * 右侧栏预览该文件，发消息给 AI 时它也就有了明确的文件上下文。
			 * 目录同样可引：文本按官方 grammar 补尾斜杠（`@src/`），AI 拿到的是整个文件夹。
			 *
			 * 基准必须是**会话 cwd**：ui-reference 的候选来自 fileReferences/list，
			 * 那也是以会话工作区为根的相对路径；两处不一致就装饰不上。
			 */
			/**
			 * 把一段引用文本送进会话输入框。
			 *
			 * 走官方输入面：captureInsertion() 取当前插入点（带 draft 修订号做 CAS），
			 * insertText(text, span) 在一个撤销步里插入。送不进去就退到剪贴板 + 提示。
			 */
			const insertPrompt = useCallback(
				(text, okNotice) => {
					const usable =
						inputActions !== undefined &&
						inputActions !== null &&
						typeof inputActions.captureInsertion === "function" &&
						typeof inputActions.insertText === "function";
					if (usable === true) {
						try {
							/* captureInsertion 与 insertText 之间有极小概率被别的编辑插队，
								insertText 会返回 false —— 这时再退到剪贴板。 */
							const span = inputActions.captureInsertion();
							if (inputActions.insertText(text, span) === true) {
								setNotice(okNotice);
								return;
							}
						} catch (error) {
							/* 一下都插不进去也不能打断整块面板：落回剪贴板。 */
						}
					}
					/*
						剪贴板 API 返回 Promise：权限被拒、页面没焦点时只有 .catch 能看到失败。
						原来 `void writeText` 把拒绝丢给全局，提示却已经说「已复制」—— 用户以为进了
						剪贴板，粘出来是上一次的内容。现在按真实结果给提示。
					*/
					const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
					if (clipboard !== undefined && clipboard !== null && typeof clipboard.writeText === "function") {
						clipboard.writeText(text).then(
							() => {
								setNotice("已复制 " + text.trim() + "，粘贴到输入框即可。");
							},
							() => {
								setNotice("复制失败（浏览器不允许访问剪贴板），请手动选中下面这段复制：" + text.trim());
							},
						);
						return;
					}
					setNotice("已复制 " + text.trim() + "，粘贴到输入框即可。");
				},
				[inputActions],
			);

			const insertReference = useCallback(
				(entry) => {
					if (cwd === "") {
						setNotice("还不知道当前会话的工作目录，暂时无法生成引用。");
						return;
					}
					const relative = relativeUnder(cwd, entry.path);
					if (relative === "") {
						setNotice("这是工作区根目录，不能当作文件引用。");
						return;
					}
					const isDir = entry.kind === "directory";
					const mention = formatMention(relative, isDir);
					if (mention === undefined) {
						setNotice("这个路径名里有编辑器表示不了的字符，换一个条目吧。");
						return;
					}
					insertPrompt(mention + " ", "已引用 " + mention);
				},
				[cwd, insertPrompt],
			);

			/**
			 * 树里点「源码」：开一个选行视图标签，把文件内容拉下来按行渲染。
			 *
			 * 多个文件可以同时开着 —— 每个标签各记各的行区间和「带行内容」勾选，
			 * 上头的标签条负责来回切。
			 */
			/** `line` 是搜索命中带来的 1 基行号：带了就让编辑器打开后落在那一行。 */
			const openSnippet = useCallback((entry, line) => openLocal(entry, "code", line), [openLocal]);

			/*
				树上的键盘导航。监听挂在 window 上：树行是普通 div（不接焦点），要让它们收焦点
				就得每次先点一下再按键，手感很别扭。所以改成「只要焦点不在输入类元素里就接管
				方向键」—— 在输入框 / 编辑器里打字时完全不插手。
			*/
			useEffect(() => {
				const onKey = (event) => {
					const active = document.activeElement;
					const typing =
						active !== null &&
						active !== undefined &&
						(active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT" || active.isContentEditable === true);
					if (event.altKey === true || event.ctrlKey === true || event.metaKey === true) return;
					if (typing === true) return;
					const host = treeRef.current;
					/* 切到「源码」页签时树不渲染，这里自然就空了；offsetParent 再兜一层，防它只是被藏起来。 */
					if (host === null || host === undefined || host.offsetParent === null) return;
					/*
						可见行来自渲染时的快照（treeRowsRef），不再每次按键 querySelectorAll。
						路径里可能出现引号（非 Windows 的文件名），这里只是属性选择器，转义一下即可。
					*/
					const store = treeRowsRef.current;
					const paths = store.paths;
					if (paths.length === 0) return;
					const rowSelector = (one) => '[data-path="' + String(one).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]';
					const scrollTo = (one) => {
						const element = host.querySelector(rowSelector(one));
						if (element !== null && typeof element.scrollIntoView === "function") element.scrollIntoView({ block: "nearest" });
					};
					const here = cursor === null ? -1 : (store.index.get(cursor) ?? -1);
					const go = (next) => {
						const at = Math.max(0, Math.min(paths.length - 1, next));
						setCursor(paths[at]);
						scrollTo(paths[at]);
					};
					/* 光标还没落过：↓ 从第一行走起、↑ 从最后一行倒着走，一按就有反应。 */
					if (event.key === "ArrowDown") {
						event.preventDefault();
						go(here < 0 ? 0 : here + 1);
						return;
					}
					if (event.key === "ArrowUp") {
						event.preventDefault();
						go(here < 0 ? paths.length - 1 : here - 1);
						return;
					}
					if (event.key === "Home") {
						event.preventDefault();
						go(0);
						return;
					}
					if (event.key === "End") {
						event.preventDefault();
						go(paths.length - 1);
						return;
					}
					if (here < 0) return;
					const path = paths[here];
					const info = store.info.get(path);
					const isDir = info !== undefined && info.kind === "directory";
					const entry = { path, name: info === undefined ? "" : info.name, kind: isDir === true ? "directory" : "file" };
					if (event.key === "Enter") {
						event.preventDefault();
						if (isDir === true) toggle(path);
						else void openFile(entry);
						return;
					}
					if (event.key === "ArrowRight") {
						/* 文件没有「展开」这回事，别白吃掉这个键。 */
						if (isDir !== true) return;
						event.preventDefault();
						if (expanded.has(path) !== true) toggle(path);
						return;
					}
					if (event.key === "ArrowLeft") {
						event.preventDefault();
						/* 展开着的目录先收起；已经收着的（或者本来就是个文件）就往上跳到它爹那儿。 */
						if (isDir === true && expanded.has(path) === true) {
							toggle(path);
							return;
						}
						const parent = parentOf(path);
						if (parent === path || store.index.has(parent) !== true) return;
						setCursor(parent);
						scrollTo(parent);
						return;
					}
					if (event.key === "F2") {
						event.preventDefault();
						/* 项目目录没有「改名」—— F2 也走改备注，和右键菜单保持一致。 */
						if (isProjectDir(entry) === true) {
							setEditIsNote(true);
							setEditName(projectNote(String(entry.name)));
						} else if (isStructurePath(entry) === true) {
							/* 结构层连输入框都不开：那些名字是平台认的，和右键菜单同一条规矩。 */
							setNotice("这是工程的结构层（apis / databases / pages 及其下级），名字不能改。");
							return;
						} else {
							setEditIsNote(false);
							setEditName(String(entry.name));
						}
						setEditPath(path);
						return;
					}
					if (event.key === "Delete") {
						event.preventDefault();
						void removeEntry(entry);
					}
				};
				window.addEventListener("keydown", onKey);
				return () => window.removeEventListener("keydown", onKey);
			}, [cursor, expanded, toggle, openFile, removeEntry, dir]);

			/**
			 * 内容搜索里点一条命中：在面板自己的源码页签打开，并落在那一行。
			 *
			 * 这里开的是 `"edit"`（CodeMirror 那个形态）而不是 `"code"`（选行视图）：
			 * 选行视图是用来「引用某几行」的，行是它自己渲染的，接不了「滚到第 N 行」；
			 * 编辑器分片从 0.2.0 起认 `line` 参数。看命中行本来也需要语法高亮。
			 */
			const openGrepHit = useCallback((entry, line) => openLocal(entry, "edit", line), [openLocal]);

			/** 关掉一个源码标签，顺手把当前标签挪到还开着的邻居上。 */
			const closeShot = useCallback(
				(path) => {
					const at = shots.findIndex((shot) => shot.path === path);
					if (at < 0) return;
					const next = shots.filter((shot) => shot.path !== path);
					setShots(next);
					setShotAt((cur) => {
						if (next.length === 0) return -1;
						if (at < cur) return cur - 1;
						if (at === cur) return Math.min(at, next.length - 1);
						return cur;
					});
				},
				[shots],
			);

			/** 一次收掉所有源码标签。 */
			const closeAllShots = useCallback(() => {
				setShots([]);
				setShotAt(-1);
				setSelected(null);
			}, []);

			/**
			 * 把选行视图里选中的行区间引成 `@文件 L起-止`。
			 *
			 * 勾了「带行内容」就把这几行的原文一起贴成代码块 —— 只给行号的话，
			 * 官方引用芯片投喂的是整份文件，AI 得自己数行，常常数不准。
			 */
			const insertRange = useCallback(() => {
				if (snippet === null || snippet.status !== "ready") return;
				if (cwd === "") {
					setNotice("还不知道当前会话的工作目录，暂时无法生成引用。");
					return;
				}
				const text = rangePromptText(snippet, cwd);
				if (text === undefined) {
					setNotice("这个路径表达不成引用（工作区根，或路径名里有编辑器表示不了的字符）。");
					return;
				}
				const lo = Math.min(snippet.anchor, snippet.focus);
				const hi = Math.max(snippet.anchor, snippet.focus);
				const range = lo === hi ? "L" + lo : "L" + lo + "-" + hi;
				const mention = formatMention(relativeUnder(cwd, snippet.path), false) ?? "";
				insertPrompt(text, "已引用 " + mention + " " + range + (snippet.withBody === true ? "（连行内容）" : ""));
			}, [snippet, cwd, insertPrompt]);

			/** 把选行视图里这个文件交给官方预览器，并滚到选区的起始行。 */
			const previewFile = useCallback(() => {
				if (snippet === null) return;
				const at = Math.min(snippet.anchor, snippet.focus);
				const target = { path: snippet.path, name: snippet.name };
				setSnippet(null);
				/* 预览是交给官方预览器的，面板这边退回文件树等用户继续挑。 */
				setView("tree");
				void openFile(target, at);
			}, [snippet, openFile]);

			/*
				把一个节点下面**带明细的**错误攒成一份清单。

				单元节点自带 issues（host 扫描时顺手挂上的，它的 errors 就是自己那几条），
				直接用。聚合节点自己不带明细 —— 它的 errors 是子孙的和，每个子孙各带一份、
				再往聚合上抄一遍就重复了 —— 所以按路径前缀从扁平的 pushMap 里捞子孙的。
				pushMap 已经是整棵树的快照，不必再问 host 一趟。
			*/
			/*
				聚合节点的明细索引：`dir -> 该目录下所有子孙单元的 issues`。

				原来是每次渲染都对整张 pushMap 走一遍（目录节点各一次），几千个单元时
				光是算 ✗ 提示就把渲染拖慢了。索引只跟 pushMap 这一份快照绑定 ——
				以 Map 本身当 WeakMap 的键，pushMap 换新对象才重建。
			*/
			const badIndexCache = new WeakMap();
			function badIndexFor(map) {
				const hit = badIndexCache.get(map);
				if (hit !== undefined) return hit;
				const units = [];
				const dirs = new Set();
				for (const item of map.values()) {
					const dir = String(item.dir ?? "");
					if (item.aggregate === true) {
						dirs.add(dir);
						continue;
					}
					if (String(item.relPath ?? "") === "") continue;
					if (Array.isArray(item.issues) === true && item.issues.length > 0) units.push({ dir, issues: item.issues });
				}
				const index = new Map();
				for (const dir of dirs) {
					const merged = [];
					for (const unit of units) {
						if (isUnder(unit.dir, dir) === true) merged.push(...unit.issues);
					}
					if (merged.length > 0) index.set(dir, merged);
				}
				badIndexCache.set(map, index);
				return index;
			}

			function badIssuesOf(node) {
				if (node.aggregate !== true) return Array.isArray(node.issues) ? node.issues : [];
				return badIndexFor(pushMap).get(String(node.dir ?? "")) ?? [];
			}

			/**
			 * ✗N 的悬停提示：直接写清楚是哪个文件、哪条规则 —— 这就是用户看到 ✗ 之后
			 * 要问的那句话，不该逼他逐个目录右键去试。
			 */
			function badIssuesTitle(node, issues) {
				const errors = Number(node.errors ?? 0);
				const warns = Number(node.warns ?? 0);
				const lines = [
					(node.aggregate === true ? "这个目录下面有 " : "这个单元有 ") + errors + " 个错误" +
						(warns > 0 ? "、" + warns + " 个警告" : "")
				];
				const shown = issues.slice(0, 10);
				if (shown.length > 0) lines.push("");
				for (const issue of shown) {
					lines.push(
						relativeUnder(String(node.dir ?? ""), String(issue.path ?? "")) +
							(Number(issue.line ?? 0) > 0 ? ":" + issue.line : "") +
							"  " +
							String(issue.rule ?? "")
					);
				}
				if (issues.length > shown.length) lines.push("…还有 " + (issues.length - shown.length) + " 条");
				if (issues.length < errors) lines.push("（明细太多，这里只列了一部分）");
				lines.push("");
				lines.push("点一下看明细");
				return lines.join("\n");
			}

			/**
			 * 点徽章上的 ✗N：把这份明细直接送进「校验」页签。
			 *
			 * 页签的每一行本来就能点开、能跳到文件那一行，所以这里只要把 issues 拼好 ——
			 * 用户不必先猜是哪个目录有问题、再右键「推送前校验」。
			 */
			function openBadIssues(node) {
				const issues = badIssuesOf(node);
				if (issues.length === 0) {
					/* 明细被预算截掉了（或这轮扫描没挂上），退回老办法：现场算那个目录。 */
					const target = String(node.dir ?? "");
					if (target !== "") void runLint(target);
					return;
				}
				setLint({
					dir: String(node.dir ?? ""),
					kind: "",
					/* 徽章只标错误，所以这里也只有错误 —— 把总数一并带上，摘要那行才不撒谎。 */
					issues: issues,
					errors: Number(node.errors ?? 0),
					warns: Number(node.warns ?? 0),
					from: "badge",
					relPath: String(node.relPath ?? "")
				});
				setView("lint");
			}

			/** 递归渲染某一层。返回数组，交给父层展开。 */
			/*
				推送状态徽章。只有 host 扫描认得这个目录（pages / apis / databases
				里带 page.json 或 meta.json）才显示，别的目录返回 null，树保持干净。
			*/
			function renderPushBadge(path) {
				const node = pushMap.get(pathKey(path));
				/* 值是 null 也算没有：扫描中途清过账的极短窗口里可能落到这一步。 */
				if (node === undefined || node === null) return null;
				const pushed = node.status === "pushed";
				/*
					pushable === false：目录里有 page.json / meta.json，但缺 uuid / id（或
					JSON 坏到读不出来），平台定位不到它 —— 这种连账都记不了，也就永远没法
					标记为已推送，徽章得是另一种颜色，别让人以为点一下就能推。
				*/
				const usable = node.pushable !== false;
				/* 两个目录同一个 uuid（复制页面时没换 uuid）：账本只有一个键，谁都不准。 */
				const dup = node.duplicate === true;
				/*
					「待平台建页」：uuid 是插件造的，平台那边还没有这一页。推送上去大概率
					失败或建出空页，优先说清楚 —— 它比「待推送」更值得被看见。
				*/
				const pending = node.platformPending === true;
				/*
					平台层：用户点过「检查平台」之后才有。只对「本地已推送」的单元有意义
					—— 本地还有未推改动时，橙色那个徽章已经说明问题了。
					脚本只报「不一致」，不猜方向：本地账本 clean + 不一致 = 平台改过。
				*/
				/*
					没点过「检查平台」时 platformDiff 是 null，这里必须落成 undefined ——
					写成 `platformDiff === null ? null : ...` 会让 platform 变成 null，
					后面 `platform !== undefined && platform.status` 就会在读 null 的
					status 上抛异常，整片面板白屏（客户当场撞到过）。
				*/
				const platform = platformDiff === null ? undefined : platformDiff.get(String(node.relPath ?? ""));
				const platformChanged = platform !== undefined && platform !== null && platform.status === "changed" && pushed === true;
				const title =
					(dup === true
						? "和另一个页面 / 接口用了同一个 uuid —— 只能留一个，删掉多余那个目录（面板不参与记账）"
						: pending === true
							? "平台还没有这一页（uuid 是插件新建时生成的）—— 先在平台把页面建出来，再推内容"
							: platformChanged === true
								? "本地已推送，但平台上的内容与本地不一致" +
									(platform.files !== undefined && platform.files.length > 0 ? "（" + platform.files.join("、") + "）" : "") +
									"—— 本地没改过就是平台上改过：点『拉取这个页面』把平台版本取回来"
								: usable === false
									? "缺 uuid / id，平台定位不到这个单元"
									: pushed === true
										? "已推送"
										: "待推送") +
					(node.aggregate === true
						? "（聚合节点：" + String(node.relPath ?? "") + "）"
						: "（" + String(node.scope ?? "") + "：" + String(node.name ?? "") + "）") +
					(usable === true ? "，右键可标记已推送" : "，先在「推送前校验」里看问题");
				/*
					徽章上**带字**。光摆一个 ✔ / ● / ✗，得先知道这三个符号各自什么意思才看得懂；
					而「已推送 / 待推送 / 定位不到」本来就在悬停提示里写着，直接摆出来更省事。
					颜色照旧 —— 扫一眼找橙色的那几行，仍然是最快的用法。
				*/
				const mark = dup === true ? "⚠" : pending === true ? "◷" : platformChanged === true ? "⟳" : usable === false ? "✗" : pushed === true ? "✔" : "●";
				const word = dup === true ? "重复 uuid" : pending === true ? "待平台建页" : platformChanged === true ? "平台已改" : usable === false ? "定位不到" : pushed === true ? "已推送" : "待推送";
				const badge = h(
					"span",
					{
						style:
							dup === true
								? CSS.badgeError
								: pending === true
									? CSS.badgePending
									: platformChanged === true
										? CSS.badgePlatform
										: usable === false
											? CSS.badgeBroken
											: pushed === true
												? CSS.badgeOk
												: CSS.badgeDirty,
						title
					},
					mark + " " + word
				);
				/*
					顺带把校验结果标出来。**只标错误，不标警告** —— 真项目量过：2179 个
					单元里 1236 个会命中 no-return 那条警告（平台容忍 `return '成功'` 这种
					非对象返回），全标出来就是满屏黄标，等于没有信息量。警告留在「校验」
					页签里看，徽章只回答「这个单元推送会不会挂」。
				节点上还带着错误明细（host 扫描时顺手挂的），所以 ✗N 能把「哪个文件、
					哪条规则」直接写进悬停提示，点一下还能摊开成清单 —— 光给一个数字，
					用户看完不知道该从哪下手。
					node.linted === false 表示这个单元这一轮没算过（不是页面/API 目录，或者
					明细预算用完了），这时不显示校验状态，免得把「没算过」显示成「没问题」。
				*/
				/*
					「待推送」旁边直接给一个推送按钮。

					以前只能右键翻菜单才找得到「推送这个页面」，盯着满屏橙色徽章的人
					第一反应就是往徽章上点 —— 那就让徽章旁边能点。

					只给**真正的推送单元**（page / api）挂：聚合节点（`aggregate: true`，
					比如 `pages`、一个分组目录）自己没有 uuid / id，`startUnit` 也拒收
					`scope` 不是 page / api 的节点，摆一个点了没反应的按钮没有意义。
				*/
				/* 正在推 / 拉这一行时，按钮就地变成「推送中…」—— 不然点下去到脚本跑完之间毫无反馈。 */
				const busy = busyUnit !== "" && busyUnit === String(node.dir ?? "");
				const inlinePush =
					usable === true && pushed !== true && node.aggregate !== true
						? h(
								"button",
								{
									type: "button",
									disabled: busy,
									style: busy ? Object.assign({}, CSS.pushInline, { opacity: 0.55, cursor: "default" }) : CSS.pushInline,
									title: busy
										? "正在推送，等这次跑完"
										: "推送到服务器：" +
											(node.scope === "api" ? "API" : "页面") +
											"「" +
											String(node.name ?? node.target ?? "") +
											"」",
									onClick: (event) => {
										/* 别让点击冒泡到行上（那会触发展开/收起）。 */
										event.stopPropagation();
										if (busy === true) return;
										/*
											这个按钮本身就已经是「确认推送」—— 用户点它就是要推，再问一遍
											等于让人点两次。所以直接带 `confirmed: true` 过去。右键菜单那条
											路仍然保留确认（那儿是翻菜单顺手点的，误触代价更高）。
										*/
										void startUnit(node, "push", true);
									}
								},
								busy === true ? "推送中…" : "推送"
							)
						: null;
				const errors = node.linted === true ? Number(node.errors ?? 0) : 0;
				const badIssues = errors === 0 ? [] : badIssuesOf(node);
				const pieces = [badge];
				if (inlinePush !== null) pieces.push(inlinePush);
				if (errors > 0) {
					/*
						把「哪个文件」摊在提示里，并且让这一小块能点开看明细 —— 只写一个数字
						的话，用户看着 ✗1 完全不知道该从哪下手（这正是他提的那句话）。
					*/
					pieces.push(
						h(
							"span",
							{
								style: Object.assign({}, CSS.badgeError, { cursor: "pointer" }),
								title: badIssuesTitle(node, badIssues),
								onClick: (event) => {
									/* 别让点击冒泡到行上（那会触发展开/收起）。 */
									event.stopPropagation();
									openBadIssues(node);
								}
							},
							"校验 ✗" + errors
						)
					);
				}
				if (pieces.length === 1) return badge;
				return h("span", { style: CSS.badgeGroup }, pieces);
			}

			/*
				工作区根那一层的「项目目录」：目录名就是低代码项目在服务器上的 uuid
				（32 位十六进制）。**只认根的直接子目录** —— 更深几层就算名字碰巧长这样，
				也只是普通目录，照旧给「重命名」。

				名字后面还可能挂一段 `@主机-端口`：项目 uuid 只在一台服务器内唯一，
				两台服务器上撞了同名工程时，后到的那个目录带后缀（scaffold/utils.js 的
				`resolveProjectDir` 写的）。带后缀的照样算项目目录，只是备注、推送账、
				结构层判断都按完整目录名走，两个服务器各记各的。
			*/
			const PROJECT_DIR_RE = /^[0-9a-f]{32}(?:@[A-Za-z0-9._-]+)?$/i;
			/* 服务器文件夹名 —— 和 `scaffold/utils.js` 的 serverKey() 同一个字符集（`1.2.3.4-28080`）。 */
			const SERVER_DIR_RE = /^[A-Za-z0-9._-]+$/;

			/** 工作区根那一层「装项目的文件夹」：里面各台服务器各一个。 */
			function isServerDir(entry) {
				if (entry === null || typeof entry !== "object" || entry.kind !== "directory") return false;
				const root = String(dir ?? "").replace(/[\\/]+$/, "");
				if (root === "" || parentOf(entry.path) !== root) return false;
				const name = String(entry.name);
				/* 32 位 uuid 那一层是项目目录本身，不是服务器文件夹。 */
				return PROJECT_DIR_RE.test(name) !== true && SERVER_DIR_RE.test(name) === true;
			}

			function isProjectDir(entry) {
				if (entry === null || typeof entry !== "object" || entry.kind !== "directory") return false;
				if (PROJECT_DIR_RE.test(String(entry.name)) !== true) return false;
				/* 两边都去掉尾部分隔符再比：工作区根带没带尾巴，这里不该有差别。 */
				const root = String(dir ?? "").replace(/[\\/]+$/, "");
				if (root === "") return false;
				const parent = parentOf(entry.path);
				/* 老结构：根的直接子目录。 */
				if (parent === root) return true;
				/*
					新结构：`<根>/<服务器文件夹>/<uuid>/`。
					父目录必须是根的直接子目录、且长得像服务器文件夹（不是另一个 uuid）。
				*/
				if (parentOf(parent) !== root) return false;
				const serverName = baseNameOf(parent);
				return SERVER_DIR_RE.test(serverName) === true && PROJECT_DIR_RE.test(serverName) !== true;
			}

			/*
				项目目录里的「结构层」：这些名字本身就是平台身份，改了推送 / 拉取 / 同步就对不上号。
				   1. 项目目录下的 apis / databases / pages 三个固定目录；
				   2. databases 里面的一切 —— 库名是库标识，表文件名是表名（表 JSON 里
				      `mcTable.tableName` 与它对齐）。
				为什么 apis / pages 的**子目录**不在里面：那边的身份记在 `meta.json` 的 `id` /
				`page.json` 的 `uuid` 上，目录名只是显示名，改名不会错位。
			*/
			const STRUCTURE_DIRS = new Set(["apis", "databases", "pages"]);
			function isStructurePath(entry) {
				if (entry === null || typeof entry !== "object") return false;
				const root = String(dir ?? "").replace(/[\\/]+$/, "");
				const full = String(entry.path ?? "").replace(/[\\/]+$/, "");
				if (root === "" || full.length <= root.length + 1) return false;
				if (full.slice(0, root.length).toLowerCase() !== root.toLowerCase()) return false;
				const sep = full[root.length];
				if (sep !== "\\" && sep !== "/") return false;
				const parts = full.slice(root.length + 1).split(/[\\/]+/).filter((part) => part !== "");
				/*
					项目目录可能在根下（老结构），也可能在 `<服务器文件夹>/` 下（新结构）。
					`base` 就是项目目录那一段的下标。
				*/
				let base = 0;
				if (PROJECT_DIR_RE.test(parts[0]) !== true) {
					if (SERVER_DIR_RE.test(parts[0]) !== true) return false;
					base = 1;
				}
				if (parts.length < base + 2 || PROJECT_DIR_RE.test(parts[base]) !== true) return false;
				const zone = parts[base + 1].toLowerCase();
				if (parts.length === base + 2) return STRUCTURE_DIRS.has(zone);
				return zone === "databases";
			}

			/** 当前绑定档案的项目清单里，这个 uuid 的备注名（没有备注就是空串）。 */
			function projectNote(uuid) {
				const conf = config;
				if (conf === null || conf.binding === null || typeof conf.binding !== "object") return "";
				const serverId = String(conf.binding.serverId ?? "");
				if (serverId === "" || Array.isArray(conf.servers) !== true) return "";
				const chosen = conf.servers.find((item) => item !== null && typeof item === "object" && item.id === serverId);
				if (chosen === undefined || Array.isArray(chosen.projects) !== true) return "";
				const hit = chosen.projects.find(
					(item) => item !== null && typeof item === "object" && String(item.uuid ?? "") === uuid,
				);
				return hit === undefined ? "" : String(hit.name ?? "");
			}

			/**
			 * 服务器档案的备注名：按目录名（`scaffold/utils.js` 的 serverKey）反查。
			 *
			 * 目录名只能是 `主机-端口` 这种能当文件名的东西，而用户在档案里给它起了
			 * 更好认的名字（「本地测试」「正式服」）—— 树上优先显示那个，悬停提示再给
			 * 真实目录名。没有备注就照旧显示目录名。
			 */
			function serverNote(name) {
				const conf = config;
				if (conf === null || typeof conf !== "object" || Array.isArray(conf.servers) !== true) return "";
				const hit = conf.servers.find(
					(item) => item !== null && typeof item === "object" && serverDirKeyOf(String(item.serverUrl ?? "")) === name
				);
				return hit === undefined ? "" : String(hit.label ?? "").trim();
			}

			/** 和 `scaffold/utils.js` 的 serverKey() 对齐：`http://1.2.3.4:28080` → `1.2.3.4-28080`。 */
			function serverDirKeyOf(serverUrl) {
				const raw = String(serverUrl ?? "").trim();
				if (raw === "") return "unknown";
				const hostPort = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "").split("/")[0];
				const dotted = hostPort.replace(/:(\d+)$/, "-$1");
				return dotted.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown";
			}

			/** 文件树里这一行显示什么：项目目录优先显示备注，服务器文件夹优先显示档案名，其余照旧。 */
			function entryLabel(entry) {
				if (isProjectDir(entry) === true) {
					const note = projectNote(String(entry.name));
					return note === "" ? String(entry.name) : note;
				}
				if (isServerDir(entry) === true) {
					const note = serverNote(String(entry.name));
					if (note !== "") return note;
				}
				return String(entry.name);
			}

			/**
			 * 「最后一个层级」的文件夹按类型上色：API 橙、页面绿、库蓝。
			 *
			 * 判据优先用推送状态里认出来的单元（有 `page.json` 的算页面、有 `meta.json`
			 * 且有 id 的算 API，分组目录两者都没有 —— 不会跟着变色）；`databases` 底下
			 * 没有清单文件，按「zone 段之后正好一层」认库目录。
			 */
			/*
				文件夹图标本身用 emoji 画（📁），emoji 的颜色是字体自带的，写 color 改不动。
				要「图标变色」就只能换一个能被 CSS 上色的形状：用 SVG 当遮罩，底色由
				backgroundColor 给 —— 形状还是文件夹，颜色跟着类型走。
			*/
			function folderIconStyle(color) {
				return {
					display: "inline-block",
					width: "15px",
					height: "15px",
					/* 色值已经按主题挑过（tintColor），这里直接用。 */
					backgroundColor: color,
					WebkitMaskImage: FOLDER_MASK_URL,
					maskImage: FOLDER_MASK_URL,
					WebkitMaskSize: "contain",
					maskSize: "contain",
					WebkitMaskRepeat: "no-repeat",
					maskRepeat: "no-repeat",
					WebkitMaskPosition: "center",
					maskPosition: "center",
					verticalAlign: "-2px",
				};
			}

			/* 图标悬停提示用：这一级是接口 / 页面 / 库。 */
			/* 图标悬停提示用：这一级是接口 / 页面 / 库。 */
			function tintName(kind) {
				if (kind === "api") return " API";
				if (kind === "page") return "页面";
				if (kind === "db") return "数据库";
				return "目录";
			}

			/*
				染色按「离最后一层几层」分档（用户画图说明的层级）：
				- 最后一层（自己就是推送单元、底下没有别的单元）：只染图标；
				- 倒数第二层（底下全是最后一层单元、再往下就到底）：只加粗，不上色；
				- 更上面的分组（比如 apis 下的 `Bom物料`）：保持正常 —— 满屏彩色反而难读。
				判断「有没有下一层」得拿 pushMap 全表算一遍，树每渲染一行都算太慢，所以缓存。
			*/
			function unitTints() {
				const cache = leafParentRef.current;
				if (cache.for === pushMap) return cache.tint;
				const childrenOf = new Map();
				for (const item of pushMap.values()) {
					if (item === null || typeof item !== "object" || typeof item.dir !== "string" || item.dir === "") continue;
					const parent = parentOf(item.dir);
					if (parent === "") continue;
					const parentKey = pathKey(parent);
					const list = childrenOf.get(parentKey);
					if (list === undefined) childrenOf.set(parentKey, [item]);
					else list.push(item);
				}
				/* 返回类型（api / page），色值到渲染时再按主题取。 */
				const unitKind = (item) => {
					if (item.pushable !== true || item.aggregate === true) return "";
					if (item.scope === "api") return "api";
					if (item.scope === "page") return "page";
					return "";
				};
				const leaves = new Map();
				/* 倒数第二层只需要「是不是」这一个信息 —— 用户后来把字体颜色取消了，只留加粗。 */
				const parents = new Set();
				for (const item of pushMap.values()) {
					const kind = unitKind(item);
					if (kind === "" || typeof item.dir !== "string" || item.dir === "") continue;
					const key = pathKey(item.dir);
					if (childrenOf.has(key) !== true) leaves.set(key, kind);
				}
				for (const [key, list] of childrenOf) {
					const tinted = list.filter((item) => unitKind(item) !== "");
					if (tinted.length === 0) continue;
					/* 只有「底下全是最后一层单元」才算倒数第二层。 */
					if (tinted.every((item) => childrenOf.has(pathKey(item.dir)) !== true) !== true) continue;
					parents.add(key);
				}
				leafParentRef.current = { for: pushMap, tint: { leaves, parents } };
				return leafParentRef.current.tint;
			}

			function unitTint(entry) {
				const none = { kind: "", bold: false };
				if (entry === null || typeof entry !== "object" || entry.kind !== "directory") return none;
				const key = pathKey(entry.path);
				const tints = unitTints();
				const kind = tints.leaves.get(key);
				if (kind !== undefined) return { kind, bold: false };
				/* 倒数第二层不染色，只加粗：彩色满屏反而更难读。 */
				if (tints.parents.has(key) === true) return { kind: "", bold: true };
				const rel = relativeUnder(dir, entry.path);
				if (rel === "") return none;
				const parts = rel.split(/[\\/]/);
				for (let index = 0; index < parts.length; index += 1) {
					if (parts[index] !== "databases") continue;
					if (parts.length === index + 2) return { kind: "db", bold: false };
					break;
				}
				return none;
			}

			/*
				这一轮渲染的可见行（depth-first 顺序）。renderLevel 递归往里 push，
				渲染结束后连同行信息一起塞进 treeRowsRef —— 键盘导航只读这份快照。
			*/
			const treePaths = [];
			const treeInfo = new Map();

			function renderLevel(path, depth) {
				const node = nodes.get(path);
				const rows = [];
				/*
					新建的输入行落在地层最前面 —— 在哪个目录上右键，输入框就长在那个目录
					的子项位置，一眼能看出文件会建到哪（顶部工具条那种全局入口容易搞错）。
				*/
				if (newAt !== null && newAt.parent === path) {
					rows.push(
						h(
							"div",
							{ key: path + "|new", style: Object.assign({}, CSS.row, { paddingLeft: 12 + depth * 14, gap: 6 }) },
							h("span", { style: { opacity: 0.85 } }, newAt.kind === "directory" ? "📁" : "📄"),
							h("input", {
								style: CSS.toolInput,
								value: newName,
								autoFocus: true,
								placeholder: newAt.kind === "page" ? "新页面目录名（会生成四件套）" : newAt.kind === "directory" ? "新文件夹名" : "新文件名",
								onChange: (event) => setNewName(event.target.value),
								onKeyDown: (event) => {
									if (event.key === "Enter") void submitNew();
									else if (event.key === "Escape") {
										setNewAt(null);
										setNewName("");
									}
								},
							}),
							h(
								"button",
								{ type: "button", style: CSS.miniButton, onClick: () => void submitNew() },
								"创建",
							),
							h(
								"button",
								{
									type: "button",
									style: CSS.miniButton,
									onClick: () => {
										setNewAt(null);
										setNewName("");
									},
								},
								"取消",
							),
						),
					);
				}
				/*
					不再有「读取失败」这种整层替换：只要有条目（哪怕是上一次的旧条目）就照常
					摆出来，新的清单回来再替换。一层都没读到之前只显示上面的新建输入行。
				*/
				const entries = node !== undefined && Array.isArray(node.entries) ? node.entries : [];
				if (entries.length === 0) return rows;
				for (const entry of entries) {
					const isDir = entry.kind === "directory";
					/* 正在改这一条：整行换成输入框，改完或取消再退回普通行。 */
					if (editPath === entry.path) {
						/* 同一个输入框干两份活：改名（动磁盘上的文件名）或改项目备注（只动配置）。 */
						const isNote = editIsNote === true;
						const confirmEdit = () => {
							if (isNote === true) void submitNote(entry);
							else void submitRename(entry);
						};
						const cancelEdit = () => {
							setEditPath(null);
							setEditIsNote(false);
						};
						rows.push(
							h(
								"div",
								{ key: entry.path, style: Object.assign({}, CSS.row, { paddingLeft: 12 + depth * 14, gap: 6 }) },
								h("span", { style: { opacity: 0.85 } }, isDir === true ? "📁" : "📄"),
								h("input", {
									style: CSS.toolInput,
									value: editName,
									autoFocus: true,
									placeholder:
										isNote === true ? "项目备注（留空 = 显示 uuid）" : isDir === true ? "文件夹名" : "文件名",
									onChange: (event) => setEditName(event.target.value),
									onKeyDown: (event) => {
										if (event.key === "Enter") confirmEdit();
										else if (event.key === "Escape") cancelEdit();
									},
								}),
								h("button", { type: "button", style: CSS.miniButton, onClick: confirmEdit }, "确定"),
								h("button", { type: "button", style: CSS.miniButton, onClick: cancelEdit }, "取消"),
							),
						);
						continue;
					}
					const isOpen = isDir === true && expanded.has(entry.path);
					const isSelected = selected !== null && selected === entry.path;
					/* 叶子目录染文件夹图标、它的父目录染名字（见 unitTint 的注释）。 */
					const tint = unitTint(entry);
					const rowStyle = Object.assign({}, CSS.row, { paddingLeft: 12 + depth * 14 });
					if (isSelected === true) {
						rowStyle.background = "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14))";
						rowStyle.borderRadius = 4;
					}
					/*
						拖着东西悬在这一行上时，落点目录是它自己（目录）或者它的父目录（文件）。
						高亮永远画在目录行上，所以拖到文件上会看到它所在的文件夹被圈出来。
					*/
					const dropTarget = isDir === true ? entry.path : parentOf(entry.path);
					if (dragOver !== "" && dragOver === dropTarget) {
						rowStyle.outline = "1px dashed var(--dsw-alias-border-l2, rgba(128,128,128,.55))";
						rowStyle.outlineOffset = "-1px";
						rowStyle.borderRadius = 4;
					}
					/* 键盘光标那条竖线走 boxShadow（单独一个属性，不会和上面的 outline 打架）。 */
					if (cursor !== null && cursor === entry.path) {
						rowStyle.boxShadow = "inset 2px 0 0 0 var(--dsw-alias-brand-primary, #4c8dff)";
					}
					/* 登记进可见行快照：顺序就是这条 push 的顺序（见 renderLevel 的递归）。 */
					treePaths.push(entry.path);
					treeInfo.set(entry.path, {
						kind: isDir === true ? "directory" : "file",
						name: String(entry.name)
					});
					rows.push(
						h(
							"div",
							{
								key: entry.path,
								title: entry.path,
								/* 键盘导航靠这三个属性从 DOM 反查「这一行是什么」，省得再回 nodes 里翻一遍。 */
								"data-path": entry.path,
								"data-kind": isDir === true ? "directory" : "file",
								"data-name": String(entry.name),
								style: rowStyle,
								draggable: true,
								onDragStart: (event) => {
									dragPathRef.current = entry.path;
									setDragOver("");
									/* 拖拽必须带点数据，否则 Firefox 直接不开始拖。 */
									event.dataTransfer.setData("text/plain", entry.path);
									event.dataTransfer.effectAllowed = "move";
								},
								onDragEnd: () => {
									dragPathRef.current = null;
									setDragOver("");
								},
								/*
									拖到这一行上。dragover 里读不到 dataTransfer（浏览器只在 drop 时
									才让读），所以只看 dragPathRef 里有没有东西。
								*/
								onDragOver: (event) => {
									if (dragPathRef.current === null) return;
									event.preventDefault();
									event.stopPropagation();
									event.dataTransfer.dropEffect = "move";
									if (dragOver !== dropTarget) setDragOver(dropTarget);
								},
								onDragLeave: () => {
									setDragOver((prev) => (prev === dropTarget ? "" : prev));
								},
								onDrop: (event) => {
									const src = dragPathRef.current;
									if (src === null) return;
									event.preventDefault();
									event.stopPropagation();
									void moveEntry(src, dropTarget);
								},
								onClick: () => {
									/* 「移动到…」模式下，点哪儿就是搬到哪儿。 */
									if (moveList !== null) {
										void moveEntry(moveList, dropTarget);
										return;
									}
									if (isDir === true) {
										toggle(entry.path);
										return;
									}
									/*
										点文件默认看源码：官方预览器会把 HTML / Markdown 渲染成页面，
										想看代码还得再点一次「源码」。唯一例外是页面里的 index.html ——
										本地这份只是导出的镜像，渲染不出平台组件，只能去平台自己的预览页。
									*/
									if (pageProjectOf(entry.path, dir) !== "") void openFile(entry);
									else void openSnippet(entry);
								},
								/* 右键出菜单：新建 / 重命名 / 删除。落点就是右键点中的那一条。 */
								onContextMenu: (event) => {
									event.preventDefault();
									event.stopPropagation();
									openMenu(event, entry);
								},
							},
							h("span", { style: { width: 10, textAlign: "center", opacity: 0.7 } }, isDir === true ? (isOpen === true ? "▾" : "▸") : ""),
							/* 最后一层：图标按类型染色（emoji 改不了色，换成遮罩形状）；其余仍是 📁。 */
							tint.kind === ""
								? h("span", { style: { opacity: 0.85 } }, isDir === true ? "📁" : "📄")
								: h("span", { style: folderIconStyle(tintColor(tint.kind)), title: "这一级是" + tintName(tint.kind) }),
							/*
								项目目录显示备注（没备注才显示 uuid）；真实 uuid 悬停可见 ——
								整行的 title 是 `entry.path`，最后一段就是它。

								字体颜色：只有「叶子单元的父目录」染色，叶子自己的名字保持正常色
								（用户原话：「最后一级的是前面文件夹图标的颜色修改，字体颜色恢复
								正常颜色；倒数第二级的字体颜色保留」）。
							*/
							h(
								"span",
								{
									style: Object.assign(
										{ overflow: "hidden", textOverflow: "ellipsis" },
										/* 倒数第二层只加粗、不上色（用户原话：「字体不用显示颜色，字体加粗就行了」）。 */
										tint.bold === true ? { fontWeight: 600 } : {},
									),
								},
								entryLabel(entry),
							),
							renderPushBadge(entry.path),
							h("span", { style: { flex: 1, minWidth: 0 } }),
							/* 只有文件能选行：打开选行视图，拖选一个行区间后只引那几行。 */
						isDir === true
							? null
							: h(
									"button",
									{
										type: "button",
										style: CSS.refButton,
										title: "在面板里看这个文件的源码（官方预览会把 HTML / Markdown 渲染成页面，要看代码点这个）：" + entry.path,
										onClick: (event) => {
											/* 行本身也绑了点击（目录展开 / 文件打开），这里必须掐掉冒泡。 */
											event.stopPropagation();
											void openSnippet(entry);
										},
									},
									"源码",
								),
						/* 工作区根目录（相对路径为空）不给引用按钮：引一个根没有意义。 */
							isDir === true && relativeUnder(cwd, entry.path) === ""
								? null
								: h(
										"button",
										{
											type: "button",
											style: CSS.refButton,
											title: (isDir === true ? "引用整个文件夹到输入框：" : "引用到输入框：") + (formatMention(relativeUnder(cwd, entry.path), isDir) ?? ""),
											onClick: (event) => {
												/* 行本身也绑了点击（目录展开 / 文件打开），这里必须掐掉冒泡。 */
												event.stopPropagation();
												insertReference(entry);
											},
										},
										"引用",
									),
						/* 重命名、删除挪到右键菜单里了（见行上的 onContextMenu）。 */
						null,
						),
					);
					/* 操作条已删：重命名 / 删除改走右键菜单。 */
					if (isDir === true && isOpen === true) {
						const child = nodes.get(entry.path);
						const childEntries =
							child !== undefined && Array.isArray(child.entries) ? child.entries : [];
						/*
							一层都还没读到 → 只显示「读取中…」（后台会一直重试）。
							已经有旧条目（刷新中）或读到了 → 正常列出文件和文件夹。
							永不在树上显示超时 / 读取失败的异常文案。
						*/
						if (child === undefined || (childEntries.length === 0 && child.status !== "ready")) {
							rows.push(
								h(
									"div",
									{ key: entry.path + "|loading", style: Object.assign({}, CSS.row, { paddingLeft: 12 + (depth + 1) * 14, opacity: 0.55 }) },
									"读取中…",
								),
							);
						} else {
							for (const row of renderLevel(entry.path, depth + 1)) rows.push(row);
							if (childEntries.length === 0) {
								rows.push(
									h(
										"div",
										{ key: entry.path + "|empty", style: Object.assign({}, CSS.row, { paddingLeft: 12 + (depth + 1) * 14, opacity: 0.5 }) },
										"空文件夹",
									),
								);
							}
						}
					}
				}
				if (node.truncated === true) {
					rows.push(
						h(
							"div",
							{ key: path + "|truncated", style: Object.assign({}, CSS.row, { paddingLeft: 12 + depth * 14, opacity: 0.55 }) },
							"（条目过多，已截断）",
						),
					);
				}
				return rows;
			}

			/**
			 * 右键菜单：在哪个条目上右键，就在那里新建 / 重命名 / 删除。
			 *
			 * 落点由右键命中的那一条决定 —— 目录建在它里面、文件建在它旁边、
			 * 空白处算工程根。这样就不用再猜「新建会落到哪个文件夹」。
			 */
			function renderMenu() {
				if (menu === null) return null;
				const entry = menu.entry;
				const isDir = entry !== null && entry !== undefined && entry.kind === "directory";
				const base = entry === null || entry === undefined ? dir : isDir === true ? entry.path : parentOf(entry.path);
				/* 第四参给 true 就是点不动的项：灰掉，鼠标上去说明为什么（第五参换说明文字）。 */
				const item = (key, label, run, disabled, why) =>
					h(
						"div",
						{
							key,
							style: disabled === true ? Object.assign({}, CSS.menuItem, CSS.menuItemDisabled) : CSS.menuItem,
							onClick: disabled === true ? undefined : run,
							title:
								disabled === true
									? why === undefined
										? "先在「脚本」页签里选一个服务器档案 —— 项目备注挂在档案名下"
										: String(why)
									: undefined,
						},
						label,
					);

				/*
					二次确认那一屏。从树上发起推 / 拉时，`runAsk` 那套（「脚本」页签卡片上的
					确认运行 / 取消）在这儿没人渲染 —— 树里根本没有那张卡。所以确认就地做：
					整个菜单换成一个问句加两个按钮，问完才带 `true` 去调 host。
				*/
				if (menu.confirm !== undefined) {
					const ask = menu.confirm;
					return h(
						"div",
						{
							ref: menuRef,
							style: Object.assign({}, CSS.menu, { left: menu.x, top: menu.y }),
							onContextMenu: (event) => event.preventDefault(),
						},
						h(
							"div",
							{ style: CSS.menuNote },
							"会连到 " + (String(ask.targetLabel ?? "") === "" ? "外网地址" : String(ask.targetLabel)) +
								"（不是本机）。" + String(ask.verb) + String(ask.noun) +
								(ask.verb === "推送" ? "会把本地的内容发到服务器上。" : "会用服务器上的内容覆盖本地文件。"),
						),
						item("confirm-yes", "✔️ 确认" + String(ask.verb), () => {
							setMenu(null);
							void startUnit(ask.node, String(ask.mode), true);
						}),
						item("confirm-no", "✖️ 取消", () => {
							setMenu(Object.assign({}, menu, { confirm: undefined }));
						}),
					);
				}

				const isRoot = entry === null || entry === undefined;
				/*
					工程目录（`<根>/<uuid>` 或老结构 `<根>/<工程名>`）里只有
					apis / databases / pages 这几块，往这层扔文件/文件夹平台认不出来，
					客户实测反馈要禁用。根目录本身（entry === null）照旧可以新建。
				*/
				const isProjectEntry = isRoot === false && isProjectDir(entry) === true;
				const pushNode = isRoot === true ? undefined : pushMap.get(pathKey(entry.path));
				/*
					「推送 / 拉取这一个页面（API）」要三个条件同时成立才出现：账本认得这一颗
					（`scope` 是 page / api）、它在 pages 或 apis 区里、对应脚本真的在工作区根下。
					最后那条是为什么 host 要在扫描回值里多带一个 `scripts` —— 菜单里摆一个点了
					必然报 not-found 的入口，不如不摆。
					为什么不给 `databases`：那边的单元在账本里也是 `api:` 键，但它归
					`source-db-pull.js` 管，参数是项目 uuid 而不是单元 id。
				*/
				const unitScope = pushNode === undefined ? "" : String(pushNode.scope ?? "");
				const unitZone = pushNode === undefined ? "" : String(pushNode.zone ?? "");
				const unitKind =
					pushNode === undefined || pushNode.pushable === false
						? ""
						: unitScope === "page" && unitZone === "pages"
							? "page"
							: unitScope === "api" && unitZone === "apis"
								? "api"
								: "";
				const unitScripts = pushInfo === null || Array.isArray(pushInfo.scripts) !== true ? [] : pushInfo.scripts;
				const unitRemote = pushInfo !== null && pushInfo.remote === true;
				const unitTargetLabel = pushInfo === null ? "" : String(pushInfo.targetLabel ?? "");
				/* 加两个菜单项；脚本不在、或者这一颗不是页面 / API 单元，就什么也不加。 */
				const pushUnitItems = () => {
					if (unitKind === "" || pushNode === undefined) return;
					const noun = unitKind === "page" ? "这个页面" : "这个 API";
					for (const verb of ["push", "pull"]) {
						const script = (unitKind === "page" ? "source-page-" : "source-api-") + verb + ".js";
						if (unitScripts.includes(script) !== true) continue;
												if (verb === "pull") {
							kids.push(
								item("unit-preview", "🔍 拉取预演（只比对，不改文件）", () => {
									setMenu(null);
									void previewPull(pushNode);
								}),
							);
						}
						const label = (verb === "push" ? "⬆️ 推送" : "⬇️ 拉取") + noun;
						kids.push(
							item("unit-" + verb, runRunning === true ? label + "（有任务在跑）" : label, () => {
								/* `.env` 的地址在外网 —— 先换成问句那一屏，问完才带 true 真跑。 */
								/*
									一次会带上几个单元？只看账本里这颗节点子树的可推数量，
									不依赖 aggregate / dir 这些字段（页面叶子自己就是 1，不会弹）。
									`pushNode.dir` 是绝对路径字符串，不是布尔 —— 别拿它当真假判断
									（0.1.28 第一版就是这么写的，客户点了直接走外网确认，护栏没出现）。
								*/
								if (verb === "push") {
									const total = countPushable(pushNode);
									if (total > 1 && window.confirm("这次会推送 " + total + " 个单元（含子目录），继续吗？") !== true) return;
								}
								if (unitRemote === true) {
									setMenu(
										Object.assign({}, menu, {
											confirm: { node: pushNode, mode: verb, verb: verb === "push" ? "推送" : "拉取", noun, targetLabel: unitTargetLabel },
										}),
									);
									return;
								}
								setMenu(null);
								void startUnit(pushNode, verb, false);
							}),
						);
					}
				};
				/* 新建类入口统一攒在 kids 里，按区域条件往里加。 */
				const kids = [];
				/*
					「新建页面」只属于 pages 区；页面目录（pages 下第二段，也就是
					pages/模块/页面 那个叶子）里则什么都不能再新建。

					客户反馈过两回：一开始这个入口在 apis、databases 下面也冒出来；
					改了以后又发现在页面目录里还能「新建文件夹」。这里不看「相对
					浏览目录」那套 —— 面板记着的 dir 可能已经失效、或被人指到子目录，
					相对路径就不一定带 pages 前缀。直接看 entry.path 里最后一段
					`/pages/` 之后有几节，与 dir 无关：
					  pages            → 0 节，可建页面 / 文件夹
					  pages/模块       → 1 节，可建页面 / 文件夹
					  pages/模块/页面  → 2 节，页面目录，什么都不给
				*/
				const absEntry = entry === null || entry === undefined
					? ""
					: String(entry.path).replace(/\\/g, "/");
				const absLower = absEntry.toLowerCase();
				const dirIsPages = dir.replace(/[\\/]+$/, "").toLowerCase().endsWith("/pages") ||
					dir.replace(/[\\/]+$/, "").toLowerCase() === "pages";
				const pagesAt = absLower.lastIndexOf("/pages/");
				const pagesIsTail = absLower.endsWith("/pages");
				const inPagesZone = pagesAt >= 0 || pagesIsTail === true || dirIsPages === true;
				const pagesDepth = pagesAt >= 0
					? absEntry.slice(pagesAt + "/pages/".length).split("/").filter((one) => one !== "").length
					: 0;
				/*
					只有 host 明确说「这是页面记录」（pageDir === false）才算页面叶子。
					模块目录的 page.json 是 dir: true，pageDir 也跟着 true。
					老 host 没有这个字段 → undefined，不当页面叶子，退回到下面的层级判断
					（页面叶子本来就在 pages 下 ≥2 节）——这样新旧 host 都不会把模块目录禁掉。
				*/
				const pageUnit = pushNode !== undefined && String(pushNode.scope ?? "") === "page" &&
					pushNode.aggregate !== true && pushNode.pageDir === false;
				const insidePage = inPagesZone === true && (pageUnit === true || pagesDepth >= 2);
				/*
					apis / databases 也有「最后一层」：接口单元（有 meta.json 的目录）和
					databases/<库名>。这两处里再建文件夹平台认不出来，客户实测反馈过
					（databases 下面多一层、接口目录下面多一层，推送都对不上）。
					非接口的普通目录照旧可以建。
				*/
				const apisAt = absLower.lastIndexOf("/apis/");
				const apisIsTail = absLower.endsWith("/apis");
				const inApisZone = apisAt >= 0 || apisIsTail === true;
				const apiUnit = inApisZone === true && pushNode !== undefined &&
					String(pushNode.scope ?? "") === "api" && pushNode.aggregate !== true;
				const dbAt = absLower.lastIndexOf("/databases/");
				const dbIsTail = absLower.endsWith("/databases");
				const inDbZone = dbAt >= 0 || dbIsTail === true;
				const dbDepth = dbAt >= 0
					? absEntry.slice(dbAt + "/databases/".length).split("/").filter((one) => one !== "").length
					: 0;
				const insideDb = inDbZone === true && dbDepth >= 1;
				const canNewDir = insidePage !== true && insideDb !== true && apiUnit !== true;
				if (insidePage !== true && isProjectEntry !== true) {
					kids.push(
						item("new-file", "📄 新建文件", () => {
							setMenu(null);
							setNewName("");
							/* 目标目录可能是收着的，先展开，否则输入行没地方长。 */
							setExpanded((prev) => new Set(prev).add(base));
							setNewAt({ parent: base, kind: "file" });
						}),
					);
					if (canNewDir === true) {
						kids.push(
							item("new-dir", "📁 新建文件夹", () => {
								setMenu(null);
								setNewName("");
								setExpanded((prev) => new Set(prev).add(base));
								setNewAt({ parent: base, kind: "directory" });
							}),
						);
					}
				}
				if (inPagesZone === true && insidePage !== true) {
					kids.push(
						item("new-page", "🧩 新建页面（带四件套）", () => {
							setMenu(null);
							setNewName("");
							setExpanded((prev) => new Set(prev).add(base));
							setNewAt({ parent: base, kind: "page" });
						}),
					);
				}
				if (entry !== null && entry !== undefined) {
					kids.push(h("div", { key: "sep", style: CSS.menuSep }));
					/*
						「引用 / 查看源码」跟行尾那两个小按钮是同一对动作 —— 右键的人多半就是要
						干这两件事，别逼他先瞄准一个 12px 的按钮。放在整段最前：读排在改前面，
						破坏性的「删除」压到最后。行尾按钮怎么判、这里就怎么判，两条路不许分岔。
					*/
					if (isDir !== true) {
						kids.push(
							item("source", "📖 查看源码", () => {
								setMenu(null);
								void openSnippet(entry);
							}),
						);
					}
					/* 工作区根（相对路径为空）不给引用：引一个根没有意义。 */
					if (relativeUnder(cwd, entry.path) !== "") {
						kids.push(
							item("reference", "🔗 引用", () => {
								setMenu(null);
								insertReference(entry);
							}),
						);
					}
					/* 目录没有「打开来编辑」这回事。 */
					if (isDir !== true) {
						kids.push(
							item("edit", "📝 编辑", () => {
								setMenu(null);
								setView("code");
								void openLocal(entry, "edit");
							}),
						);
						/*
							点行默认看源码了，官方预览器（会渲染 HTML / Markdown、能看图片）收进菜单，
							想「像浏览器那样看一眼」的时候还有地方去。
						*/
						kids.push(
							item("preview", "👁 官方预览", () => {
								setMenu(null);
								void openFile(entry);
							}),
						);
					} else {
						/* 只有目录才可能是页面目录 / API 目录，文件上不给这一项。 */
						kids.push(
							item("lint", lintBusy === true ? "🔍 校验中…" : "🔍 推送前校验", () => {
								setMenu(null);
								void runLint(entry.path);
							}),
						);
					}
					/*
						项目目录（工作区根那层的 uuid 文件夹）：**不给「重命名」** —— 那个名字就是
						项目在服务器上的 uuid，改掉它推送 / 拉取就对不上号了。换成「修改备注」。
						项目目录里的结构层（apis / databases / pages，以及 databases 底下的库与表）
						一样不给改 —— 那些名字也是平台认的东西。
						别的目录和文件照旧。
					*/
					if (isProjectDir(entry) === true) {
						const uuid = String(entry.name);
						const note = projectNote(uuid);
						const hasServer =
							config !== null &&
							config.binding !== null &&
							typeof config.binding === "object" &&
							String(config.binding.serverId ?? "") !== "";
						kids.push(
							item(
								"note",
								note === "" ? "🏷 修改备注" : "🏷 修改备注（当前：" + note + "）",
								() => {
									setMenu(null);
									setEditIsNote(true);
									setEditName(note);
									setEditPath(entry.path);
								},
								hasServer !== true,
							),
						);
					} else if (isStructurePath(entry) === true) {
						/* 摆一条灰的说明为什么，比让它凭空消失好懂。 */
						kids.push(
							item(
								"rename",
								"✏ 重命名",
								() => {},
								true,
								"这是工程的结构层（apis / databases / pages，以及 databases 里的库和表），名字是平台认的，改了推送 / 拉取就对不上号",
							),
						);
					} else {
						kids.push(
							item("rename", "✏ 重命名", () => {
								setMenu(null);
								setEditIsNote(false);
								setEditName(String(entry.name));
								setEditPath(entry.path);
							}),
						);
					}
					/* 「移动到…」不直接搬：先记下源，让用户点一个目标目录。 */
					kids.push(
						item("move", "📦 移动到…", () => {
							setMenu(null);
							setMoveList(entry.path);
						}),
					);
					kids.push(
						item("remove", "🗑 删除", () => {
							setMenu(null);
							void removeEntry(entry);
						}),
					);
				}
				/*
					推送状态：命中的节点可以标记；空白处（= 工程根）则给「刷新 / 重置」。
					扫描认得这个目录才有条目，普通工程这三个项一个都不出现。
				*/
				if (isRoot === true || pushNode !== undefined) {
					kids.push(h("div", { key: "sep-push", style: CSS.menuSep }));
					/* 先给「这一个单元」的推 / 拉，再给记账和全局那几个。 */
					pushUnitItems();
					if (pushNode !== undefined) {
						/* 记不了账的单元（缺 uuid / id）没有「已推」这个概念，只给校验入口。 */
						if (pushNode.pushable !== false) {
							kids.push(
								item("mark-pushed", pushNode.status === "pushed" ? "✅ 标记已推送（当前已推）" : "✅ 标记已推送", () => {
									setMenu(null);
									void markPushed(pushNode);
								}),
							);
						} else {
							kids.push(
								item("lint-broken", lintBusy === true ? "🔍 校验中…" : "🔍 推送前校验（缺 uuid / id）", () => {
									setMenu(null);
									void runLint(entry.path);
								}),
							);
						}
					}
					kids.push(
						item(
							"check-platform",
							checkBusy === true
								? "🌐 检查中…"
								: isDir === true
									? "🌐 检查这个目录（平台有没有被改过）"
									: "🌐 检查这个页面（平台有没有被改过）",
							() => {
								setMenu(null);
								void checkPlatform(entry.path);
							},
						),
					);
					kids.push(
						item("refresh-push", pushBusy === true ? "🔄 扫描中…" : "🔄 刷新推送状态", () => {
							setMenu(null);
							void loadPushStatus(dir);
						}),
					);
					kids.push(
						item("recent-push", "🕘 最近一次推送", () => {
							setMenu(null);
							showRecentPush();
						}),
					);
					kids.push(
						item("reset-push", "♻️ 重置推送状态", () => {
							setMenu(null);
							void resetPushState();
						}),
					);
				}
				return h(
					"div",
					{
						ref: menuRef,
						style: Object.assign({}, CSS.menu, { left: menu.x, top: menu.y }),
						onContextMenu: (event) => event.preventDefault(),
					},
					kids,
				);
			}

			/**
			 * 从搜索结果跳回文件树：清空搜索，展开到目标那一层，选中并滚动过去。
			 *
			 * 搜索视图和文件树是互斥的两个渲染分支，所以在搜索里点一个目录，
			 * 光 setExpanded 是看不见的 —— 必须把搜索清掉才回得到树上。
			 */
			/* 滚动定位的定时器：连点几次搜索要能互相取消，卸载时也要清掉。 */
			const scrollTimerRef = useRef(null);
			useEffect(
				() => () => {
					if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
				},
				[],
			);
			function openInTree(path) {
				setSearch("");
				setSearchHits(null);
				setGrep({ hits: [], files: 0, matched: 0, skipped: 0, truncated: false });
				setView("tree");
				const chain = [];
				let walk = parentOf(path);
				while (walk !== "" && walk !== dir && isUnder(walk, dir)) {
					chain.unshift(walk);
					walk = parentOf(walk);
				}
				if (chain.length > 0) {
					setExpanded((prev) => {
						const next = new Set(prev);
						for (const item of chain) next.add(item);
						return next;
					});
					for (const item of chain) void loadLevel(item);
				}
				setSelected(path);
				/*
					等这一帧的展开与数据回填画完，再把那一行滚进视野。
					直接查 DOM 而不用 ref：行是每次渲染现拼的，拿不到稳定的引用。
				*/
				if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
				scrollTimerRef.current = window.setTimeout(() => {
					scrollTimerRef.current = null;
					const host = treeRef.current;
					if (host === null || host === undefined) return;
					const rows = host.querySelectorAll("[data-path]");
					for (const node of rows) {
						if (node.getAttribute("data-path") !== path) continue;
						if (typeof node.scrollIntoView === "function") node.scrollIntoView({ block: "center" });
						break;
					}
				}, 280);
			}

			function revealHit(hit, line) {
				const separator = dir.indexOf("/") !== -1 && dir.indexOf("\\") === -1 ? "/" : "\\";
				const parts = String(hit.relPath ?? "").split("/");
				const chain = [];
				let walk = dir;
				for (let index = 0; index < parts.length - 1; index += 1) {
					walk = walk + separator + parts[index];
					chain.push(walk);
				}
				if (hit.kind === "directory") {
					/* 目录的「打开」= 回树上定位到它；只在搜索视图里展开是看不见的。 */
					openInTree(hit.path);
					return;
				}
				if (chain.length > 0) {
					setExpanded((prev) => {
						const next = new Set(prev);
						for (const path of chain) next.add(path);
						return next;
					});
					for (const path of chain) void loadLevel(path);
				}
				/* 点命中行跟点树上的文件一致：直接看源码，页面 index.html 才去平台预览。 */
				if (pageProjectOf(hit.path, dir) !== "") void openFile(hit, line);
				else void openSnippet(hit, line);
			}

			/**
			 * 搜索结果列表。
			 *
			 * 跟树共用一套行样式，但行里显示的是相对路径 —— 全量搜索的命中可能来自
			 * 任意深度，只给文件名根本认不出是哪个。行尾照样有「源码 / 引用」和右键菜单。
			 */
			function renderSearch() {
				const hits = searchHits;
				const summary =
					searchBusy === true || hits === null
						? "搜索中…"
						: hits.length === 0
							? "没有匹配的文件。"
							: "匹配 " + hits.length + " 条";
				return h(
					"div",
					{ style: CSS.tree },
					h(
						"div",
						{ style: Object.assign({}, CSS.muted, { padding: "2px 12px 8px", display: "flex", gap: 8, alignItems: "center" }) },
						h("span", { style: { flex: 1, minWidth: 0 } }, summary),
					),
					(hits ?? []).map((hit) => {
						const isDir = hit.kind === "directory";
						return h(
							"div",
							{
								key: hit.path,
								title: hit.path,
								style: Object.assign({}, CSS.row, { paddingLeft: 12 }),
								onClick: () => revealHit(hit),
								onContextMenu: (event) => {
									event.preventDefault();
									event.stopPropagation();
									openMenu(event, hit);
								},
							},
							h("span", { style: { width: 10, textAlign: "center", opacity: 0.7 } }, isDir === true ? "▸" : ""),
							h("span", { style: { opacity: 0.85 } }, isDir === true ? "📁" : "📄"),
							h("span", { style: { flexShrink: 0 } }, String(hit.name)),
							h(
								"span",
								{
									style: Object.assign({}, CSS.muted, {
										overflow: "hidden",
										textOverflow: "ellipsis",
										whiteSpace: "nowrap",
										flex: 1,
										minWidth: 0,
									}),
								},
								String(hit.relPath ?? ""),
							),
							renderPushBadge(hit.path),
							isDir === true
								? null
								: h(
										"button",
										{
											type: "button",
											style: CSS.refButton,
											title: "在面板里看这个文件的源码：" + hit.path,
											onClick: (event) => {
												event.stopPropagation();
												void openSnippet(hit);
											},
										},
										"源码",
									),
							h(
								"button",
								{
									type: "button",
									style: CSS.refButton,
									title: (isDir === true ? "引用整个文件夹到输入框：" : "引用到输入框：") + (formatMention(relativeUnder(cwd, hit.path), isDir) ?? ""),
									onClick: (event) => {
										event.stopPropagation();
										insertReference(hit);
									},
								},
								"引用",
							),
						);
					}),
				);
			}

			/**
			 * 内容搜索的结果列表。
			 *
			 * 一个文件可能命中几十行，所以按「文件 → 行」两层显示：文件名占一行，
			 * 命中行缩进挂在下面。行号是 1 基的真实行号，点一下把源码页签滚到那一行。
			 */
			function renderGrepSearch() {
				const result = grep;
				const hits = result === null ? null : result.hits;
				const summary =
					searchBusy === true || result === null
						? "搜索中…"
						: hits.length === 0
							? "读了 " + result.files + " 个文件，没有匹配的内容。"
							: "读了 " +
								result.files +
								" 个文件，" +
								result.matched +
								" 个文件命中 " +
								hits.length +
								" 行" +
								(result.skipped > 0 ? "，跳过 " + result.skipped + " 个（太大或是二进制）" : "");
				/* 同一个文件连续的行合并成一组，省掉重复的文件名行。 */
				const groups = [];
				for (const hit of hits ?? []) {
					const last = groups[groups.length - 1];
					if (last !== void 0 && last.path === hit.path) last.hits.push(hit);
					else groups.push({ path: hit.path, relPath: hit.relPath, name: hit.name, hits: [hit] });
				}
				return h(
					"div",
					{ style: CSS.tree },
					h(
						"div",
						{ style: Object.assign({}, CSS.muted, { padding: "2px 12px 8px", display: "flex", gap: 8, alignItems: "center" }) },
						h("span", { style: { flex: 1, minWidth: 0 } }, summary),
					),
					groups.map((group) => {
						/*
							host 只回了命中行，没回 `kind`；这里补齐成和树行一样的完整 entry，
							好让 openSnippet / openMenu 这些老代码原样吃下去。
							`name` 必须带上 —— openShotTab 拿它当标签标题，缺了就是个 undefined 标签。
						*/
						const entry = {
							path: group.path,
							relPath: group.relPath,
							name: group.name,
							kind: "file",
						};
						return h(
							"div",
							{ key: group.path },
							h(
								"div",
								{
									title: group.path,
									style: Object.assign({}, CSS.row, { paddingLeft: 12 }),
									onClick: () => void openGrepHit(entry, group.hits[0].line),
									onContextMenu: (event) => {
										event.preventDefault();
										event.stopPropagation();
										openMenu(event, entry);
									},
								},
								h("span", { style: { opacity: 0.85 } }, "📄"),
								h("span", { style: { flexShrink: 0 } }, String(group.name)),
								h(
									"span",
									{
										style: Object.assign({}, CSS.muted, {
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
											flex: 1,
											minWidth: 0,
										}),
									},
									String(group.relPath ?? ""),
								),
								h("span", { style: Object.assign({}, CSS.muted, { flex: "0 0 auto" }) }, group.hits.length + " 行"),
								h(
									"button",
									{
										type: "button",
										style: CSS.refButton,
										/*
											跟命中行一样走面板内的编辑器（openGrepHit），只是落在
											这个文件的第一条命中上 —— 以前这里调 openSnippet，
											开出来的是选行视图，跳不了行。
										*/
										title: "在面板里打开并跳到第一条命中：" + group.path,
										onClick: (event) => {
											event.stopPropagation();
											void openGrepHit(entry, group.hits[0].line);
										},
									},
									"源码",
								),
							),
							group.hits.map((hit) =>
								h(
									"div",
									{
										key: group.path + ":" + hit.line,
										title: "跳到第 " + hit.line + " 行：" + hit.path,
										style: Object.assign({}, CSS.row, { paddingLeft: 42, cursor: "pointer" }),
										onClick: () => void openGrepHit(entry, hit.line),
									},
									h(
										"span",
										{
											style: Object.assign({}, CSS.muted, {
												flex: "0 0 auto",
												fontSize: 11,
												minWidth: 42,
												textAlign: "right",
											}),
										},
										String(hit.line),
									),
									h(
										"span",
										{
											style: {
												fontFamily: "var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
												fontSize: 11,
												whiteSpace: "pre",
												overflow: "hidden",
												textOverflow: "ellipsis",
												flex: 1,
												minWidth: 0,
												opacity: 0.9,
											},
										},
										String(hit.text ?? ""),
									),
								),
							),
						);
					}),
				);
			}

			/**
			 * 「校验」页签：把 host 的 lint 结果列成一张能点的清单。
			 *
			 * 点一行就开那个文件跳到那一行 —— 光告诉人「page.js 第 7 行有问题」但还得
			 * 自己去树里翻，等于只做了一半。issue 自带绝对路径（host 一起给了）。
			 */
			function renderLint() {
				const result = lint;
				const issues = result === null || Array.isArray(result.issues) !== true ? [] : result.issues;
				const shownErrors = issues.filter((issue) => issue.level === "error").length;
				/*
					从树上 ✗N 点进来的那份清单只带错误（徽章本来就只标错误），所以不能拿
					issues 现数级数当摘要 —— 那样本该显示成警告的那些会被算成 0。host 把这
					个单元原本的错误/警告计数一起给过来了，有就用它。
				*/
				const fromBadge = result !== null && result.from === "badge";
				const errors = result !== null && typeof result.errors === "number" ? result.errors : shownErrors;
				const warns = result !== null && typeof result.warns === "number" ? result.warns : issues.length - shownErrors;
				/*
				 * 过期 = 这次结果针对的目录已经不在当前工作区里了（也就是中途换过工作区）。
				 *
				 * 早先这里写的是 pathKey(result.dir) !== pathKey(dir)，拿「校验的那个目录」和
				 * 「工作区根」比相等 —— 可在子目录上右键本来就 ≠ 根，于是每校验一次子目录都会
				 * 多出一句「属于另一个工作区」。判据要的是「还在不在这棵树里」，不是「等不等于根」。
				 */
				const stale = result !== null && result.dir !== undefined && isUnder(String(result.dir), dir) !== true;
				const summary =
					result === null
						? "还没校验过。在文件树的目录上右键，选「推送前校验」。"
						: typeof result.failed === "string" && result.failed !== ""
							? "校验没跑起来：" + result.failed
							: fromBadge === true
								? String(result.relPath ?? "") +
									"：" +
									errors +
									" 个错误" +
									(warns > 0 ? "、" + warns + " 个警告" : "") +
									(issues.length < errors ? "（明细只列了 " + issues.length + " 条）" : "") +
									" —— 只列错误，点一行打开出问题的文件"
								: issues.length === 0
									? "没有问题，可以推送。"
									: errors + " 个错误，" + warns + " 个警告（错误会让推送失败，警告是平台踩过的坑）";
				return h(
					"div",
					{ style: CSS.tree },
					h(
						"div",
						{
							style: Object.assign({}, CSS.muted, {
								padding: "2px 12px 8px",
								display: "flex",
								gap: 8,
								alignItems: "center",
							}),
						},
						h("span", { style: { flex: 1, minWidth: 0 } }, summary),
						/* 换过工作区之后结果就过期了，提醒一句比默默展示旧清单诚实。 */
						stale === true ? h("span", { style: { flex: "0 0 auto", opacity: 0.8 } }, "（属于另一个工作区）") : null,
					),
					issues.length === 0
						? null
						: issues.map((issue, index) => {
								const bad = issue.level === "error";
								const entry = { path: String(issue.path ?? ""), name: String(issue.file ?? ""), kind: "file" };
								/*
									徽章点进来的清单是跨目录合并的，只写个 page.js 看不出是哪个单元的。
									基准用**这次校验的那个目录**（lint.dir），不是工作区根 ——
									拿工作区根做基准会从四个项目已经相同的那一长串 uuid 开始显示，
									前端截断之后剩下的信息量恰好为零（用户就是这么被坑的）。
								*/
								const label = fromBadge === true ? relativeUnder(String(result.dir ?? ""), entry.path) : entry.name;
								return h(
									"div",
									{
										key: String(issue.rule ?? "issue") + ":" + String(issue.file ?? "") + ":" + index,
										title: String(issue.path ?? ""),
										style: Object.assign({}, CSS.row, { alignItems: "flex-start", gap: 8 }),
										onClick: () => {
											if (entry.path !== "") void openGrepHit(entry, issue.line);
										},
									},
									h(
										"span",
										{
											style: {
												flex: "0 0 auto",
												fontSize: 11,
												padding: "1px 6px",
												borderRadius: 4,
												marginTop: 1,
												color: bad === true ? "rgb(200,60,60)" : "rgb(160,120,20)",
												background: bad === true ? "rgba(220,80,80,.14)" : "rgba(220,180,60,.16)",
											},
										},
										bad === true ? "错误" : "警告",
									),
									h(
										"span",
										{
											style: {
												/* 徽章清单里的路径要能一眼认出是哪个文件，别一上来就被截掉。 */
												flex: fromBadge === true ? "0 1 auto" : "0 0 auto",
												minWidth: 0,
												maxWidth: fromBadge === true ? 420 : undefined,
												overflow: "hidden",
												textOverflow: "ellipsis",
												fontSize: 12,
											},
											title: String(issue.path ?? ""),
										},
										label + (issue.line > 0 ? ":" + issue.line : ""),
									),
									h(
										"span",
										{
											style: Object.assign({}, CSS.muted, {
												flex: "0 0 auto",
												fontSize: 11,
												fontFamily: "var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
											}),
										},
										String(issue.rule ?? ""),
									),
									h(
										"span",
										{ style: { flex: 1, minWidth: 0, fontSize: 12, opacity: 0.9, lineHeight: "17px" } },
										String(issue.message ?? ""),
									),
								);
							}),
				);
			}

			/**
			 * 「脚本」页签：把工作区根下那批 source-*.js 摆成卡片，点一下就跑，下面挂输出控制台。
			 *
			 * 目标地址在外网时，跑任何脚本都要先在这里确认一次（推和拉一样）：按钮先变成
			 * 「确认运行 / 取消」，点确认才带 confirm 去调 RPC —— host 那边也拦了一道，
			 * 两边都拦是因为「连到外面」不该是一次误点就能发生的事。
			 *
			 * 判据是「地址是不是外网」而不是 .env 里的 ENV：ENV 只改脚本自己的文案，
			 * 不切 URL，光看它会漏掉「写着 local、实际连外网」这种最该拦的情况。
			 */
			function renderScripts() {
				const info = scripts;
				const list = info === null || Array.isArray(info.scripts) !== true ? [] : info.scripts;
				const remote = info !== null && info.remote === true;
				const projects = info !== null && Array.isArray(info.projects) ? info.projects : [];
				/*
					项目候选 = **面板里手动维护的**（挂在当前档案上）∪ `.env` 注释里捡的。
					手动那份必须排前面：新铺出来的 `.env` 一条注释都没有，此时它是唯一来源 ——
					而「空目录要去服务器上拉项目」正卡在这一步。
				*/
				const confNow = config;
				const bindingNow =
					confNow !== null && confNow.binding !== null && typeof confNow.binding === "object"
						? confNow.binding
						: { serverId: "", projectUuid: "" };
				const chosenNow =
					confNow === null || Array.isArray(confNow.servers) !== true
						? undefined
						: confNow.servers.find((item) => item !== null && typeof item === "object" && item.id === bindingNow.serverId);
				const manualProjects =
					chosenNow !== undefined && Array.isArray(chosenNow.projects) ? chosenNow.projects : [];
				/*
					两个来源合并去重：**手动那份先入**（面板里存的是用户刚录的，比 `.env`
					注释里那批新），`.env` 注释里捡的排后面；同一个 uuid 先到的赢。
				*/
				const projectList = (() => {
					const seen = new Set();
					const out = [];
					for (const item of manualProjects) {
						if (item === null || typeof item !== "object") continue;
						const uuid = String(item.uuid ?? "");
						if (uuid === "" || seen.has(uuid)) continue;
						seen.add(uuid);
						out.push({ uuid, name: String(item.name ?? "") });
					}
					for (const item of projects) {
						if (item === null || typeof item !== "object") continue;
						const uuid = String(item.uuid ?? "");
						if (uuid === "" || seen.has(uuid)) continue;
						seen.add(uuid);
						out.push({ uuid, name: String(item.name ?? "") });
					}
					return out;
				})();
				/*
					`.env` 里生效的是哪条，只有 host 知道（它在 `projects` 里标了 `active`）。
					必须从**原始** `projects` 里取，不能从合并后的 `projectList` 里 find ——
					手动那份排前面，同一个 uuid 时它会把 host 的标记顶掉。
				*/
				const envActive = projects.find((item) => item !== null && typeof item === "object" && item.active === true);
				const envUuid = envActive === undefined ? "" : String(envActive.uuid ?? "");
				const envLabel = envActive === undefined ? "" : String(envActive.name ?? "") === "" ? envUuid : String(envActive.name);
				/*
					`.env` 里那条本来就在清单里的话，下拉里再摆一个「不指定」就是同一个项目的
					第二个化身 —— 两个选项、一个效果，用户只会问「为什么能选两个」。
					这种情况干脆不摆占位项，直接选中真身（选中它和「不指定」对脚本是一回事：
					`process.argv[2] || process.env.PROJECT_UUID`）。
				*/
				const dupEnv = envUuid !== "" && projectList.some((item) => item.uuid === envUuid);
				const job = runJob;
				const busy = job !== null && job.running === true;

				const status = () => {
					if (job === null) return null;
					if (job.error !== "") return h("span", { style: CSS.badgeError }, String(job.error));
					if (job.running === true) return h("span", { style: CSS.badgeDirty }, "运行中");
					if (job.truncated === true) return h("span", { style: CSS.badgeError }, "输出超限，已终止");
					if (job.killed === true) return h("span", { style: CSS.badgeDirty }, "已停止");
					if (job.code === 0) return h("span", { style: CSS.badgeOk }, "退出码 0");
					return h("span", { style: CSS.badgeError }, "退出码 " + String(job.code === null ? "?" : job.code));
				};

				/*
					项目下拉：面板手动维护的 + `.env` 注释里捡的那批 uuid 合并去重，
					选中的 uuid 会当成脚本的第一个参数传下去。
				*/
				const projectPicker = () =>
					h(
						"select",
						{
							style: CSS.runSelect,
							value: runProject !== "" ? runProject : dupEnv === true ? envUuid : "",
							title: "这个脚本吃一个项目 uuid（不选就用 .env 里生效的那条）",
							onChange: (event) => setRunProject(String(event.target.value ?? "")),
						},
						dupEnv !== true ? h("option", { key: "", value: "" }, envUuid === "" ? "（不指定）" : "（不指定，用 .env 里的 " + envLabel + "）") : null,
						...projectList.map((item, index) =>
							h(
								"option",
								{ key: String(item.uuid ?? index), value: String(item.uuid ?? "") },
								String(item.name ?? "") === "" ? String(item.uuid ?? "") : String(item.name),
							),
						),
					);

				/*
					卡片上「目标项目：…」那行文字。

					和 `projectPicker` 的显示值必须同源：下拉窄、项目名长的时候会被截断，
					光凭下拉看不出这次要动哪个项目；写一行纯文字最省事。
					没选（或者 .env 那条已经在清单里直接选中它）就说清用的是 .env 里哪个。
				*/
				const pickedLabel = (() => {
					const uuid = runProject !== "" ? runProject : dupEnv === true ? envUuid : "";
					if (uuid === "") return "（不指定，用 .env 里的项目）";
					const hit = projectList.find((one) => one.uuid === uuid);
					if (hit === undefined) return uuid;
					return String(hit.name ?? "") === "" ? uuid : String(hit.name);
				})();

				/*
					连接配置区。
					凭据原先只能从工作区的 .env 来 —— 可是空目录里根本没有 .env，「打开一个空白
					文件夹去拉服务器上的项目」就无从填起。现在地址 / 账号 / 项目由面板维护，
					存在 DSH_HOME 下；跑脚本前 host 会把它合并进工作区的 .env（脚本只认 .env）。
					密码读回来永远是掩码，只在输入框里以 password 类型出现。

					ENV 这一行不让用户选，恒写 `local`（脚本也不再按它分支，见 NOTES）。
					本插件没有「本地环境 / 线上环境」的区分：真连哪个地址由 SERVER_URL 说了
					算，外网地址要不要二次确认也按真实主机名判，跟 ENV 无关。
				*/
				const configPanel = () => {
					const conf = config;
					/* 还没读过（刚开始进页签）——别摆一张空表单，先说清楚在读取。 */
					if (conf === null) {
						return h(
							"div",
							{ style: CSS.configBox },
							h(
								"div",
								{ style: CSS.configRow },
								h("span", { style: { flex: "1 1 auto", fontWeight: 600 } }, "连接配置"),
								h("span", { style: Object.assign({}, CSS.muted, { fontSize: 12 }) }, "读取配置…"),
							),
						);
					}
					const servers = conf !== null && Array.isArray(conf.servers) ? conf.servers : [];
					const binding =
						conf !== null && conf.binding !== null && typeof conf.binding === "object"
							? conf.binding
							: { serverId: "", projectUuid: "" };
					const chosen = servers.find((item) => item !== null && typeof item === "object" && item.id === binding.serverId);
					const scaf =
						conf !== null && conf.scaffold !== null && typeof conf.scaffold === "object"
							? conf.scaffold
							: { ready: false, busy: false, code: null, error: "", log: "" };
					const envNow = conf === null || conf.env === null || typeof conf.env !== "object" ? null : conf.env;
					const loginInfo = conf === null || conf.login === null || typeof conf.login !== "object" ? null : conf.login;
					/* .env 里的地址和选中的档案对不上：改了配置但还没落盘。 */
					const envUrl = envNow === null ? "" : String(envNow.SERVER_URL ?? "");
					const wantUrl = chosen === undefined ? "" : String(chosen.serverUrl ?? "");
					const stale = conf !== null && conf.path !== "" && envUrl !== wantUrl;

					const row = (key, label, control) =>
						h("div", { key, style: CSS.configRow }, h("span", { style: CSS.field }, label), control);

					const picker = (kind, value, options, onChange, title) =>
						h(
							"select",
							{ style: Object.assign({}, CSS.runSelect, { marginTop: 0, flex: "1 1 auto" }), value, title, onChange: (event) => onChange(String(event.target.value ?? "")) },
							...options,
						);

					const summary =
						chosen === undefined
							? "还没选服务器"
							: String(chosen.label ?? "") === ""
								? String(chosen.serverUrl ?? "")
								: String(chosen.label) + " · " + String(chosen.serverUrl ?? "");

					const body = [];
					if (configOpen === true) {
						/* 服务器档案 */
						body.push(
							row(
								"server",
								"服务器",
								picker(
									"server",
									String(binding.serverId ?? ""),
									[
										/*
											「（未选）」不是档案，混在真档案里会被当成第四台服务器（用户原话：
											「这边只维护了 3 个服务器的配置信息，多出来的这个未选是哪来的」）。
											所以只有两种情况下才给这一项：一个档案都没有，或者当前工作区确实
											没绑服务器（否则下拉会显示成空白）。
										*/
										servers.length === 0
											? h("option", { key: "", value: "" }, "（还没有档案，先新建一个）")
											: String(binding.serverId ?? "") === ""
												? h("option", { key: "", value: "" }, "（未选）")
												: null,
										...servers.map((item) =>
											h("option", { key: String(item.id ?? ""), value: String(item.id ?? "") }, String(item.label ?? "") === "" ? String(item.serverUrl ?? "") : String(item.label)),
										),
									].filter((item) => item !== null),
									(serverId) => {
										/*
											换服务器之后，卡片区那个项目下拉里选着的还是**上一台**的
											项目 uuid —— 那台的项目在另一台上根本不存在，留着下次点
											「拉取」就会「新服务器地址 + 旧项目 uuid」。清空，让卡片
											回落到「（不指定，用 .env 里的）」。
										*/
										setRunProject("");
										/* 换服务器连 .env 一起写掉，省掉再点一次「写入 .env」。 */
										void bindWorkspace(serverId, String(binding.projectUuid ?? ""), true);
									},
									"选一个服务器档案（地址 / 账号 / 密码）",
								),
							),
						);
						/*
							项目：面板手动维护的 ∪ `.env` 注释里捡的那批。
							`shownUuid` 是**下拉显示**的选中项：没绑过就退回 `.env` 里生效的那条
							（它本来就在清单里），这样「选中一条」和「不指定」不会并排出现两个
							其实是同一个项目的条目。「改名 / 删除」认的也是 `shownUuid` ——
							显示的是哪条就操作哪条。
						*/
						const shownUuid = String(binding.projectUuid ?? "") !== "" ? String(binding.projectUuid ?? "") : dupEnv === true ? envUuid : "";
						const manualBound = manualProjects.find((item) => String(item.uuid ?? "") === shownUuid);
						body.push(
							h(
								"div",
								{ key: "project", style: CSS.configRow },
								h("span", { style: CSS.field }, "项目"),
								picker(
									"project",
									shownUuid,
									[
										dupEnv === true ? null : h("option", { key: "", value: "" }, "（不指定）"),
										...projectList.map((item) =>
											h(
												"option",
												{ key: String(item.uuid ?? ""), value: String(item.uuid ?? "") },
												String(item.name ?? "") === "" ? String(item.uuid ?? "") : String(item.name),
											),
										),
									],
									(projectUuid) => {
										/* 同上：换项目也顺手落 .env，不然脚本还在用旧的 PROJECT_UUID。 */
										void bindWorkspace(String(binding.serverId ?? ""), projectUuid, true);
									},
									"拉取 / 推送整个项目时用的项目 id",
								),
								h(
									"button",
									{
										type: "button",
										style: CSS.miniButton,
										/* 项目挂在档案名下，没选档案就没处放。 */
										disabled: String(binding.serverId ?? "") === "" || configBusy === true,
										title:
											String(binding.serverId ?? "") === ""
												? "先在左边选一个服务器档案 —— 项目清单是挂在档案上的"
												: "手动加一个项目 uuid（新铺的 .env 里没有注释可选，只能手动录）",
										onClick: () => {
											setProjectEdit({ uuid: "", name: "" });
										},
									},
									"＋ 项目",
								),
								manualBound === undefined
									? null
									: h(
											"button",
											{
												type: "button",
												style: CSS.miniButton,
												disabled: configBusy === true,
												onClick: () => {
													setProjectEdit({ uuid: String(manualBound.uuid ?? ""), name: String(manualBound.name ?? "") });
												},
											},
											"改名",
										),
								manualBound === undefined
									? null
									: h(
											"button",
											{
												type: "button",
												style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
												disabled: configBusy === true,
												title: "只从面板的清单里去掉，服务器上的项目不动",
												onClick: async () => {
													const gone = String(manualBound.uuid ?? "");
													const rest = manualProjects.filter((item) => String(item.uuid ?? "") !== gone);
													const saved = await saveProjects(String(binding.serverId ?? ""), rest);
													/* 删掉的正是当前绑定的那个 —— 留着会指向一个列表里没有的项目。 */
													if (saved === true && String(binding.projectUuid ?? "") === gone) {
														await bindWorkspace(String(binding.serverId ?? ""), "", true);
													}
												},
											},
											"删除",
										),
							),
						);
						/* 手动维护项目的那张小表单 */
						if (projectEdit !== null) {
							const edit = projectEdit;
							const set = (key, value) => setProjectEdit(Object.assign({}, edit, { [key]: value }));
							body.push(
								h(
									"div",
									{ key: "projectedit", style: CSS.configRow },
									h("span", { style: CSS.field }, String(edit.uuid ?? "") === "" ? "新项目" : "改项目"),
									h("input", {
										style: CSS.toolInput,
										value: String(edit.uuid ?? ""),
										placeholder: "项目 uuid",
										onChange: (event) => set("uuid", String(event.target.value ?? "")),
									}),
									h("input", {
										style: CSS.toolInput,
										value: String(edit.name ?? ""),
										placeholder: "名字（可空）",
										onChange: (event) => set("name", String(event.target.value ?? "")),
									}),
									h(
										"button",
										{
											type: "button",
											style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
											onClick: async () => {
												const uuid = String(edit.uuid ?? "").trim();
												if (uuid === "") {
													setNotice("项目 uuid 不能空");
													return;
												}
												/* 按 uuid 认人：同号再存一次就是改名。 */
												const rest = manualProjects.filter((item) => String(item.uuid ?? "") !== uuid);
												const saved = await saveProjects(
													String(binding.serverId ?? ""),
													rest.concat([{ uuid, name: String(edit.name ?? "").trim() }]),
												);
												/* 原来没绑项目的话，加完就顺手绑上 —— 少一步点击。 */
												if (saved === true && String(binding.projectUuid ?? "") === "") {
													await bindWorkspace(String(binding.serverId ?? ""), uuid, true);
												}
											},
										},
										"保存",
									),
									h("button", { type: "button", style: CSS.miniButton, onClick: () => setProjectEdit(null) }, "取消"),
								),
							);
						}
						/*
							动作**按要操作的顺序排**：新建档案 → 铺脚手架 → 写入 .env → 刷新。
							顺序本身就是说明书 —— 空目录开张那四步（见下面「空白目录」那段）里
							前三步正是这三个按钮；摆成别的顺序，等于让人自己去找该先点哪个。
							「装依赖」不在这排里：它只在该装的时候冒出来，要跟着自己那句说明一起。
						*/
						body.push(
							h(
								"div",
								{ key: "acts", style: CSS.configRow },
								h(
									"button",
									{
										type: "button",
										style: CSS.miniButton,
										title: "填服务器地址 / 账号 / 密码，存进面板（这一步还不会写 .env）",
										onClick: () => {
											setConfigEdit({ id: "", label: "", serverUrl: "", username: "", password: "", cleared: false, adminTenant: "", adminUsername: "", adminPassword: "", adminCleared: false });
										},
									},
									"新建档案",
								),
								h(
									"button",
									{
										type: "button",
										style: CSS.miniButton,
										disabled: configBusy === true,
										title: "把插件自带的 source-*.js / utils.js / package.json 铺到这个目录（已存在的不动）",
										onClick: () => {
											/*
												在任意目录点一下就会倒进 9 个文件（其中 package.json 还会改变那个
												目录的 Node 模块解析边界）—— 所以先把目标路径摆到眼前问一句。
												面板标题上也写着工作区，但那行字离按钮太远，点下去之前不会去看。
											*/
											const target = String(conf.path ?? "").trim() === "" ? String(dir ?? "") : String(conf.path);
											if (window.confirm(
												"把插件自带的脚本与规范模板铺到：\n\n" + target +
													"\n\n缺的文件会补齐；source-*.js / utils.js / AGENTS.md / project-rules.md" +
													" 有新版时会更新（project-rules.md 的旧内容会另存为 project-rules.local.md）。继续？",
											) !== true) return;
											void scaffoldWorkspace();
										},
									},
									"铺脚手架",
								),
								h(
									"button",
									{
										type: "button",
										style: Object.assign({}, CSS.miniButton, stale === true && servers.length > 0 ? CSS.dangerButton : {}),
										/* 一个档案都没有时 host 必然抛 no-server，不如直接不让点。 */
										disabled: servers.length === 0 || configBusy === true,
										title:
											servers.length === 0
												? "还没有服务器档案 —— 先点「新建档案」填地址 / 账号 / 密码"
												: "把上面选中的档案写进工作区的 .env（写前会备份，注释行不动）",
										onClick: () => {
											void applyConfig();
										},
									},
									configBusy === true ? "写入中…" : "写入 .env",
								),
								h(
									"button",
									{
										type: "button",
										style: CSS.miniButton,
										disabled: configBusy === true,
										onClick: () => {
											void loadConfig(dir);
										},
									},
									configBusy === true ? "读取中…" : "刷新",
								),
							),
						);
						/* 登录状态：账号齐不齐、上次登录是什么时候 —— 推送/拉取失败最常见的原因就是这里 */
						if (loginInfo !== null) {
							const ways = [];
							if (loginInfo.adminSet === true) ways.push("后台账号 " + String(loginInfo.adminUser ?? ""));
							if (loginInfo.userSet === true) ways.push("业务账号 " + String(loginInfo.user ?? ""));
							const missing = ways.length === 0;
							const loggedAt = loginInfo.hasCookie === true ? relativeTime(Number(loginInfo.cookieAt)) : "";
							const loginText =
								(missing === true
									? "登录：.env 里还没有账号，推送 / 拉取会失败 —— 填 USERNAME / PASSWORD，或 ADMIN_USERNAME / ADMIN_PASSWORD"
									: "登录：先用" + ways.join("，失败再用") +
										(loggedAt !== ""
											? "；上次登录 " + loggedAt + "（凭据还有效）"
											: "；还没登录过，下次推送 / 拉取会自动登录")) +
									(stale === true ? "。这是 .env 里的账号 —— 切换档案后要点「写入 .env」才会变" : "");
							body.push(
								h(
									"div",
									{
										key: "loginnow",
										style: Object.assign({}, CSS.muted, { fontSize: 11 }, missing === true ? { color: "#b45309" } : {}),
									},
									loginText,
								),
							);
						}
						/* .env 现状 */
						body.push(
							h(
								"div",
								{ key: "envnow", style: Object.assign({}, CSS.muted, { fontSize: 11 }) },
								(conf !== null && conf.hasEnv === true ? ".env：" : "还没有 .env（点「写入 .env」会新建一个）：") +
									"地址 " + (envUrl === "" ? "未设" : envUrl) +
									" ｜ 账号 " + (envNow !== null && envNow.hasUsername === true ? "有" : "无") +
									" ｜ 密码 " + (envNow !== null && envNow.hasPassword === true ? "有" : "无") +
									(envNow !== null && String(envNow.PROJECT_UUID ?? "") !== "" ? " ｜ 项目 " + String(envNow.PROJECT_UUID) : ""),
							),
						);
						if (stale === true && wantUrl !== "") {
							body.push(
								h(
									"div",
									{ key: "stale", style: Object.assign({}, CSS.muted, { fontSize: 11, color: "var(--dsw-alias-label-error, #c4342c)" }) },
									"选中的档案是 " + wantUrl + "，.env 里还是 " + (envUrl === "" ? "（空）" : envUrl) + " —— 点「写入 .env」才生效（跑脚本时 host 也会顺手同步一次）。",
								),
							);
						} else if (servers.length === 0 && envUrl !== "") {
							/*
								档案被删光了但 .env 还留着旧地址：以前会显示「选中的档案是 ，.env 里还是 …」
								—— 半句话，看着像界面坏了。
							*/
							body.push(
								h(
									"div",
									{ key: "stale", style: Object.assign({}, CSS.muted, { fontSize: 11 }) },
									"还没有服务器档案，.env 里还留着 " + envUrl + " —— 新建档案后点「写入 .env」会覆盖它。",
								),
							);
						}
						/* 模板依赖 */
						if (scaf.busy === true) {
							body.push(
								h("div", { key: "depsbusy", style: Object.assign({}, CSS.muted, { fontSize: 11 }) }, "正在装模板依赖（axios / archiver / form-data / unzipper）…"),
							);
						} else if (scaf.ready === false) {
							body.push(
								h(
									"div",
									{ key: "deps", style: CSS.configRow },
									h("span", { style: Object.assign({}, CSS.muted, { fontSize: 11, flex: "1 1 auto" }) }, "模板依赖没装：铺好脚手架也跑不起来（脚本要 require axios / archiver / unzipper）。"),
									h(
										"button",
										{
											type: "button",
											style: CSS.miniButton,
											disabled: configBusy === true,
											onClick: () => {
												void scaffoldWorkspace();
											},
										},
										"装依赖",
									),
								),
							);
						}
						/* 档案清单 */
						for (const item of servers) {
							body.push(
								h(
									"div",
									{ key: "srv-" + String(item.id ?? ""), style: CSS.configRow },
									h(
										"span",
										{ style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, title: String(item.serverUrl ?? "") },
										String(item.label ?? "") === "" ? String(item.serverUrl ?? "") : String(item.label) + " · " + String(item.username ?? ""),
									),
									/*
										这里**不标「外网 / 本机」**：地址就摆在左边，用户自己的服务器
										是内是外他比面板清楚，多一个标签只是噪音。推送前的二次确认
										照旧按真实主机名判（判据在 host，跟这行显示无关）。
									*/
									item.hasPassword === true ? null : h("span", { style: CSS.badgeDirty }, "没密码"),
									h(
										"button",
										{
											type: "button",
											style: CSS.miniButton,
											onClick: () => {
												setConfigEdit({ id: String(item.id ?? ""), label: String(item.label ?? ""), serverUrl: String(item.serverUrl ?? ""), username: String(item.username ?? ""), password: undefined, cleared: false, adminTenant: String(item.adminTenant ?? ""), adminUsername: String(item.adminUsername ?? ""), adminPassword: undefined, adminCleared: false });
											},
										},
										"编辑",
									),
									h(
										"button",
										{
											type: "button",
											style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
											onClick: () => {
												if (window.confirm("删掉这个服务器档案？引用它的工作区绑定会一起清空。")) void deleteServer(String(item.id ?? ""));
											},
										},
										"删除",
									),
								),
							);
						}
						/* 编辑表单 */
						if (configEdit !== null) {
							const edit = configEdit;
							const known = String(edit.id ?? "") !== "";
							const set = (key, value) => setConfigEdit(Object.assign({}, edit, { [key]: value }));
							const line = (key, label, control) =>
								h("div", { key, style: CSS.configRow }, h("span", { style: CSS.field }, label), control);
							/*
								这是「某台开发服务器的登录凭据」，跟浏览器密码库里存的网站登录
								不是一回事 —— 让它自动填只会把不相干的密码塞进来，还会连带把
								账号也顶掉。一律关掉（Chrome 对 password 认 new-password）。
							*/
							const input = (key, placeholder, secret, value) =>
								h("input", {
									style: CSS.toolInput,
									type: secret === true ? "password" : "text",
									value,
									placeholder,
									autoComplete: secret === true ? "new-password" : "off",
									onChange: (event) => set(key, String(event.target.value ?? "")),
								});
							body.push(
								h(
									"div",
									{ key: "edit", style: Object.assign({}, CSS.configBox, { padding: "8px 0 0", borderBottom: "none" }) },
									line("e-label", "名称", input("label", "给自己看的，比如 智家排程 / 测试服", false, String(edit.label ?? ""))),
									line("e-url", "地址", input("serverUrl", "http://主机:端口", false, String(edit.serverUrl ?? ""))),
									line("e-user", "账号", input("username", "登录用户名", false, String(edit.username ?? ""))),
									line(
										"e-pass",
										"密码",
										h(
											"div",
											{ style: { display: "flex", gap: 6, flex: "1 1 auto", minWidth: 0 } },
											input(
												"password",
												known === true ? "留空即不改" : "登录密码",
												true,
												edit.cleared === true ? "" : String(edit.password ?? ""),
											),
											known === true
												? h(
														"button",
														{
															type: "button",
															style: CSS.miniButton,
															onClick: () => setConfigEdit(Object.assign({}, edit, { cleared: true, password: undefined })),
														},
														"清空",
													)
												: null,
										),
									),
									line(
										"e-admin-tenant",
										"后台租户",
										input("adminTenant", "留空即 admin（平台默认租户）", false, String(edit.adminTenant ?? "")),
									),
									line(
										"e-admin-user",
										"后台账号",
										input("adminUsername", "打开平台页面（点 index.html）时用的登录账号", false, String(edit.adminUsername ?? "")),
									),
									line(
										"e-admin-pass",
										"后台密码",
										h(
											"div",
											{ style: { display: "flex", gap: 6, flex: "1 1 auto", minWidth: 0 } },
											input(
												"adminPassword",
												known === true ? "留空即不改" : "后台登录密码",
												true,
												edit.adminCleared === true ? "" : String(edit.adminPassword ?? ""),
											),
											known === true
												? h(
													"button",
													{
														type: "button",
														style: CSS.miniButton,
														onClick: () => setConfigEdit(Object.assign({}, edit, { adminCleared: true, adminPassword: undefined })),
													},
													"清空",
												)
												: null,
											),
										),
									h(
										"div",
										{ style: { ...CSS.configRow, marginTop: 2 } },
										h(
											"button",
											{
												type: "button",
												style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
												onClick: () => {
													if (String(edit.serverUrl ?? "").trim() === "") {
														setNotice("地址不能空（形如 http://主机:端口）");
														return;
													}
													void saveServer(
														Object.assign({}, edit, {
															password: edit.cleared === true ? "" : String(edit.password ?? "") === "" ? undefined : edit.password,
															adminPassword: edit.adminCleared === true ? "" : String(edit.adminPassword ?? "") === "" ? undefined : edit.adminPassword,
														}),
													);
												},
											},
											known === true ? "保存" : "新建",
										),
										h("button", { type: "button", style: CSS.miniButton, onClick: () => setConfigEdit(null) }, "取消"),
									),
								),
							);
						}
					}

					return h(
						"div",
						{ style: CSS.configBox },
						h(
							"div",
							{ style: CSS.configRow },
							h("span", { style: { flex: "1 1 auto", minWidth: 0, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, "连接配置"),
							h("span", { style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.6, fontSize: 12 } }, summary),
							h(
								"button",
								{
									type: "button",
									style: CSS.miniButton,
									onClick: () => setConfigOpen(configOpen !== true),
								},
								configOpen === true ? "收起" : "展开",
							),
						),
						configOpen === true ? body : null,
					);
				};

				/*
					全局开发规范。它是**用户级**的（DSH_HOME/AGENTS.md），跟当前工作区无关，
					所以摆在中栏而不是左边那棵树的上下文里。

					为什么要有全局版：低代码工程的工作区常常没有 .git，dsh-agent-instructions
					会一路向上找不到项目根，退化成「会话工作目录」——项目根于是落到某个
					`<projectUuid>/` 子目录上，铺在工作区根的 AGENTS.md 反而读不到。
					装在 DSH_HOME 下的这份是每个会话的注入基线，跟工作目录在哪无关。
				*/
				const globalRulesBar = () => {
					if (globalRules === null) return null;
					const installed = globalRules.exists === true;
					const stale = globalRules.stale === true;
					const where = String(globalRules.path ?? "");
					return h(
						"div",
						{ style: CSS.configBox },
						h(
							"div",
							{ style: CSS.configRow },
							h("span", { style: { flex: "1 1 auto", minWidth: 0, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, "全局开发规范"),
							h(
								"span",
								{ style: { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: 0.6, fontSize: 12 }, title: where },
								installed === true ? (stale === true ? "已安装（模板已更新）" : "已安装") : "未安装",
							),
							installed === true
								? h(
										"button",
										{
											type: "button",
											style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
											disabled: globalBusy === true,
											title: "只删内容与插件模板一致的那份；你改过就不动。路径：" + where,
											onClick: () => {
												void removeGlobalRules();
											},
										},
										globalBusy === true ? "处理中…" : "移除",
									)
								: h(
										"button",
										{
											type: "button",
											style: CSS.miniButton,
											disabled: globalBusy === true,
											title: "装到 " + where,
											onClick: () => {
												void installGlobalRules();
											},
										},
										globalBusy === true ? "安装中…" : "安装",
									),
						),
						h(
							"div",
							{ style: { flex: "1 1 auto", minWidth: 0, opacity: 0.6, fontSize: 12, lineHeight: 1.6 } },
							installed === true
								? where + " —— 每个会话都会读到它，AI 改低代码工程时就按这份规范来。" + (stale === true ? "当前模板已经变过，可以「移除」再「安装」换成新版。" : "")
								: "装到 " + where + "。装一次，所有会话都按平台规范来 —— 跟当前工作区是哪个无关。",
						),
					);
				};

				const card = (item) => {
					const asking = runAsk !== null && runAsk.name === item.name;
					/*
						外网地址下**所有**脚本都要确认，推和拉一样 —— 拉取也是拿服务器上的
						东西覆盖本地文件。配色跟着一起红：要二次确认的按钮长得跟不用确认的
						一样，用户只会被突然冒出来的确认框绊一下。
					*/
					const danger = remote === true;
					return h(
						"div",
						{ key: String(item.name ?? ""), style: CSS.runCard },
						h(
							"div",
							{ style: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 } },
							h(
								"span",
								{
									style: { flex: "1 1 auto", minWidth: 0, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
									title: String(item.label ?? ""),
								},
								String(item.label ?? item.name ?? ""),
							),
							/*
								这里**不挂「线上」角标**：卡片是不是往外发，点「运行」那一步的
								二次确认会自己说清楚（按钮先变成「确认运行」）。每张 push 卡都顶着
								同一个标签，看久了只会变成背景噪音。配色照旧偏红（`dangerButton`）。
							*/
							item.known === false ? h("span", { style: CSS.badgeDirty }, "未登记") : null,
						),
						h(
							"div",
							{ style: CSS.runName, title: String(item.name ?? "") },
							String(item.name ?? "") + (Array.isArray(item.args) && item.args.length > 0 ? " " + item.args.join(" ") : ""),
						),
						item.project === true ? projectPicker() : null,
						/*
							下拉框窄的时候项目名会被截断，光看下拉看不出到底会动哪个项目。
							这里再写一行纯文字（不占交互），一眼就能对上。
						*/
						item.project === true
							? h(
									"div",
									{
										style: {
											color: "var(--dsw-alias-label-secondary, #8a8a8a)",
											fontSize: 11.5,
											lineHeight: 1.5,
											marginTop: 2,
											overflow: "hidden",
											textOverflow: "ellipsis",
											whiteSpace: "nowrap",
										},
										title: "点「运行」时用的项目",
									},
									"目标项目：" + pickedLabel,
								)
							: null,
						asking === true
							? h(
									"div",
									{ style: { display: "flex", flexWrap: "wrap", gap: 6, marginTop: 2 } },
									runAsk.envHandEdited === true
										? h(
												"div",
												{
													style: {
														flexBasis: "100%",
														color: "var(--dsw-alias-label-secondary, #8a8a8a)",
														fontSize: 11.5,
														lineHeight: 1.5,
													},
												},
												"检测到 .env 里的 SERVER_URL（" + String(runAsk.envServerUrl ?? "") + "）与面板配置（" + String(runAsk.panelServerUrl ?? "") + "）不同，确认后会用面板配置覆盖它。",
											)
										: null,
									h(
										"button",
										{
											type: "button",
											style: Object.assign({}, CSS.miniButton, CSS.dangerButton),
											onClick: () => {
												void startRun(Object.assign({}, item, { envAcknowledged: true }), true);
											},
										},
										runAsk.envHandEdited === true ? "覆盖 .env 并运行" : "确认运行",
									),
									runAsk.envHandEdited === true
										? h(
												"button",
												{
													type: "button",
													style: CSS.miniButton,
													onClick: () => {
														void startRun(Object.assign({}, item, { keepEnv: true, envAcknowledged: true }), true);
													},
												},
												"保留 .env 运行",
											)
										: null,
									h("button", { type: "button", style: CSS.miniButton, onClick: () => setRunAsk(null) }, "取消"),
								)
							: h(
									"button",
									{
										type: "button",
										style: Object.assign({}, CSS.miniButton, danger === true ? CSS.dangerButton : {}, busy === true ? { opacity: 0.5 } : {}),
										onClick: () => {
											/* 同一时刻只留一个运行：有任务在跑就先别叠上去。 */
											if (busy === true) return;
											if (danger === true) setRunAsk({ name: item.name, label: String(item.label ?? item.name ?? "") });
											else void startRun(item, false);
										},
									},
									"运行",
								),
					);
				};

				/*
					输出控制台的高度拖拽。
					手柄在控制台上沿、标题栏上方：鼠标往上走 = 控制台变高。
					拖的过程只改 state，松手才落 localStorage（免得一次拖拽写几十遍）。
					上限取「容器高 - CONSOLE_RESERVE」，保证上面的卡片区不被挤没；容器本身没有
					overflow，控制台要是能顶破它就会被裁掉，所以这个上限不能省。
					拖拽用的 `gripCleanupRef` 与它的卸载清理在组件主体（见 `consoleHeightRef`
					那段）—— 渲染函数里不能调 hook，否则切页签时 hook 数量变化，React 直接报
					「Rendered more hooks than during the previous render」把整页打白。
				*/
				const applyConsoleHeight = (next) => {
					consoleHeightRef.current = next;
					setConsoleHeight(next);
				};
				const clampConsoleHeight = (wanted) => {
					const node = consoleRef.current;
					const parent = node === null ? null : node.parentNode;
					const box = parent === null ? null : parent.getBoundingClientRect();
					const max = box === null || box.height <= 0 ? wanted : box.height - CONSOLE_RESERVE;
					return Math.min(Math.max(Math.round(wanted), CONSOLE_MIN), Math.max(CONSOLE_MIN, Math.round(max)));
				};
				/*
					全程用 mouse 事件，不用 pointer —— 插件里另一处拖选（源码页签按行框选）也是这么写的。
					指针事件在这套界面里靠不住：按下时我们的 handler 没被调到，浏览器已经按默认行为开始
					拉选区，选区越出容器就带着整片正文滚，看起来正是「内容在滑、高度不变」。
					mousedown 上 preventDefault 把默认选择掐死在起点；它不影响随后的 dblclick。
				*/
				const onGripDown = (event) => {
					if (event.button !== 0) return;
					event.preventDefault();
					/* 抓住的那一刻横杠变蓝：按下去到底有没有反应，一眼能看出来。 */
					const bar = event.currentTarget.firstElementChild;
					if (bar !== null) bar.style.color = "rgba(64,128,255,.95)";
					const node = consoleRef.current;
					const box = node === null ? null : node.getBoundingClientRect();
					const startY = event.clientY;
					const startHeight = box === null || box.height <= 0 ? CONSOLE_MIN * 2 : box.height;
					const onMove = (moveEvent) => {
						moveEvent.preventDefault();
						applyConsoleHeight(clampConsoleHeight(startHeight + (startY - moveEvent.clientY)));
					};
					function cleanup() {
						window.removeEventListener("mousemove", onMove);
						window.removeEventListener("mouseup", onUp);
						gripCleanupRef.current = null;
						document.body.style.cursor = "";
						document.body.style.userSelect = "";
						if (bar !== null) bar.style.color = "rgba(128,128,128,.7)";
					}
					function onUp() {
						cleanup();
						if (consoleHeightRef.current === null) return;
						writeStored(CONSOLE_KEY, String(consoleHeightRef.current));
					}
					gripCleanupRef.current = cleanup;
					window.addEventListener("mousemove", onMove);
					window.addEventListener("mouseup", onUp);
					document.body.style.cursor = "ns-resize";
					document.body.style.userSelect = "none";
				};
				/* 双击手柄：忘掉拖过的高度，回到自适应。 */
				const onGripReset = () => {
					consoleHeightRef.current = null;
					setConsoleHeight(null);
					writeStored(CONSOLE_KEY, "");
				};
				const consoleStyle = Object.assign({}, CSS.runConsole, { flex: "0 0 auto", height: consoleHeight === null ? "50%" : consoleHeight + "px" });

				return h(
					"div",
					{ style: CSS.detail },
					h(
						"div",
						{ style: CSS.detailScroll },
						h(
							"div",
							{
								style: Object.assign({}, CSS.muted, {
									flex: "0 0 auto",
									padding: "4px 12px 8px",
									display: "flex",
									gap: 8,
									alignItems: "center",
								}),
							},
							h(
								"span",
								{
									style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
									title: info === null ? "" : String(info.path ?? ""),
								},
								info === null ? "读取脚本清单…" : String(info.path ?? dir),
							),
							info !== null && String(info.targetLabel ?? "") !== "" ? h("span", { style: remote === true ? CSS.badgeError : CSS.badgeOk, title: info === null ? "" : String(info.serverUrl ?? "") }, String(info.targetLabel)) : null,
							h(
								"button",
								{
									type: "button",
									style: CSS.miniButton,
									onClick: () => {
										void loadScripts(dir);
									},
								},
								scriptsBusy === true ? "读取中…" : "刷新",
							),
						),
						globalRulesBar(),
						configPanel(),
						info !== null && typeof info.failed === "string" && info.failed !== ""
							? h("div", { style: Object.assign({}, CSS.muted, { padding: "0 12px 8px" }) }, info.failed)
							: null,
						list.length === 0
							? h(
									"div",
									{ style: Object.assign({}, CSS.muted, { padding: "0 12px", lineHeight: 1.7 }) },
									info === null
										? ""
										: "这个目录下没有 source-*.js。面板跑的就是工作区根下这一层的脚本 —— 推送、拉取、克隆都靠它们。" +
											"空白目录可以这样开张：① 上面「连接配置」里「新建档案」填服务器地址 / 账号 / 密码；② 点「铺脚手架」把模版脚本铺进来（依赖也一起铺好，不用另外装）；③ 点「写入 .env」落盘。之后这张卡片就会长出来。",
								)
							: h("div", { style: CSS.runGrid }, list.map(card)),
					),
					job === null
						? null
						: h(
								"div",
								{ ref: consoleRef, style: consoleStyle },
								h(
									"div",
									{
										style: CSS.consoleGrip,
										title: "拖动调整输出区高度，双击恢复自适应",
										onMouseDown: onGripDown,
										onDoubleClick: onGripReset,
										onMouseEnter: (event) => {
											const bar = event.currentTarget.firstElementChild;
											if (bar !== null) bar.style.color = "rgba(64,64,64,.95)";
										},
										onMouseLeave: (event) => {
											const bar = event.currentTarget.firstElementChild;
											if (bar !== null) bar.style.color = "rgba(128,128,128,.7)";
										},
									},
									h(
										"div",
										{ style: CSS.consoleGripLabel },
										consoleHeight === null ? "拖动调整高度 · 双击复位" : consoleHeight + "px · 双击复位",
									),
								),
								h(
									"div",
									{ style: Object.assign({}, CSS.detailBar, { gap: 8 }) },
									h(
										"span",
										{
											style: { flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
											title: String(job.cmd ?? ""),
										},
										"$ " + String(job.cmd ?? ""),
									),
									status(),
									job.running === true
										? h(
												"button",
												{
													type: "button",
													style: CSS.miniButton,
													onClick: () => {
														void stopRun();
													},
												},
												"停止",
											)
										: h("button", {
												type: "button",
												style: CSS.miniButton,
												/*
													清空 = 把这个输出面板关掉（和 0.1.24 之前的语义一致）。
													连任务状态一起清：卡片消失，轮询 effect 也随 runJob 变 null 停掉。
												*/
												onClick: () => {
													runStreamRef.current = null;
													setRunJob(null);
												},
											}, "清空"),
								),
								/*
									输出区只负责画：轮询在父组件里（与页签无关），这里订阅输出流。
									日志再长也只重渲染这一个 <pre>。
								*/
								h(RunLogView, {
									stream: runStreamRef.current,
									height: consoleHeight,
								}),
							),
				);
			}

			/** 页签标题：把错误/警告数直接摊在标题上，不用切进去才知道要不要看。 */
			function lintTabTitle() {
				if (lint === null) return "校验";
				if (typeof lint.failed === "string" && lint.failed !== "") return "校验 ×";
				const issues = Array.isArray(lint.issues) ? lint.issues : [];
				if (issues.length === 0) return "校验 ✓";
				/* 徽章点进来的清单只带错误，级数要用 host 一起给的计数，不能拿 issues 现数。 */
				const errors = typeof lint.errors === "number" ? lint.errors : issues.filter((issue) => issue.level === "error").length;
				const warns = typeof lint.warns === "number" ? lint.warns : issues.length - errors;
				return "校验 " + errors + "✗ " + warns + "!";
			}

			/**
			 * 文件树顶上那条提示：全局开发规范没装就摆一条，附一个直达按钮。
			 *
			 * 挂在这一层而不是 renderTree 里面 —— 树一进搜索模式就整块换成结果列表
			 * （`renderTree` 开头那句 return），挂在树里的提示会跟着一起消失。
			 */
			function renderGlobalRulesHint() {
				if (globalRules === null || globalRules.exists === true) return null;
				return h(
					"div",
					{ style: CSS.hintBar },
					h(
						"span",
						{ style: { flex: "1 1 auto", minWidth: 0, lineHeight: 1.5 } },
						"还没装全局开发规范。装上之后，AI 改这个低代码工程时会自动按平台规则来（数据库先读表结构、api.post 与 http.post 不许混用、日志用 MC.log()…）。",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.miniButton,
							disabled: globalBusy === true,
							title: "装到 " + String(globalRules.path ?? ""),
							onClick: () => {
								void installGlobalRules();
							},
						},
						globalBusy === true ? "安装中…" : "安装",
					),
				);
			}

			/**
			 * 扫描进行中的那条提示。
			 *
			 * 原来这会儿界面什么都不说，用户看着树不动就以为卡死了（「等了十几秒」）。
			 * 有这条在，至少知道是在后台扫推送状态、而且不影响点开别的目录。
			 */
			function renderPushScanHint() {
				if (pushBusy !== true) return null;
				return h(
					"div",
					{ style: CSS.hintBar },
					h(
						"span",
						{ style: { flex: "1 1 auto", minWidth: 0, lineHeight: 1.5 } },
						"正在后台扫描推送状态（大工程要几秒），期间可以正常展开目录、看源码。",
					),
				);
			}

			function renderTree() {
				if (dir.trim() === "") return h("div", { style: CSS.muted }, "还没有工程目录。");
				/* 有搜索词就整块换成结果列表：树是逐层展开的，两者没法混着显示。 */
				if (search.trim() !== "") return searchMode === "content" ? renderGrepSearch() : renderSearch();
				const root = nodes.get(dir);
				/*
					行是拼平的一整个数组，必须自己包一层滚动容器：直接把数组丢进 body，
					长目录会把面板顶高、连滚动条都长不出来。

					未就绪 / 报错 / 空目录这三种情况也走同一个容器，理由是右键菜单：
					空目录里没有行可以右键，只能靠容器上这一层拿到「在工程根新建」。
					输入行则由 renderLevel 负责吐出来（它不管这一层拉没拉回来）。
				*/
				const shell = (child) => {
					/*
						先算出这一层的行，再把「可见行快照」交给键盘导航。
						只在树渲染时刷新，按键时不再碰 DOM。
					*/
					const levelRows = renderLevel(dir, 0);
					const index = new Map();
					treePaths.forEach((one, at) => index.set(one, at));
					treeRowsRef.current = { paths: treePaths, index, info: treeInfo };
					return h(
						"div",
						{
							ref: treeRef,
							style: CSS.tree,
							/* 空白处右键 = 在工程根新建。 */
							onContextMenu: (event) => {
								event.preventDefault();
								openMenu(event, null);
							},
							/*
								行里的点击会冒泡到这里。正常模式下这里什么都不做；
								「移动到…」模式下落到空白 = 放弃（空白不是一个明确的目录，
								真要搬到根上，把东西拖到第一层的目录旁边松手就行）。
							*/
							onClick: () => {
								if (moveList !== null) setMoveList(null);
							},
							/* 拖到行之间的空隙上 = 搬到工作区根。 */
							onDragOver: (event) => {
								if (dragPathRef.current === null) return;
								event.preventDefault();
								event.dataTransfer.dropEffect = "move";
								if (dragOver !== dir) setDragOver(dir);
							},
							onDrop: (event) => {
								const src = dragPathRef.current;
								if (src === null) return;
								event.preventDefault();
								void moveEntry(src, dir);
							},
						},
						child,
						levelRows,
					);
				};
				const rootEntries = root !== undefined && Array.isArray(root.entries) ? root.entries : [];
				if (rootEntries.length === 0) {
					if (root === undefined || root.status !== "ready") {
						return shell(h("div", { style: CSS.muted }, "读取中…"));
					}
					return shell(h("div", { style: CSS.muted }, "空文件夹（右键可新建）"));
				}
				return shell(null);
			}

			/** 源码页签顶上的标签条：一个文件一个签，点着切，× 关掉。 */
			function renderCodeTabs() {
				if (shots.length === 0) return null;
				return h(
					"div",
					{ style: CSS.codeTabs },
					shots.map((shot, index) =>
						h(
							"div",
							{
								key: shot.path,
								title: shot.path,
								style: index === shotAt ? CSS.codeTabOn : CSS.codeTab,
								onClick: () => setShotAt(index),
							},
							h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, shot.name),
							h(
								"span",
								{
									style: CSS.tabX,
									title: "关掉这个标签",
									onClick: (event) => {
										event.stopPropagation();
										closeShot(shot.path);
									},
								},
								"×",
							),
						),
					),
					h("span", { style: { flex: 1, minWidth: 0 } }),
					h(
						"button",
						{ type: "button", style: CSS.button, title: "关掉全部源码标签", onClick: () => closeAllShots() },
						"全部关闭",
					),
				);
			}

			/** 选行视图：行号 + 行文本，按住拖动选一个行区间，再引成 `@文件 L起-止`。 */
			function renderCodeBody() {
				const lo = Math.min(snippet.anchor, snippet.focus);
				const hi = Math.max(snippet.anchor, snippet.focus);
				const bar = h(
					"div",
					{ style: CSS.detailBar },
					h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, snippet.name),
					h("span", { style: { flex: 1, minWidth: 0 } }),
					h("span", { style: { opacity: 0.6, whiteSpace: "nowrap" } }, lo === hi ? "L" + lo : "L" + lo + "-" + hi),
					h(
						"label",
						{ style: CSS.check, title: "勾上以后连这几行的原文一起贴进输入框，AI 不用再自己数行" },
						h("input", {
							type: "checkbox",
							checked: snippet.withBody === true,
							onChange: (event) => {
								const on = event.target.checked;
								setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { withBody: on })));
							},
						}),
						"带行内容",
					),
					h(
						"button",
						{ type: "button", style: CSS.button, onClick: () => insertRange(), disabled: snippet.status !== "ready" },
						"引用这段",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							title: "换成可写回的编辑器，改完点「写回」存盘",
							onClick: () =>
								setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { mode: "edit" }))),
						},
						"编辑",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							title: "交给官方预览器打开（HTML、Markdown 这类会渲染成页面）",
							onClick: () => previewFile(),
						},
						"预览",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							onClick: () => closeShot(snippet.path),
						},
						"关闭",
					),
				);
				if (snippet.status === "loading") return h("div", { style: CSS.detail }, bar, h("div", { style: CSS.muted }, "读取中…"));
				if (snippet.status === "error") {
					return h("div", { style: CSS.detail }, bar, h("div", { style: CSS.muted }, "读取失败：" + (snippet.error ?? "")));
				}
				const all = snippet.content.split("\n");
				const capped = all.length > 4000;
				const shown = capped === true ? all.slice(0, 4000) : all;
				/*
					折叠状态存在 snippet.folded 里 —— 每个打开的文件各记各的：切到别的
					标签再切回来，原来折着的还折着。
				*/
				const foldEnd = new Map();
				for (const range of foldRanges(shown)) foldEnd.set(range.start, range.end);
				const folded = new Set(Array.isArray(snippet.folded) ? snippet.folded : []);
				const hidden = new Set();
				for (const start of folded) {
					const end = foldEnd.get(start);
					if (end === undefined) continue;
					for (let n = start + 1; n < end; n += 1) hidden.add(n);
				}
				const toggleFold = (n) => {
					setSnippet((prev) => {
						if (prev === null) return prev;
						const next = Array.isArray(prev.folded) ? prev.folded.slice() : [];
						const at = next.indexOf(n);
						if (at >= 0) next.splice(at, 1);
						else next.push(n);
						return Object.assign({}, prev, { folded: next });
					});
				};
				const rows = [];
				for (let index = 0; index < shown.length; index += 1) {
					const n = index + 1;
					if (hidden.has(n) === true) continue;
					const text = shown[index];
					const on = n >= lo && n <= hi;
					const end = foldEnd.get(n);
					const isFolded = end !== undefined && folded.has(n) === true;
					rows.push(
						h(
							"div",
							{
								key: n,
								"data-line": n,
								style: on === true ? CSS.lineOn : CSS.line,
								onMouseDown: () => {
									/* 这里故意不 preventDefault：高亮出来的文本要能直接拖进输入框。
									   只记下起点，按住往下拉就能框住一片行。 */
									setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { anchor: n, focus: n, dragging: true })));
								},
								onMouseEnter: () => {
									/* 每进一行都 setSnippet 会让整段代码重渲染，按帧合并。 */
									queueDragFocus(n);
								},
								onDragStart: (event) => {
									/* 拖出去的不是光秃秃的代码，而是带行号的引用 —— AI 才知道这段来自哪个文件。
									   行号以浏览器自己的选区为准：先拉选区、再按住选区拖时，
									   我们记的 anchor 会被那次按下重置，只有原生选区还留着真实范围。 */
									const picked = selectionLines();
									const shot = picked === null ? snippet : Object.assign({}, snippet, { anchor: picked.lo, focus: picked.hi });
									const text = cwd === "" ? undefined : rangePromptText(shot, cwd);
									if (text === undefined) return;
									event.dataTransfer.setData("text/plain", text);
									event.dataTransfer.effectAllowed = "copy";
								},
							},
							h(
								"span",
								{
									style: CSS.foldGutter,
									title: end === undefined ? undefined : isFolded === true ? "展开这一块" : "折叠这一块",
									/* 不拦下来的话，点折叠标记会顺带把这一行选上。 */
									onMouseDown: (event) => {
										event.stopPropagation();
									},
									onClick: end === undefined ? undefined : () => toggleFold(n),
								},
								end === undefined ? "" : isFolded === true ? "›" : "⌄",
							),
							h("span", { style: CSS.gutter }, String(n)),
							h("span", { style: CSS.lineText }, text === "" ? " " : text),
							isFolded === true
								? h("span", { style: CSS.foldHint, onClick: () => toggleFold(n) }, "⋯ " + (end - n - 1) + " 行")
								: null,
						),
					);
				}
				return h(
					"div",
					{ style: CSS.detail },
					bar,
					capped === true ? h("div", { style: CSS.muted }, "文件太大，只显示前 4000 行。") : null,
					h("div", { style: CSS.lines }, rows),
				);
			}

			/** 源码页签的正文：选行视图、面板内编辑器，或者「还没打开」的提示。 */
			function renderCodePane() {
				if (snippet === null) {
					return h(
						"div",
						{ style: CSS.muted },
						"还没选文件。回「文件树」页签，点某个文件行右边的「源码」就能在这里看。",
						h("br"),
						"可以同时开好几个文件，上面的标签条负责来回切。",
						h("br"),
						"选中以后按住行往下拖框出一段，再拖进输入框——出去的就是带行号的引用。",
						h("br"),
						"想渲染 HTML / Markdown 用「预览」，那个走官方预览器。",
					);
				}
				if (snippet.mode !== "edit") return renderCodeBody();
				const shot = snippet;
				const bar = h(
					"div",
					{ style: CSS.detailBar },
					h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, shot.path),
					h("span", { style: { flex: 1, minWidth: 0 } }),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							title: "回到带行号的只读视图，可以在那里拖选行做引用",
							onClick: () =>
								setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { mode: "code" }))),
						},
						"选行",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							onClick: () => void saveShot(),
							disabled: shot.status !== "ready",
							title: shot.content === shot.saved ? "存盘（Ctrl+S）" : "有改动还没写回（Ctrl+S）",
						},
						shot.content === shot.saved ? "写回" : "写回 •",
					),
					h(
						"button",
						{
							type: "button",
							style: CSS.button,
							onClick: () => setSnippet(null),
						},
						"关闭",
					),
				);
				if (shot.status === "loading") return h("div", { style: CSS.detail }, bar, h("div", { style: CSS.muted }, "读取中…"));
				if (shot.status === "error") {
					return h("div", { style: CSS.detail }, bar, h("div", { style: CSS.muted }, "读取失败：" + (shot.error ?? "")));
				}
				/*
					Ctrl/Cmd+S 当「写回」。CodeMirror 的按键会冒泡到宿主容器上，
					所以这个处理器挂在容器那一层，两种编辑器共用一份。
				*/
				const onSaveKey = (event) => {
					if ((event.ctrlKey === true || event.metaKey === true) && event.key.toLowerCase() === "s") {
						event.preventDefault();
						void saveShot();
					}
				};
				return h(
					"div",
					{ style: CSS.detail },
					bar,
					editorMod.status === "error"
						? h(
								"div",
								{ style: CSS.muted },
								"编辑器分片没加载起来（" + editorMod.error + "），已经退回内置文本框。",
							)
						: null,
					editorMod.status === "ready"
						? h("div", {
								/*
									key 用路径：换文件时让 React 换掉整个节点，回调 ref 就会
									先销毁旧实例、再按新文件建一个，不必再手写「路径变了要重建」。
								*/
								key: snippet.path,
								ref: editorHostRef,
								style: CSS.editorHost,
								onKeyDown: onSaveKey,
							})
						: h("textarea", {
								style: CSS.editor,
								spellCheck: false,
								value: shot.content,
								/* Ctrl/Cmd+S 也当「写回」，不然手会先去摸那个按钮。 */
								onKeyDown: onSaveKey,
								onChange: (event) => {
									const next = event.target.value;
									setSnippet((prev) => (prev === null ? prev : Object.assign({}, prev, { content: next })));
								},
							}),
				);
			}

			/** 源码页签 = 标签条 + 正文。没开标签时就连标签条一起省掉。 */
			function renderDetail() {
				if (shots.length === 0) return renderCodePane();
				return h("div", { style: CSS.codePane }, renderCodeTabs(), renderCodePane());
			}

			/* 源码页签的标题跟着当前标签走。 */
			const codeOpen = snippet !== null;
			const codeTitle = snippet === null ? "源码" : "源码 · " + snippet.name;

			/*
				顶栏只剩一个模糊搜索框 + 刷新。

				原来这里是「工作区下拉 + 路径输入框 + 打开」，但工作区就是会话目录，
				本来就没什么可输的；树才是每天要用的东西，而树只能一层层点。所以这个
				位置让给搜索框，切换工作区挪到空白处右键菜单里。
			*/
			return h(
				"div",
				{ style: CSS.root },
				h(
					"div",
					{ style: CSS.bar },
					h("input", {
						style: CSS.input,
						spellCheck: false,
						placeholder:
							searchMode === "content"
								? "搜索文件内容（纯文本，忽略大小写）"
								: "搜索文件名（模糊匹配，如 dsprjp）",
						value: search,
						onChange: (event) => {
							setSearch(event.target.value);
							/* 结果在「文件树」页签里，人在「源码」页签时敲字必须把他带回去。 */
							if (event.target.value !== "") setView("tree");
						},
						onKeyDown: (event) => {
							if (event.key === "Escape") setSearch("");
						},
					}),
					h(
						"button",
						{
							type: "button",
							style: searchMode === "name" ? Object.assign({}, CSS.miniButton, CSS.modeOn) : CSS.miniButton,
							title: "按文件名搜：子序列模糊匹配，只翻目录不读文件，很快",
							onClick: () => {
								setSearchMode("name");
								setGrep(null);
							},
						},
						"文件名",
					),
					h(
						"button",
						{
							type: "button",
							style: searchMode === "content" ? Object.assign({}, CSS.miniButton, CSS.modeOn) : CSS.miniButton,
							title: "按文件内容搜：逐行找这段文字，命中的行会带行号列出来，点一下跳到源码",
							onClick: () => {
								setSearchMode("content");
								setSearchHits(null);
							},
						},
						"内容",
					),
					search === "" ? null : h("button", { type: "button", style: CSS.button, onClick: () => setSearch("") }, "清空"),
					h("button", { type: "button", style: CSS.button, onClick: refresh }, "刷新"),
					h(
						"button",
						{
							type: "button",
							style: tidyBusy === true ? Object.assign({}, CSS.button, CSS.muted) : CSS.button,
							title: "把根上的老工程目录（<uuid> 或 <uuid>@主机-端口）按来源服务器搬进 <主机-端口>/<uuid>/；只改名不删文件",
							disabled: tidyBusy === true,
							onClick: tidyDirs,
						},
						tidyBusy === true ? "整理中…" : "整理",
					),
				),
				/*
					「移动到…」模式：源已经选好，等用户点一个目标目录。
					这条必须显眼而且带出口 —— 进了模式却不提示的话，接下来每一次点击
					都变成搬家，用户只会以为面板坏了。
				*/
				moveList === null
					? null
					: h(
							"div",
							{
								style: Object.assign({}, CSS.muted, {
									padding: "6px 14px",
									display: "flex",
									alignItems: "center",
									gap: 8,
									background: "var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.14))",
								}),
							},
							h(
								"span",
								{ style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" } },
								"把「" + baseNameOf(moveList) + "」移到哪儿？点一个目录（拖过去也行），Esc 取消。",
							),
							h("button", { type: "button", style: CSS.miniButton, onClick: () => setMoveList(null) }, "取消"),
						),
				notice === "" ? null : h("div", { style: CSS.toast, role: "status" }, notice),
				h(
					"div",
					{ style: CSS.tabs },
					h(
						"button",
						{
							type: "button",
							style: view === "tree" ? Object.assign({}, CSS.tab, CSS.tabOn) : CSS.tab,
							onClick: () => {
								setView("tree");
								/*
									回到树就顺手重扫一次推送状态：文件可能是 AI 在会话里改的、
									或用别的工具改的，面板没经手就不知道账本已经过期。
								*/
								void loadPushStatus(dir);
							},
						},
						"文件树",
					),
					/* 没东西可看时不给切：不然会跳到一个空白页签上。 */
					h(
						"button",
						{
							type: "button",
							style: view === "code" ? Object.assign({}, CSS.tab, CSS.tabOn) : CSS.tab,
							opacity: codeOpen === true ? 1 : 0.4,
							disabled: codeOpen !== true,
							title: codeOpen === true ? "看这个文件的源码，按住拖选一段行区间就能只引用那几行" : "先点某个文件行的「源码」",
							onClick: () => {
								if (codeOpen === true) setView("code");
							},
						},
						codeTitle,
					),
					/* 没校验过就不给切 —— 空白页签比灰着更让人困惑。 */
					h(
						"button",
						{
							type: "button",
							style: view === "lint" ? Object.assign({}, CSS.tab, CSS.tabOn) : CSS.tab,
							opacity: lint === null ? 0.4 : 1,
							disabled: lint === null,
							title: lint === null ? "在目录上右键选「推送前校验」" : String(lint.dir ?? "") + " 的静态校验结果",
							onClick: () => {
								if (lint !== null) setView("lint");
							},
						},
						lintTabTitle(),
					),
					/*
						「脚本」：跑工作区根下那批 source-*.js（推送 / 拉取 / 克隆）。
						这个页签永远可点 —— 清单是进了页签才去读的，没脚本也要能进去看到这句话。
					*/
					h(
						"button",
						{
							type: "button",
							style: view === "run" ? Object.assign({}, CSS.tab, CSS.tabOn) : CSS.tab,
							title: "跑工程根目录下的 source-*.js：推送、拉取、克隆",
							onClick: () => setView("run"),
						},
						runRunning === true ? "脚本 ●" : "脚本",
					),
				),
				h(
					"div",
					{ ref: bodyRef, style: CSS.body },
					view === "code" ? renderDetail() : null,
					view === "lint" ? renderLint() : null,
					view === "run" ? renderScripts() : null,
					view === "tree" ? renderGlobalRulesHint() : null,
					view === "tree" ? renderPushScanHint() : null,
					view === "tree" ? renderTree() : null,
					renderMenu(),
				),
			);
		}

		/* ------------------------------------------------- 注册 */

		const inject = ["slots", "sidebarRightTabs"];

		function apply(ctx) {
			panelCtx = ctx;
			const slots = ctx.get("slots");
			if (slots === undefined) return;
			const tabs = ctx.get("sidebarRightTabs");
			if (tabs === undefined || tabs === null || typeof tabs.register !== "function") {
				/*
					不抛错：抛错会让插件激活失败，进而拖累整个 profile。
					只是工程面板挂不出来，其余功能不受影响。
				*/
				console.warn("[dsh-project-panel] sidebarRightTabs 不可用，工程 tab 未注册。");
				return;
			}
			ctx.effect(
				() =>
					tabs.register({
						id: TAB_ID,
						kind: TAB_KIND,
						priority: "extension",
						/*
							点文件会把这个 tab 换成官方预览器，切回来时要原样接上 ——
							没有 keepMounted 的话组件会被卸载，展开的树和源码标签全丢。
						*/
						keepMounted: true,
						title: () => "工程",
						guide: [
							{
								id: "project",
								order: 20,
								title: () => "工程",
								description: () => "工作区文件树、推送状态与工程体检",
							},
						],
					}),
				"dsh-project-panel: project tab type",
			);
			slots.inject("sidebar.right.pane.tab", () =>
				slots.register({ name: "sidebar.right.pane.tab", key: TAB_ID }, ProjectBody),
			);
			/*
				侧栏底部只挂一个按钮。
				**绝不注册 main / sidebar.panellist / sidebar.workspaces**：
				- main + sidebar.panellist 会让 ctx.layout.selectPanel 把中栏
				  （会话 + 底部输入框）整块换成插件面板 —— 用户就再也发不出消息；
				- sidebar.workspaces 是 single 席位，被 ui-workspace 占着，
				  抢它会顶掉会话列表。
			*/
			slots.inject("sidebar.footer.action", () =>
				slots.register({ name: "sidebar.footer.action", id: ENTRY_ID, order: 40 }, ProjectToggleButton),
			);
		}

		return { apply, inject };
	},
});
