/**
 * dsh-project-panel — host 半边：工程面板的数据面。
 *
 * 提供 `desktopProject/*` RPC，走 DSH connection 的认证 Fetch 路由
 * （`connection.fetch.register`，与 /api/agent-preset.export 同机制）：
 *   POST /api/desktopProject/<method>
 * 请求体是 shell 的 client-request 信封：
 *   { type: "client-request", rpcId, method: "desktopProject/<method>", payload: { args: {...} } }
 * 响应体统一为 { ok: true, value } 或 { ok: false, error: { code, message, detail } }。
 *
 * 两条硬约束（都是踩过的坑）：
 *   1. **不 import 任何 @deepseek-ai/***：本插件以 link: 方式装进 profile，
 *      Node 会从插件的真实路径（D:\...\dsh-project-panel\lib\）向上解析，
 *      够不到 profile/node_modules；顶层 import 失败会把整个 profile 打挂。
 *      上游原版用 TypertRemoteService 注册 RPC，而 connection.fetch.register
 *      能直接注册 HTTP 路由，等价且无依赖。
 *   2. **零第三方依赖**：link: 安装不装传递依赖，fflate / yaml 之类一律不用。
 *      因此这里只做文件树 + 读 + 写；zip 预设包那套（.dshpreset）不在此列。
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const name = "dsh-project-panel";

/** 等这两个服务：workspaceRegistry 给出工作区边界，connection 提供 Fetch 路由挂载点。 */
export const inject = ["workspaceRegistry", "connection"];

const NAMESPACE = "desktopProject";
const ROUTE_PREFIX = "/api/" + NAMESPACE + "/";
const MAX_ENTRIES = 1000;
const MAX_READ_BYTES = 2 * 1024 * 1024;
/** 插件新建页面时自己生成 uuid，但平台那边还没有这一页 —— 记在这个文件里等平台建页。 */
const PENDING_PAGES_FILE = ".panel-pending-pages.json";
/** 「检查平台」一次最多查多少个页面：每页一登录 + 一下载，多了就是让用户干等。 */
const MAX_CHECK_UNITS = 40;
/** 单页检查的超时（登录 20 秒 + 下载最多 120 秒，再留点余量）。 */
const CHECK_TIMEOUT_MS = 180000;

/*
	推送状态账本：pages / apis / databases 三个区里，带 page.json（取 uuid）
	或 meta.json（取 id）的目录算一个「可推送单元」，把该目录下所有文件的
	mtime 拍成快照存起来；下次扫描比对，全等 = 已推送，任一不同 = 待推送。
	首次见到的单元直接登记为已推送 —— 否则第一天满屏红点，没法用。
	账本落在 DSH_HOME 下，dev / stable 两个实例互不干扰。
*/
const DSH_HOME_DIR = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh");
const PUSH_STATE_FILE = join(DSH_HOME_DIR, "project-push-state.json");
/*
	插件自己维护的配置：服务器档案（地址 / 账号 / 密码）+ 每个工作区绑哪个档案、
	默认拉哪个项目。以前这些东西只存在于工作区根的 .env 里 —— 打开一个空文件夹
	就什么也拉不了（没有 .env，更别说脚本）。现在 .env 变成「产物」：真正可编辑的
	那份在 DSH_HOME 下，跑脚本之前自动合并过去。
*/
const CONFIG_FILE = join(DSH_HOME_DIR, "project-config.json");
/** 改写 .env 之前的原件备份放这儿，按时间戳留最近若干份。 */
const ENV_BACKUP_DIR = join(DSH_HOME_DIR, "project-env-backups");
const ENV_BACKUP_KEEP = 10;
/** 插件根目录（package.json 与 node_modules 都在这儿）。 */
const PANEL_ROOT = fileURLToPath(new URL("../", import.meta.url));
/** 插件自带的脚手架模板（source-*.js + utils.js + package.json），铺到空目录用。 */
const SCAFFOLD_SRC = join(PANEL_ROOT, "scaffold");
/*
	模板要用的四个包（axios / archiver / form-data / unzipper）**不能进
	package.json 的 dependencies**：它们的传递依赖（unzipper → readable-stream@2 →
	string_decoder，archiver → readable-stream@3 → string_decoder）会被 DSH 的
	「generation peer validation」判成解析到闭包外，桌面端/市场直接装不上
	（2026-11-27 实测：generation-install: generation peer validation failed:
	readable-stream: string_decoder resolves outside the generation and installation closure）。
	所以改成用的时候按需装到 DSH_HOME 下，所有工作区靠 NODE_PATH 共用这一份。
*/
const SCAFFOLD_DEPS_DIR = join(DSH_HOME_DIR, "scaffold-deps");
/** `link:` 方式开发时插件目录里可能有一份，兼容它。 */
const SCAFFOLD_MODULES = join(PANEL_ROOT, "node_modules");
/**
 * 随插件发布的依赖兜底包（`scaffold/vendor`，由 `scripts/build-vendor.mjs` 生成）：
 * 四个包的 0.8MB 单文件 bundle + 四个转发包，`NODE_PATH` 指过来就能 require。
 *
 * 为什么要有它：客户机器上没有 Node 工程、桌面端内置的 Node 也不带 npm，
 * 「装依赖」按钮在那边永远只会回 no-npm；而把 17MB 的 node_modules 全量塞进仓库
 * 又太重。0.8MB 打进去，客户零安装就能跑脚本。
 */
const SCAFFOLD_VENDOR = join(SCAFFOLD_SRC, "vendor");
/*
	铺到工作区的只有这些（外加 source-*.js）；node_modules / package-lock 之类一律不复制。

	后面三个 md 是给**编码助手**看的规范：`AGENTS.md` 由支持该约定的助手自动加载，
	`project-rules.md` 是它的完整版（AGENTS.md 里点名要先读），`help.md` 是脚本说明
	（前两者都引用它，不铺就当场悬空）。注意 `AGENTS.global.md` 不在此列 ——
	它是装到 DSH_HOME 下的全局版，不落到工作区。
*/
const SCAFFOLD_FILES = ["utils.js", "package.json", "AGENTS.md", "project-rules.md", "help.md"];
/*
	全局工作区指令。

	DSH 的 dsh-agent-instructions 只扫「会话工作目录 → 项目根」这一条向上链，而
	低代码工程的工作区往往没有 .git：项目根会退化成一个具体的 `<projectUuid>/`
	子目录，铺在容器根上的 AGENTS.md 反而读不到。所以再备一份装到 DSH_HOME 下 ——
	那一份是每个会话的注入基线，与工作目录在哪无关。

	模板放在 scaffold/ 里但**不**进 SCAFFOLD_FILES：它不该被铺进工作区。
*/
const GLOBAL_RULES_SRC = join(SCAFFOLD_SRC, "AGENTS.global.md");
const GLOBAL_RULES_FILE = join(DSH_HOME_DIR, "AGENTS.md");
/* rc.6 时代的位置，只在首次读取时迁一次；写入永远走新位置。 */
const PUSH_STATE_FILE_LEGACY = resolve(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".dsh-desktop-push-state.json");
const PUSH_ZONES = new Set(["pages", "apis", "databases"]);
const PUSH_SCAN_MAX_DEPTH = 12;
const PUSH_FIND_MAX_DEPTH = 4;
/** 扫区时这些目录一律跳过：太大，而且里面不可能有推送单元。 */
const PUSH_SKIP_DIRS = new Set(["node_modules", "release", "dist", ".git"]);
/**
 * L1 项目目录名：纯 32 位 uuid，或者「名称（uuid）」（全角括号）。
 *
 * uuid 后面可能挂 `@主机-端口` —— 同一个 uuid 在两台服务器上都有工程时，
 * 后到的那个目录带后缀（scaffold/utils.js 的 `resolveProjectDir` 写的）。
 * 不认这个后缀的话，带后缀的项目会被跳过去，推送状态整片显示成「未推送」。
 */
const L1_PROJECT_NAME_RE = /^([0-9a-f]{32}(?:@[A-Za-z0-9._-]+)?|.+?（[0-9a-f]{32}(?:@[A-Za-z0-9._-]+)?）)$/i;

/**
 * 服务器文件夹名：`<工作区>/<主机-端口>/<项目 uuid>/` 中间那一层。
 *
 * `scaffold/utils.js` 的 `serverKey()` 把 `http://1.2.3.4:28080` 变成 `1.2.3.4-28080`，
 * 所以能当目录名的字符集就这些。它**不能**长得像项目目录（32 位 hex），否则那一层
 * 会被当成项目；判定时先看是不是项目目录，再退回这个。
 */
const SERVER_DIR_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * 上一版留在工作区根上的工程目录：`<uuid>/`，或撞名时加的 `<uuid>@主机-端口/`。
 *
 * 这一版改成 `<主机-端口>/<uuid>/` 之后，它们会被「一键整理」搬进服务器文件夹。
 * 名字后面已经带 `.旧-时间戳` 的不匹配这里 —— 那是整理时留下的备份，不再重复搬。
 */
const LEGACY_PROJECT_DIR_RE = /^([0-9a-f]{32})(?:@[A-Za-z0-9._-]+)?$/i;

/**
 * 铺脚手架时写进工作区**根**的文件，属于工具自己的运行时，不是工程内容。
 *
 * 文件树只展示「工程长什么样」，这十个文件每个工作区都长一样，摆在那儿只是噪音
 * （用户原话：「铺脚手架的时候这几个文件也不要显示吧」）。只在工作区根这一层过滤：
 * 工程目录里要是也叫 `utils.js`（页面自己的工具函数），那是内容，必须照常显示。
 *
 * 想看它们：脚本类去「脚本」页签；`package.json` / `package-lock.json` 用外部编辑器。
 */
const SCAFFOLD_ROOT_FILES = new Set([
	"package.json",
	"package-lock.json",
	"source-api-pull.js",
	"source-api-push.js",
	"source-clone.js",
	"source-db-pull.js",
	"source-page-pull.js",
	"source-page-push.js",
	"source-page-check.js",
	"source-push.js",
	"utils.js",
]);

/* lint：同一类问题报几条就够定位了，全列出来只会把真正该修的那条挤下去。 */
const BARE_MUSTACHE_MAX = 5;
const NUMBER_STRICT_MAX = 3;

/* 模糊搜索：命中上限、递归深度、跳过的重目录。 */
const MAX_SEARCH_HITS = 200;
const SEARCH_MAX_DEPTH = 12;
/** 搜索是给人找文件的，不是给打包器找依赖的 —— 这些目录不跳会卡死。 */
const SEARCH_SKIP_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	"release",
	"out",
	"coverage",
	"target",
	"__pycache__",
	".venv",
	"venv",
	".next",
	".nuxt",
	".cache"
]);

/* 内容搜索（grep）：命中 / 文件 / 单文件大小 / 单行展示长度的上限。 */
const MAX_GREP_HITS = 400;
/** 文件数上限：撞上就提前收工，宁可结果不全也不能把面板卡死。 */
const MAX_GREP_FILES = 3000;
/** 单个文件超过这个大小直接跳过（压缩过的 bundle、日志之类）。 */
const MAX_GREP_FILE_BYTES = 512 * 1024;
const MAX_GREP_LINE_CHARS = 200;
/** 只嗅前 8KB 判断是不是二进制，整块扫太贵。 */
const BINARY_SNIFF_BYTES = 8192;

/* ------------------------------------------------- 工作区边界校验 */

const PATH_CASE_INSENSITIVE = process.platform === "win32";

/** 两侧统一分隔符与（win32 上的）大小写后再比较，避免正反斜杠混用误报越界。 */
function normalizeForCompare(value) {
	const unified = String(value).replace(/[\\/]+/g, sep).replace(/[\\/]+$/, "");
	return PATH_CASE_INSENSITIVE ? unified.toLowerCase() : unified;
}

/**
 * 求「真实路径」，供边界校验用；不存在的目标按「解好的父目录 + 原样的名字」回退。
 *
 * 为什么不能只比字面路径：工作区里放一个指向外面的软链接（`ln -s /etc/hostname`），
 * 字面路径落在工作区内，但读写时操作系统会跟着链接跑到工作区外去。这里把每一级
 * 已存在的祖先都换成 `realpathSync` 的结果，链接就不再是「看不见的门」。
 *
 * 不存在 / 不可解析的路径返回原值（`resolve` 一下），保证调用方拿到的是绝对路径。
 */
function realpathLoose(target) {
	const absolute = resolve(String(target ?? ""));
	let current = absolute;
	const tails = [];
	for (let depth = 0; depth < 64; depth += 1) {
		try {
			const head = realpathSync(current);
			return tails.length === 0 ? head : join(head, ...tails.reverse());
		} catch (error) {
			const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
			/* 只有「这一段还不存在」才能往上退；权限之类的问题按字面路径处理，别掩盖成穿越。 */
			if (code !== "ENOENT" && code !== "ENOTDIR") return absolute;
			const parent = dirname(current);
			if (parent === current) return absolute;
			tails.push(basename(current));
			current = parent;
		}
	}
	return absolute;
}

/** 顺手判断一下字面路径本身是不是软链接（删除/改名要用字面路径，不能跟到链接外面）。 */
function isLink(target) {
	try {
		return lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

class PanelError extends Error {
	constructor(code, message, detail) {
		super(message);
		this.name = "PanelError";
		this.code = code;
		this.detail = detail;
	}
}

/** cordis 的 ctx 既能属性直取也能 ctx.get()，两种都试一遍。 */
function serviceOf(ctx, key) {
	try {
		if (typeof ctx.get === "function") {
			const direct = ctx.get(key);
			if (direct !== undefined && direct !== null) return direct;
		}
	} catch { /* 落到属性访问 */ }
	try {
		const viaProxy = ctx[key];
		if (viaProxy !== undefined && viaProxy !== null) return viaProxy;
	} catch { /* 服务缺席 */ }
	return undefined;
}

function workspacesOf(ctx) {
	const registry = serviceOf(ctx, "workspaceRegistry");
	if (registry === undefined || typeof registry.list !== "function") return [];
	try {
		const list = registry.list();
		return Array.isArray(list) ? list : [];
	} catch {
		return [];
	}
}

/**
 * 路径必须落在某个已注册工作区内；返回命中的 workspace 实体。
 *
 * 比的是**真实路径**（见 `realpathLoose`），工作区里指向外面的软链接不再能带着
 * 读写跑到工作区外。`options.allowLink` 只给「操作链接节点本身」的入口用
 * （删除 / 改名 / 移动）：链接摆在某个工作区里就是合法节点，但它指向的目标仍然要
 * 按真实路径判，所以这个开关不会让读写穿出去。
 */
function ownerOf(ctx, resolved, endpoint, options) {
	const allowLink = options !== null && typeof options === "object" && options.allowLink === true;
	const literal = normalizeForCompare(resolved);
	const real = normalizeForCompare(realpathLoose(resolved));
	const link = allowLink && isLink(resolved);
	for (const workspace of workspacesOf(ctx)) {
		if (workspace === null || typeof workspace !== "object") continue;
		const rawBase = typeof workspace.path === "string" ? workspace.path : "";
		if (rawBase.trim() === "") continue;
		const baseReal = normalizeForCompare(realpathLoose(rawBase));
		if (baseReal !== "" && (real === baseReal || real.startsWith(baseReal + sep))) return workspace;
		if (link === true) {
			const baseLiteral = normalizeForCompare(rawBase);
			if (baseLiteral !== "" && (literal === baseLiteral || literal.startsWith(baseLiteral + sep))) return workspace;
		}
	}
	throw new PanelError(
		"path-outside-workspace",
		endpoint + " 只允许访问已注册工作区内的路径（当前：" + resolved + "）",
		{ path: resolved }
	);
}

function messageOf(error) {
	if (error instanceof Error && typeof error.message === "string" && error.message !== "") return error.message;
	return String(error);
}

/** fs 错误 → PanelError；已经是 PanelError 的原样抛出。 */
function fsError(error, prefix) {
	if (error instanceof PanelError) return error;
	const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
	if (code === "ENOENT" || code === "ENOTDIR") return new PanelError("not-found", "路径不存在：" + messageOf(error), {});
	if (code === "EACCES" || code === "EPERM") return new PanelError("forbidden", "没有访问权限：" + messageOf(error), {});
	return new PanelError("internal", prefix + " 失败：" + messageOf(error), {});
}

function requirePath(args, endpoint) {
	const value = args === null || typeof args !== "object" ? undefined : args.path;
	if (typeof value !== "string" || value.trim() === "") {
		throw new PanelError("bad-request", endpoint + " 缺少参数 path", {});
	}
	return resolve(value);
}

/** 名字里带斜杠就等于偷偷换目录，控制字符则会让树渲染出鬼东西 —— 一律拦掉。 */
const BAD_NAME = /[\\/\u0000-\u001f\u007f]/;

function requireName(args, endpoint) {
	const value = args === null || typeof args !== "object" ? undefined : args.name;
	if (typeof value !== "string") {
		throw new PanelError("bad-request", endpoint + " 缺少参数 name", {});
	}
	const name = value.trim();
	if (name === "" || name === "." || name === "..") {
		throw new PanelError("bad-request", "名字不能为空，也不能是 . 或 ..", { name: value });
	}
	if (name === "CON" || name === "PRN" || name === "AUX" || name === "NUL" || /^(COM|LPT)[1-9]$/i.test(name)) {
		throw new PanelError("bad-request", "这是 Windows 保留设备名：" + name, { name });
	}
	if (BAD_NAME.test(name)) {
		throw new PanelError("bad-request", "名字里不能带斜杠或控制字符", { name: value });
	}
	return name;
}

/** 删除、改名都不许把工作区根自己动掉，否则整个工程就没了。 */
function rejectWorkspaceRoot(ctx, resolved, endpoint, options) {
	const owner = ownerOf(ctx, resolved, endpoint, options);
	const sameLiteral = normalizeForCompare(resolved) === normalizeForCompare(owner.path ?? "");
	/* 软链接指向工作区根自己也一样算「动根」—— 面板上没有撤销，删了就是全没了。 */
	const sameReal = normalizeForCompare(realpathLoose(resolved)) === normalizeForCompare(realpathLoose(owner.path ?? ""));
	if (sameLiteral || sameReal) {
		throw new PanelError("path-outside-workspace", endpoint + " 不能作用于工作区根目录", { path: resolved });
	}
	return owner;
}

/** stat 一次；ENOENT 时返回 null 而不是抛错。 */
async function statOrNull(path) {
	try {
		return await stat(path);
	} catch (error) {
		const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

/** lstat 一次（不跟随软链接）；ENOENT 时返回 null。 */
async function lstatOrNull(path) {
	try {
		return await lstat(path);
	} catch (error) {
		const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

/* ------------------------------------------------- 推送状态账本 */

/* 旧账本只迁一次，避免每回读不到都把整个文件翻一遍。 */
let pushStateMigrated = false;

async function readPushState() {
	try {
		return JSON.parse(await readFile(PUSH_STATE_FILE, "utf8"));
	} catch {
		if (!pushStateMigrated) {
			pushStateMigrated = true;
			try {
				const legacy = JSON.parse(await readFile(PUSH_STATE_FILE_LEGACY, "utf8"));
				await writePushState(legacy);
				return legacy;
			} catch { /* 没有旧账本 */ }
		}
		return {};
	}
}

/**
 * 原子写一份 JSON：先写同目录的临时文件再 rename。
 *
 * 直接往目标文件写，写到一半崩掉（或被杀）就是半截 JSON —— 下次读失败、再一写就把
 * 整份内容清空（配置真的这么丢过）。临时名带随机后缀：两个请求同时写也不会撞到
 * 同一个临时文件上互相截断。
 */
async function atomicWriteJson(file, value) {
	await mkdir(dirname(file), { recursive: true });
	const temp = file + ".tmp-" + process.pid + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
	await writeFile(temp, JSON.stringify(value, null, 2), "utf8");
	await rename(temp, file);
}

async function writePushState(state) {
	try {
		await atomicWriteJson(PUSH_STATE_FILE, state);
	} catch { /* 尽力而为：账本写不进去不该让扫描整个失败 */ }
}

/*
	------------------------------------------------- 插件维护的配置

	结构（都存在 CONFIG_FILE 一个文件里）：

		{
		  version: 1,
		  servers: [ { id, label, serverUrl, username, password, env } ],
		  workspaces: { "<归一化后的工作区根>": { serverId, projectUuid } },
		  scaffold: { depsAt: 0 }
		}

	**密码是明文的**，和它要写进去的那份 .env 一个级别（都在本机 DSH_HOME 下）。
	对外一律只发 publicServer()（抹掉 password，只留 hasPassword）—— 面板没有
	任何地方需要把密码读回来，能不出 host 就不出。
*/

/**
 * 项目清单（面板里手动维护的）捋成可信形状：uuid 非空、按 uuid 去重、名字抹平换行。
 *
 * 为什么要有这份清单：候选项目原先只从 `.env` 的注释里捡，可**新铺出来的 `.env`
 * 一条注释都没有**，于是「空目录要去服务器上拉项目」卡在第一步 —— 下拉里没东西可选，
 * 脚本也就没得拉。
 */
function cleanProjects(input) {
	const out = [];
	const seen = new Set();
	for (const item of Array.isArray(input) ? input : []) {
		if (item === null || typeof item !== "object") continue;
		const uuid = envValue(item.uuid ?? "");
		if (uuid === "" || seen.has(uuid)) continue;
		seen.add(uuid);
		out.push({ uuid, name: envValue(item.name ?? "") });
	}
	return out;
}

/** 服务器档案里除密码外的字段，纯函数，随时可以重算。 */
function publicServer(server) {
	const url = typeof server.serverUrl === "string" ? server.serverUrl : "";
	const remote = isRemoteUrl(url);
	return {
		id: server.id,
		label: typeof server.label === "string" ? server.label : "",
		serverUrl: url,
		username: typeof server.username === "string" ? server.username : "",
		hasPassword: typeof server.password === "string" && server.password !== "",
		/* 后台登录那套：账号看得见，密码只给「有没有」。 */
		adminUsername: typeof server.adminUsername === "string" ? server.adminUsername : "",
		hasAdminPassword: typeof server.adminPassword === "string" && server.adminPassword !== "",
		adminTenant: typeof server.adminTenant === "string" ? server.adminTenant : "",
		env: typeof server.env === "string" ? server.env : "",
		remote,
		targetLabel: labelOfUrl(url),
		projects: cleanProjects(server.projects)
	};
}

/** 工作区在配置里的键：大小写与斜杠归一化过，跟账本用的是同一套。 */
function workspaceKey(root) {
	return normalizeForCompare(resolve(root));
}

function newServerId() {
	return "srv-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
}

/** 把磁盘上读来的东西捋成可信形状：字段全、类型对，多余的丢掉。 */
function normalizeConfig(raw) {
	const source = raw !== null && typeof raw === "object" ? raw : {};
	const servers = [];
	for (const item of Array.isArray(source.servers) ? source.servers : []) {
		if (item === null || typeof item !== "object") continue;
		const id = typeof item.id === "string" && item.id !== "" ? item.id : "";
		if (id === "") continue;
		servers.push({
			id,
			label: typeof item.label === "string" ? item.label : "",
			serverUrl: typeof item.serverUrl === "string" ? item.serverUrl.trim() : "",
			username: typeof item.username === "string" ? item.username : "",
			password: typeof item.password === "string" ? item.password : "",
			/*
				后台登录（打开平台自己的页面用）那套凭据，和上面那套「设计器登录」不是一回事。
				只留在档案里，**不往 .env 写** —— 脚本用不到它，少一处密码落盘。
			*/
			adminUsername: typeof item.adminUsername === "string" ? item.adminUsername : "",
			adminPassword: typeof item.adminPassword === "string" ? item.adminPassword : "",
			adminTenant: typeof item.adminTenant === "string" ? item.adminTenant.trim() : "",
			env: typeof item.env === "string" ? item.env : "",
			projects: cleanProjects(item.projects)
		});
	}
	const workspaces = {};
	const rawWorkspaces = source.workspaces !== null && typeof source.workspaces === "object" ? source.workspaces : {};
	for (const key of Object.keys(rawWorkspaces)) {
		const item = rawWorkspaces[key];
		if (item === null || typeof item !== "object") continue;
		workspaces[key] = {
			serverId: typeof item.serverId === "string" ? item.serverId : "",
			projectUuid: typeof item.projectUuid === "string" ? item.projectUuid.trim() : ""
		};
	}
	const rawScaffold = source.scaffold !== null && typeof source.scaffold === "object" ? Number(source.scaffold.depsAt) : 0;
	return {
		version: 1,
		servers,
		workspaces,
		scaffold: { depsAt: Number.isFinite(rawScaffold) && rawScaffold > 0 ? rawScaffold : 0 }
	};
}

/*
	配置文件「读出来是坏的」这件事必须与「本来就没有」区分开。

	`normalizeConfig(null)` 对两种情况都返回空配置，而任何一次写操作都拿着这份空配置
	整份覆盖 —— 半截 JSON（写盘中断 / 两个进程撞在一起）就会把服务器档案、账号、
	项目清单全部抹成空的。真出过一次：3 个档案 + 5 个工作区绑定只剩 1 个空绑定。
	所以这里记一下「上一次读是坏的」（文件在、但读或解析失败），写之前拿它拦一道。
*/
let configBrokenAt = 0;

async function readConfig() {
	let text = null;
	try {
		text = await readFile(CONFIG_FILE, "utf8");
	} catch (error) {
		/* 文件不存在是正常状态（第一次用），不算坏。 */
		if (error !== null && typeof error === "object" && error.code === "ENOENT") configBrokenAt = 0;
		else configBrokenAt = Date.now();
		return normalizeConfig(null);
	}
	try {
		const parsed = JSON.parse(text);
		configBrokenAt = 0;
		return normalizeConfig(parsed);
	} catch {
		configBrokenAt = Date.now();
		return normalizeConfig(null);
	}
}

async function writeConfig(config) {
	await atomicWriteJson(CONFIG_FILE, config);
}

/* 读-改-写必须排队：两个面板请求同时改配置时，后写的会把先写的改动整份覆盖掉。 */
let configQueue = Promise.resolve();

/** 改配置的统一入口：读 → 改 → 写（排在上一次读写之后）。 */
function updateConfig(mutate) {
	const next = configQueue.then(() => runUpdateConfig(mutate));
	/* 队列不能因为一次失败就断掉：吞掉这一环的错误，让下一次还能排上。 */
	configQueue = next.catch(() => {});
	return next;
}

async function runUpdateConfig(mutate) {
	const config = await readConfig();
	const result = await mutate(config);
	if (configBrokenAt !== 0 && config.servers.length === 0) {
		/* 读到的是坏文件（当前解析出来是空），把它备份下来，这次写入直接拒绝。 */
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		const backup = join(DSH_HOME_DIR, "project-config.broken-" + stamp + ".json");
		await copyFile(CONFIG_FILE, backup).catch(() => {});
		throw new PanelError(
			"config-unreadable",
			"面板配置读不出来（JSON 坏了？），已原样备份到 " + backup + "，这次没有覆盖它。修好或删掉这个文件后重试。",
			{ backup, file: CONFIG_FILE }
		);
	}
	await writeConfig(config);
	return result;
}

/**
 * 把一段配置合并进 .env 文本。
 *
 * 规则：`KEY=value` 的生效行就地替换；注释行**一行都不动** —— 平台把十个项目
 * uuid、几个服务器地址都注释着堆在同一份文件里，那是值钱的东西，覆盖掉就没了。
 * 键在文件里只有注释版本（或压根没有）时，在末尾追加一行生效的。
 */
function mergeEnvText(text, patch) {
	const lines = String(text ?? "").split(/\r?\n/);
	const written = [];
	const missing = new Set(Object.keys(patch));
	for (let i = 0; i < lines.length; i += 1) {
		const assign = ENV_ASSIGN_RE.exec(lines[i]);
		if (assign === null || assign[1] !== undefined) continue;
		const key = assign[2];
		if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
		missing.delete(key);
		/* 已经就是这个值 —— 别动那一行，也别把它算进 written（written 是「真改了什么」）。 */
		if (lines[i] === key + "=" + patch[key]) continue;
		lines[i] = key + "=" + patch[key];
		written.push(key);
	}
	/* 文件末尾的空行先去掉，免得追加的行和上文隔着一个空行。 */
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	for (const key of Object.keys(patch)) {
		if (!missing.has(key)) continue;
		lines.push(key + "=" + patch[key]);
		written.push(key);
	}
	return { text: lines.join("\n") + "\n", written };
}

/** 写入前留一份原件；只留最近 ENV_BACKUP_KEEP 份。返回备份文件名，失败给空串。 */
async function backupEnvFile(root) {
	try {
		await mkdir(ENV_BACKUP_DIR, { recursive: true });
		const prefix = basename(root) + "-";
		const stamp = new Date().toISOString().replace(/[:.]/g, "-");
		/*
			名字末尾要加随机后缀：同一毫秒里连点两次「跑脚本」会算出同一个 stamp，
			两次 copyFile 就是后写覆盖先写（备份等于没做）。也顺便让清理时的匹配
			能精确到「本工作区自己留下的备份」。
		*/
		const tag = Math.random().toString(36).slice(2, 6);
		const name = prefix + stamp + "-" + tag + ".env";
		await copyFile(join(root, ".env"), join(ENV_BACKUP_DIR, name));
		const olds = [];
		for (const dirent of await readdir(ENV_BACKUP_DIR, { withFileTypes: true })) {
			if (!dirent.isFile() || !dirent.name.startsWith(prefix)) continue;
			/*
				前缀是 `basename(root)-`，所以工作区 `a` 的备份名会被工作区 `a-b`
				的备份名也「startsWith」到（`a-b-2026-…`）。后半段必须是
				「时间戳-随机串.env」才算本工作区的，否则清理 `a` 时会顺手删掉 `a-b` 的备份。
			*/
			const rest = dirent.name.slice(prefix.length);
			if (/^[0-9T-]+-[a-z0-9]{4}\.env$/.test(rest) !== true) continue;
			const info = await statOrNull(join(ENV_BACKUP_DIR, dirent.name));
			olds.push({ name: dirent.name, at: info === null ? 0 : info.mtimeMs });
		}
		olds.sort((left, right) => right.at - left.at);
		for (const old of olds.slice(ENV_BACKUP_KEEP)) {
			await rm(join(ENV_BACKUP_DIR, old.name), { force: true }).catch(() => {});
		}
		return name;
	} catch {
		/* 备份失败不该拦住写 .env，但要把「没备份成」如实告诉调用方。 */
		return "";
	}
}

/**
 * 把面板里存的档案写进工作区的 .env。
 *
 * 脚本只认 .env 与 process.env，别的它看不见 —— 配置存在 DSH_HOME 下，
 * 跑之前必须落到工作上。注释行一行不动（平台把项目 uuid、备选地址都注释着
 * 堆在同一份文件里，覆盖掉就没了），有原件先备份。
 *
 * serverId / projectUuid 给空串就用工作区已绑定的；没绑定返回 null（不动磁盘）。
 * `override`（`{ serverUrl, projectUuid }`）只对这一趟生效，详见函数体里的注释。
 */

/*
	后台管理登录（manager/web/login）必须用的项目 id（= 平台登录页 URL 上的 pid）。
	用项目自己的 uuid 会得到「用户名或密码错误」—— 平台把「项目不对」伪装成了「密码错」。
	这个值写进 .env 的 ADMIN_LOGIN_PID，供 scaffold 里的脚本登录后台用。详见 NOTES.md。

	别和编辑器页那条混了：publish.html 认的是另一套会话，走的是 web_user/login
	（见 lib/client.js 的 WEB_USER_LOGIN_PATH）。那套接口对 projectUuid 不挑，实测
	平台常量和项目真实 uuid 都收，插件按平台自己的登录页那样传项目真实 uuid。
*/
const PLATFORM_LOGIN_PROJECT = "beddb82e95d14952b7a80c014c4c19c7";

async function applyConfigToEnv(root, serverId, projectUuid, override) {
	const config = await readConfig();
	const key = workspaceKey(root);
	const current = config.workspaces[key] === undefined
		? { serverId: "", projectUuid: "" }
		: config.workspaces[key];
	const wantedId = typeof serverId === "string" && serverId !== "" ? serverId : current.serverId;
	let wantedUuid = typeof projectUuid === "string" && projectUuid !== "" ? projectUuid : current.projectUuid;
	/*
		`override` = 这一趟按工程目录自己记的来源服务器跑（文件树里每台服务器一个
		文件夹，点谁的工程就该连谁）。给了它就不改工作区绑定 —— 那只是这一次运行的事。
	*/
	const over = override !== null && typeof override === "object" ? override : null;
	const overRaw = over === null ? "" : envValue(over.serverUrl);
	/* 工程目录里记的地址可能带路径（从浏览器地址栏复制的），写进 .env 前先砍到 origin。 */
	const overUrl = overRaw === "" ? "" : normalizeServerUrl(overRaw);
	if (overRaw !== "" && overUrl === "") {
		throw new PanelError(
			"bad-server-url",
			"这个工程记录的服务器地址不是 http/https 地址，没法拼接口：" + overRaw,
			{ serverUrl: overRaw }
		);
	}
	const overUuid = over === null ? "" : envValue(over.projectUuid);
	/* 工作区没绑定服务器，但工程目录自己记了来源 —— 那就按它跑。 */
	if (wantedId === "" && overUrl === "") return null;
	let server = config.servers.find((item) => item.id === wantedId);
	/*
		档案里也有这个地址：整条档案换过去（账号 / 后台账号跟着换）。
		档案里没有（工程是从别处拷来的，或者这条服务器只在 .env 里手工填过）：
		只写地址，账号密码沿用 `.env` 里现有的 —— 这里没有凭据可写，硬写空值会把
		人手填的账号密码抹掉。
	*/
	const matched = overUrl === "" ? undefined : config.servers.find((item) => sameServerUrl(item.serverUrl, overUrl));
	const linkOnly = overUrl !== "" && matched === undefined;
	if (matched !== undefined) server = matched;
	if (server === undefined && linkOnly !== true) return null;
	if (overUuid !== "") wantedUuid = overUuid;
	const pickedUrl = overUrl === "" ? envValue(server.serverUrl) : overUrl;
	const cleanUrl = pickedUrl === "" ? "" : normalizeServerUrl(pickedUrl);
	if (pickedUrl !== "" && cleanUrl === "") {
		throw new PanelError(
			"bad-server-url",
			"服务器地址不是 http/https 地址，没法拼接口：" + pickedUrl,
			{ serverUrl: pickedUrl }
		);
	}
	const patch = {
		SERVER_URL: cleanUrl
	};
	if (linkOnly !== true) {
		patch.USERNAME = envWrite(envValue(server.username));
		patch.PASSWORD = envWrite(secretValue(server.password));
		if (server.env !== "") patch.ENV = envWrite(envValue(server.env));
	}
	if (wantedUuid !== "") patch.PROJECT_UUID = wantedUuid;
	/*
		后台管理登录那套也落到 .env。业务接口（openapi / crud）只认后台会话，而脚本里
		`utils.resolveLogin()` 是看 ADMIN_USERNAME + ADMIN_PASSWORD 在不在来决定用哪套登录的
		—— 只写进 spawnEnv 的话，用户在终端手动 `node source-page-pull.js` 就会退回设计器登录，
		表现是「明明登录成功了，业务接口却报请重新登录」。
		ADMIN_PASSWORD 允许为空（那就退回设计器登录，和没填后台账号一个效果）；
		ADMIN_TENANT 空则写平台默认租户 admin。

		`linkOnly` 那趟不写：那台服务器在面板里没有档案，也就没有后台账号可写。
	*/
	if (linkOnly !== true) {
		patch.ADMIN_USERNAME = envWrite(envValue(server.adminUsername));
		patch.ADMIN_PASSWORD = envWrite(secretValue(server.adminPassword));
		patch.ADMIN_TENANT = envWrite(envValue(server.adminTenant === "" ? "admin" : server.adminTenant));
		patch.ADMIN_LOGIN_PID = PLATFORM_LOGIN_PROJECT;
	}
	const file = join(root, ".env");
	const before = await readOpt(file);
	const merged = mergeEnvText(before === null ? "" : before, patch);
	let backup = "";
	/*
		内容没变化就别动它。每跑一次脚本都拷一份一模一样的备份的话，10 份的上限很快被
		这种垃圾挤满 —— 真出事那天想找的那一份早被顶掉了。
		判据看的是**整份文本**，不是 written：file 末尾多余的空行也会被规范化，
		那种情况下 written 是空的、文本却真的变了。
	*/
	const needsWrite = before === null || merged.text !== before;
	if (needsWrite) {
		backup = before === null ? "" : await backupEnvFile(root);
		try {
			await writeFile(file, merged.text, "utf8");
		} catch (error) {
			throw fsError(error, "projectApplyConfig");
		}
	}
	/*
		override 那一趟不改绑定：工程目录自己的来源服务器只是「这次连哪」，不该把
		工作区的默认绑定挪过去（否则回到别的工程下再点，就跟着错了）。
	*/
	if (overUrl === "" && (current.serverId !== server.id || current.projectUuid !== wantedUuid)) {
		await updateConfig((draft) => {
			draft.workspaces[key] = { serverId: server.id, projectUuid: wantedUuid };
		});
	}
	return { path: file, created: before === null, backup, written: merged.written, unchanged: needsWrite !== true, server, projectUuid: wantedUuid };
}

/**
 * 服务器地址只留「协议 + 主机 + 端口」。
 *
 * 平台上随手能复制到带路径的地址
 * （`http://host:port/youyaboot-admin/magicalcoder/index.html#/dashboard`）：
 * 粘进面板档案或工程目录的 `.project-source.json` 后，脚本拿它拼
 * `${SERVER_URL}/youyaboot-admin/...` 就会变成两段路径叠在一起 —— 登录那一步
 * 直接 405，而且面板每次跑脚本前还会把脏地址原样写回 `.env`，手动改都被覆盖。
 *
 * 这里统一砍到 origin。解析不出来（不是 http/https、或者压根不是个 URL）
 * 返回空串，调用方据此报 `bad-server-url`，不要静默放行。
 */
function normalizeServerUrl(raw) {
	const text = String(raw ?? "").trim();
	if (text === "") return "";
	let parsed = null;
	try {
		parsed = new URL(text);
	} catch {
		parsed = null;
	}
	/*
		老配置里可能只写了 `主机:端口`（没有协议），按 http 补一下再认 —— 这种地址
		以前也能跑，别因为这次规整把它判成坏地址。
	*/
	if (parsed === null && /^[A-Za-z0-9.-]+(:\d+)?([/?#]|$)/.test(text)) {
		try {
			parsed = new URL("http://" + text);
		} catch {
			parsed = null;
		}
	}
	if (parsed === null) return "";
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
	return parsed.origin;
}

/** 两条服务器地址是不是同一台：协议、尾斜杠、大小写都不该影响判断。 */
function sameServerUrl(left, right) {
	const norm = (value) => String(value ?? "").trim().replace(/\/+$/, "").toLowerCase();
	return norm(left) !== "" && norm(left) === norm(right);
}

/** 读一个工程目录的来源标记（`.project-source.json`）；没有 / 坏了都当没有。 */
async function readSourceMark(dir) {
	const text = await readOpt(join(dir, ".project-source.json"));
	if (text === null) return null;
	try {
		const info = JSON.parse(text);
		if (info === null || typeof info !== "object") return null;
		const rawUrl = typeof info.serverUrl === "string" ? info.serverUrl.trim() : "";
		/* 老标记里可能存着从浏览器地址栏复制的带路径地址，一律砍到 origin。 */
		const serverUrl = rawUrl === "" ? "" : normalizeServerUrl(rawUrl);
		const projectUuid = typeof info.projectUuid === "string" ? info.projectUuid.trim() : "";
		if (serverUrl === "" && projectUuid === "") return null;
		return { serverUrl, projectUuid };
	} catch {
		return null;
	}
}

/**
 * 服务器地址 → 服务器文件夹名（`http://1.2.3.4:28080` → `1.2.3.4-28080`）。
 *
 * 必须和 `scaffold/utils.js` 的 `serverKey()` 一字不差：脚本按它建目录，面板按它
 * 找目录、判定「这层是不是服务器文件夹」，两边算出来不一样就谁也认不出谁。
 */
function serverDirKeyOf(serverUrl) {
	const raw = String(serverUrl ?? "").trim();
	if (raw === "") return "unknown";
	const hostPort = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, "").split("/")[0];
	const dotted = hostPort.replace(/:(\d+)$/, "-$1");
	const cleaned = dotted.replace(/[^A-Za-z0-9._-]/g, "_");
	/* `.` / `..` 这种「全是点」的名字当目录名就是「当前目录 / 上一级」，必须换占位名。 */
	if (cleaned === "" || /^\.+$/.test(cleaned)) return "unknown";
	return cleaned;
}

/** 目录名里能用的时间戳（本地时间 `2026-11-03T16-20-33`），给整理时的备份目录用。 */
function stampNow() {
	const now = new Date();
	const pad = (value) => String(value).padStart(2, "0");
	return (
		now.getFullYear() +
		"-" +
		pad(now.getMonth() + 1) +
		"-" +
		pad(now.getDate()) +
		"T" +
		pad(now.getHours()) +
		"-" +
		pad(now.getMinutes()) +
		"-" +
		pad(now.getSeconds())
	);
}

/**
 * 写工程的来源标记（合并已有键）。
 *
 * 整理老目录时补一份 —— 老目录可能压根没有标记（上一版脚本不写它），不补的话
 * 下次面板还是认不出这个服务器文件夹里躺着谁。
 */
async function writeSourceMark(dir, serverUrl, projectUuid, serverKey) {
	const file = join(dir, ".project-source.json");
	const before = await readOpt(file);
	let merged = {};
	if (before !== null) {
		try {
			const parsed = JSON.parse(before);
			if (parsed !== null && typeof parsed === "object") merged = parsed;
		} catch {
			merged = {};
		}
	}
	const cleanUrl = normalizeServerUrl(serverUrl);
	const next = Object.assign({}, merged, {
		/* 能规整就写干净的 origin；实在解析不出来才保留原值，免得把用户的数据洗没。 */
		serverUrl: cleanUrl === "" ? serverUrl : cleanUrl,
		projectUuid,
		serverKey
	});
	const text = JSON.stringify(next, null, 2) + "\n";
	/* 内容没变就别碰 mtime —— 推送账本盯着它。 */
	if (before === text) return next;
	try {
		await writeFile(file, text, "utf8");
	} catch (error) {
		throw fsError(error, "projectTidyDirs");
	}
	return next;
}

/**
 * 从某个目录往上找工程的来源标记。
 *
 * 树上点「推送」时给的是单元自己的目录（页面 / API / 分组），上面某一层才是工程
 * 目录；一路找到工作区根为止。找到就返回 `{ serverUrl, projectUuid }`，否则 null
 * —— 调用方据此决定「按工程自己的服务器跑」还是「照旧用工作区绑定」。
 */
async function findProjectSource(root, start) {
	if (typeof start !== "string" || start.trim() === "") return null;
	const rootPath = resolve(root);
	let here = resolve(start);
	for (let level = 0; level < 12; level += 1) {
		/* 一路往上，出了工作区就别再看了（越界路径必然是调用方给错了）。 */
		if (here !== rootPath && here.startsWith(rootPath + sep) !== true) return null;
		if (here !== rootPath) {
			const mark = await readSourceMark(here);
			if (mark !== null) return mark;
		}
		const parent = dirname(here);
		if (parent === here) return null;
		here = parent;
	}
	return null;
}

/** 值里的换行会把 .env 撕成两行，写之前拍平。 */
function envValue(value) {
	return String(value ?? "").replace(/[\r\n]+/g, " ").trim();
}

/** 密码不做 trim（前后空格可能就是密码的一部分），只把换行摘掉。 */
function secretValue(value) {
	return String(value ?? "").replace(/[\r\n]+/g, "");
}

/**
 * 写进 `.env` 的值怎么摆。
 *
 * 密码可能是「前后带空格」「带 #」「本身就带引号」：不加引号写进去，脚本读回来
 * `.trim()` 一下就变了（首尾空格全没了），`#` 还会被当成注释。只有需要保护的值
 * 才加双引号（里面 `"` 与 `\` 转义），普通值保持裸着 —— 人工看 `.env` 时清爽。
 */
function envWrite(value) {
	const text = String(value ?? "").replace(/[\r\n]+/g, "");
	if (text === "" || /^[A-Za-z0-9._@:/+-]+$/.test(text)) return text;
	return '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

/** 把 `.env` 里读到的值还原：只有被双引号整段包住的才去引号 + 反转义。 */
function unwrapEnvValue(text) {
	if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
		return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
	}
	return text;
}

/* ------------------------------------------------- 自带脚手架 */

/*
	空目录里没有 source-*.js，平台那套拉取脚本根本跑不起来 —— 光把 .env 变成
	「插件可维护」还不够。模板随插件走（scaffold/ 目录），铺到目标工作区。

	npm 依赖不在每个新目录里各装一遍，也不进插件的 dependencies：随插件发一份
	0.8MB 的 bundle（scaffold/vendor），跑脚本时用 NODE_PATH 指过去复用；目标目录
	若自带 node_modules（平台拉的），那边优先，NODE_PATH 兜底。
*/

/** 脚手架真正要用的四个包；缺一个，铺出去的脚本就跑不起来。 */
const SCAFFOLD_DEPS = ["axios", "archiver", "form-data", "unzipper"];

/**
 * 那个 node_modules 里四个包齐不齐。
 *
 * 不能只看目录在不在：npm 先建目录后写文件，装到一半被打断会留下空壳，
 * 只看目录就会误判「装好了」，脚本一跑 require 才炸（2026-11-27 遇到过一次，
 * 空目录摆了 12 秒）。所以认 package.json。
 */
async function hasScaffoldDeps(dir) {
	for (const name of SCAFFOLD_DEPS) {
		if ((await statOrNull(join(dir, name, "package.json"))) === null) return false;
	}
	return true;
}

/**
 * 这四个包所在的那份 node_modules（或等价的转发目录）；找不到给空串。
 *
 * 顺序：随插件发布的 `scaffold/vendor` → DSH_HOME/scaffold-deps（按需装、所有工作区
 * 共用）→ 插件目录里那份（`link:` 开发时 npm install 出来的）→ profile 的
 * node_modules（显式装上这四个包时会有）。vendor 排第一是因为它**一定在**且版本
 * 和当前插件对齐；客户机器上没有 npm，后面几项全都指望不上。
 * NODE_PATH 只要求指向一个「require 得到这四个包」的目录，是哪一份无所谓。
 */
async function scaffoldModules() {
	if (await hasScaffoldDeps(SCAFFOLD_VENDOR)) return SCAFFOLD_VENDOR;
	const shared = join(SCAFFOLD_DEPS_DIR, "node_modules");
	if (await hasScaffoldDeps(shared)) return shared;
	if (await hasScaffoldDeps(SCAFFOLD_MODULES)) return SCAFFOLD_MODULES;
	let dir = PANEL_ROOT;
	for (let depth = 0; depth < 4; depth += 1) {
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
		const candidate = join(dir, "node_modules");
		if (await hasScaffoldDeps(candidate)) return candidate;
	}
	return "";
}

/**
 * npm 的入口脚本路径。
 * Windows 上 node 从 20.12 起禁止 shell:false 直接跑 .cmd（CVE-2024-27980），
 * 所以统一用 host 自己的 node 去跑 npm-cli.js，不碰 npm.cmd。
 */
async function npmCli() {
	const home = dirname(process.execPath);
	for (const candidate of [
		join(home, "node_modules", "npm", "bin", "npm-cli.js"),
		join(home, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
		join(home, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js")
	]) {
		if ((await statOrNull(candidate)) !== null) return candidate;
	}
	return "";
}

/** 装依赖的进度；一次只允许一个。 */
const scaffoldInstall = { busy: false, doneAt: 0, code: null, log: "", error: "" };

function startScaffoldInstall(npm) {
	scaffoldInstall.busy = true;
	scaffoldInstall.code = null;
	scaffoldInstall.log = "";
	scaffoldInstall.error = "";
	/*
		特意装到 DSH_HOME/scaffold-deps、且只装这四个包：插件自己的 dependencies
		保持为空，DSH 的 generation 校验才不会顺着 readable-stream 的传递依赖报错。
	*/
	const args = [npm, "install", "--no-audit", "--no-fund", "--omit=dev", ...SCAFFOLD_DEPS];
	const child = spawn(process.execPath, args, {
		cwd: SCAFFOLD_DEPS_DIR,
		shell: false,
		windowsHide: true
	});
	const append = (chunk) => {
		scaffoldInstall.log = (scaffoldInstall.log + chunk).slice(-8000);
	};
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", append);
	child.stderr.on("data", append);
	child.on("error", (error) => {
		scaffoldInstall.busy = false;
		scaffoldInstall.doneAt = Date.now();
		scaffoldInstall.code = -1;
		scaffoldInstall.error = messageOf(error);
	});
	child.on("close", (code) => {
		scaffoldInstall.busy = false;
		scaffoldInstall.doneAt = Date.now();
		scaffoldInstall.code = typeof code === "number" ? code : -1;
	});
	try { child.stdin.end(); } catch { /* 已经退了 */ }
	return typeof child.pid === "number" ? child.pid : 0;
}

/**
 * 把模板实际拷进 root。**不管并发** —— 并发的调用由 scaffoldInto 合成。
 *
 * 只拷两批：`RUN_SCRIPT_RE` 匹配的 `source-*.js`，以及 `SCAFFOLD_FILES`
 * （`utils.js` / `package.json` / `AGENTS.md` / `project-rules.md` / `help.md`）。
 * **已存在的文件一律不动** —— 平台拉过的目录里那几个脚本可能已经比模板新，
 * 用户手改过的更不能覆盖。
 */
async function scaffoldCopy(root, endpoint) {
	let dirents;
	try {
		dirents = await readdir(SCAFFOLD_SRC, { withFileTypes: true });
	} catch {
		throw new PanelError("internal", endpoint + " 读不到插件自带的脚手架模板", { path: SCAFFOLD_SRC });
	}
	const copied = [];
	const skipped = [];
	const updated = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const isScript = RUN_SCRIPT_RE.test(dirent.name) || dirent.name === "utils.js";
		if (isScript !== true && !SCAFFOLD_FILES.includes(dirent.name)) continue;
		const target = join(root, dirent.name);
		const source = join(SCAFFOLD_SRC, dirent.name);
		/*
			哪些文件「内容变了就覆盖」：
			- `source-*.js` / `utils.js`：插件生成的脚本，用户不该改；
			- `AGENTS.md`：工作区指令入口，由插件托管；
			- `project-rules.md`：规范模板。用户可能往里加过自己的条款，所以覆盖前先留一份
			  `project-rules.local.md`（只留第一次，不碰用户已经写过的备份）。
			`help.md` / `package.json` 保持不动：一个是给人看的说明，一个是工作区自己的配置。
		*/
		const refreshed = isScript === true || dirent.name === "AGENTS.md" || dirent.name === "project-rules.md";
		if ((await statOrNull(target)) !== null) {
			if (refreshed === true) {
				let same = false;
				try {
					const [from, to] = await Promise.all([readFile(source), readFile(target)]);
					same = from.equals(to);
				} catch {
					same = false;
				}
				if (same !== true) {
					try {
						if (dirent.name === "project-rules.md") {
							const backup = join(root, "project-rules.local.md");
							if ((await statOrNull(backup)) === null) await copyFile(target, backup);
						}
						await copyFile(source, target);
					} catch (error) {
						throw fsError(error, endpoint);
					}
					updated.push(dirent.name);
					continue;
				}
			}
			skipped.push(dirent.name);
			continue;
		}
		try {
			await copyFile(source, target);
		} catch (error) {
			throw fsError(error, endpoint);
		}
		copied.push(dirent.name);
	}
	const modules = await scaffoldModules();
	/*
		手动在终端跑脚本（help.md 里就是这么教的）拿不到面板注入的 NODE_PATH，
		所以把 bundle 也铺进工作区根的 `.mc-deps/`，脚本里的 loadDep 会去那儿找。
		它是插件生成的产物、不是用户改的文件，所以**总是覆盖**（版本得跟着插件走）；
		按大小判断，避免每次点「铺脚手架」都把 0.8MB 重写一遍。
	*/
	let bundled = "";
	const vendorBundle = join(SCAFFOLD_VENDOR, "deps.cjs");
	if ((await statOrNull(vendorBundle)) !== null) {
		const target = join(root, ".mc-deps", "deps.cjs");
		try {
			const existing = await statOrNull(target);
			if (existing === null || existing.size !== (await stat(vendorBundle)).size) {
				await mkdir(dirname(target), { recursive: true });
				await copyFile(vendorBundle, target);
			}
			bundled = ".mc-deps/deps.cjs";
		} catch (error) {
			throw fsError(error, endpoint);
		}
	}
	return {
		path: root,
		copied,
		updated,
		skipped,
		modules,
		bundled,
		needDeps: modules === "" && (await statOrNull(join(root, "node_modules"))) === null
	};
}

/*
	同一个根上并发的 projectScaffold 合成一次。

	客户端虽然把「铺脚手架」按钮 disabled 了，但那是下一次渲染才生效的 —— 同一帧里
	连点两下仍可能并发进来。两个 copyFile 抢同一个目标，输的那个在 Windows 上会
	EBUSY / EPERM，用户只看到一句莫名其妙的「铺脚手架失败」，而实际上文件已经铺好了。
*/
const scaffoldRuns = new Map();

async function scaffoldInto(root, endpoint) {
	const key = normalizeForCompare(root);
	const running = scaffoldRuns.get(key);
	if (running !== undefined) return running;
	/* 先把 promise 放进表里再 await —— 中间不能让出控制权，否则第二次调用看不到它。 */
	const task = scaffoldCopy(root, endpoint);
	scaffoldRuns.set(key, task);
	try {
		return await task;
	} finally {
		scaffoldRuns.delete(key);
	}
}

/* ------------------------------------------------- 全局工作区指令 */

/**
 * 全局指令的安装状态。纯读：装没装、多少字节、跟当前模板一不一致。
 *
 * `stale` 说的是「装了，但字节数和当前模板对不上」——插件升级换过模板时会出现，
 * 面板据此提示可以重装。**不做内容比对**：用户完全可能自己改过那份文件，
 * 内容比对会把「用户改过」和「模板换过」混成一件事，而字节不一致已经够提示了。
 */
async function globalRulesState() {
	const template = await statOrNull(GLOBAL_RULES_SRC);
	const installed = await statOrNull(GLOBAL_RULES_FILE);
	const srcBytes = template === null ? 0 : template.size;
	const bytes = installed === null ? 0 : installed.size;
	return {
		path: GLOBAL_RULES_FILE,
		exists: installed !== null,
		bytes,
		srcBytes,
		stale: installed !== null && srcBytes > 0 && bytes !== srcBytes
	};
}

/** 两个文件逐字节相同才回 true。读不到即 false —— 当作「不一样」，这样不会误删。 */
async function sameBytes(left, right) {
	try {
		const [a, b] = await Promise.all([readFile(left), readFile(right)]);
		return a.equals(b);
	} catch {
		return false;
	}
}

/**
 * 有上限的并发闸门。
 *
 * 扫描和校验全是 await 串行的 fs 调用，一次只放一个请求进 libuv 线程池（默认 4 个
 * 工作线程），线程池大半时间是闲的 —— 真项目上 2200 多个目录、12000 多个文件，
 * 串行跑要五秒以上。包一层就能把线程池喂饱。
 *
 * **不要拿它包住整个递归调用**：父调用握着名额等子调用，名额耗尽就死锁。
 * 只包真正做 I/O 的那一小段，递归本身用 Promise.all 铺开。
 */
function limiter(max) {
	let active = 0;
	const queue = [];
	const pump = () => {
		if (active >= max || queue.length === 0) return;
		active += 1;
		const job = queue.shift();
		Promise.resolve()
			.then(job.run)
			.then(job.resolve, job.reject)
			.finally(() => {
				active -= 1;
				pump();
			});
	};
	return (run) => new Promise((resolve, reject) => {
		queue.push({ run, resolve, reject });
		pump();
	});
}

/**
 * 扫描用的并发上限。
 *
 * 原来给 16，远宽于 libuv 默认的 4 个线程池工作线程：名额大部分时候只是把 fs 请求
 * 排进线程池的队列里。后台扫推送状态时这些排队请求会把用户点开目录的 readdir
 * 压在后面几十秒，面板那头只好报「读取超时」。现在和线程池同宽，且每个名额真正
 * 提交 I/O 之前还要先给交互请求让路（见 scanSlot），扫描慢一点没关系，点得开才要紧。
 */
const SCAN_LIMIT = 4;
const rawScanSlot = limiter(SCAN_LIMIT);

/*
 * 交互请求让路闸门。
 *
 * 目录列取（listProjectEntries）和后台扫描（推送状态、校验、快照）共用同一个 libuv
 * 线程池。光限流不够 —— 扫描名额占满时，列取请求仍然要排在一堆目录读取后面。这里
 * 让每个扫描名额在提交下一次 I/O 前先等「没有列取在飞、且安静了一小会儿」，把线程
 * 池的优先权交给用户正在点击的那一层目录。
 *
 * 只在真正做 I/O 的小段上包（limiter 的约定），列取请求本身永远不经过这个闸门，
 * 所以不存在互相等待的死锁。
 */
const LIST_QUIET_MS = 80;
let listRequestsInFlight = 0;
let lastListRequestAt = 0;
function beginListRequest() {
	listRequestsInFlight += 1;
	lastListRequestAt = Date.now();
}
function endListRequest() {
	listRequestsInFlight = Math.max(0, listRequestsInFlight - 1);
	lastListRequestAt = Date.now();
}
async function yieldToListRequests() {
	for (;;) {
		if (listRequestsInFlight <= 0 && Date.now() - lastListRequestAt >= LIST_QUIET_MS) return;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
const scanSlot = (run) =>
	rawScanSlot(async () => {
		await yieldToListRequests();
		return run();
	});

/**
 * 把一个目录（含子孙）拍成两样东西：
 *  - files：{ 相对路径: mtimeMs }，推送账本比的快照；
 *  - names：这一层**直接子项**的名字集合，给校验用。
 *
 * names 是顺手捞的：这次 readdir 本来就要做，把它留下来，校验就不必再去盲读
 * 「page.css 在不在」这种事 —— 真项目上 2179 个单元各盲读 6 个候选文件、其中大半
 * 不存在，光这些 ENOENT 就要三秒。
 */
async function snapshotOf(dir) {
	const files = {};
	const names = new Set();
	const walk = async (current, rel) => {
		let dirents;
		try {
			dirents = await scanSlot(() => readdir(current, { withFileTypes: true }));
		} catch {
			return;
		}
		const subdirs = [];
		const stats = [];
		for (const dirent of dirents) {
			if (/^(\.|.*\.temp-)/.test(dirent.name)) continue;
			if (rel === "") names.add(dirent.name);
			const abs = join(current, dirent.name);
			const next = rel === "" ? dirent.name : rel + "/" + dirent.name;
			if (dirent.isDirectory()) subdirs.push([abs, next]);
			else if (dirent.isFile()) stats.push([abs, next]);
		}
		await Promise.all(stats.map(async ([abs, next]) => {
			try {
				const info = await scanSlot(() => stat(abs));
				files[next] = Math.round(info.mtimeMs);
			} catch { /* 扫描途中被删了 */ }
		}));
		await Promise.all(subdirs.map(([abs, next]) => walk(abs, next)));
	};
	await walk(dir, "");
	return { files, names };
}

/** 只要快照（账本那几个调用点用）。 */
async function snapshotDir(dir) {
	return (await snapshotOf(dir)).files;
}

/*
	推送戳：`scaffold/utils.js` 的 `appendPushMark()` 在每次推送成功后往工作区根
	`.push-log.jsonl` 追加一行 `{ at, zone, dir }`。

	面板自己的推送会在跑完时逐单元记账，用不着它；但 AI 会话 / 手动在终端里跑
	`node source-page-push.js …` 也能推成功，面板不知道，那一片就一直停在「待推送」。
	扫描时补一笔：单元里所有文件的 mtime 都不晚于戳，说明磁盘上这版就是推上去的那版。
*/
const PUSH_LOG_FILE = ".push-log.jsonl";

/*
	日志只解析尾部这一截。

	`.push-log.jsonl` 会一直涨（真机上已经顶到 20000 行），而补账只关心「最近的戳」：
	prunePushLog 保留 30 天，30 天前的戳对今天该不该亮没有意义。整份解析在真机上
	要多花一两秒，换来的是零收益。
*/
const PUSH_LOG_TAIL_LINES = 4000;

/* 读日志时最多从文件尾部读这么多字节：够 4000 行用，又不会被几个 GB 的日志拖死。 */
const PUSH_LOG_TAIL_BYTES = 4 * 1024 * 1024;

/*
	一次「补校验」最多处理多少个单元。

	面板把扫描时跳过的单元分批送回来，每批 300 个；这个上限是兜底，防止某个
	调用方一把梭几千个，把一次请求拖成十几秒。
*/
const MAX_LINT_RELS = 800;

async function readPushLog(root) {
	const file = join(root, PUSH_LOG_FILE);
	/* 只从尾部读：整份读进来再截断，日志涨到几十 MB 时白白吃掉内存和 IO。 */
	const info = await statOrNull(file);
	if (info === null || info.size === 0) return [];
	const from = info.size > PUSH_LOG_TAIL_BYTES ? info.size - PUSH_LOG_TAIL_BYTES : 0;
	let text = "";
	const handle = await open(file, "r");
	try {
		const length = info.size - from;
		const buffer = Buffer.alloc(length);
		let offset = 0;
		while (offset < length) {
			const { bytesRead } = await handle.read(buffer, offset, length - offset, from + offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		text = buffer.subarray(0, offset).toString("utf8");
	} catch {
		return [];
	} finally {
		await handle.close().catch(() => {});
	}
	/* 从中间切进来时第一行是半截 JSON：丢掉它，不然它永远解析失败。 */
	if (from > 0) {
		const firstNewline = text.indexOf("\n");
		text = firstNewline === -1 ? "" : text.slice(firstNewline + 1);
	}
	const lines = text.split("\n");
	const start = lines.length > PUSH_LOG_TAIL_LINES ? lines.length - PUSH_LOG_TAIL_LINES : 0;
	const list = [];
	for (let index = start; index < lines.length; index += 1) {
		const raw = lines[index].trim();
		if (raw === "") continue;
		try {
			const one = JSON.parse(raw);
			if (one === null || typeof one !== "object") continue;
			if (typeof one.at !== "number" || Number.isFinite(one.at) !== true) continue;
			if (typeof one.dir !== "string" || one.dir === "") continue;
			list.push({
				at: one.at,
				dir: one.dir.replace(/\\/g, "/").replace(/\/+$/, ""),
				/* 整片覆盖戳：克隆 / 拉取全部写完，含义是「这一片刚被云端整体换过」。 */
				whole: one.whole === true
			});
		} catch { /* 坏行跳过，不影响别的 */ }
	}
	return list;
}

/*
	日志索引：把整份 .push-log.jsonl 折成「目录 → 该目录（含更上级）最新戳时间」。

	为什么要有这层：原来每扫一个单元都线性过一遍日志（真机上 9785 行 × 3900 多个单元
	× 两个查询 ≈ 七千万次字符串比较，实测吃掉 63% 的扫描 CPU、整个状态请求要 15 秒）。
	折成表之后每个单元只沿自己的父级链查几次 Map，日志再长也不影响。
*/
function buildPushIndex(log) {
	const any = new Map();
	const whole = new Map();
	for (const one of log) {
		const previous = any.get(one.dir);
		if (previous === undefined || one.at > previous) any.set(one.dir, one.at);
		if (one.whole !== true) continue;
		const scopePrevious = whole.get(one.dir);
		if (scopePrevious === undefined || one.at > scopePrevious) whole.set(one.dir, one.at);
	}
	return { any, whole };
}

/** 沿 rel 自己 → 父 → 祖父…逐级查表，取命中的最新时间（没命中给 null）。 */
function newestUnder(index, rel) {
	let hit = null;
	let cursor = rel;
	for (;;) {
		const at = index.get(cursor);
		if (at !== undefined && (hit === null || at > hit)) hit = at;
		const cut = cursor.lastIndexOf("/");
		if (cut < 0) break;
		cursor = cursor.slice(0, cut);
	}
	return hit;
}

/** 这个单元命中的最新戳（自己的目录，或它上面某一级被整目录推过）；没有给 null。 */
function pushMarkOf(index, rel) {
	return newestUnder(index.any, rel);
}

/**
 * 这个单元命中的最新**整片覆盖戳**（克隆 / 拉取全部写的那种）；没有给 null。
 *
 * 为什么和 `pushMarkOf` 分开：两种戳的含义不同。普通戳是「这一条单元和服务端一致」，
 * 补一笔账就够了；整片戳是「这一片刚被云端整体盖过」—— 克隆/拉取全部时本地原来
 * 改过的页面、接口已经被换掉了，账本里却还记着更早的 mtime。逐单元自愈怕误伤真改动
 * （只补「新增」不补「改过」），于是一片橙。命中整片戳就整片按当前快照重记，不再区分
 * 新增 / 改过；之后再动的文件 mtime 晚于戳，照旧回到普通判定变回待推送。
 */
function pushScopeMarkOf(index, rel) {
	return newestUnder(index.whole, rel);
}

/** 比对快照：没记录过就登记为已推送；否则两边文件集合取并集逐个比 mtime。 */
function computePushStatus(state, key, current, legacyKey) {
	/*
		legacyKey：老账本用的「不带工程目录」的键。同一个工程在两台服务器上都有一份时，
		那种键根本分不清是哪一台的 —— 只当**兜底**读，不写回，等下次推 / 拉按新键记一次
		就自动甩掉。不这么兼容的话，升级后所有单元都会因为「新键没记录」被登记成已推送，
		把用户真实的「改了没推」一把抹平。
	*/
	const record = state[key] ?? (typeof legacyKey === "string" && legacyKey !== "" ? state[legacyKey] : undefined);
	if (record === undefined || record === null) {
		state[key] = { files: current };
		return { status: "pushed", changed: true };
	}
	const previous = record.files ?? {};
	const names = new Set([...Object.keys(current), ...Object.keys(previous)]);
	for (const fileName of names) {
		if ((current[fileName] ?? 0) !== (previous[fileName] ?? 0)) return { status: "dirty", changed: false };
	}
	return { status: "pushed", changed: false };
}

/*
	账本键的命名空间：**一个工作区一份**。

	早先键就是 `page:<uuid>` / `api:<id>` —— 服务端的身份，不带工作区。于是同一个项目
	在 A 目录被扫过一次，在 B 目录里新拉一份，键还是同一批：新文件的时间戳跟旧记录对
	不上，一进去就一片橙。用户实测拿三个文件把这事钉死了（见 NOTES「账本按单元 uuid 记，
	不区分工作区」那一节）。

	现在统一加一层工作区前缀。老键里没有 `|`，读出来就是永远命不中的孤儿。
*/
function pushKeyPrefix(root) {
	return normalizeForCompare(root) + "|";
}

/**
 * 工作区里那段「工程目录」的路径（`<主机-端口>/<uuid>`、老结构的 `<uuid>`，或者
 * clone 出来用的项目名目录 `测试工作区/示例项目`）。
 *
 * 为什么账本键里还得再带一段：同一个工作区里可以躺着**同一个工程**在好几台服务器上的
 * 副本（`203.0.113.10-28080/1f2e3d4c…` 与 `203.0.113.10-18080/1f2e3d4c…`）。页面的 uuid
 * 是服务器发的，两台服务器上同名同源的东西 uuid 一模一样 —— 只按 `page:<uuid>` 记账，
 * 两台服务器就共用一条记录：在 A 上推完写进去的是 A 的快照，B 一看对不上，永远橙着
 * （实测：`pages/生产管理` 两边 uuid 都是 `9b2e5f7a…`，一边刚「推送完成」另一边立刻显示待推送）。
 *
 * 判据是「`pages` / `apis` / `databases` 之前的所有目录段」，**不看目录叫什么名字**：
 * 目录名可能是 uuid（同步脚本铺的），也可能是项目名（clone 下来直接建项目名目录），
 * 按名字猜格式迟早漏掉一种。
 *
 * `wholeIfNoZone`：传进来的已经就是工程目录本身（没有 zone 段）时，把整段当工程目录。
 * 只有 `projectResyncPush` 这种「手上只有工程目录」的调用点需要它。
 */
function pushProjectOf(relPath, wholeIfNoZone) {
	const parts = String(relPath ?? "").split(/[\\/]/).filter((part) => part !== "");
	const index = parts.findIndex((part) => PUSH_ZONES.has(part));
	if (index > 0) return parts.slice(0, index).join("/");
	if (index === 0) return "";
	return wholeIfNoZone === true ? parts.join("/") : "";
}

/**
 * 那段工程目录是不是 uuid 命名的 —— 只有这种，老账本键（`工作区|page:<uuid>`）才可能
 * 真是它自己记的。clone 出来的项目名目录、两台服务器各自的副本，都不能去读老键，
 * 否则又是一片「明明是刚拉下来的却显示待推送」。
 */
function pushProjectIsUuid(relPath) {
	const project = pushProjectOf(relPath, true);
	if (project === "") return false;
	/*
		只有「根下直接一个目录」才是老结构（`<uuid>/` 或 `<uuid>@主机-端口/`）。
		`<主机-端口>/<uuid>/` 是新结构，同一个 uuid 在别的服务器上还有一份 —— 老键
		`工作区|page:<uuid>` 分不清是谁记的，读它只会把两台服务器的账串在一起
		（实测：先 clone 的那份显示已推送，后 clone 的那份整片待推送）。
	*/
	if (project.indexOf("/") >= 0) return false;
	return LEGACY_PROJECT_DIR_RE.test(project);
}

/** 工作区前缀 + 工程目录前缀。取不到工程目录时退回纯工作区前缀。 */
function pushScopePrefix(root, relPath, wholeIfNoZone) {
	const project = pushProjectOf(relPath, wholeIfNoZone);
	return project === "" ? pushKeyPrefix(root) : pushKeyPrefix(root) + project + "|";
}

/**
 * 把一个单元的快照「对齐进祖先」：只替换祖先快照里这个单元所占的那一截前缀，
 * 祖先自己的文件保持原样。
 *
 * 两处都要用它：
 *   1. `projectMarkPushed`（面板里推 / 拉完一个单元）；
 *   2. `projectPushStatus` 里命中「同步戳」时 —— AI 会话或终端跑脚本推 / 拉成功，
 *      面板补这一笔账。**补账不顺手对齐祖先，父目录就永远停在「待推送」**
 *      （`snapshotDir` 是递归的，子页面文件 mtime 一变，父那一截就对不上）。
 */
async function alignAncestors(state, root, rel, selfFiles, stamp) {
	const parts = String(rel ?? "").split(/[\\/]/).filter((part) => part !== "");
	for (let index = parts.length - 1; index >= 1; index -= 1) {
		const ancestorRel = parts.slice(0, index).join("/");
		/*
			每个祖先都自己算一次前缀：账本键里的工程目录段是按「那个单元自己」
			的路径推出来的，不能拿子单元的前缀套上去（套错了就写进一条不存在
			的键，父目录照样橙 —— 这个坑实测踩过）。
		*/
		const key = await pushKeyOf(join(root, ancestorRel), pushScopePrefix(root, ancestorRel));
		if (key === null) continue;
		const head = parts.slice(index).join("/") + "/";
		const record = state[key.key];
		/*
			祖先还没有账本记录时，先拿它**当前的递归快照**当底，再盖子切片。
			以前这里用 `{}` 起底 —— 结果父分组（`apis/首页` 这种带自己 meta.json
			的目录）记出来只有子项、没有自己的 meta.json，下一轮对比永远差一个
			文件，父分组就永远橙（真实账本里 183 个分组都是这么坏的）。
		*/
		const files =
			record === undefined || record === null
				? await snapshotDir(join(root, ancestorRel))
				: Object.assign({}, record.files ?? {});
		for (const fileName of Object.keys(files)) {
			if (fileName.startsWith(head)) delete files[fileName];
		}
		for (const [fileName, value] of Object.entries(selfFiles)) files[head + fileName] = value;
		const previous = record !== null && typeof record === "object" && typeof record.pushedAt === "number" ? record.pushedAt : 0;
		state[key.key] = { files, pushedAt: Math.max(previous, stamp) };
	}
}

/**
 * 删掉一个目录**之前**，把它底下每个单元的账本记录一起收走。
 *
 * 为什么必须在删除前收：账本键里带的是 `page.json` 的 uuid / `meta.json` 的 id，
 * 目录一删这些清单文件就没了 —— 事后再想「这里原来记的是哪几个键」只能拿账本里
 * 所有键去猜；同一个 uuid 在别的服务器目录下还有一份副本，猜错就清掉别人的账。
 *
 * 处理两处：
 *   1. 每个单元自己的键（`page:<uuid>` / `api:<id>`）—— 直接删；
 *   2. 祖先记录 `files` 里这一截切片 —— 不摘掉的话，父分组（带 meta.json 的分组目录）
 *      会一直拿「已经不在盘上的文件」去比 mtime，永远显示待推送
 *      （`computePushStatus` 取并集比对，多出来的文件就判 dirty）。
 *
 * 只给目录用：删单个文件时单元还在，文件少了本来就该显示「待推送」，那是要推的改动。
 */
async function forgetPushUnder(root, dir) {
	const base = resolve(root);
	const target = resolve(dir);
	const rel = relative(base, target).split(sep).join("/");
	if (rel === "" || rel === "." || rel.startsWith("..")) return 0;

	const state = await readPushState();
	let dropped = 0;
	const parts = rel.split("/").filter((part) => part !== "");

	/* 祖先那一截：从被删目录往上到工作区根，把记录里属于它的切片摘掉。 */
	for (let index = parts.length - 1; index >= 1; index -= 1) {
		const ancestorRel = parts.slice(0, index).join("/");
		const key = await pushKeyOf(join(base, ancestorRel), pushScopePrefix(base, ancestorRel));
		if (key === null) continue;
		const record = state[key.key];
		if (record === null || typeof record !== "object") continue;
		if (record.files === null || typeof record.files !== "object") continue;
		const name = parts.slice(index).join("/");
		const head = name + "/";
		let touched = false;
		for (const fileName of Object.keys(record.files)) {
			if (fileName === name || fileName.startsWith(head)) {
				delete record.files[fileName];
				touched = true;
			}
		}
		if (touched === true) dropped += 1;
	}

	/* 被删目录里每一层都可能是单元：递归收一遍（跳过依赖、临时目录，跟扫描一致）。 */
	const walk = async (abs, relPath) => {
		const key = await pushKeyOf(abs, pushScopePrefix(base, relPath));
		if (key !== null) {
			if (state[key.key] !== undefined) {
				delete state[key.key];
				dropped += 1;
			}
			/* 老键（`工作区|page:<uuid>`）只有 uuid 命名的工程目录才可能有，有就顺手清。 */
			if (pushProjectIsUuid(relPath) === true) {
				const legacy = pushKeyPrefix(base) + key.scope + ":" + key.target;
				if (state[legacy] !== undefined) {
					delete state[legacy];
					dropped += 1;
				}
			}
		}
		let dirents;
		try {
			dirents = await readdir(abs, { withFileTypes: true });
		} catch {
			return;
		}
		for (const dirent of dirents) {
			if (!dirent.isDirectory() || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
			if (PUSH_SKIP_DIRS.has(dirent.name)) continue;
			await walk(join(abs, dirent.name), relPath === "" ? dirent.name : relPath + "/" + dirent.name);
		}
	};
	await walk(target, rel);

	if (dropped > 0) await writePushState(state);
	return dropped;
}

/**
 * 在工作区里按 uuid 找这个工程的目录（`<uuid>/`、`<uuid>@主机-端口/`、`<主机-端口>/<uuid>/`）。
 *
 * 为什么不能直接 `join(root, project)`：新版把工程放在 `<主机-端口>/<uuid>/` 下，
 * clone 出来的也可能落在别的层。按名字拼路径十有八九找不到 —— 找不到的后果是
 * 「clone 完一整片待推送」（`projectResyncPush` 清不了账），用户实测报过。
 *
 * 只往下走 3 层：工作区根 → 服务器文件夹 → uuid，最多再多一层余量，不会把工程内部
 * 几千个目录翻一遍。
 */
async function findProjectDirs(root, project) {
	const wanted = String(project ?? "").toLowerCase();
	if (wanted === "") return [];
	const found = [];
	const step = async (dir, rel, depth) => {
		if (depth > 3) return;
		let dirents;
		try {
			dirents = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const dirent of dirents) {
			if (!dirent.isDirectory() || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
			const nextRel = rel === "" ? dirent.name : rel + "/" + dirent.name;
			const abs = join(dir, dirent.name);
			/* `@主机-端口` 后缀是上一版撞名时加的，uuid 还是同一个。 */
			if ((dirent.name.split("@")[0] ?? "").toLowerCase() === wanted) {
				found.push({ dir: abs, rel: nextRel });
				continue;
			}
			await step(abs, nextRel, depth + 1);
		}
	};
	await step(root, "", 0);
	return found;
}

/** 读一个目录的推送键：page.json 的 uuid 优先，其次 meta.json 的 id。 */
async function pushKeyOf(dir, prefix) {
	const page = await readJsonIn(dir, "page.json");
	if (page !== null && typeof page.uuid === "string" && page.uuid !== "") {
		/*
			page.json 有两种：页面（dir: false）和目录（dir: true，平台把一个模块目录
			也存成一条页面记录）。客户端要靠这个区分「页面叶子」和「模块目录」——
			两者都有 uuid，但只有前者能算页面单元。
		*/
		return { key: prefix + "page:" + page.uuid, scope: "page", target: page.uuid, name: page.name, pageDir: page.dir === true };
	}
	const meta = await readJsonIn(dir, "meta.json");
	if (meta !== null && typeof meta.id === "string" && meta.id !== "") {
		return { key: prefix + "api:" + meta.id, scope: "api", target: meta.id, name: meta.name, pageDir: false };
	}
	return null;
}

/**
 * 这个目录看起来像不像一个页面 / API。
 *
 * 只看文件在不在，**不看 JSON 是否合法** —— 一个坏到 JSON.parse 都过不去的
 * page.json 恰恰是校验最该报的情况，不能因为读不出来就把它当普通目录。
 */
async function hasManifest(dir) {
	if ((await statOrNull(join(dir, "page.json"))) !== null) return true;
	return (await statOrNull(join(dir, "meta.json"))) !== null;
}

async function readJsonIn(dir, file) {
	try {
		return JSON.parse(stripBom(await readFile(join(dir, file), "utf8")));
	} catch {
		return null;
	}
}

/**
 * 子序列模糊打分：needle 的字符按顺序出现在 haystack 里就算命中，不要求连续。
 *
 * 输入 `dsprjp` 能命中 `dsh-project-panel/lib/client.js`。打分让结果更符合直觉：
 * 连续命中的字符叠加加分、命中越靠前越值钱、整条路径越短越优先 ——
 * 所以搜 `clientjs` 时 `lib/client.js` 会排在 `lib/client.editor.js` 前面。
 * 不命中返回 null。
 */
function fuzzyScore(haystack, needle) {
	let score = 0;
	let at = 0;
	let streak = 0;
	for (const char of needle) {
		const found = haystack.indexOf(char, at);
		if (found === -1) return null;
		/* 紧跟上一次命中的字符（连续片段）额外加分。 */
		streak = found === at ? streak + 1 : 0;
		score += 1 + streak * 2;
		/* 靠前的位置更值钱，位置惩罚分段而不是线性，免得长路径被一刀砍死。 */
		score += Math.max(0, 8 - Math.floor(found / 8));
		at = found + 1;
	}
	/* 越短的路径越可能是用户想要的那个。 */
	score -= Math.floor(haystack.length / 6);
	return score;
}

/**
 * 深度优先遍历工作区，跳过 `SEARCH_SKIP_DIRS` 和符号链接。
 *
 * visit(absPath, relPath, dirent, kind) 返回 false 就**立刻停整棵树** ——
 * 两个调用方（文件名模糊搜索、内容搜索）都靠它实现「命中到上限就收工」。
 * visit 允许是 async；这里统一 await，同步函数也一样能用。
 *
 * relPath 一律用 `/` 分隔（跨平台，client 直接显示），绝对路径交给 join 处理。
 */
async function walkWorkspace(root, visit) {
	const step = async (dir, rel, depth) => {
		if (depth > SEARCH_MAX_DEPTH) return true;
		let dirents;
		try {
			dirents = await readdir(dir, { withFileTypes: true });
		} catch {
			/* 读不动这一层就跳过（权限、竞态删除），不要连累整棵树。 */
			return true;
		}
		dirents.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }));
		for (const dirent of dirents) {
			if (dirent.isSymbolicLink()) continue;
			const isDirectory = dirent.isDirectory();
			const kind = isDirectory ? "directory" : dirent.isFile() ? "file" : void 0;
			if (kind === void 0) continue;
			/* 跳过的目录连自己都不进结果：用户不会想搜到 node_modules 本身。 */
			if (isDirectory && SEARCH_SKIP_DIRS.has(dirent.name)) continue;
			const abs = join(dir, dirent.name);
			const next = rel === "" ? dirent.name : rel + "/" + dirent.name;
			if ((await visit(abs, next, dirent, kind)) === false) return false;
			if (isDirectory === true && (await step(abs, next, depth + 1)) === false) return false;
		}
		return true;
	};
	return step(root, "", 0);
}

/**
 * 在一行里切出适合展示的一段（命中在很靠右时不至于看不见）。
 *
 * 命中列号仍然按真实位置返回，这里只管 `text`。两头被切掉的地方补 `…`。
 */
function clipLine(raw, hitAt) {
	const start = hitAt > 80 ? hitAt - 60 : 0;
	const shown = raw.slice(start, start + MAX_GREP_LINE_CHARS);
	return (start > 0 ? "…" : "") + shown + (start + MAX_GREP_LINE_CHARS < raw.length ? "…" : "");
}

/**
 * 一行是不是「八成是二进制」。
 *
 * 只看前 8KB 里有没有 NUL —— 图片、exe、压缩包一读一个准，而按扩展名列白名单
 * 永远会漏。真扫到 NUL 就整块跳过，免得把乱码当结果喂给用户。
 */
function looksBinary(buffer) {
	return buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/* ------------------------------------------------- 推送前静态校验的零件 */

/** 读文本；读不到（不存在 / 目录 / 权限）一律返回 null —— lint 里「文件缺席」不算错误。 */
async function readOpt(file) {
	try {
		const info = await stat(file);
		/* 工作区里的文件可以是任意大小：超过上限就当「读不到」，别把整个进程的内存吃光。 */
		if (info.isFile() !== true || info.size > MAX_READ_BYTES) return null;
		return await readFile(file, "utf8");
	} catch {
		return null;
	}
}

/**
 * 剥掉开头的 UTF-8 BOM。
 *
 * 平台导出的 page.json / meta.json 偶尔带 BOM（Windows 记事本「另存为 UTF-8」就会加），
 * `JSON.parse` 不认它 —— 一份完全合法的文件会被判成「不是合法 JSON」，推送前校验直接报错。
 */
function stripBom(text) {
	return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 1 基行号；找不到给 0（和 PanelError.detail 里 0 = 未知同一套约定）。 */
function lineOf(text, needle) {
	if (needle === "" || needle === undefined) return 0;
	const at = text.indexOf(needle);
	if (at === -1) return 0;
	return lineAt(text, at);
}

/** 按字符下标算 1 基行号（下标 0 在第 1 行）。 */
function lineAt(text, at) {
	let line = 1;
	const limit = Math.min(at, text.length);
	for (let index = 0; index < limit; index += 1) {
		if (text.charCodeAt(index) === 10) line += 1;
	}
	return line;
}

/**
 * 拿 new Function 让引擎解析一遍，只问「能不能编译」，**不执行**。
 * 少个逗号、少个右括号这类硬错当场现形，而静态分析做不到这么准。
 */
function syntaxErrorOf(text) {
	try {
		/* eslint-disable-next-line no-new-func */
		new Function(text);
		return null;
	} catch (error) {
		return messageOf(error);
	}
}

/**
 * 找出所有带 v-pre 的元素内部区间。
 *
 * v-pre 的语义就是「这段子树不要编译」，里面的 {{}} 本来就该原样显示 ——
 * 原版正则光看有没有 {{}}，加了 v-pre 也照样报「应加 v-pre」，自相矛盾。
 * 这里手工压栈扫标签（host 侧没有 DOM），v-pre 状态沿栈向下继承。
 */
function vPreRanges(html) {
	const ranges = [];
	const stack = [];
	const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
	let match;
	while ((match = tag.exec(html)) !== null) {
		const name = match[2].toLowerCase();
		if (match[1] === "/") {
			for (let index = stack.length - 1; index >= 0; index -= 1) {
				if (stack[index].name !== name) continue;
				const open = stack[index];
				if (open.vpre === true) ranges.push([open.start, match.index]);
				stack.length = index;
				break;
			}
			continue;
		}
		/* 自闭合标签（<br/>、<img/>）不产生子树，也不该压栈。 */
		if (/\/\s*$/.test(match[3])) continue;
		const inherited = stack.length > 0 && stack[stack.length - 1].vpre === true;
		stack.push({
			name,
			start: match.index + match[0].length,
			vpre: inherited || /\bv-pre\b/.test(match[3])
		});
	}
	return ranges;
}

/** 从 `v-for="(item,index) in list"` 里抠出循环变量：(item,index) in list → [item, index]。 */
function forAliases(attrs) {
	const match = /\bv-for\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs);
	if (match === null) return [];
	const value = match[1] !== undefined ? match[1] : match[2];
	const head = String(value).split(/\bin\b/)[0] ?? "";
	return head
		.replace(/[()]/g, "")
		.split(",")
		.map((part) => part.trim().split(/[\s.]+/)[0])
		.filter((part) => /^[A-Za-z_$][\w$]*$/.test(part));
}

/**
 * 插槽声明里的作用域变量：`<template #option="scope">`、`v-slot:default="{ row }"`、
 * 老写法的 `slot-scope="scope"` 都会往子树里带一个只在子树内有效的名字。
 *
 * 组件库的表格和下拉框几乎全靠这个（{{scope.row.xxx}}、{{scope.label}}），
 * 不认它就会把整片模板报成「找不到定义」。
 */
function slotAliases(attrs) {
	const aliases = [];
	const push = (raw) => {
		const value = String(raw ?? "").trim();
		if (value === "") return;
		/* 值可能是 `scope`，也可能是 `{ row, index }` / `{ row: r }` 这样的解构。 */
		const body = value.startsWith("{") ? value.replace(/^\{|\}$/g, "") : value;
		for (const part of body.split(",")) {
			const name = part.trim().replace(/^\.\.\./, "").split(":")[0].trim();
			if (/^[A-Za-z_$][\w$]*$/.test(name)) aliases.push(name);
		}
	};
	const slots = /(?:#|v-slot:)\s*[A-Za-z_$][\w$.-]*\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
	let match;
	while ((match = slots.exec(attrs)) !== null) push(match[1] !== undefined ? match[1] : match[2]);
	const legacy = /\bslot-scope\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(attrs);
	if (legacy !== null) push(legacy[1] !== undefined ? legacy[1] : legacy[2]);
	return aliases;
}

/** 一个元素会往子树里带进去的所有作用域名字。 */
function scopeAliases(attrs) {
	return forAliases(attrs).concat(slotAliases(attrs));
}

/**
 * 所有带 v-for 的元素子树区间 + 该子树里可用的循环变量（含祖先传来的）。
 *
 * 「文本节点有 {{}} 就报错」这条原版规则在真实页面里成片误报：平台设计器生成的
 * 列表页到处是
 *     <div v-for="(item,index) in maintenance"><h3>{{item.deviceName}}</h3></div>
 * 这里的 {{item.deviceName}} 就是标准 Vue 插值，而报错却叫人加 v-pre —— 加了之后
 * 页面上会原样印出 {{item.deviceName}}，等于把功能改坏。所以先问一句
 * 「这个 {{}} 引用的是不是当前作用域里的变量」，是就不报。
 */
function vForScopes(html) {
	const scopes = [];
	const stack = [];
	const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
	let match;
	while ((match = tag.exec(html)) !== null) {
		const name = match[2].toLowerCase();
		if (match[1] === "/") {
			for (let index = stack.length - 1; index >= 0; index -= 1) {
				if (stack[index].name !== name) continue;
				const open = stack[index];
				if (open.aliases.length > 0) scopes.push([open.start, match.index, open.aliases]);
				stack.length = index;
				break;
			}
			continue;
		}
		if (/\/\s*$/.test(match[3])) continue;
		const inherited = stack.length > 0 ? stack[stack.length - 1].aliases : [];
		stack.push({
			name,
			start: match.index + match[0].length,
			aliases: inherited.concat(scopeAliases(match[3]))
		});
	}
	return scopes;
}

/** `{{ … }}` 里最靠左的那个标识符就是它的根对象；取不到返回 ""。 */
function mustacheRoot(expression) {
	const match = /[A-Za-z_$][\w$]*/.exec(String(expression));
	return match === null ? "" : match[0];
}

/* ------------------------------------------------- HTML 结构 */

/** 这些标签本来就不用闭合（HTML 里叫 void element），别让它们把配对栈搅乱。 */
const VOID_TAGS = new Set([
	"area", "base", "br", "col", "embed", "hr", "img", "input",
	"link", "meta", "param", "source", "track", "wbr"
]);

/**
 * 把 HTML 切成标签序列。
 *
 * 跳过的三类：注释、`<!DOCTYPE>` / `<![CDATA[` / `<?…?>` 这类声明，以及**裸 `<`**
 * （文本里的「小于号」「箭头」很正常，不该当标签看）。扫描时跟踪引号状态 ——
 * `v-if="a < b"` 这种属性值里带 `<` 的写法在 Vue 模板里合法，不该把标签截断。
 *
 * 每个标签给出 { name, closing, start, end, attrs, selfClosed, truncated }；`end` 是收尾的
 * `>` 所在下标（`truncated` 时给 -1 —— 那一条的 `end` 没有意义）；`truncated` 表示扫到文件
 * 末尾都没等到收尾的 `>`（引号没闭合或标签被改断了）。
 */
function scanHtmlTags(html) {
	const tags = [];
	const size = html.length;
	let index = 0;
	while (index < size) {
		const lt = html.indexOf("<", index);
		if (lt === -1) break;
		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4);
			index = end === -1 ? size : end + 3;
			continue;
		}
		if (html[lt + 1] === "!" || html[lt + 1] === "?") {
			const end = html.indexOf(">", lt + 2);
			index = end === -1 ? size : end + 1;
			continue;
		}
		const closing = html[lt + 1] === "/";
		const nameAt = closing ? lt + 2 : lt + 1;
		/* 裸 `<`：后面不是标签名开头，当文本放过。 */
		if (nameAt >= size || /[a-zA-Z]/.test(html[nameAt]) === false) {
			index = lt + 1;
			continue;
		}
		let at = nameAt;
		let quote = "";
		let close = -1;
		while (at < size) {
			const char = html[at];
			if (quote !== "") {
				if (char === quote) quote = "";
			} else if (char === "\"" || char === "'") {
				quote = char;
			} else if (char === ">") {
				close = at;
				break;
			}
			at += 1;
		}
		if (close === -1) {
			tags.push({ name: "", closing, start: lt, end: -1, attrs: html.slice(nameAt), selfClosed: false, truncated: true });
			break;
		}
		const raw = html.slice(nameAt, close);
		const named = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(raw);
		tags.push({
			name: named === null ? "" : named[1].toLowerCase(),
			closing,
			start: lt,
			end: close,
			attrs: named === null ? raw : raw.slice(named[1].length),
			/* 自闭合看的是标签体最后一个非空白字符是不是 `/`；属性值结尾是引号，不会误判。 */
			selfClosed: /\/\s*$/.test(raw),
			truncated: false
		});
		index = close + 1;
	}
	return tags;
}

/**
 * 找出属性串里第一处「读不出来」的残渣，返回它在 attrs 里的下标，没有给 -1。
 *
 * 两条判定，都是「HTML 语法上说得通、Vue 模板里一定是手误」的形状：
 *
 * 1. 属性名以数字开头（`666`）—— 浏览器会把它当无值属性吞掉，模板编译直接报错。
 * 2. 属性名里有非 ASCII 字符（`》》66`）—— 全角书名号、中文标点混进标签里，多半是
 *    从文档或聊天记录里粘过来时被啃掉了一半。第一版只查了第 1 条，`》》66` 就以
 *    `》` 开头溜了过去。
 *
 * 切属性必须**连值一起切**：`title="共 20px;"` 的值里有空格，只按空白切的话
 * 后半截会变成一个以数字开头的假属性名，满屏误报（第一版就是这么翻车的）。
 * 除此之外不校验属性名拼写，免得对着 `:mc-config`、`@click.stop`、`#query`
 * 这些正常写法喊狼来了。
 */
function malformedAttrNameAt(attrs) {
	const pattern = /([^\s=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;
	let match;
	while ((match = pattern.exec(attrs)) !== null) {
		const name = match[1];
		if (/^[0-9]/.test(name) || /[^\x21-\x7e]/.test(name)) return match.index;
	}
	return -1;
}

/**
 * HTML 的结构体检：标签配对 + 属性残渣，两件事一起查。
 *
 * 配对是手工压栈。闭合标签往上找同名开标签，找到就把中间那些没关的先报出来
 * （通常是漏了 `</div>`）；一个都找不到，说明这个闭合标签是凭空多出来的。
 * 扫完栈里还有剩的，就是从没闭合过的。
 *
 * 故意**不**做的：不校验属性名拼写、不校验嵌套是否符合 HTML 的内容模型、
 * 不查哪些属性该出现在哪个标签上 —— Vue 模板比 HTML 宽容得多，多报一次
 * 就没人信这份校验了。
 */
function htmlStructureIssues(html, push) {
	const stack = [];
	for (const tag of scanHtmlTags(html)) {
		if (tag.truncated === true) {
			push("error", "index.html", "tag-truncated", "标签没写完：引号没闭合，或者被改断在半路", lineAt(html, tag.start));
			break;
		}
		if (tag.name === "") continue;
		if (tag.closing === true) {
			let found = -1;
			for (let index = stack.length - 1; index >= 0; index -= 1) {
				if (stack[index].name === tag.name) {
					found = index;
					break;
				}
			}
			if (found === -1) {
				push("error", "index.html", "tag-close-unmatched", "多出来的闭合标签 </" + tag.name + ">，找不到对应的开标签", lineAt(html, tag.start));
				continue;
			}
			for (let index = stack.length - 1; index > found; index -= 1) {
				const open = stack[index];
				push("error", "index.html", "tag-not-closed", "<" + open.name + "> 在 </" + tag.name + "> 之前没有闭合", lineAt(html, open.start));
			}
			stack.length = found;
			continue;
		}
		/*
			标签收尾的 `>` 后面**紧跟**又一个 `>`：真正的属性被挤到标签外面当文本了
			（`<el-col>>4564 style="…" :xs="24">` 这种，多按了一下，后面那串属性全成了页面
			上的可见文字）。正常写法里 `<div>>` 基本不会出现，值得一报。
		*/
		if (tag.end >= 0 && tag.end + 1 < html.length && html[tag.end + 1] === ">") {
			push("error", "index.html", "stray-tag-close", "标签 <" + tag.name + "> 后面紧跟一个多余的 `>`，后面那串属性会被当成文本显示出来", lineAt(html, tag.start));
		}
		const attrs = tag.selfClosed === true ? tag.attrs.replace(/\/\s*$/, "") : tag.attrs;
		const bad = malformedAttrNameAt(attrs);
		if (bad !== -1) {
			const residue = (/[^\s=]+/.exec(attrs.slice(bad)) ?? [""])[0];
			push("error", "index.html", "attr-malformed", "标签 <" + tag.name + "> 里有读不出来的残渣「" + residue + "」，多半是手改时留下的", lineAt(html, tag.start));
		}
		if (tag.selfClosed === true || VOID_TAGS.has(tag.name)) continue;
		stack.push(tag);
	}
	for (const open of stack) {
		push("error", "index.html", "tag-not-closed", "<" + open.name + "> 一直没有闭合", lineAt(html, open.start));
	}
}

/* ------------------------------------------------- 推送前静态校验 */

function notAPageOrApi(resolved) {
	return new PanelError(
		"not-a-page-or-api",
		"该目录既不是页面目录（无 page.json）也不是 API 目录（无 meta.json）",
		{ path: resolved }
	);
}

/**
 * 跑一遍某个页面/API 目录的静态校验，返回 { dir, kind, issues }。
 *
 * soft 为 true 时，既没有 page.json 也没有 meta.json 的目录返回 null 而不抛错 —— 全量
 * 扫描会拿工作区里每个推送单元来问一遍，不该因为撞见一个不像页面/API 的目录就整个中断。
 *
 * names 是这一层已经存在的文件名集合（snapshotOf 顺手捞的）。给了它就只读真实存在的
 * 文件：每个单元最多 6 个候选文件，真项目上大半不存在，盲读的 ENOENT 是校验里最贵的
 * 一项。不给（null）就退回盲读，语义不变。
 */
async function lintDir(resolved, soft = false, names = null) {
	/** 只读确实存在的文件；没给 names 就照旧盲读。 */
	const readIn = (name) => (names === null || names.has(name) ? readOpt(join(resolved, name)) : Promise.resolve(null));
	const pageJson = await readIn("page.json");
	const metaJson = await readIn("meta.json");
	if (pageJson === null && metaJson === null) {
		if (soft === true) return null;
		throw notAPageOrApi(resolved);
	}

	/** 页面/CSS 两处都要数花括号，抽出来省得写两遍。 */
	const issues = [];
	const push = (level, file, rule, message, line) => {
		issues.push({
			level,
			file,
			/* 绝对路径一起给：client 点一条就能直接开那个文件跳到那一行，不用自己拼路径。 */
			path: join(resolved, file),
			rule,
			message,
			line: typeof line === "number" && line > 0 ? line : 0
		});
	};

	if (pageJson !== null) {
		/* --- page.json --- */
		let page = null;
		try {
			page = JSON.parse(stripBom(pageJson));
		} catch {
			push("error", "page.json", "json-invalid", "page.json 不是合法 JSON，推送会失败", 0);
		}
		/*
			页面目录的 page.json 实测只有三个字段：uuid（必需）、name、dir（true 表示
			这是个容器节点，本身不是页面）。结构错了平台装配会直接失败或者页面挪位置，
			所以这里按「顶层是对象 + 字段类型对」查一遍。
		*/
		if (page !== null && (Array.isArray(page) === true || typeof page !== "object")) {
			push("error", "page.json", "not-object",
				"page.json 顶层必须是对象（形如 { \"uuid\": \"…\", \"name\": \"…\" }），现在是" + (Array.isArray(page) === true ? "数组" : typeof page),
				0);
			page = null;
		}
		if (page !== null && (page.uuid === undefined || page.uuid === null || page.uuid === "")) {
			push("error", "page.json", "uuid-missing", "page.json 缺少 uuid 字段，平台无法定位页面", lineOf(pageJson, "\"uuid\""));
		}
		if (page !== null && typeof page.uuid === "string" && /^[0-9a-f]{32}$/i.test(page.uuid) === false) {
			push("warn", "page.json", "uuid-format", "uuid 不是平台惯用的 32 位十六进制：" + page.uuid, lineOf(pageJson, page.uuid));
		}
		if (page !== null && (typeof page.name !== "string" || page.name.trim() === "")) {
			push("warn", "page.json", "name-missing", "page.json 没有可用的 name 字段（平台页面列表里会没有标题）", lineOf(pageJson, "\"name\""));
		}
		if (page !== null && page.dir !== undefined && typeof page.dir !== "boolean") {
			push("error", "page.json", "dir-type", "dir 字段只能是 true / false，现在是 " + JSON.stringify(page.dir), lineOf(pageJson, "\"dir\""));
		}
		/*
			四件套完整性：平台的一个页面目录就是 page.json / index.html / page.css / page.js
			四件。少哪个，推送上去平台装配都会缺一块 —— 缺 page.css 时页面只是没样式，
			但缺 index.html 或 page.js 会直接装配失败，所以统一按 error 报。
			dir:true 的是容器节点（平台页面树里的分组），本来就没有四件套，跳过。
		*/
		if (page !== null && page.dir !== true) {
			for (const name of ["index.html", "page.css", "page.js"]) {
				const exists = names === null
					? (await statOrNull(join(resolved, name))) !== null
					: names.has(name) === true;
				if (exists !== true) {
					push("error", name, "page-file-missing", "页面目录缺 " + name + "，平台装配/推送会缺内容", 0);
				}
			}
		}

		/* --- index.html --- */
		/*
		 * page.js 先读出来：判断 {{}} 是不是合法插值，要看它引用的根对象在不在
		 * 这个页面里定义过（myData / myMethod）。下面 page.js 那一段仍然用这个 js。
		 */
		const js = await readIn("page.js");
		const html = await readIn("index.html");
		if (html !== null) {
			/*
				先做结构体检（标签配对 + 属性残渣），再看平台约定那几条 ——
				结构已经坏了的文件，后面那些结论没什么参考价值。
			*/
			htmlStructureIssues(html, push);
			/*
				page.json 的 uuid 与 index.html 的 mc-page-id 必须对得上：平台装配时靠它
				把页面配置和模板内容配到一起，对不上就会出现「页面在、内容跑到别处」。
			*/
			if (page !== null && typeof page.uuid === "string" && page.uuid !== "") {
				const idMatch = /mc-page-id\s*=\s*"([^"]*)"/.exec(html);
				if (idMatch !== null && idMatch[1] !== "" && idMatch[1] !== page.uuid) {
					push("error", "index.html", "page-id-mismatch",
						"mc-page-id（" + idMatch[1] + "）与 page.json 的 uuid（" + page.uuid + "）不一致，平台装配会把内容和页面对错",
						lineOf(html, idMatch[0]));
				}
			}
			if (html.includes("magicalDragScene") === false) {
				push("warn", "index.html", "no-scene", "未包含 magicalDragScene 容器，平台布局器可能无法识别该页面结构", 0);
			}
			/*
			 * V1.06 文本节点裸 {{}}。
			 *
			 * 原版见到就报 error 并叫人加 v-pre，可平台设计器生成的列表页在 v-for 里
			 * 嵌 {{item.x}} 是常态（page.js 的 myData 里放着那个数组），加 v-pre
			 * 反而会把 {{item.x}} 原样印在页面上。所以只在「这个根对象既不是循环变量、
			 * 也不以 $ 开头、page.js 里压根没出现过」时才提一句，而且降成 warn ——
			 * 那种情况更像是名字写错了，而不是缺 v-pre。
			 */
			const guarded = vPreRanges(html);
			const inVPre = (at) => guarded.some(([start, end]) => at >= start && at < end);
			const scopes = vForScopes(html);
			const aliasesAt = (at) => {
				for (const [start, end, aliases] of scopes) {
					if (at >= start && at < end) return aliases;
				}
				return null;
			};
			const knownInJs = (name) => js !== null && new RegExp("\\b" + name + "\\b").test(js);
			const bareRe = />[^<]*\{\{([^}]*)\}\}[^<]*</g;
			let bareHit;
			let bareCount = 0;
			while ((bareHit = bareRe.exec(html)) !== null) {
				if (bareCount >= BARE_MUSTACHE_MAX) break;
				/* match[0] 以 '>' 开头，真正的问题文本从 +1 开始。 */
				const at = bareHit.index + 1;
				if (inVPre(at) === true) continue;
				const root = mustacheRoot(bareHit[1]);
				if (root === "" || root.startsWith("$")) continue;
				const aliases = aliasesAt(at);
				if (aliases !== null && aliases.includes(root)) continue;
				if (knownInJs(root) === true) continue;
				bareCount += 1;
				const text = bareHit[0];
				push("warn", "index.html", "bare-mustache",
					"文本节点里的 {{}} 会被 Vue 当插值解析，但 " + root + " 在这个页面里找不到定义：" + text.trim() + "（只有本意要显示字面量时才需要加 v-pre）",
					lineOf(html, text));
			}
			/* V1.06：属性值里的裸 {{}} 连编译都过不去。 */
			for (const text of (html.match(/(="[^"]*\{\{[^"]*"|='[^']*\{\{[^']*')/g) ?? []).slice(0, BARE_MUSTACHE_MAX)) {
				push("error", "index.html", "attr-mustache",
					"属性值出现裸 {{}}，会编译错误：" + text.trim() + "（应使用 :prop 传字符串字面量）",
					lineOf(html, text));
			}
		}

		/* --- page.js --- */
		if (js !== null) {
			const bad = syntaxErrorOf(js);
			if (bad !== null) push("error", "page.js", "js-syntax", "JS 语法错误：" + bad, 0);
			const at = js.search(/var\s+myMethod\s*=/);
			if (at === -1) {
				push("warn", "page.js", "no-myMethod", "未定义 myMethod（平台装配依赖 myMethod 合并自定义方法）", 0);
			} else {
				if (/for\s*\(\s*var\s+key\s+in\s+myMethod\s*\)/.test(js) === false) {
					push("warn", "page.js", "no-merge-loop", "缺少 for(key in myMethod) 合并循环，自定义方法可能不生效（V1.01）", lineOf(js, "myMethod"));
				}
				/* V1.01：myMethod 字面量之外碰 vueMethod 就是改系统合并区，运行时 is not a function。 */
				const touched = js.slice(0, at).match(/vueMethod\.[A-Za-z0-9_$]+\s*=/);
				if (touched !== null) {
					push("error", "page.js", "sys-zone-modified",
						"在 myMethod 字面量外直接给 vueMethod 赋值（系统合并区外修改方法，运行时 is not a function）：" + touched[0].trim(),
						lineOf(js, touched[0]));
				}
			}
			if ((js.includes("$magicaltool.request") || js.includes("magicaltool.request")) && js.includes("magical_lowcode/openapi") === false) {
				push("warn", "page.js", "api-url", "调用平台 API 的 url 建议使用 /magical_lowcode/openapi/ 前缀路径", 0);
			}
		}

		/* --- page.css --- */
		const css = await readIn("page.css");
		if (css !== null) {
			const open = (css.match(/\{/g) ?? []).length;
			const close = (css.match(/\}/g) ?? []).length;
			if (open !== close) {
				push("error", "page.css", "css-brace", "CSS 花括号不平衡（{ 共 " + open + "，} 共 " + close + "），样式可能全部失效", 0);
			}
		}
	} else {
		/* --- meta.json --- */
		let meta = null;
		try {
			meta = JSON.parse(stripBom(metaJson));
		} catch {
			push("error", "meta.json", "json-invalid", "meta.json 不是合法 JSON", 0);
		}
		if (meta !== null && (meta.id === undefined || meta.id === null || meta.id === "")) {
			push("error", "meta.json", "id-missing", "meta.json 缺少 id 字段", lineOf(metaJson, "\"id\""));
		}

		/* --- script.js --- */
		const script = await readIn("script.js");
		if (script !== null) {
			const bad = syntaxErrorOf(script);
			if (bad !== null) push("error", "script.js", "js-syntax", "JS 语法错误：" + bad, 0);
			/* V1.05：_body 里是 Java 包装类型，=== 数字恒不成立，必须先 Number()。 */
			for (const text of (script.match(/_body\.[A-Za-z0-9_$]+\s*===\s*\d+/g) ?? []).slice(0, NUMBER_STRICT_MAX)) {
				push("warn", "script.js", "number-strict",
					"「" + text + "」：_body 数字是 Java 包装类型，=== 严格比较会失效，请先 Number() 归一（V1.05）",
					lineOf(script, text));
			}
			if (/\breturn\s+\{/.test(script) === false) {
				push("warn", "script.js", "no-return", "未发现 return 对象，平台脚本通常以 return { code, data } 结构返回结果", 0);
			}
		}
	}

	/* 两级排序：错误在前，同级按文件、再按行号 —— 面板里从上往下读就是修复顺序。 */
	issues.sort((a, b) =>
		(a.level === b.level ? 0 : a.level === "error" ? -1 : 1)
		|| a.file.localeCompare(b.file, "en")
		|| a.line - b.line
	);
	return { dir: resolved, kind: pageJson !== null ? "page" : "api", issues };
}

/*
	推送状态扫描要把每个推送单元的校验结果挂到徽章上，而扫描在每次写回之后都会重跑。
	好在 snapshotOf 已经把每个目录的 mtime 快照算出来了，而校验只读目录顶层的那几个
	文件：快照没变，就说明校验关心的东西一个都没被碰过，直接复用上次的结果。

	键用 snapshotOf 的 files（它递归覆盖子孙，只会多失效、不会漏失效 —— 宁可白算
	一次，也不能把改过的目录错报成干净的）。
*/
const lintCache = new Map();

/*
	缓存不能只进不出：面板一整天开着，点来点去会把每个展开过的祖先目录都塞进来
	（键是目录，值是整份校验结果），几个大工程下来就是几百项常驻内存。
	超过上限就按插入顺序丢最早的 —— 真需要时重算一次只是多花一次 stat，不值得为
	命中率做精打细算的 LRU。
*/
const LINT_CACHE_MAX = 600;

/** 把快照压成一个与键顺序无关的字符串当缓存键。 */
function stampKey(files) {
	const names = Object.keys(files).sort();
	let out = "";
	for (const name of names) out += name + ":" + files[name] + ";";
	return out;
}

/** snapshot 是 snapshotOf 的返回值 { files, names }。 */
async function lintCached(dir, snapshot) {
	const key = stampKey(snapshot.files);
	const hit = lintCache.get(dir);
	if (hit !== undefined && hit.key === key) return hit.value;
	const value = await scanSlot(() => lintDir(dir, true, snapshot.names));
	lintCache.set(dir, { key, value });
	if (lintCache.size > LINT_CACHE_MAX) {
		/* 插入顺序 = 最早写进来的，直接丢最旧的那一个。 */
		const oldest = lintCache.keys().next();
		if (oldest.done !== true) lintCache.delete(oldest.value);
	}
	return value;
}

/**
 * 从被写的文件往上找它所属的推送单元（最近的带 page.json / meta.json 的祖先目录），
 * 只把那一个单元的校验重算一遍。
 *
 * 写回之后必须让徽章跟上，但绝不能为此重扫整个工作区 —— 写回有且只有一个单元会变。
 */
async function lintUnitOf(file, root) {
	const stop = normalizeForCompare(root);
	let dir = dirname(file);
	for (let up = 0; up <= PUSH_SCAN_MAX_DEPTH; up += 1) {
		if (normalizeForCompare(dir) === stop) return null;
		if ((await hasManifest(dir)) === true) {
			return { dir, lint: await lintCached(dir, await snapshotOf(dir)) };
		}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
	return null;
}

/** 数校验结果里某一级的条数；lint 为 null（不是页面/API 目录）时算 0。 */
function countLevel(lint, level) {
	if (lint === null) return 0;
	let total = 0;
	for (const issue of lint.issues) {
		if (issue.level === level) total += 1;
	}
	return total;
}

/** 错误 / 警告的条数，徽章和写回回执都用这一份形状。 */
function countLevels(lint) {
	return { errors: countLevel(lint, "error"), warns: countLevel(lint, "warn") };
}

/*
	徽章上的 ✗N 只回答了「几个」，用户下一句话必然是「哪个文件」。

	扫描手里本来就有刚算完的明细，顺手挂到节点上最省事 —— 反过来让用户自己挑一个
	目录再点「推送前校验」，等于让他先猜是哪个目录，正是徽章该替他回答的事。

	只带**错误**，不带警告：真项目上警告有一千两百多条（1236 条 no-return），全带上
	既把响应吹大，又把真正要看的那几条埋掉。两个上限是防烂工程 —— 一份满是语法错误
	的工程不该把响应顶到几兆。
*/
const MAX_NODE_ISSUES = 20;
const MAX_TOTAL_ISSUES = 800;

/** lint 结果里的错误明细；一条都没有时返回 null（省得节点上挂个空数组）。 */
function errorIssuesOf(lint) {
	if (lint === null) return null;
	const bad = [];
	for (const issue of lint.issues) {
		if (issue.level === "error") bad.push(issue);
	}
	return bad.length === 0 ? null : bad;
}

/* ------------------------------------------------- 跑工作区根下的 source-*.js */

/*
	工程根下的那几个 source-*.js 是平台自带的运维脚本（拉取 / 推送 / 克隆）。
	面板不去理解它们，只负责「按名字跑、把输出接回来」：白名单是**名字**不是内容，
	所以脚本怎么变都不用改这里。
*/
const RUN_SCRIPT_RE = /^source-[a-z0-9-]+\.js$/;
/** 一次运行最多留这么多字符的输出；超了就杀掉，免得把 host 内存顶爆。 */
const RUN_MAX_OUTPUT = 400000;
/** 记录跑完后再留这么久，够 client 轮询到最终状态和收尾输出。 */
const RUN_KEEP_MS = 10 * 60 * 1000;
/** 同时最多留几条记录（只淘汰已结束的）。 */
const RUN_KEEP_MAX = 20;

/*
	已知脚本的参数约定与语义。表在 host 这边，client 只拿结果渲染按钮 ——
	以后脚本参数变了，改一处。

	`mode` 分推 / 拉，**但不参与「要不要确认」** —— 那是按真实地址判的（见下）。
	client 拿它认「这次跑的是不是推送」，好在跑完之后重扫一遍推送状态。

	要不要确认只看一件事：**目标是外网地址**（.env 里 SERVER_URL 不是本机）。推和拉
	一视同仁 —— 拉取也是拿服务器上的东西覆盖本地文件，破坏性一点不比推送小。判据是
	**真实地址**，不是某个「环境名」：本插件没有本地 / 线上的环境之分，ENV 只是脚本文案
	（现在还恒写 local），按它判断会出现「写着本地、实际连外面、还不问一声」。

	`project: true` 的脚本吃一个「项目 uuid」当第一个参数（脚本里是
	`process.argv[2] || process.env.PROJECT_UUID`），client 给它们渲染项目下拉。
	默认参数非空的不算 —— 那些位置已经被 `-a` 占了。

	`syncZone` 只给**拉取类**脚本配，说明「它把哪一片整个盖掉」：
	`pages` / `apis` / `databases` 是项目目录下的三个区，`*` 是整个项目目录。
	跑完（退出码 0）之后要把这一片的推送账重记一遍 —— 拉下来的内容跟服务器一致，
	本地已经没有「服务器上还没有的改动」了，但文件是重写的、mtime 全变，
	不重记就会整片显示「待推送」（见 `projectResyncPush`）。推送类不配：
	推不改本地文件，重扫一遍就够。
*/
/*
	面板上每个卡片长什么样。

	`hidden: true` 的条目**不摆到「脚本」页签上**，但保留在这里 —— 右键单个单元推拉
	（`projectPushUnit` 那条路）和手动 `node source-*.js` 都不看这张表，脚本留在工作区里
	照样能跑，只是不给整片「全部推送」的按钮。早先三个整片推送的入口是收起来的（一整片
	推上去动静太大），2026-11-23 / 11-24 用户分两次要了回去，现在全摆出来了。
*/
const RUN_CATALOG = {
	/*
		2026-11-23 用户要求开放「推送全部 API」，2026-11-24 把「推送整个项目」和
		「推送全部页面」也要了回来；2026-11-26 又让这三张一并收起来；
		2026-12-28 用户再次要求把这三张显示出来 —— 现在全摆出来（`project: true`
		保留着，卡片上直接带项目下拉）。

		要再收起来，给这三行加回 `hidden: true` 即可：脚本仍留在工作区里，手动
		`node source-*.js` 照跑，只是面板不给按钮。
	*/
	"source-push.js": { label: "推送整个项目", mode: "push", args: [], project: true },
	"source-api-push.js": { label: "推送全部 API", mode: "push", args: ["-a"], project: true },
	"source-page-push.js": { label: "推送全部页面", mode: "push", args: ["-a"], project: true },
	/*
		「检查平台」用的内部脚本：由 host 的 projectCheckPlatform 带着
		<uuid> <本地页面目录> 两个参数去跑，不适合在「脚本」页签裸点。
		留在这里是为了让 projectListScripts 把它当已登记、直接隐藏。
	*/
	"source-page-check.js": { label: "检查平台页面", mode: "run", args: [], hidden: true },
	/*
		`-a` 占着 argv[2]，脚本里项目只从 `process.env.PROJECT_UUID` 读 —— 所以 `-a` 那几张
		卡片必须挂项目下拉，不然只能推/拉 `.env` 里那一个项目，用户切到另一台服务器 /
		另一个项目时卡片上看到的和实际动的对不上。选中的 uuid 由 host 写进 `.env` 的
		PROJECT_UUID（不入 argv，`-a` 还在原位），脚本行为一点没变。
	*/
	"source-api-pull.js": { label: "拉取全部 API", mode: "pull", args: ["-a"], project: true, syncZone: "apis" },
	"source-page-pull.js": { label: "拉取全部页面", mode: "pull", args: ["-a"], project: true, syncZone: "pages" },
	"source-db-pull.js": { label: "拉取数据库", mode: "pull", args: [], project: true, syncZone: "databases" },
	"source-clone.js": { label: "克隆整个项目", mode: "pull", args: [], project: true, syncZone: "*" }
};

/** 运行记录：runId → { id, script, cmd, log, done, code, killed, ... }。 */
const runs = new Map();
let runSeq = 0;

/*
	.env 的解析，以及「脚本到底会连到哪」的判断。

	.env 里凡是备选项都写成两行：上面一行 `# 名字`、下面一行被注释掉的赋值 ——
	平台把十个项目 uuid 和几个服务器地址都堆在同一份文件里就是这种排法。
	所以顺手把它们捡成候选清单，面板的项目下拉就有内容了，不用另外维护一份表。
*/
/** `KEY=value`；前面可能带 `#`，那就是被注释掉的备选。 */
const ENV_ASSIGN_RE = /^\s*(#\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;
/** 纯标签行：`# 智家排程`。 */
const ENV_LABEL_RE = /^\s*#\s*([^=\s][^=]*)$/;

/**
 * 把 .env 文本拆成 { values, projects, servers }。
 * values 只有生效的行；projects / servers 是带名字的候选清单（生效那条 active:true）。
 */
function parseEnvText(text) {
	const values = {};
	const projects = [];
	const servers = [];
	let label = "";
	for (const raw of String(text ?? "").split(/\r?\n/)) {
		const line = raw.trim();
		if (line === "") {
			label = "";
			continue;
		}
		const assign = ENV_ASSIGN_RE.exec(line);
		if (assign !== null) {
			const off = assign[1] !== undefined;
			const key = assign[2];
			const value = unwrapEnvValue(assign[3].trim());
			if (!off) values[key] = value;
			if (key === "PROJECT_UUID" || key === "SERVER_URL") {
				const isProject = key === "PROJECT_UUID";
				const list = isProject ? projects : servers;
				if (!off) {
					list.push(isProject ? { name: label, uuid: value, active: true } : { name: label, url: value, active: true });
				} else if (label !== "") {
					list.push(isProject ? { name: label, uuid: value, active: false } : { name: label, url: value, active: false });
				}
			}
			/* 生效行之后标签就不该再被复用了；注释行之间则保留。 */
			if (!off) label = "";
			continue;
		}
		const tag = ENV_LABEL_RE.exec(line);
		label = tag === null ? "" : tag[1].trim();
	}
	return { values, projects, servers };
}

/** 读工作区根的 .env；没有就返回空壳（工程没放 .env 时页签照样能开）。 */
async function readProjectEnv(dir) {
	const text = await readOpt(join(dir, ".env"));
	if (text === null) return { values: {}, projects: [], servers: [] };
	return parseEnvText(text);
}

/** 从 URL（或裸的 `host:port`）里抠主机名与端口；抠不出来返回 null。 */
function splitHost(url) {
	const text = String(url ?? "").trim();
	if (text === "") return null;
	const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(text);
	const rest = scheme === null ? text : text.slice(scheme[0].length);
	const cut = rest.search(/[/?#]/);
	const authority = cut < 0 ? rest : rest.slice(0, cut);
	const at = authority.lastIndexOf("@");
	const body = at >= 0 ? authority.slice(at + 1) : authority;
	if (body.startsWith("[")) {
		const end = body.indexOf("]");
		if (end < 0) return null;
		return { host: body.slice(1, end).toLowerCase(), port: body.slice(end + 1).replace(/^:/, "") };
	}
	const colon = body.lastIndexOf(":");
	if (colon >= 0 && /^\d+$/.test(body.slice(colon + 1))) {
		return { host: body.slice(0, colon).toLowerCase(), port: body.slice(colon + 1) };
	}
	return body === "" ? null : { host: body.toLowerCase(), port: "" };
}

function isLocalHost(host) {
	return host === "localhost" || host === "::1" || host === "0.0.0.0" ||
		host === "127.0.0.1" || /^127\./.test(host) || host.endsWith(".localhost");
}

/**
 * 目标是不是外网 —— 决定 push 类脚本要不要先确认一次。
 * 抠不出主机名的（.env 里没写、或写了个莫名其妙的值）当「不是外网」：那种情况下
 * 脚本自己也连不上，没必要先拦一道。
 */
function isRemoteUrl(url) {
	const parts = splitHost(url);
	return parts === null ? false : !isLocalHost(parts.host);
}

/**
 * 给面板显示的目标：**只有主机名和端口**，不带「线上 / 本地」这种前缀。
 * 面板没有环境之分 —— 前缀既没信息量，看久了还会变成背景噪音；要判断
 * 「这是不是外面」看 `remote` 字段，要拦就在动作上拦。
 */
function labelOfUrl(url) {
	const parts = splitHost(url);
	if (parts === null) return "未配置 SERVER_URL";
	/* IPv6 的主机名自己带冒号，不套方括号的话 `::1:18080` 分不清哪一段是端口。 */
	const host = parts.host.includes(":") ? "[" + parts.host + "]" : parts.host;
	return parts.port === "" ? host : host + ":" + parts.port;
}

/**
 * 推送类脚本：只有它们之前会找 guard。
 *
 * 拉取类不带 —— 客户要的语义是「推上去之前先检查」，拉取是往本地写，
 * 由 needs-confirm / 预演那一层负责。
 */
const GUARDED_SCRIPTS = new Set(["source-page-push.js", "source-api-push.js", "source-push.js"]);

/**
 * 工程目录里的推前检查脚本。只认这两个固定名字，不接受参数、不执行任意命令。
 *
 * `source-page-guard.js` 优先：客户现成的验证工具就叫 page-guard；没有它时再退到
 * 通用名 `source-guard.js`。两者都没有返回空串，调用方按「没有 guard」处理。
 */
async function findGuardScript(root, script) {
	if (GUARDED_SCRIPTS.has(script) !== true) return "";
	for (const name of ["source-page-guard.js", "source-guard.js"]) {
		if ((await statOrNull(join(root, name))) !== null) return name;
	}
	return "";
}

/**
 * 同步跑 guard 并收集输出。
 *
 * 用 spawnSync 而不是 spawn：guard 是秒级的检查，跑完再决定要不要启动推送最省事，
 * 也不用把「还在检查」这种中间态透给客户端。超时算失败（脚本自己挂住不能连累推送）。
 *
 * `maxBuffer` 给 8MB 只是因为 spawnSync 在超时后仍要把已收输出读干净；真正进
 * 运行日志的量由 RUN_MAX_OUTPUT 再截一次。
 */
function runGuardSync(root, guardName, env, timeoutMs) {
	const result = spawnSync(process.execPath, [join(root, guardName)], {
		cwd: root,
		shell: false,
		windowsHide: true,
		env,
		timeout: timeoutMs,
		encoding: "utf8",
		maxBuffer: 8 * 1024 * 1024
	});
	const out = (result.stdout ?? "") + (result.stderr ?? "");
	const timedOut = result.error !== undefined && result.error !== null && result.error.code === "ETIMEDOUT";
	const code = typeof result.status === "number" ? result.status : (timedOut ? -1 : 1);
	const head = "[guard] " + guardName + "\n";
	const tail = timedOut
		? "\n[guard] 超时（" + String(Math.round(timeoutMs / 1000)) + " 秒没结束），已中止推送\n"
		: (code === 0 ? "\n[guard] 通过\n" : "\n[guard] 未通过（退出码 " + String(code) + "），已中止推送\n");
	const text = head + out + tail;
	return {
		ok: code === 0 && result.error === undefined,
		code,
		timedOut,
		text: text.length > RUN_MAX_OUTPUT ? text.slice(0, RUN_MAX_OUTPUT) : text
	};
}

/** 淘汰过期的运行记录；只动已经结束的，不碰正在跑的。 */
function pruneRuns() {
	const now = Date.now();
	const finished = [];
	for (const run of [...runs.values()]) {
		if (!run.done) continue;
		if (run.doneAt > 0 && now - run.doneAt > RUN_KEEP_MS) {
			runs.delete(run.id);
			continue;
		}
		finished.push(run);
	}
	if (runs.size <= RUN_KEEP_MAX) return;
	finished.sort((left, right) => left.doneAt - right.doneAt);
	while (runs.size > RUN_KEEP_MAX && finished.length > 0) runs.delete(finished.shift().id);
}

/**
 * 杀一棵进程树。
 *
 * Windows 上只有 `child.kill()` 会漏掉孙子进程 —— 而 source-push.js 正是用
 * execSync 去调 source-api-push.js，真正的推送跑在孙子进程里。所以 win32 上
 * 走 taskkill /T，别的平台直接 kill。
 */
function killTree(child) {
	const pid = child.pid;
	if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
		try {
			const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
			/*
				spawn 失败（taskkill 不在 PATH、权限不够）会发 'error' 事件；
				没有监听器时 Node 直接把它抛成未捕获异常，整个插件进程跟着挂。
				这里只吞掉错误 —— 下面还有 child.kill() 兜底。
			*/
			killer.on("error", () => {});
			return;
		} catch { /* 落到 child.kill */ }
	}
	try {
		child.kill();
	} catch { /* 已经没了 */ }
}

/* ------------------------------------------------- RPC 实现 */

/**
 * 从一个目录往上找「带 `.project-source.json` 的工程根」。
 *
 * 新建页面时要把「待平台建页」记到工程级的 `.panel-pending-pages.json` 里，
 * 得先知道工程目录在哪。找不到就退到 `fallback`（调用方传新目录的父级）。
 */
async function projectRootOf(root, start, fallback) {
	const rootPath = resolve(root);
	let here = resolve(start);
	for (let level = 0; level < 12; level += 1) {
		if (here !== rootPath && here.startsWith(rootPath + sep) !== true) break;
		if (await statOrNull(join(here, ".project-source.json")) !== null) return here;
		const parent = dirname(here);
		if (parent === here) break;
		here = parent;
	}
	return fallback;
}

/**
 * 「待平台建页」清单：插件新建页面时先自己生成 uuid，但平台那边还没有这页。
 * 记在这个文件里，徽章和推送前检查据此提示，平台建页（第一次拉取/推送成功）后清掉。
 */
async function readPendingPages(projectRoot) {
	const text = await readOpt(join(projectRoot, PENDING_PAGES_FILE));
	if (text === null) return {};
	try {
		const info = JSON.parse(stripBom(text));
		if (info === null || typeof info !== "object" || typeof info.pages !== "object" || info.pages === null) return {};
		return info.pages;
	} catch {
		return {};
	}
}

/** 记一笔「这个 uuid 还没在平台建页」；已存在就刷新时间与名字。 */
async function recordPendingPage(projectRoot, uuid, relPath, name) {
	const pages = await readPendingPages(projectRoot);
	pages[uuid] = {
		relPath: relPath.replace(/\\/g, "/"),
		name,
		createdAt: new Date().toISOString()
	};
	await atomicWriteJson(join(projectRoot, PENDING_PAGES_FILE), { version: 1, pages });
}

/**
 * 收集工作区下所有工程的「待平台建页」标记（uuid → 标记）。
 *
 * 标记文件落在**工程目录**里，而推送扫描从工作区根往下走，不区分哪一层是工程根
 * —— 这里先沿目录走一遍（深度上限 4，工作区一般就几个工程），只在目录里真的
 * 有这个名字时才读文件，避免几千个目录各来一次 readFile。
 */
async function collectPendingPages(root) {
	const found = new Map();
	const walk = async (dir, depth) => {
		let dirents;
		try {
			dirents = await scanSlot(() => readdir(dir, { withFileTypes: true }));
		} catch {
			return;
		}
		if (dirents.some((dirent) => dirent.name === PENDING_PAGES_FILE) === true) {
			const pages = await readPendingPages(dir);
			for (const uuid of Object.keys(pages)) {
				if (found.has(uuid) !== true) found.set(uuid, Object.assign({}, pages[uuid], { projectRoot: dir }));
			}
		}
		if (depth >= 4) return;
		for (const dirent of dirents) {
			if (dirent.isDirectory() !== true || dirent.name.startsWith(".") === true) continue;
			await walk(join(dir, dirent.name), depth + 1);
		}
	};
	await walk(root, 0);
	return found;
}

/**
 * 平台已经建好页了：把对应的待建页标记删掉。
 *
 * 判定放在 `projectPushStatus` 里（那个单元已有比标记更新的账本记录 → 推成功过
 * → 平台一定有这页），清理放这儿，按工程根分组各写一次。
 */
async function clearPendingPages(entries) {
	const byRoot = new Map();
	for (const entry of entries) {
		const root = entry.projectRoot;
		if (byRoot.has(root) !== true) byRoot.set(root, []);
		byRoot.get(root).push(entry);
	}
	for (const [projectRoot, list] of byRoot) {
		const pages = await readPendingPages(projectRoot);
		let changed = false;
		for (const entry of list) {
			if (pages[entry.uuid] !== undefined) {
				delete pages[entry.uuid];
				changed = true;
			}
		}
		if (changed === true) await atomicWriteJson(join(projectRoot, PENDING_PAGES_FILE), { version: 1, pages });
	}
}

/**
 * 新页面四件套的骨架。
 *
 * 和平台导出的形状对齐（客户建议里贴的就是这个结构）：
 * - `page.json`：`{ uuid, name }`，平台建页后会被补全成完整配置；
 * - `index.html`：根节点带 `mc-page-id`，平台装配靠它把内容和页面对到一起；
 * - `page.css`：第一行 `/*mc-page-id=...*\/`，方便 grep 与平台比对；
 * - `page.js`：第二行同 id，后面是 `myMethod / myData / myWatch / myComputed`
 *   四个用户区 —— 平台会把它们合并进全局 Vue 实例。
 */
function pageSkeletonFiles(uuid, name) {
	/*
		客户确认过：新建页面的 page.json 只需要 uuid + name 两个字段，
		其余配置由平台在导入时补全（之前那版补了一整套字段，反而可能让
		page-import 的反序列化走偏）。
	*/
	const skeleton = { uuid: uuid, name: name };
	const json = JSON.stringify(skeleton, null, 2) + "\n";
	const html =
		'<div id="magicalDragScene" class="mc-root" mc-page-id="' + uuid + '">\n' +
		"\t\n" +
		"</div>\n";
	const css = "/*mc-page-id=" + uuid + "*/\n";
	const js =
		"//ajax库采用axios\n" +
		"/*mc-page-id=" + uuid + "*/\n" +
		"\n" +
		"var myMethod = {};\n" +
		"var myData = {};\n" +
		"var myWatch = {};\n" +
		"var myComputed = {};\n";
	return { "page.json": json, "index.html": html, "page.css": css, "page.js": js };
}


const HANDLERS = {
	/**
	 * 已注册工作区清单。
	 * 面板启动时问它一次，把第一个工作区自动填进路径框 —— 用户不必手输路径，
	 * 同时也就解释了「为什么只有这些目录能看」。
	 */
	async listProjectWorkspaces(ctx) {
		const workspaces = workspacesOf(ctx);
		const items = [];
		for (const workspace of workspaces) {
			if (workspace === null || typeof workspace !== "object") continue;
			const path = typeof workspace.path === "string" ? workspace.path : "";
			if (path === "") continue;
			const resolved = resolve(path);
			items.push({
				id: typeof workspace.id === "string" && workspace.id !== "" ? workspace.id : resolved,
				path: resolved,
				name: typeof workspace.name === "string" && workspace.name !== "" ? workspace.name : basename(resolved)
			});
		}
		return { workspaces: items };
	},

	/** 工程文件树：列一层目录（含文件），自带截断标记。 */
	async listProjectEntries(ctx, args) {
		/*
			这一小段只做 readdir + 排序拼装，本身很快；慢的是被后台扫描堵在 fs 线程池
			队列里。收发两端标记「列取在飞 / 刚结束」，scanSlot 看到就暂停提交新的扫描
			I/O，让这一层目录先读出来。
		*/
		beginListRequest();
		try {
			const endpoint = NAMESPACE + "/listProjectEntries";
			const resolved = requirePath(args, endpoint);
			const owner = ownerOf(ctx, resolved, endpoint);
			/*
				只有工作区根这一层才藏脚手架文件（见 SCAFFOLD_ROOT_FILES 的注释）：
				工程目录里同名的 `utils.js` 是页面自己的代码，照常显示。
			*/
			const atRoot = normalizeForCompare(resolved) === normalizeForCompare(owner.path ?? "");
			let dirents;
			try {
				dirents = await readdir(resolved, { withFileTypes: true });
			} catch (error) {
				throw fsError(error, "listProjectEntries");
			}
			dirents.sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" }));
			const entries = [];
			let truncated = false;
			for (const dirent of dirents) {
				if (entries.length >= MAX_ENTRIES) {
					truncated = true;
					break;
				}
				if (dirent.name === "." || dirent.name === ".." || dirent.isSymbolicLink()) continue;
				const kind = dirent.isDirectory() ? "directory" : dirent.isFile() ? "file" : void 0;
				if (kind === void 0) continue;
				entries.push({
					name: dirent.name,
					path: join(resolved, dirent.name),
					kind,
					hidden:
						dirent.name.startsWith(".") ||
						(atRoot === true && kind === "file" && SCAFFOLD_ROOT_FILES.has(dirent.name))
				});
			}
			return { path: resolved, entries, truncated };
		} finally {
			endListRequest();
		}
	},

	/** 读一个工作区内文件（UTF-8，限 2MB）到面板右栏。 */
	async projectReadFile(ctx, args) {
		const endpoint = NAMESPACE + "/projectReadFile";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		let info;
		try {
			info = await stat(resolved);
		} catch (error) {
			throw fsError(error, "projectReadFile");
		}
		if (!info.isFile()) throw new PanelError("not-a-file", "只能读取文件：" + resolved, {});
		/*
			`.env` 里是明文账号密码：面板不把它逐字读给前端（页面上的地址 / 账号摘要走
			projectListScripts，那里已经脱敏）。要看原文请用编辑器打开这个文件。
		*/
		if (basename(resolved) === ".env") {
			throw new PanelError("sensitive-file", "这个文件里是明文凭据，面板不直接打开：" + resolved, { path: resolved });
		}
		if (info.size > MAX_READ_BYTES) {
			throw new PanelError("file-too-large", "文件超过 2MB，不支持预览：" + resolved, { size: info.size });
		}
		let content;
		try {
			content = await readFile(resolved, "utf8");
		} catch (error) {
			throw fsError(error, "projectReadFile");
		}
		return { path: resolved, content };
	},

	/** 面板右栏「写回」：把编辑框内容写回文件（不允许落到工作区根目录）。 */
	async projectWriteFile(ctx, args) {
		const endpoint = NAMESPACE + "/projectWriteFile";
		const resolved = requirePath(args, endpoint);
		const owner = ownerOf(ctx, resolved, endpoint);
		if (normalizeForCompare(resolved) === normalizeForCompare(owner.path ?? "")) {
			throw new PanelError("path-outside-workspace", endpoint + " 不能把工作区根目录当文件写", { path: resolved });
		}
		const content = args !== null && typeof args === "object" && typeof args.content === "string" ? args.content : "";
		try {
			await writeFile(resolved, content, "utf8");
		} catch (error) {
			throw fsError(error, "projectWriteFile");
		}
		/*
			写完顺手把「这个文件所属的那个推送单元」重新校验一遍，让树上的徽章跟着变。
			只算这一个单元：写回不可能影响到别的单元，全量重算在真项目上要好几秒。
			找不到所属单元（改的是工作区里一个普通文件）就什么都不做，不是错误。
		*/
		const unit = await lintUnitOf(resolved, owner.path ?? "");
		return { ok: true, path: resolved, lint: unit === null ? null : { dir: unit.dir, ...countLevels(unit.lint) } };
	},

	/** 在某个目录下新建一个文件或文件夹（文件可以带初始内容）。 */
		async projectCreateEntry(ctx, args) {
		const endpoint = NAMESPACE + "/projectCreateEntry";
		const parentArg = args !== null && typeof args === "object" ? args.parent : undefined;
		if (typeof parentArg !== "string" || parentArg.trim() === "") {
			throw new PanelError("bad-request", endpoint + " 缺少参数 parent", {});
		}
		const parent = resolve(parentArg);
		const workspace = ownerOf(ctx, parent, endpoint);
		const name = requireName(args, endpoint);
		const kindArg = args !== null && typeof args === "object" ? args.kind : undefined;
		const kind = kindArg === "directory" ? "directory" : kindArg === "page" ? "page" : "file";
		const info = await statOrNull(parent);
		if (info === null) throw new PanelError("not-found", "要建在哪儿的目录不存在：" + parent, { path: parent });
		if (!info.isDirectory()) throw new PanelError("not-a-directory", "只能在目录下新建：" + parent, { path: parent });
		const target = join(parent, name);
		/* 目标也过一遍边界：名字已经滤过斜杠，这步是给符号链接之类留的保险。 */
		ownerOf(ctx, target, endpoint);
		try {
			if (kind === "directory") await mkdir(target);
			else if (kind === "page") {
				/*
					新建页面：一次把四件套写齐，别留「空目录 → 用户自己猜」的中间状态。
					uuid 由插件生成（32 位十六进制，与平台导出的形状一致），并在工程根的
					`.panel-pending-pages.json` 里记一笔「平台还没这页」—— 徽章与推送前
					检查据此提示，平台建页后由拉取成功那一步清掉。
				*/
				const uuid = randomUUID().replace(/-/g, "");
				await mkdir(target);
				const files = pageSkeletonFiles(uuid, name);
				for (const fileName of Object.keys(files)) {
					await writeFile(join(target, fileName), files[fileName], { encoding: "utf8", flag: "wx" });
				}
				const projectRoot = await projectRootOf(workspace.path, target, dirname(parent));
				await recordPendingPage(projectRoot, uuid, relative(projectRoot, target), name);
				return { path: target, kind, uuid, pending: true };
			} else {
				/*
					可选初始内容：client 按扩展名挑的模板（见它的 `templateFor`）。
					和创建放在**同一次写**里，而不是建完再补一次 —— 拆两步会在中间
					留下一个空文件，文件监视器和 git 都会看到两次写入，补内容那一步
					失败时还多出一个不该存在的空壳。
				*/
				const body = args !== null && typeof args === "object" && typeof args.content === "string" ? args.content : "";
				/* wx 让「已存在」直接报 EEXIST，不会悄悄覆盖别人。 */
				await writeFile(target, body, { encoding: "utf8", flag: "wx" });
			}
		} catch (error) {
			const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
			if (code === "EEXIST") throw new PanelError("already-exists", "已经有同名的了：" + name, { path: target });
			throw fsError(error, "projectCreateEntry");
		}
		return { path: target, kind };
	},

	/** 改名：只在原目录里换 basename，不跨目录搬。 */
	async projectRenameEntry(ctx, args) {
		const endpoint = NAMESPACE + "/projectRenameEntry";
		const source = requirePath(args, endpoint);
		rejectWorkspaceRoot(ctx, source, endpoint, { allowLink: true });
		const name = requireName(args, endpoint);
		const target = join(dirname(source), name);
		ownerOf(ctx, target, endpoint);
		/*
			只有「连大小写都不一样」才算变了。Windows 上 `normalizeForCompare` 会把
			`Foo` 与 `foo` 判成同一个，直接 return unchanged 就把用户真想要的大小写改名
			静默吞掉了；而两者确实是同一条目时，rename 是安全的原地改名。
		*/
		if (source === target) {
			return { path: source, unchanged: true };
		}
		const targetInfo = await statOrNull(target);
		if (targetInfo !== null) {
			/* 目标已存在：除非它就是 source 自己（大小写不同的同一条目），否则算冲突。 */
			const same = normalizeForCompare(realpathLoose(source)) === normalizeForCompare(realpathLoose(target));
			if (same !== true) {
				throw new PanelError("already-exists", "已经有同名的了：" + name, { path: target });
			}
		}
		if ((await statOrNull(source)) === null) {
			throw new PanelError("not-found", "路径不存在：" + source, { path: source });
		}
		try {
			await rename(source, target);
		} catch (error) {
			throw fsError(error, "projectRenameEntry");
		}
		return { path: target };
	},

	/**
	 * 把一个文件/文件夹搬到另一个目录里，名字不变。
	 *
	 * 和 `projectRenameEntry` 的分工：那个只在原目录里换 basename，这个**跨目录搬**。
	 * args: { path, parent } —— path 是要搬的东西，parent 是目标目录（不是目标全路径，
	 * 免得 client 还要自己拼名字，拼错了又得回来查）。
	 */
	async projectMoveEntry(ctx, args) {
		const endpoint = NAMESPACE + "/projectMoveEntry";
		const source = requirePath(args, endpoint);
		/* 搬走工作区根 = 把整个工程弄没，和删、改名一个待遇。 */
		rejectWorkspaceRoot(ctx, source, endpoint, { allowLink: true });
		const parentArg = args !== null && typeof args === "object" ? args.parent : undefined;
		if (typeof parentArg !== "string" || parentArg.trim() === "") {
			throw new PanelError("bad-request", endpoint + " 缺少参数 parent", {});
		}
		const parent = resolve(parentArg);
		ownerOf(ctx, parent, endpoint);
		const parentInfo = await statOrNull(parent);
		if (parentInfo === null) throw new PanelError("not-found", "目标目录不存在：" + parent, { path: parent });
		if (!parentInfo.isDirectory()) throw new PanelError("not-a-directory", "目标不是目录：" + parent, { path: parent });

		const name = basename(source);
		const target = join(parent, name);
		ownerOf(ctx, target, endpoint);
		if (normalizeForCompare(source) === normalizeForCompare(target)) {
			return { path: source, unchanged: true };
		}
		const sourceInfo = await statOrNull(source);
		if (sourceInfo === null) throw new PanelError("not-found", "路径不存在：" + source, { path: source });
		/*
			目录不能搬进它自己或它的子孙里。rename 自己会报 EINVAL，但报出来的话
			看不出是哪儿错了，而且有些平台会先把一半东西搬走 —— 提前挡掉干净。
		*/
		const srcKey = normalizeForCompare(source);
		const dstKey = normalizeForCompare(parent);
		if (sourceInfo.isDirectory() && (dstKey === srcKey || dstKey.startsWith(srcKey + sep))) {
			throw new PanelError("bad-target", "不能把目录搬进它自己里面：" + parent, { path: target });
		}
		if ((await statOrNull(target)) !== null) {
			throw new PanelError("already-exists", "目标目录里已经有同名的了：" + name, { path: target });
		}
		try {
			await rename(source, target);
		} catch (error) {
			const code = error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : "";
			/* 跨盘符搬不了（C: → D:）：不是权限问题，说清楚免得用户去翻权限。 */
			if (code === "EXDEV") {
				throw new PanelError("cross-device", "不能跨盘符搬动（只能在同一个盘里移动）：" + source, { path: source });
			}
			throw fsError(error, "projectMoveEntry");
		}
		return { path: target, kind: sourceInfo.isDirectory() ? "directory" : "file" };
	},

	/** 删掉一个文件，或者整个目录（递归）。 */
	async projectDeleteEntry(ctx, args) {
		const endpoint = NAMESPACE + "/projectDeleteEntry";
		const resolved = requirePath(args, endpoint);
		/* 软链接本身是工作区里的合法节点：删链接就是删链接，不跟到目标那里去。 */
		const link = isLink(resolved);
		rejectWorkspaceRoot(ctx, resolved, endpoint, { allowLink: true });
		const info = link === true ? await lstatOrNull(resolved) : await statOrNull(resolved);
		if (info === null) throw new PanelError("not-found", "路径不存在：" + resolved, { path: resolved });
		const isDirectory = link !== true && info.isDirectory();
		/*
			删目录时把账本里这一片的记录一起清掉（见 forgetPushUnder）：账本只认本地文件，
			目录没了记录就成了永远对不上盘的孤儿 —— 重新克隆时旧记录还在，新文件 mtime
			全都不同，又会整片判成「改过没推」（用户实测报过这一条）。
			放在 rm 之前收：键要靠 page.json / meta.json 算，删完就查不到了。
		*/
		if (isDirectory === true) {
			const workspace = ownerOf(ctx, resolved, endpoint);
			await forgetPushUnder(workspace.path ?? "", resolved);
		}
		try {
			await rm(resolved, { recursive: isDirectory, force: false });
		} catch (error) {
			throw fsError(error, "projectDeleteEntry");
		}
		return { path: resolved, kind: isDirectory ? "directory" : "file" };
	},

	/**
	 * 文件树模糊搜索。
	 *
	 * args: { path, query } —— 工作区根 + 关键字。
	 * 返回 { hits, truncated }，hits 每项 { name, relPath, path, kind, score }，
	 * 已按得分从高到低排好。
	 *
	 * 面板顶部那个框就是走这里：树只能一层层展开，搜深层文件必须靠全量遍历。
	 * 所以自动跳过 node_modules / .git / dist 这些目录 —— 不跳的话一个前端工程
	 * 动辄几万条，面板会卡住好几秒，而用户要搜的从来不是依赖里的东西。
	 */
	async projectSearchEntries(ctx, args) {
		const endpoint = NAMESPACE + "/projectSearchEntries";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const query = args !== null && typeof args === "object" && typeof args.query === "string" ? args.query.trim() : "";
		if (query === "") return { hits: [], truncated: false };
		const needle = query.toLowerCase();
		const hits = [];
		let truncated = false;

		await walkWorkspace(resolved, (abs, rel, dirent, kind) => {
			const score = fuzzyScore(rel.toLowerCase(), needle);
			if (score === null) return true;
			if (hits.length >= MAX_SEARCH_HITS) {
				truncated = true;
				return false;
			}
			hits.push({
				name: dirent.name,
				relPath: rel,
				path: abs,
				kind,
				score,
				hidden: dirent.name.startsWith(".")
			});
			return true;
		});
		hits.sort(
			(a, b) =>
				b.score - a.score ||
				a.relPath.localeCompare(b.relPath, "en", { numeric: true, sensitivity: "base" })
		);
		return { hits: hits.slice(0, MAX_SEARCH_HITS), truncated };
	},

	/**
	 * 文件**内容**搜索（grep）。
	 *
	 * args: { path, query, ignoreCase } —— 工作区根 + 关键字 + 是否忽略大小写（默认忽略）。
	 * 返回 { hits, files, matched, skipped, truncated }：
	 *   hits    每项 { name, relPath, path, line, column, text }，按文件、行号升序
	 *   files   实际读过的文件数；matched 命中的文件数；skipped 跳过（太大 / 二进制）的文件数
	 *
	 * 匹配是**纯字面量**，不做正则 —— 用户十次有九次找的是一段普通文本，而让
	 * 正则悄悄吃掉 `(` 或 `.` 反而更难解释。命中行按真实列号返回，`text` 只在
	 * 命中太靠右时从左边切一段（见 clipLine），这样预览里还能看见命中本身。
	 *
	 * 遍历规则和 projectSearchEntries 完全一致（同一个 walkWorkspace）。
	 */
	async projectGrepFiles(ctx, args) {
		const endpoint = NAMESPACE + "/projectGrepFiles";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const query = args !== null && typeof args === "object" && typeof args.query === "string" ? args.query.trim() : "";
		if (query === "") return { hits: [], files: 0, matched: 0, skipped: 0, truncated: false };
		const ignoreCase = args.ignoreCase !== false;
		const needle = ignoreCase === true ? query.toLowerCase() : query;
		const hits = [];
		let files = 0;
		let matched = 0;
		let skipped = 0;
		let truncated = false;

		await walkWorkspace(resolved, async (abs, rel, dirent, kind) => {
			if (kind !== "file") return true;
			if (files >= MAX_GREP_FILES) {
				truncated = true;
				return false;
			}
			files += 1;
			let buffer;
			try {
				const info = await stat(abs);
				if (info.size > MAX_GREP_FILE_BYTES) {
					skipped += 1;
					return true;
				}
				buffer = await readFile(abs);
			} catch {
				skipped += 1;
				return true;
			}
			if (looksBinary(buffer) === true) {
				skipped += 1;
				return true;
			}
			const lines = buffer.toString("utf8").split(/\r?\n/);
			let fileMatched = false;
			for (let index = 0; index < lines.length; index += 1) {
				const raw = lines[index];
				const hay = ignoreCase === true ? raw.toLowerCase() : raw;
				const at = hay.indexOf(needle);
				if (at === -1) continue;
				if (hits.length >= MAX_GREP_HITS) {
					truncated = true;
					return false;
				}
				fileMatched = true;
				hits.push({
					name: dirent.name,
					relPath: rel,
					path: abs,
					/* 行号 1 基，直接能喂给预览器的 params.line。 */
					line: index + 1,
					column: at + 1,
					text: clipLine(raw, at)
				});
			}
			if (fileMatched === true) matched += 1;
			return true;
		});
		return { hits, files, matched, skipped, truncated };
	},

	/**
	 * 推送前静态校验（lint）。
	 *
	 * args: { path } —— 页面目录或 API 目录。
	 * 返回 { dir, kind, issues }，kind 是 "page" | "api"；
	 * issues 每项 { level: "error"|"warn", file, rule, message, line }（line 1 基，0 = 定位不到）。
	 *
	 * 只读，**不执行任何工程代码**：JS 那几条拿 new Function 只做语法解析、不运行，
	 * 其余全是正则/子串匹配。规则照搬魔改低代码平台 V1.01~V1.06 踩过的坑。
	 */
	async projectLint(ctx, args) {
		const endpoint = NAMESPACE + "/projectLint";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		/*
			走缓存：树上的徽章和这个页签读的是同一份结果，别让两边对同一堆文件说不同的话。
			快照在这里现拍一次，它同时也充当缓存键。
		*/
		const result = await lintCached(resolved, await snapshotOf(resolved));
		if (result === null) throw notAPageOrApi(resolved);
		return result;
	},

	/**
	 * 推送状态扫描（顺带登记第一次见到的单元，并给每个单元挂上校验计数）。
	 *
	 * args: { path, lint? } —— 工作区根；lint 传 false 时先跳过校验（见下）。
	 * 返回 { nodes, pendingLints, projectUuid, projectNames, remote, targetLabel, scripts }。
	 * nodes 是扁平的「推送单元」清单，每项自带 dir（绝对路径）与 zone（pages / apis /
	 * databases），client 拿它跟树节点路径对齐就能挂徽章、并且在树上直接推拉单个单元。
	 *
	 * 校验结果走 mtime 缓存（lintCache）：没被碰过的单元不重算，所以只有第一次扫
	 * 是真全量。这条路径能扛住 2000 多个单元，靠的是三件事 —— 并发闸门扫目录、
	 * 快照里顺手捞到的文件名集合（免得盲读 ENOENT）、以及这个缓存。
	 *
	 * `lint: false` 是「先出状态、数字后补」：校验在真项目上占扫描时间的一大块，
	 * 跳过它状态徽章能早一两秒出来；被跳过的单元相对路径放进 pendingLints，
	 * client 再发一次 projectPushLint 只把这部分数字补上。
	 *
	 * 纯只读之外唯一副作用是首次登记，扫描本身不碰工程文件。
	 */
	async projectPushStatus(ctx, args) {
		const endpoint = NAMESPACE + "/projectPushStatus";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const wantLint = args.lint !== false;
		const pendingLints = [];
		const state = await readPushState();
		/* 账本键按工作区隔离：扫描时拿的就是这个工作区的根（见 pushKeyPrefix）。 */
		const prefix = pushKeyPrefix(resolved);
		/* AI / 终端手跑推送留下的戳，用来补面板不知道的那几笔账（先折成索引，别每次线性过）。 */
		const pushIndex = buildPushIndex(await readPushLog(resolved));
		/* 插件自己新建、平台还没建的页面：徽章要单独标出来（推送时平台会拒绝或建错页）。 */
		const pendingPages = await collectPendingPages(resolved);
		/** 扫到「账本比标记新」的单元时收进来，扫描结束统一清理标记文件。 */
		const pendingResolved = [];
		let stateChanged = false;
		const nodes = [];
		/* 这次扫描里已经见过的单元账本键，用来发现「两个目录同一个 uuid」。 */
		const unitSeen = new Set();
		/*
			明细预算按「一次请求」算，所以计数器在 handler 里而不是模块级。正常工程远远
			用不完（真项目上二十来个错误），上限只是不让一份烂工程把响应吹起来。
		*/
		let issueBudget = MAX_TOTAL_ISSUES;
		const attachIssues = (node, lint) => {
			if (node.errors === 0 || issueBudget <= 0) return node;
			const bad = errorIssuesOf(lint);
			if (bad === null) return node;
			const take = bad.slice(0, Math.min(MAX_NODE_ISSUES, issueBudget));
			issueBudget -= take.length;
			node.issues = take;
			return node;
		};

		/**
		 * 递归扫一个区（pages / apis / databases）里的推送单元。
		 *
		 * `zone` 一路带下去（`pages` / `apis` / `databases`）：账本里 `databases` 底下的
		 * 单元也是 `api:` 键（那边只有 meta.json），光看 scope 分不出它归谁管，
		 * 而「单个单元推送 / 拉取」用的脚本是按区分的。
		 */
		const scanZone = async (dir, rel, depth, zone) => {
			if (depth > PUSH_SCAN_MAX_DEPTH) return null;
			let dirents;
			try {
				dirents = await scanSlot(() => readdir(dir, { withFileTypes: true }));
			} catch {
				return null;
			}
			/*
				账本键里带上「哪台服务器的哪个工程」（见 pushProjectOf）：同一个工作区里
				可以有两台服务器上的同一个工程，页面 uuid 是同一批，只按 uuid 记账会互相
				踩 —— 在 A 上推完，B 那行立刻显示待推送。
			*/
			const self = await scanSlot(() => pushKeyOf(dir, pushScopePrefix(resolved, rel)));
			/*
				有 page.json / meta.json 却拿不到推送键（缺 uuid / id，或者 JSON 坏到读不出来）
				—— 这恰恰是校验最该报的那一类，不能因为「记不了账」就当它不存在，否则坏得
				最彻底的页面反而没有徽章。这种目录给一个不落账的节点：永远算待推送，也永远
				不给「标记已推送」的入口。
			*/
			const broken = self === null && (await scanSlot(() => hasManifest(dir)));
			/*
				子目录**并发**铺开。递归调用本身不占 scanSlot 名额 —— 占了会死锁
				（父调用握着名额等子调用，名额一满就谁也走不动）。名额只发给真正做 I/O
				的那几段，这样 2200 多个目录能一起排队喂饱线程池。
			*/
			const kids = [];
			for (const dirent of dirents) {
				if (!dirent.isDirectory() || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
				kids.push([join(dir, dirent.name), rel === "" ? dirent.name : rel + "/" + dirent.name]);
			}
			const parts = await Promise.all(kids.map(([abs, childRel]) => scanZone(abs, childRel, depth + 1, zone)));
			const children = [];
			for (const part of parts) {
				if (part !== null) children.push(...part.nodes);
			}
			const hasPushableDescendant = children.some((node) => node.pushable === true);
			const hasLintableDescendant = children.some((node) => node.lintable === true);
			if (broken === true) {
				const lint = wantLint === true ? await lintCached(dir, await snapshotOf(dir)) : null;
				if (wantLint !== true) pendingLints.push(rel);
				const node = {
					scope: "broken",
					target: rel,
					zone,
					name: rel.split("/").pop() ?? "",
					relPath: rel,
					dir,
					status: "dirty",
					errors: countLevel(lint, "error"),
					warns: countLevel(lint, "warn"),
					linted: lint !== null,
					aggregate: false,
					pushable: false,
					lintable: true
				};
				attachIssues(node, lint);
				nodes.push(node);
				return { nodes: [node, ...children], pushable: false, lintable: true, anyDirty: true };
			}
			if (self !== null) {
				/*
					同一个 uuid 在两个目录里出现（页面「复制」时没换 uuid、或者早先手动
					拷了一份目录）—— 两个目录共用一个账本键，会互相把对方顶成「待推送」，
					父目录跟着永远橙。第二个遇到的直接认作「重复」，不记账、不参与聚合，
					徽章上单独标出来让用户删掉多余的那个。
				*/
				if (unitSeen.has(self.key)) {
					const childPushable = children.some((node) => node.pushable === true);
					const node = {
						scope: self.scope,
						target: self.target,
						zone,
						name: self.name ?? rel.split("/").pop() ?? self.target,
						relPath: rel,
						dir,
						status: "pushed",
						errors: 0,
						warns: 0,
						linted: false,
						aggregate: false,
						pushable: false,
						lintable: false,
						duplicate: true
					};
					nodes.push(node);
					return { nodes: [node, ...children], pushable: childPushable, lintable: false, anyDirty: false };
				}
				unitSeen.add(self.key);
				const current = await snapshotOf(dir);
				/*
					老键只在「这段工程目录真的是 uuid 命名」时才当兜底读：
					clone 下来的项目名目录、两台服务器各自的副本，都不该去读别人的记录。
				*/
				const legacyKey =
					pushProjectIsUuid(rel) === true ? prefix + self.scope + ":" + self.target : "";
				/*
					脚本自己留的戳：这台机器上有人（AI 会话 / 终端）直接跑过推送脚本，
					面板没参与。单元里所有文件都不晚于那个时刻，就把当前快照记成已推送；
					之后再改文件（mtime 变新）自然又变回待推送。
				*/
				const markAt = pushMarkOf(pushIndex, rel);
				/* 整片覆盖戳：克隆 / 拉取全部刚把这一片整体换成了云端版本（见 pushScopeMarkOf）。 */
				const scopeMark = pushScopeMarkOf(pushIndex, rel);
				{
					let newest = 0;
					for (const name of Object.keys(current.files)) {
						if (current.files[name] > newest) newest = current.files[name];
					}
					const previous = state[self.key];
					const recorded =
						previous !== null && typeof previous === "object" && typeof previous.pushedAt === "number"
							? previous.pushedAt
							: 0;
					const previousFiles =
						previous !== null && typeof previous === "object" && previous.files !== null && typeof previous.files === "object"
							? previous.files
							: null;
					let same = previousFiles !== null && Object.keys(previousFiles).length === Object.keys(current.files).length;
					/*
						顺手量一下账本里对不上的文件：
						  · `addedNewest` —— 账本里压根没有的文件里最新的一个；
						  · `changed` —— 账本里有、但 mtime 变了的（这才是真改动）。
						祖先对齐曾经用空对象起底，把子页面那一整截漏在父页面的账本外
						（真实账本里 183 个分组 + 几十个页面都这么坏），这类记录要能自愈：
						只是「漏记了一批文件」、没有「改过文件」时，补齐不等于放行新改动；
						一旦有文件被改过，就仍按「改过没推」显示，不能抹平。
					*/
					let missing = previousFiles === null;
					let addedNewest = 0;
					let changed = false;
					if (previousFiles !== null) {
						for (const name of Object.keys(current.files)) {
							if (previousFiles[name] === undefined) {
								missing = true;
								if (current.files[name] > addedNewest) addedNewest = current.files[name];
							} else if (previousFiles[name] !== current.files[name]) {
								missing = true;
								changed = true;
							}
						}
					}
					if (same === true) {
						for (const name of Object.keys(current.files)) {
							if ((previousFiles[name] ?? 0) !== current.files[name]) {
								same = false;
								break;
							}
						}
					}
					/* 1. 有戳、且所有文件都不晚于那个戳：脚本推/拉过，补这一笔账。 */
					const byMark = markAt !== null && newest <= markAt && (markAt > recorded || same !== true);
					/*
						2. 没戳、只是漏记（没有文件被改过）、补进来的文件都在记录时刻前后：
						   旧版漏记的父页面/分组自愈。给 5 秒余量 —— 同一次拉取里父目录先记账、
						   子页面文件随后几秒才落盘（实测差 1 秒就修不动）。
					*/
					const byHeal =
						markAt === null && recorded > 0 && missing === true && changed === false && addedNewest <= recorded + 5000;
					/*
						0. 整片覆盖戳：克隆 / 拉取全部把这一整片换成了云端版本 —— 账本按当前
						   快照整片重记，**不看它是「新增」还是「改过」**。下面 byMark / byHeal
						   逐条补账时怕抹平真改动（只补新增、不补改过）是对的；但整片戳不用怕：
						   克隆以云端为主，那些「改过」在克隆时已经被云端盖掉了，还原样亮着
						   才是误报。之后真改的文件 mtime 晚于戳，`newest <= scopeMark` 不成立，
						   照旧回到普通判定变回待推送。
					*/
					const byScope = scopeMark !== null && newest <= scopeMark;
					if (byScope === true) {
						if (same !== true || recorded < scopeMark) {
							state[self.key] = { files: current.files, pushedAt: Math.max(recorded, scopeMark) };
							stateChanged = true;
							await alignAncestors(state, resolved, rel, current.files, scopeMark);
						}
					} else if (byMark === true || byHeal === true) {
						const stamp = byMark === true ? markAt : recorded;
						state[self.key] = { files: current.files, pushedAt: Math.max(recorded, stamp) };
						stateChanged = true;
						/*
							顺手把这一笔记进祖先的快照切片里 —— 否则「拉/推的是子页面」
							这种情况下，父目录那一截还是旧 mtime，父目录永远橙。
							（`snapshotDir` 是递归的，见 alignAncestors。）
						*/
						await alignAncestors(state, resolved, rel, current.files, stamp);
					}
				}
				const verdict = computePushStatus(state, self.key, current.files, legacyKey);
				if (verdict.changed) stateChanged = true;
				let status = verdict.status;
				/* 自己快照没变，但有子孙还没推 —— 聚合看也是「待推送」。 */
				if (hasPushableDescendant && children.some((node) => node.pushable === true && node.status !== "pushed")) {
					status = "dirty";
				}
				/*
					顺带把校验结果挂上去：树上的徽章要能一眼看出哪个页面推送会挂，
					不必挨个右键去点。快照刚才已经拍过，直接当缓存键复用 —— 没被碰过的
					单元不会重算，所以「全量」只在第一次是真的全量。

					lint:false 时这一步先跳过，把单元记进 pendingLints 留给随后那次
					projectPushLint 补 —— 状态徽章不等校验。
				*/
				const lint = wantLint === true ? await lintCached(dir, current) : null;
				if (wantLint !== true) pendingLints.push(rel);
				const node = {
					scope: self.scope,
					target: self.target,
					zone,
					name: self.name ?? rel.split("/").pop() ?? self.target,
					relPath: rel,
					dir,
					/* true = 平台里的模块目录记录，不是页面叶子（客户端据此决定菜单） */
					pageDir: self.pageDir === true,
					status,
					errors: countLevel(lint, "error"),
					warns: countLevel(lint, "warn"),
					linted: lint !== null,
					aggregate: false,
					pushable: true,
					lintable: true
				};
				/*
					这个 uuid 是插件自己造的、平台还没建页：单独标出来。推送脚本此时
					多半会失败（找不到页面）或建出一个空页面，徽章提前说话比事后猜好。
					但账本里已经有比标记更新的推送记录时例外 —— 那说明真推成功过，
					平台早就有这页了，顺手把标记清掉。
				*/
				const pendingInfo = pendingPages.get(self.target);
				if (pendingInfo !== undefined) {
					const entry = state[self.key];
					const pushedAt = entry !== null && typeof entry === "object" && typeof entry.pushedAt === "number" ? entry.pushedAt : 0;
					const createdAt = Date.parse(String(pendingInfo.createdAt ?? ""));
					if (pushedAt > 0 && Number.isFinite(createdAt) === true && pushedAt >= createdAt) {
						pendingResolved.push(Object.assign({ uuid: self.target }, pendingInfo));
					} else {
						node.platformPending = true;
					}
				}
				attachIssues(node, lint);
				nodes.push(node);
				return { nodes: [node, ...children], pushable: true, lintable: true, anyDirty: status !== "pushed" };
			}
			if (children.length === 0) return null;
			/* 全是坏目录（校验能报、但记不了账）时也要有聚合节点，否则父层连汇总都不显示。 */
			if (!hasPushableDescendant && !hasLintableDescendant) return { nodes: children, pushable: false, lintable: false, anyDirty: false };
			const allPushed = children.every((node) => node.pushable !== true || node.status === "pushed");
			/*
				聚合节点自己不是推送单元，报的是子树的合计数。只数 aggregate === false
				的子孙 —— 每个真实页面/API 在扁平列表里正好出现一次，不会被层层重复计。
			*/
			const units = children.filter((node) => node.lintable === true && node.aggregate !== true);
			const lintedUnits = units.filter((node) => node.linted === true);
			const aggregate = {
				key: "agg:" + rel,
				scope: "aggregate",
				target: rel,
				zone,
				name: rel.split("/").pop(),
				relPath: rel,
				dir,
				/* 自己不是推送单元，所以「已推」只可能由子孙全绿得来；一个能推的都没有就只能是待推送。 */
				status: hasPushableDescendant && allPushed ? "pushed" : "dirty",
				errors: lintedUnits.reduce((sum, node) => sum + (node.errors ?? 0), 0),
				warns: lintedUnits.reduce((sum, node) => sum + (node.warns ?? 0), 0),
				/* 聚合节点自己没被校验过，只知道「子孙里有没有算过的」—— 一个都没有时别显示 ✓。 */
				linted: lintedUnits.length > 0,
				lintedUnits: lintedUnits.length,
				totalUnits: units.length,
				aggregate: true,
				pushable: hasPushableDescendant,
				lintable: true
			};
			nodes.push(aggregate);
			return {
				nodes: [aggregate, ...children],
				pushable: hasPushableDescendant,
				lintable: true,
				anyDirty: !(hasPushableDescendant && allPushed)
			};
		};

		/** 在工作区里找 pages / apis / databases 区；找到就扫，别的一律不下钻。 */
		const findZones = async (dir, rel, depth) => {
			if (depth > PUSH_FIND_MAX_DEPTH) return;
			let dirents;
			try {
				dirents = await scanSlot(() => readdir(dir, { withFileTypes: true }));
			} catch {
				return;
			}
			for (const dirent of dirents) {
				if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
				const childRel = rel === "" ? dirent.name : rel + "/" + dirent.name;
				if (PUSH_ZONES.has(dirent.name)) {
					const result = await scanZone(join(dir, dirent.name), childRel, 0, dirent.name);
					if (result !== null) nodes.push(...result.nodes);
				} else if (PUSH_SKIP_DIRS.has(dirent.name)) {
					continue;
				} else {
					await findZones(join(dir, dirent.name), childRel, depth + 1);
				}
			}
		};

		let projectUuid = "";
		let serverUrl = "";
		try {
			const envText = await readFile(join(resolved, ".env"), "utf8");
			const matched = envText.match(/^\s*PROJECT_UUID\s*=\s*(\S+)\s*$/m);
			if (matched !== null) projectUuid = matched[1];
			const parsedEnv = parseEnvText(envText);
			serverUrl = parsedEnv.values.SERVER_URL === undefined ? "" : parsedEnv.values.SERVER_URL;
		} catch { /* 没有 .env */ }
		const remote = isRemoteUrl(serverUrl);

		/*
			工作区根下现有的 source-*.js。树上那个右键菜单要按「脚本真的在不在」决定给不给
			「推送这个页面 / 这个 API」这类入口 —— 摆一个点了必然报 not-found 的菜单项，
			不如不摆。顺手列这一层，比让 client 再问一遍 projectListScripts 便宜。
		*/
		let scripts = [];
		try {
			scripts = (await scanSlot(() => readdir(resolved, { withFileTypes: true })))
				.filter((dirent) => dirent.isFile() && RUN_SCRIPT_RE.test(dirent.name))
				.map((dirent) => dirent.name)
				.sort();
		} catch { /* 列不动就是没有 */ }

		/*
			工作区下可能同时躺着多个 L1 项目目录，两种形态都要认：
			  - 新结构：`<工作区>/<主机-端口>/<uuid>/`（每台服务器一个文件夹）；
			  - 老结构：`<工作区>/<uuid>/` 或 `<工作区>/<uuid>@主机-端口/`（还没搬过）。
			识别到就逐个扫，保证每个项目的页面/API 都有状态；识别不到就整棵扫。
		*/
		const l1ProjectDirs = [];
		try {
			const top = await scanSlot(() => readdir(resolved, { withFileTypes: true }));
			for (const dirent of top) {
				if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
				if (L1_PROJECT_NAME_RE.test(dirent.name)) {
					l1ProjectDirs.push(dirent.name);
					continue;
				}
				/* 再下探一层：名字像服务器文件夹、里面装着 uuid 目录，就是新结构。 */
				if (SERVER_DIR_NAME_RE.test(dirent.name) !== true) continue;
				let kids = [];
				try {
					kids = await scanSlot(() => readdir(join(resolved, dirent.name), { withFileTypes: true }));
				} catch {
					continue;
				}
				for (const kid of kids) {
					if (!kid.isDirectory() || kid.name.startsWith(".")) continue;
					if (L1_PROJECT_NAME_RE.test(kid.name)) l1ProjectDirs.push(dirent.name + "/" + kid.name);
				}
			}
		} catch { /* 列不动就退化成全扫 */ }

		if (l1ProjectDirs.length === 0) {
			await findZones(resolved, "", 0);
		} else {
			for (const projectDir of l1ProjectDirs) {
				await findZones(join(resolved, projectDir), projectDir, 0);
			}
		}

		if (stateChanged) await writePushState(state);
		/* 平台已经建好页的那几条：标记文件顺手清掉，别让徽章一直挂着。 */
		if (pendingResolved.length > 0) {
			await clearPendingPages(pendingResolved).catch(() => {});
		}

		/*
			同一目录只留一个节点：单元和聚合不会同时出现在同一个 relPath 上
			（有 page.json 的目录算单元，就到此为止，不再出聚合），所以按 relPath 去重就够。
			这里不再用 key —— 响应里已经不回 key 了（省掉每节点一份重复的工作区绝对路径）。
		*/
		const unique = new Map();
		for (const node of nodes) unique.set(node.relPath, node);

		let projectNames = {};
		try {
			projectNames = JSON.parse(stripBom(await readFile(join(resolved, ".dsh-project-names.json"), "utf8")));
		} catch { /* 没有虚拟项目名 */ }

		return {
			nodes: [...unique.values()],
			pendingLints,
			projectUuid,
			projectNames,
			remote,
			targetLabel: labelOfUrl(serverUrl),
			scripts
		};
	},

	/**
	 * 补校验数字：给 projectPushStatus(lint:false) 跳过的那批单元算校验。
	 *
	 * args: { path, rels } —— rels 就是上次返回的 pendingLints（工作区相对路径）。
	 *
	 * 只算数字，不碰账本、也不重扫推送状态：账本那半上次已经算完并写回了。
	 * 校验走同一份 lintCache（键是目录快照），所以紧接着的这次基本只花 stat 的钱。
	 */
	async projectPushLint(ctx, args) {
		const endpoint = NAMESPACE + "/projectPushLint";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const rels = Array.isArray(args.rels) ? args.rels : [];
		/*
			一次最多算这么多：单个单元要 stat + 读几个文件，几千个一起送进来会把这
			一次请求拖成十几秒，前端反而看不到进度。调用方（面板）是分批送的。
		*/
		if (rels.length > MAX_LINT_RELS) {
			throw new PanelError("too-many", "一次最多补 " + MAX_LINT_RELS + " 个单元的校验，收到 " + rels.length + " 个。");
		}
		const units = [];
		let issueBudget = MAX_TOTAL_ISSUES;
		for (const one of rels) {
			if (typeof one !== "string") continue;
			/* 只认工作区里的相对路径：`..` 与绝对路径一律不碰。 */
			const rel = one.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
			if (rel === "" || /^[A-Za-z]:/.test(rel) === true) continue;
			/*
				不能只看前缀：`pages/../../..` 开头是正常目录名，拼完却跑到工作区外面去了。
				拼成绝对路径再相对工作区算一次，越界就不认。
			*/
			const dir = resolve(resolved, rel);
			const relToRoot = relative(resolved, dir);
			if (relToRoot === "" || relToRoot === ".." || relToRoot.startsWith(".." + sep) || isAbsolute(relToRoot) === true) {
				continue;
			}
			let info = null;
			try {
				info = await scanSlot(() => stat(dir));
			} catch {
				continue;
			}
			if (info.isDirectory() !== true) continue;
			const lint = await lintCached(dir, await snapshotOf(dir));
			const unit = {
				relPath: rel,
				errors: countLevel(lint, "error"),
				warns: countLevel(lint, "warn"),
				linted: lint !== null
			};
			if (unit.errors > 0 && issueBudget > 0) {
				const bad = errorIssuesOf(lint);
				if (bad !== null) {
					const take = bad.slice(0, Math.min(MAX_NODE_ISSUES, issueBudget));
					issueBudget -= take.length;
					unit.issues = take;
				}
			}
			units.push(unit);
		}
		return { units };
	},

	/**
	 * 检查「平台上的页面」和本地有没有不一致（P0-3 的手动按钮）。
	 *
	 * args: { path, rels? } —— `rels` 是页面上各个单元的工作区相对路径；不给就自己扫。
	 *
	 * 每个页面起一次 `source-page-check.js <uuid>`：脚本只下载到临时目录比对，**不覆盖**
	 * 本地文件。一次检查最快也要「一页一次登录 + 一次下载」，所以只由用户手动触发，
	 * 不参与常规状态扫描；一次最多查 `MAX_CHECK_UNITS` 个，剩下留给下一批。
	 */
	async projectCheckPlatform(ctx, args) {
		const endpoint = NAMESPACE + "/projectCheckPlatform";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const rawRels = args !== null && typeof args === "object" && Array.isArray(args.rels) ? args.rels : null;
		const wanted = rawRels === null ? null : rawRels.filter((one) => typeof one === "string" && one.trim() !== "");
		const modules = await scaffoldModules();
		/* 扫描页面单元（带 page.json 且有 uuid 的目录）；给了 rels 就只认这些。 */
		const found = [];
		const collect = async (dir, rel, depth) => {
			if (depth > PUSH_SCAN_MAX_DEPTH) return;
			let dirents;
			try {
				dirents = await scanSlot(() => readdir(dir, { withFileTypes: true }));
			} catch {
				return;
			}
			const hasManifest = dirents.some((dirent) => dirent.isFile() === true && dirent.name === "page.json");
			if (hasManifest === true) {
				const info = await readJsonIn(dir, "page.json");
				if (info !== null && typeof info === "object" && typeof info.uuid === "string" && /^[0-9a-f]{8,}$/i.test(info.uuid) === true) {
					found.push({ dir, rel, uuid: info.uuid });
				}
			}
			for (const dirent of dirents) {
				if (dirent.isDirectory() !== true || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
				await collect(join(dir, dirent.name), rel === "" ? dirent.name : rel + "/" + dirent.name, depth + 1);
			}
		};
		await collect(resolved, "", 0);
		/*
			给了 rels 就只认这些 —— 既认自己，也认它下面那一片（右键点目录时
			期望把整棵子树都查一遍，而不是只查这一个）。
		*/
		const picked = wanted === null
			? found
			: found.filter((one) => wanted.some((want) => one.rel === want || one.rel.startsWith(want + "/")));

		const results = [];
		let checked = 0;
		for (const unit of picked) {
			if (checked >= MAX_CHECK_UNITS) {
				results.push({ relPath: unit.rel, uuid: unit.uuid, status: "skipped", files: [], error: "这一批没轮到，下一批再查" });
				continue;
			}
			checked += 1;
			/*
				客户实测反馈：点「检查平台」时 40 个全报「查不了」。原因是这里的
				cwd 用了工程目录（有 pages/ 的那层），而 .env、source-*.js 都在
				工作区根 —— 脚本读不到 .env 就登录不了。cwd 与脚本路径都改成
				`resolved`（用户选的工作区根），工程目录由脚本自己按 PROJECT_UUID 找。
			*/
			const localScript = join(resolved, "source-page-check.js");
			const scriptPath = (await statOrNull(localScript)) !== null ? localScript : join(SCAFFOLD_SRC, "source-page-check.js");
			const env = Object.assign({}, process.env);
			if (modules !== "") {
				env.NODE_PATH = env.NODE_PATH === undefined ? modules : modules + delimiter + env.NODE_PATH;
			}
			const result = spawnSync(process.execPath, [scriptPath, unit.uuid, unit.dir], {
				cwd: resolved,
				shell: false,
				windowsHide: true,
				env,
				timeout: CHECK_TIMEOUT_MS,
				encoding: "utf8",
				maxBuffer: 8 * 1024 * 1024
			});
			const last = String(result.stdout ?? "")
				.trim()
				.split(/\r?\n/)
				.filter((one) => one !== "")
				.pop() ?? "";
			let parsed = null;
			try {
				parsed = JSON.parse(last);
			} catch {
				parsed = null;
			}
			const timedOut = result.error !== undefined && result.error !== null && result.error.code === "ETIMEDOUT";
			const status =
				parsed === null
					? "error"
					: parsed.exists !== true
						? "missing"
						: parsed.changed === true
							? "changed"
							: "same";
			/*
				脚本自己会打一行 JSON 收尾；解析不出来时，把它的输出尾部带回去 ——
				最常见的就是登录 405/401，用户要看到「HTTP 405 … SERVER_URL」那句，
				而不是一句没信息量的「没有输出结果」。
			*/
			const tail = (String(result.stderr ?? "") + "\n" + String(result.stdout ?? ""))
				.trim()
				.split(/\r?\n/)
				.filter((one) => one.trim() !== "")
				.slice(-4)
				.join("\n");
			results.push({
				relPath: unit.rel,
				uuid: unit.uuid,
				status,
				files: parsed !== null && Array.isArray(parsed.files) ? parsed.files : [],
				error:
					timedOut === true
						? "检查超时（" + String(Math.round(CHECK_TIMEOUT_MS / 1000)) + " 秒没结束）"
						: parsed !== null && typeof parsed.error === "string"
							? parsed.error
							: parsed === null
								? tail === ""
									? "检查脚本没有输出结果"
									: tail
								: ""
			});
		}
		return { results, checkedAt: Date.now(), units: picked.length };
	},

	/**
	 * 标记已推送：把本节点（以及祖先、子孙）的快照刷成当前值。
	 *
	 * args: { path, relDir, scope, target, noAncestors? }
	 *
	 * 两半的语义不一样，别一起关：
	 *
	 * - **祖先**分两种口径。右键**「标记已推送」**时整棵刷 —— 用户是手动宣布「这些我都推过了」。
	 *   跑完单个单元的推 / 拉之后自动记账传 `noAncestors: true`，此时**只把这次推上去的那棵子树
	 *   在祖先快照里的那一截对齐到当前值**，祖先自己的文件一个字不动（理由见下面的实现注释）：
	 *   整刷会把祖先自己没推的内容也点绿 = 撒谎；整棵不动又会让父目录永远停在「待推送」，
	 *   因为 `snapshotDir` 是递归的。
	 * - **子孙**什么时候都刷。推 / 拉一个目录就是把里面所有页面一起推 / 拉 ——
	 *   `source-page-push.js` 拿到目录 uuid 时走的就是 `copyAllPages`，整棵子树打成一个包。
	 *   早先这里连子孙也一起关掉了，结果是「推了父页面，子页面还挂着待推送」。
	 */
	async projectMarkPushed(ctx, args) {
		const endpoint = NAMESPACE + "/projectMarkPushed";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const relDir = args !== null && typeof args === "object" && typeof args.relDir === "string" ? args.relDir : "";
		const scope = args !== null && typeof args === "object" && typeof args.scope === "string" ? args.scope : "";
		const target = args !== null && typeof args === "object" && typeof args.target === "string" ? args.target : "";
		const noAncestors = args !== null && typeof args === "object" && args.noAncestors === true;
		if (scope === "" || target === "") {
			throw new PanelError("bad-request", endpoint + " 缺少参数 scope / target", {});
		}
		const selfDir = join(root, relDir);
		if (selfDir !== root && !normalizeForCompare(selfDir).startsWith(normalizeForCompare(root) + sep)) {
			throw new PanelError("path-outside-workspace", endpoint + " 的 relDir 越出了工作区", { relDir });
		}
		const state = await readPushState();
		/* 键里带上工程目录（哪台服务器的哪个工程），和扫描侧同一个规则 —— 见 pushProjectOf。 */
		const prefix = pushScopePrefix(root, relDir);
		const selfFiles = await snapshotDir(selfDir);
		state[prefix + scope + ":" + target] = { files: selfFiles, pushedAt: Date.now() };

		/*
			祖先：relDir 的每一层前缀，有 page.json / meta.json 的才算数（`pages/` 这种纯容器
			没有清单，`pushKeyOf` 返回 null，跳过）。

			两半的语义**不一样**，别合并：

			- 右键「标记已推送」（`noAncestors` 不为 true）：用户手动宣布「这些我都推过了」，
			  整棵祖先快照直接刷成当前值。
			- 跑完单个单元的推送（`noAncestors: true`）：只把**这次推上去的那棵子树**在祖先快照
			  里的那一截对齐到当前值，祖先自己的文件一个字不动。

			为什么不能干脆不动祖先：`snapshotDir` 是**递归**的（见 `snapshotOf`），子页面里的
			文件一改，祖先快照里那一截就对不上了 —— 于是推完子页面，父目录永远停在「待推送」
			（实测：`pages/组织架构` 底下每个子页面都是 ✔，它自己却是橙的，只因为它账本里那
			两个子页面文件的 mtime 还是旧值）。
			为什么不能干脆整刷：祖先自己可能有没推的内容，整刷就是把它一并点绿 —— 那才是撒谎。
			切片对齐两头都占：子树那一截按事实更新，祖先自己那一截保持原样。
		*/
		if (noAncestors !== true) {
			/* 手动「标记已推送」：用户宣布「这些都推过了」—— 整棵祖先刷成当前值。 */
			const ancestors = relDir.split(/[\\/]/).filter((part) => part !== "");
			for (let index = ancestors.length - 1; index >= 1; index -= 1) {
				const ancestorDir = join(root, ancestors.slice(0, index).join("/"));
				const key = await pushKeyOf(ancestorDir, prefix);
				if (key === null) continue;
				state[key.key] = { files: await snapshotDir(ancestorDir), pushedAt: Date.now() };
			}
		} else {
			await alignAncestors(state, root, relDir, selfFiles, Date.now());
		}

		/* 子孙：推目录等于把里面所有页面/API 一起推了（这一半不受 noAncestors 影响）。 */
		const markDescendants = async (dir) => {
			let dirents;
			try {
				dirents = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const dirent of dirents) {
				if (!dirent.isDirectory() || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
				const sub = join(dir, dirent.name);
				const key = await pushKeyOf(sub, prefix);
				if (key !== null) state[key.key] = { files: await snapshotDir(sub), pushedAt: Date.now() };
				await markDescendants(sub);
			}
		};
		await markDescendants(selfDir);

		await writePushState(state);
		return { ok: true, key: prefix + scope + ":" + target };
	},

	/**
	 * 重置推送状态。
	 *
	 * **只清这个工作区的账**（账本按工作区隔离，见 `pushKeyPrefix`）—— 别人那份推送
	 * 记忆不该被顺手抹掉。不给 `path` 时才整份清空。
	 *
	 * 清完下次扫描会把所有单元重新登记成「已推送」，所以这更像是「把这个工程的推送
	 * 记忆擦掉」，而不是「全标成未推送」。
	 */
	async projectResetPushState(ctx, args) {
		const endpoint = NAMESPACE + "/projectResetPushState";
		const raw = args !== null && typeof args === "object" && typeof args.path === "string" ? args.path.trim() : "";
		pushStateMigrated = true;
		if (raw === "") {
			await writePushState({});
			return { ok: true, scope: "all", kept: 0 };
		}
		const root = resolve(raw);
		ownerOf(ctx, root, endpoint);
		const prefix = pushKeyPrefix(root);
		const state = await readPushState();
		const next = {};
		let dropped = 0;
		for (const key of Object.keys(state)) {
			if (key.startsWith(prefix)) {
				dropped += 1;
				continue;
			}
			next[key] = state[key];
		}
		await writePushState(next);
		return { ok: true, scope: "workspace", dropped, kept: Object.keys(next).length };
	},

	/**
	 * 只读：`.push-log.jsonl` 的 mtime，给面板当「外面有没有人刚拉过 / 克隆过」的探针。
	 *
	 * 为什么不让面板定时整份重扫：一次扫描要两三秒，还要把整个工程的文件 stat 一遍 ——
	 * 每十秒来一次太贵。而这个文件**只有脚本写戳时才会变**，没动静就一直不扫；真有人
	 * 在终端 / AI 会话里跑了克隆，面板十几秒内能自己跟上（用户报过「克隆完面板还是
	 * 旧状态」，根子就是面板不知道外面动过）。
	 */
	async projectPushLogStamp(ctx, args) {
		const endpoint = NAMESPACE + "/projectPushLogStamp";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		try {
			const info = await stat(join(root, PUSH_LOG_FILE));
			return { mtimeMs: Math.round(info.mtimeMs) };
		} catch {
			/* 从来没有人在这个工作区里跑过脚本：别当错误，报 0 让面板静下来。 */
			return { mtimeMs: 0 };
		}
	},

	/**
	 * 一键整理：把工作区根上的老结构工程目录搬进 `<主机-端口>/<uuid>/`。
	 *
	 * **为什么不让脚本顺手干**：脚本只在那一次运行里知道「我在哪台服务器上」（`.env`
	 * 的 `SERVER_URL`），根上可能同时躺着好几台服务器的老目录，一次只能认领自己的
	 * 那一个；剩下的一直挂在根上，看着像是重复的垃圾。面板这边能读每个目录自己的
	 * `.project-source.json`，一次把全部归位。
	 *
	 * 规则（与 `scaffold/utils.js` 的 `resolveProjectDir` 同一套）：
	 *   1. 有来源标记 → 按标记里的 `serverUrl` 归位；
	 *   2. 没标记 → 按工作区当前绑定的服务器认领（老脚本不写标记，多数是这台）；
	 *   3. 目标位置已经有了 → 比两边的目录 mtime，新的一方留在正式位置，旧的一方
	 *      改名成 `<uuid>.旧-时间戳` 留在同一个服务器文件夹里。
	 *
	 * **只 rename，不删任何文件**：搬不动（被占用 / 没权限）就记进 errors 接着搬下一个。
	 */
	async projectTidyDirs(ctx, args) {
		const endpoint = NAMESPACE + "/projectTidyDirs";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const config = await readConfig();
		const bound = config.workspaces[workspaceKey(root)] ?? null;
		const boundServer = bound === null ? undefined : config.servers.find((item) => item.id === bound.serverId);
		/*
			没有标记的老目录归谁：先看工作区绑定了哪台服务器（面板里配的那台），
			再看工作区 `.env` 里生效的 `SERVER_URL`（老工作区没绑定过，但 .env 一直是
			在用的那台）。两边都没有才跳过 —— 猜错服务器比不搬更糟。
		*/
		let fallbackUrl = boundServer === undefined ? "" : boundServer.serverUrl;
		if (fallbackUrl === "") {
			const parsedEnv = await readProjectEnv(root);
			fallbackUrl = typeof parsedEnv.values.SERVER_URL === "string" ? parsedEnv.values.SERVER_URL.trim() : "";
		}
		const entries = await readdir(root, { withFileTypes: true });
		const moved = [];
		const swapped = [];
		const skipped = [];
		const errors = [];
		for (const dirent of entries) {
			if (dirent.isDirectory() !== true) continue;
			const match = LEGACY_PROJECT_DIR_RE.exec(dirent.name);
			if (match === null) continue;
			const uuid = match[1];
			const from = join(root, dirent.name);
			const mark = await readSourceMark(from);
			const serverUrl = mark !== null && mark.serverUrl !== "" ? mark.serverUrl : fallbackUrl;
			if (serverUrl === "") {
				skipped.push({ from, text: dirent.name + "：既没有来源标记，工作区也没绑定服务器、.env 里也没有 SERVER_URL，不知道该放进哪个文件夹" });
				continue;
			}
			const key = serverDirKeyOf(serverUrl);
			const to = join(root, key, uuid);
			if (normalizeForCompare(to) === normalizeForCompare(from)) continue;
			try {
				const targetInfo = await statOrNull(to);
				if (targetInfo === null) {
					await mkdir(join(root, key), { recursive: true });
					await rename(from, to);
					await writeSourceMark(to, serverUrl, uuid, key);
					moved.push({ from, to, serverUrl, text: dirent.name + " → " + key + "/" + uuid });
					continue;
				}
				/* 正式位置已经有了：谁新谁留下，另一个改名留着（不删）。 */
				const fromInfo = await statOrNull(from);
				const fromTime = fromInfo === null ? 0 : fromInfo.mtimeMs;
				const stamp = stampNow();
				if (fromTime > targetInfo.mtimeMs) {
					const backup = to + ".旧-" + stamp;
					await rename(to, backup);
					await rename(from, to);
					await writeSourceMark(to, serverUrl, uuid, key);
					swapped.push({
						from,
						to,
						backup,
						serverUrl,
						text: dirent.name + " 比已有的新，换进 " + key + "/" + uuid + "，旧的改名 " + basename(backup)
					});
				} else {
					const backup = from + ".旧-" + stamp;
					await rename(from, backup);
					swapped.push({
						from: backup,
						to,
						serverUrl,
						text: dirent.name + " 比已有的旧，留在原地改名 " + basename(backup) + "，正式位置仍是 " + key + "/" + uuid
					});
				}
			} catch (error) {
				errors.push({
					from,
					text: dirent.name + " 搬不动：" + (error !== null && typeof error === "object" && typeof error.message === "string" ? error.message : String(error))
				});
			}
		}
		return { ok: true, root, moved, swapped, skipped, errors, total: moved.length + swapped.length };
	},

	/**
	 * 把「刚被服务器盖过」的那一片如实记成「已推送」。
	 *
	 * args: { path, zone, project? }。`zone` 是 `pages` / `apis` / `databases` 之一，
	 * 或 `*` 表示整个项目目录；`project` 不给就用 `.env` 里生效的 `PROJECT_UUID`。
	 *
	 * **为什么需要它**：账本记的是**本地文件的 mtime**，而徽章回答的是「本地有没有
	 * 服务器上还没有的改动」。刚拉下来时本地 == 服务器，答案是「没有」—— 可文件是
	 * 重写的，mtime 全是新的。不重记的话，用户删掉本地重新拉一次，一进去就是整片
	 * 「待推送」（这条是用户实测报上来的：删了项目目录再 clone 回来，全橙）。
	 *
	 * **做法是删掉这一片的账，不是逐单元写当前快照**：扫描时 `computePushStatus`
	 * 见到没有记录的键会直接登记为「已推送」，两者等价，但删记录不用把整棵子树
	 * 先读一遍。删完由 client 重扫，那些键会被重新写上当前快照。
	 */
	async projectResyncPush(ctx, args) {
		const endpoint = NAMESPACE + "/projectResyncPush";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const zone = args !== null && typeof args === "object" && typeof args.zone === "string" ? args.zone : "";
		if (zone !== "*" && PUSH_ZONES.has(zone) !== true) {
			throw new PanelError(
				"bad-request",
				endpoint + " 的 zone 只能是 " + ["*", ...PUSH_ZONES].join(" / ") + "，给的是：" + (zone === "" ? "(空)" : zone),
				{ zone }
			);
		}
		/* 项目 uuid：调用方给了就用，否则回落到 .env 里生效的那条。 */
		const raw = args !== null && typeof args === "object" && typeof args.project === "string" ? args.project.trim() : "";
		const parsed = raw === "" ? await readProjectEnv(root) : { values: {} };
		const project = raw !== "" ? raw : (parsed.values.PROJECT_UUID ?? "");
		/*
			找工程目录：`join(root, project)` 只在「工程目录就叫 uuid」时才成立，
			现在工程可能在 `<主机-端口>/<uuid>/`，直接拼找不到 —— 于是 clone 完
			一片「待推送」（用户实测报的就是这个）。按 uuid 在根下几层里找一遍。
		*/
		const targets = project === "" ? [{ dir: root, rel: "" }] : await findProjectDirs(root, project);
		if (targets.length === 0) {
			return {
				ok: true,
				zone,
				dropped: 0,
				path: join(root, project),
				targets: 0,
				note: "没找到这个工程的目录，没动账本"
			};
		}
		const state = await readPushState();
		const legacyPrefix = pushKeyPrefix(root);
		let dropped = 0;
		const collect = async (dir, prefix) => {
			const key = await pushKeyOf(dir, prefix);
			if (key !== null && state[key.key] !== undefined) {
				delete state[key.key];
				dropped += 1;
			}
			if (legacyPrefix !== prefix) {
				const legacy = await pushKeyOf(dir, legacyPrefix);
				if (legacy !== null && state[legacy.key] !== undefined) {
					delete state[legacy.key];
					dropped += 1;
				}
			}
			let dirents;
			try {
				dirents = await readdir(dir, { withFileTypes: true });
			} catch {
				return;
			}
			for (const dirent of dirents) {
				if (!dirent.isDirectory() || /^(\.|.*\.temp-)/.test(dirent.name)) continue;
				await collect(join(dir, dirent.name), prefix);
			}
		};
		const touched = [];
		for (const target of targets) {
			const start = zone === "*" ? target.dir : join(target.dir, zone);
			if ((await statOrNull(start)) === null) continue;
			/* 这里手上只有「工程目录」本身、没有 zone 段，所以要让 pushProjectOf 把整段认下来。 */
			await collect(start, pushScopePrefix(root, target.rel, true));
			touched.push(start);
		}
		if (dropped > 0) await writePushState(state);
		return { ok: true, zone, dropped, path: touched[0] ?? "", targets: targets.length, project };
	},

	/**
	 * 工作区根下有哪些能跑的脚本，以及它们会连到哪个地址。
	 *
	 * args: { path } —— 工作区根。返回
	 * { path, env, serverUrl, remote, targetLabel, projectUuid, projects, servers, scripts }。
	 * 只 readdir 一层 + 读一次 .env，很便宜；client 进「脚本」页签时问一次即可。
	 */
	async projectListScripts(ctx, args) {
		const endpoint = NAMESPACE + "/projectListScripts";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const parsed = await readProjectEnv(root);
		const env = parsed.values.ENV === undefined ? "" : parsed.values.ENV;
		const serverUrl = parsed.values.SERVER_URL === undefined ? "" : parsed.values.SERVER_URL;
		const remote = isRemoteUrl(serverUrl);
		let dirents;
		try {
			dirents = await readdir(root, { withFileTypes: true });
		} catch (error) {
			throw fsError(error, endpoint);
		}
		const scripts = [];
		for (const dirent of dirents) {
			if (!dirent.isFile() || !RUN_SCRIPT_RE.test(dirent.name)) continue;
			const preset = RUN_CATALOG[dirent.name];
			/* 收起来的整片推送入口：脚本还在，只是不给按钮。 */
			if (preset !== undefined && preset.hidden === true) continue;
			const mode = preset === undefined ? "run" : preset.mode;
			const info = await statOrNull(join(root, dirent.name));
			scripts.push({
				name: dirent.name,
				label: preset === undefined ? dirent.name : preset.label,
				args: preset === undefined ? [] : preset.args.slice(),
				mode,
				known: preset !== undefined,
				project: preset !== undefined && preset.project === true,
				/* 拉取类才有：跑完要把这一片的推送账重记（`""` = 不用重记）。 */
				syncZone: preset === undefined || typeof preset.syncZone !== "string" ? "" : preset.syncZone,
				needsConfirm: remote,
				size: info === null ? 0 : info.size,
				mtime: info === null ? 0 : Math.round(info.mtimeMs)
			});
		}
		scripts.sort((left, right) => left.name.localeCompare(right.name));
		return {
			path: root,
			env,
			serverUrl,
			remote,
			targetLabel: labelOfUrl(serverUrl),
			projectUuid: parsed.values.PROJECT_UUID === undefined ? "" : parsed.values.PROJECT_UUID,
			projects: parsed.projects,
			servers: parsed.servers,
			scripts
		};
	},

	/**
	 * 在工作区根下跑一个 source-*.js。
	 *
	 * args: { path, script, args?, confirm? } → { runId, script, cmd, env, serverUrl, remote, needsConfirm, pid }。
	 *
	 * `confirm` 只要 `.env` 里的 SERVER_URL 指向外网就要（看真实地址，不看 ENV ——
	 * ENV 只影响脚本自己的文案）。**推和拉一样**：拉取也是拿服务器上的东西覆盖本地。
	 *
	 * **不等它跑完**：推送动辄几分钟，同步等会一直占着这条请求。起好就返回 runId，
	 * 输出与退出码走 projectRunScriptPoll 增量取。
	 */
	async projectRunScript(ctx, args) {
		const endpoint = NAMESPACE + "/projectRunScript";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const raw = args !== null && typeof args === "object" ? args.script : undefined;
		const script = typeof raw === "string" ? raw : "";
		if (!RUN_SCRIPT_RE.test(script)) {
			throw new PanelError(
				"script-not-allowed",
				endpoint + " 只跑工作区根下的 source-*.js（给的是：" + (script === "" ? "空" : script) + "）",
				{ script }
			);
		}
		/* 名字过了白名单也还要钉住位置：resolve 之后必须仍在 root 这一层。 */
		const scriptPath = resolve(root, script);
		if (dirname(scriptPath) !== root) {
			throw new PanelError("script-not-allowed", endpoint + " 的脚本必须直接放在工作区根下：" + script, { script });
		}
		if ((await statOrNull(scriptPath)) === null) {
			throw new PanelError("not-found", "脚本不存在：" + scriptPath, { path: scriptPath });
		}
		const extra = Array.isArray(args === null ? undefined : args.args) ? args.args.map((item) => String(item)) : [];
		const confirm = args !== null && typeof args === "object" && args.confirm === true;
		/*
			树上点某个工程单元时会把该单元目录一起带上来：工程目录自己记着来源服务器
			（`.project-source.json`），这一趟就按那台服务器跑 —— 工作区里每台服务器一个
			文件夹，点谁的工程就该连谁，不然会把 A 的数据推到 B 上去。
		*/
		const projectStart = args !== null && typeof args === "object" && typeof args.projectPath === "string" ? args.projectPath : "";
		const projectMark = await findProjectSource(root, projectStart);
		/*
			卡片上的项目下拉：选中的 uuid 由这一趟写进 `.env` 的 PROJECT_UUID。

			为什么不塞 argv：`source-api-pull.js` / `source-page-pull.js` 的 argv[2] 是
			「`-a` 或单个 id」，塞不下 uuid；而写进 .env 对三个拉取脚本和 clone 是同一套
			读法（`process.argv[2] || process.env.PROJECT_UUID` / 只认 env），最稳。
		*/
		const pickedUuid = args !== null && typeof args === "object" && typeof args.projectUuid === "string" ? args.projectUuid.trim() : "";
		/*
			先判要不要确认，**再**动 `.env`。原来反过来了：先把面板档案写进 `.env`，
			用户点取消时地址已经被改掉，明明没跑却留下了改动。
			判定看两头：`.env` 里现有的 SERVER_URL，以及这趟要连的工程自己记的地址。
		*/
		const beforeParsed = await readProjectEnv(root);
		const beforeEnv = beforeParsed.values.ENV === undefined ? "" : beforeParsed.values.ENV;
		const beforeServerUrl = beforeParsed.values.SERVER_URL === undefined ? "" : beforeParsed.values.SERVER_URL;
		const markServerUrl = projectMark === null ? "" : projectMark.serverUrl;
		const targetServerUrl = beforeServerUrl !== "" ? beforeServerUrl : markServerUrl;
		const remote = isRemoteUrl(beforeServerUrl) || isRemoteUrl(markServerUrl);
		/*
			`.env` 被手改过没有？
			比的是「.env 里现有的 SERVER_URL」和「这趟本该连的工程标记地址」：
			两者都非空、归一化后不相等，说明有人手改过 `.env`（或者工程换了服务器）。
			这时候不能默默用面板配置覆盖 —— 客户明确要「保留手改值，让用户确认」。
		*/
		const envHandEdited = beforeServerUrl !== "" && markServerUrl !== ""
			&& normalizeServerUrl(beforeServerUrl) !== normalizeServerUrl(markServerUrl);
		/*
			手改过的 `.env` 不能用一次远程确认就糊过去：覆盖它需要用户明确选过
			「用面板配置覆盖」（client 会带 `envAcknowledged`），否则一律再问一次。
		*/
		const envAcknowledged = args !== null && typeof args === "object" && args.envAcknowledged === true;
		/*
			外网地址下**所有**脚本都要确认，不分推还是拉。
			拉取看着「只是把东西取回来」，实际是往本地覆盖文件 —— 破坏性和推送一个级别，
			而且它读的是别的机器上的状态，本地有什么它不管。原来只有 push 类要确认，
			等于放过了更该问一声的那一半。
		*/
		const needsConfirm = (remote && !confirm) || (envHandEdited && !envAcknowledged);
		if (needsConfirm) {
			throw new PanelError(
				"needs-confirm",
				envHandEdited
					? "这部分脚本会连到 " + labelOfUrl(targetServerUrl) + "，而且 .env 里的 SERVER_URL（" + beforeServerUrl + "）和面板配置的地址（" + markServerUrl + "）不一样 —— 可能被手改过；跑 " + script + " 之前要先确认一次"
					: "这段脚本会连到 " + labelOfUrl(targetServerUrl) + "（不是本机），跑 " + script + " 之前要先确认一次",
				{ script, env: beforeEnv, serverUrl: targetServerUrl, remote, envHandEdited, envServerUrl: beforeServerUrl, panelServerUrl: markServerUrl }
			);
		}
		/* 面板里存的档案先落到 .env —— 脚本只认 .env 与 process.env。没绑定就什么都不做。 */
		const keepEnv = args !== null && typeof args === "object" && args.keepEnv === true;
		if (keepEnv !== true) await applyConfigToEnv(root, "", pickedUuid, projectMark);
		const parsed = await readProjectEnv(root);
		const env = parsed.values.ENV === undefined ? "" : parsed.values.ENV;
		const serverUrl = parsed.values.SERVER_URL === undefined ? "" : parsed.values.SERVER_URL;

		/*
			上次异常退出或被强杀会在根下留各种临时物：`.temp_api_push_*`、
			`.temp_page_push_*` 目录，`.temp-push-api-*.zip`、`.temp-push-page-*.zip`、
			`.temp-page-*.zip`、`.temp-extract-page-*` —— 脚本自己会清，被杀就没机会。
			文件名前缀不统一（下划线与短横线混着），这里按「.temp + 分隔符 + 已知词」一刀切，
			文件和目录都删；匹配不到的一律不碰。
		*/
		try {
			for (const dirent of await readdir(root, { withFileTypes: true })) {
				if (/^\.temp[-_](api|page|db|extract|push)/.test(dirent.name) !== true) continue;
				await rm(join(root, dirent.name), { recursive: true, force: true }).catch(() => {});
			}
		} catch { /* 清理失败不影响执行 */ }

		pruneRuns();
		const cmd = "node " + script + (extra.length > 0 ? " " + extra.join(" ") : "");
		/*
			始终把依赖目录递下去（NODE_PATH）。Node 的查找顺序是「脚本所在目录 →
			逐级父目录的 node_modules → NODE_PATH」，所以工作区自带的 node_modules
			依然优先，NODE_PATH 只兜「缺包」的底 —— 平台拉过的目录常常有 node_modules
			却缺 archiver / unzipper 这类包，以前「目录在就不设」，脚本一 require 就炸。
		*/
		const spawnEnv = Object.assign({}, process.env);
		const modules = await scaffoldModules();
		if (modules !== "") {
			spawnEnv.NODE_PATH = spawnEnv.NODE_PATH ? modules + delimiter + spawnEnv.NODE_PATH : modules;
		}
		/*
			推送前检查：工程目录里可以放一个固定名字的 guard 脚本（source-page-guard.js，
			没有就用 source-guard.js），只对推送类脚本生效。它拿到的 env / cwd 和推送脚本
			完全一样（同一套 .env、同一个 NODE_PATH），退出码非 0 就中止，不让推送开始 ——
			典型用法是在这里校验 page-id / uuid / 配置，把「推上去才发现不对」提前到登录之前。

			只认固定文件名，不执行工程里的任意命令；没有 guard 时行为与原来完全一致。
		*/
		const guardName = await findGuardScript(root, script);
		const runId = "run-" + String((runSeq += 1)) + "-" + Date.now().toString(36);
		const run = {
			id: runId,
			script,
			cmd,
			root,
			pid: 0,
			log: "",
			done: false,
			code: null,
			killed: false,
			truncated: false,
			at: Date.now(),
			doneAt: 0,
			child: null
		};
		runs.set(runId, run);
		if (guardName !== "") {
			const guardTimeoutRaw = Number(parsed.values.GUARD_TIMEOUT_MS ?? "");
			const guardTimeout = Number.isFinite(guardTimeoutRaw) === true && guardTimeoutRaw >= 1000 && guardTimeoutRaw <= 600000 ? guardTimeoutRaw : 60000;
			const guard = runGuardSync(root, guardName, spawnEnv, guardTimeout);
			run.log += guard.text;
			if (guard.ok !== true) {
				run.done = true;
				run.code = guard.code;
				run.killed = guard.timedOut === true;
				run.doneAt = Date.now();
				return { runId, script, cmd, env, serverUrl, remote, needsConfirm, pid: 0, guard: guardName, guardFailed: true };
			}
		}
		/* 用 host 自己的 node（process.execPath），不依赖系统 PATH；shell:false 防注入。 */
		const child = spawn(process.execPath, [scriptPath, ...extra], {
			cwd: root,
			shell: false,
			windowsHide: true,
			env: spawnEnv
		});
		run.pid = typeof child.pid === "number" ? child.pid : 0;
		run.child = child;
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		/* stdout 和 stderr 进同一条日志：真实终端就是交错的，分开拼反而会错位。 */
		const append = (chunk) => {
			run.log += chunk;
			if (run.log.length > RUN_MAX_OUTPUT) {
				run.truncated = true;
				run.log = run.log.slice(0, RUN_MAX_OUTPUT);
				run.killed = true;
				killTree(child);
			}
		};
		child.stdout.on("data", append);
		child.stderr.on("data", append);
		child.on("error", (error) => {
			run.log += "\n[启动失败] " + messageOf(error) + "\n";
			run.done = true;
			run.code = -1;
			run.doneAt = Date.now();
		});
		child.on("close", (code) => {
			if (run.done) return;
			run.done = true;
			run.code = typeof code === "number" ? code : -1;
			run.doneAt = Date.now();
		});
		/*
			把 stdin 收掉。ENV=server 的 source-push.js 会 readline 问一句「确认发布?」，
			能跑到这儿就说明已经确认过了，替它答 yes。needsConfirm 现在看的是地址是
			不是外网（可能要确认的情况比 ENV=server 更宽），多写一句进去没有副作用：
			不读 stdin 的脚本看不见它，读的那个正好拿到想要的答案。不 end 的话管道一直
			开着，脚本只要等输入就会永远挂着。
		*/
		try {
			if (needsConfirm) child.stdin.write("yes\n");
			child.stdin.end();
		} catch { /* 脚本可能已经退出了 */ }

		return { runId, script, cmd, env, serverUrl, remote, needsConfirm, pid: run.pid, guard: guardName };
	},

	/**
	 * 取某次运行的新输出。
	 *
	 * args: { runId, since? } —— since 是上次拿到的 next（字符下标）。
	 * 返回 { runId, script, cmd, running, code, next, chunk, truncated, killed }。
	 * 只回增量，client 自己拼：一次请求的报文与「新增多少输出」成正比，
	 * 而不是与总输出成正比。
	 */
	async projectRunScriptPoll(ctx, args) {
		const endpoint = NAMESPACE + "/projectRunScriptPoll";
		const runId = args !== null && typeof args === "object" && typeof args.runId === "string" ? args.runId : "";
		const run = runs.get(runId);
		if (run === undefined) {
			throw new PanelError("not-found", "找不到这次运行（记录可能已经过期）：" + (runId === "" ? "空" : runId), { runId });
		}
		const raw = args !== null && typeof args === "object" ? args.since : undefined;
		const since = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
		return {
			runId,
			script: run.script,
			cmd: run.cmd,
			running: !run.done,
			code: run.code,
			next: run.log.length,
			chunk: run.log.slice(Math.min(since, run.log.length)),
			truncated: run.truncated,
			killed: run.killed
		};
	},

	/**
	 * 停掉某次运行。
	 *
	 * args: { runId }。已经结束的直接如实回答，不当成错误 —— 用户点「停止」时
	 * 脚本恰好自己跑完是很正常的事。
	 */
	async projectRunScriptStop(ctx, args) {
		const endpoint = NAMESPACE + "/projectRunScriptStop";
		const runId = args !== null && typeof args === "object" && typeof args.runId === "string" ? args.runId : "";
		const run = runs.get(runId);
		if (run === undefined) {
			throw new PanelError("not-found", "找不到这次运行（记录可能已经过期）：" + (runId === "" ? "空" : runId), { runId });
		}
		if (run.done) return { ok: true, killed: false, code: run.code };
		run.killed = true;
		run.log += "\n[已请求停止]\n";
		killTree(run.child);
		return { ok: true, killed: true, code: null };
	},

	/**
	 * 面板自己维护的配置。args: { path? }。
	 *
	 * 给 path 就顺带返回该工作区的绑定与 .env 概览。**绝不返回密码** —— 只给
	 * hasPassword；密码明文存在 DSH_HOME 下（与 .env 同级，位置在本机），
	 * 界面上打码、能一键清空。
	 */
	async projectGetConfig(ctx, args) {
		const endpoint = NAMESPACE + "/projectGetConfig";
		const raw = args !== null && typeof args === "object" ? args.path : undefined;
		const config = await readConfig();
		let root = "";
		if (typeof raw === "string" && raw.trim() !== "") {
			root = resolve(raw);
			ownerOf(ctx, root, endpoint);
		}
		const key = root === "" ? "" : workspaceKey(root);
		const stored = key === "" ? undefined : config.workspaces[key];
		const binding = stored === undefined
			? { serverId: "", projectUuid: "" }
			: { serverId: stored.serverId, projectUuid: stored.projectUuid };
		let env = null;
		let hasEnv = false;
		/*
			跑脚本会先用后台账号（若配了）再退到业务账号登录，`utils.js` 的
			`loginCandidates` 就是这个顺序；这里只把「配了哪几套 + 上次登录的 .cookies
			是什么时候的」摆出来，不为了显示去真登一次（每刷新一次面板打一次登录接口太重）。
		*/
		let login = null;
		if (root !== "") {
			const text = await readOpt(join(root, ".env"));
			hasEnv = text !== null;
			const parsed = text === null ? { values: {}, projects: [] } : parseEnvText(text);
			const pick = (name) => (parsed.values[name] === undefined ? "" : parsed.values[name]);
			env = {
				ENV: pick("ENV"),
				SERVER_URL: pick("SERVER_URL"),
				PROJECT_UUID: pick("PROJECT_UUID"),
				hasUsername: pick("USERNAME") !== "",
				hasPassword: pick("PASSWORD") !== "",
				projects: parsed.projects
			};
			const cookieInfo = await statOrNull(join(root, ".cookies"));
			login = {
				adminSet: pick("ADMIN_USERNAME") !== "" && pick("ADMIN_PASSWORD") !== "",
				adminUser: pick("ADMIN_USERNAME"),
				userSet: pick("USERNAME") !== "",
				user: pick("USERNAME"),
				hasCookie: cookieInfo !== null,
				cookieAt: cookieInfo === null ? 0 : Math.round(cookieInfo.mtimeMs)
			};
		}
		const modules = await scaffoldModules();
		return {
			path: root,
			servers: config.servers.map(publicServer),
			binding,
			hasEnv,
			env,
			login,
			scaffold: {
				modules,
				ready: modules !== "",
				/* 随插件自带（scaffold/vendor），不是用户装的 —— 界面据此把「装依赖」收起来。 */
				bundled: modules === SCAFFOLD_VENDOR,
				busy: scaffoldInstall.busy,
				code: scaffoldInstall.code,
				error: scaffoldInstall.error,
				log: scaffoldInstall.log.slice(-4000)
			}
		};
	},

	/**
	 * 浏览器要自己登录平台时用的那份凭据。
	 *
	 * 只服务于「点项目里的 index.html，去平台编辑器看」这一件事：那个 SESSION
	 * 必须由**浏览器**存下来（host 登录拿到的 `Set-Cookie` 递不进浏览器），
	 * 所以这一处不得不把工作区 `.env` 里的账号密码交给页面自己用。
	 *
	 * 打开平台页面要的是**后台登录**（`manager/web/login`），它比设计器那条多一个
	 * `tenantName`（租户名）—— 平台侧的默认租户就叫 `admin`，所以这里给这个默认值；
	 * 要连非默认租户时在「脚本」页签点这个档案的「编辑」，填「后台租户」；档案里没填就按 `admin` 走，`.env` 里那行 `TENANT_NAME` 仍然认，作为档案没填时的兜底。
	 *
	 * 返回**两套**账号密码，由页面挑：
	 * - `devUserName` / `devPassword`：档案里的设计器账号（`projectSaveServer` 那套字段名是
	 *   `username` / `password`）。打开平台编辑器页要登的就是 `web_user` 会话，这套实测能过，
	 *   而且它必然存在。
	 * - `userName` / `password`：档案里的后台账号（`adminUsername` / `adminPassword`）。实测
	 *   `web_user/login` 也收，但可能没维护，所以当兜底。
	 *
	 * 档案里没填就返回空串，由页面提示去维护。`projectGetConfig` 那边照旧只给
	 * `hasPassword` —— 这是唯一的例外，路径边界与别处一样卡在工作区里。
	 */
	async projectPlatformAuth(ctx, args) {
		const endpoint = NAMESPACE + "/projectPlatformAuth";
		const resolved = requirePath(args, endpoint);
		ownerOf(ctx, resolved, endpoint);
		const config = await readConfig();
		const binding = config.workspaces[workspaceKey(resolved)];
		const server = binding === undefined ? undefined : config.servers.find((item) => item.id === binding.serverId);
		const text = await readOpt(join(resolved, ".env"));
		const parsed = text === null ? { values: {} } : parseEnvText(text);
		const pick = (name) => (parsed.values[name] === undefined ? "" : parsed.values[name]);
		/* 租户名：档案里维护的优先；档案没填就看 `.env` 的 TENANT_NAME（小写也认）；再没有就是平台默认租户 admin。 */
		const fromServer = server === undefined || typeof server.adminTenant !== "string" ? "" : server.adminTenant.trim();
		const fromEnv = pick("TENANT_NAME") !== "" ? pick("TENANT_NAME") : pick("tenantName");
		return {
			hasEnv: text !== null,
			hasServer: server !== undefined,
			serverUrl: pick("SERVER_URL"),
			tenantName: fromServer !== "" ? fromServer : fromEnv !== "" ? fromEnv : "admin",
			devUserName: server === undefined || typeof server.username !== "string" ? "" : server.username,
			devPassword: server === undefined || typeof server.password !== "string" ? "" : server.password,
			userName: server === undefined || typeof server.adminUsername !== "string" ? "" : server.adminUsername,
			password: server === undefined || typeof server.adminPassword !== "string" ? "" : server.adminPassword
		};
	},

	/**
	 * 全局工作区指令的状态。路径固定在 DSH_HOME 下，与工作区边界无关，
	 * 所以这里不看 args。
	 */
	async projectGlobalRules() {
		return await globalRulesState();
	},

	/**
	 * 把插件自带的全局规范装到 `DSH_HOME/AGENTS.md`。
	 *
	 * **已存在就拒绝**（回 `{ installed:false, reason:"exists" }`）。这个文件是
	 * 用户级的指令基线，里面完全可能已经有别的内容 —— 插件只管自己创建的那一次，
	 * 绝不做覆盖。要换内容，请用户自己先备份再移除。
	 */
	async projectInstallGlobalRules(ctx) {
		const endpoint = NAMESPACE + "/projectInstallGlobalRules";
		if ((await statOrNull(GLOBAL_RULES_SRC)) === null) {
			throw new PanelError("internal", endpoint + " 读不到插件自带的全局规范模板", { path: GLOBAL_RULES_SRC });
		}
		if ((await statOrNull(GLOBAL_RULES_FILE)) !== null) {
			return { installed: false, reason: "exists", ...(await globalRulesState()) };
		}
		try {
			await mkdir(DSH_HOME_DIR, { recursive: true });
			await copyFile(GLOBAL_RULES_SRC, GLOBAL_RULES_FILE);
		} catch (error) {
			throw fsError(error, endpoint);
		}
		return { installed: true, reason: "", ...(await globalRulesState()) };
	},

	/**
	 * 移除插件装的全局规范。
	 *
	 * 默认只删**内容与当前模板逐字节相同**的那份 —— 用户改过（或本来就是自己的）
	 * 就不动，回 `{ removed:false, reason:"modified" }`。宁可让用户自己去删，
	 * 也不替用户判断「这不是你的文件」。
	 *
	 * 但「对不上」其实有两种：用户改过，或插件升级换过模板（面板那句「模板已更新，
	 * 可以移除再安装换新版」就是这么来的）。后者按第一条规则会被挡下，用户照提示
	 * 点「移除」却什么都没发生。于是留一个 `force` 出口：**先备份再删**，
	 * 备份落在 `DSH_HOME/AGENTS.md.bak-<时间戳>`。前端在确认框里问过用户才带它。
	 */
	async projectRemoveGlobalRules(ctx, args) {
		const endpoint = NAMESPACE + "/projectRemoveGlobalRules";
		const source = args !== null && typeof args === "object" ? args : {};
		const force = source.force === true;
		if ((await statOrNull(GLOBAL_RULES_FILE)) === null) {
			return { removed: false, reason: "missing", ...(await globalRulesState()) };
		}
		const same = await sameBytes(GLOBAL_RULES_FILE, GLOBAL_RULES_SRC);
		if (same !== true && force !== true) {
			return { removed: false, reason: "modified", ...(await globalRulesState()) };
		}
		let backup = "";
		try {
			if (same !== true) {
				const stamp = new Date().toISOString().replace(/[:.]/g, "-");
				backup = join(DSH_HOME_DIR, "AGENTS.md.bak-" + stamp);
				await copyFile(GLOBAL_RULES_FILE, backup);
			}
			await rm(GLOBAL_RULES_FILE, { force: true });
		} catch (error) {
			throw fsError(error, endpoint);
		}
		return { removed: true, reason: "", backup, ...(await globalRulesState()) };
	},

	/**
	 * 新增 / 改一个服务器档案。
	 *
	 * args: { id?, label, serverUrl, username, password?, env? }。
	 * `password` 不是字符串就原样保留（改个标签不用重敲密码）；给空串才是清掉。
	 */
	async projectSaveServer(ctx, args) {
		const endpoint = NAMESPACE + "/projectSaveServer";
		const source = args !== null && typeof args === "object" ? args : {};
		const id = typeof source.id === "string" ? source.id : "";
		const rawUrl = envValue(source.serverUrl ?? "");
		if (rawUrl === "") {
			throw new PanelError("bad-request", endpoint + " 需要 serverUrl（形如 http://主机:端口）", {});
		}
		/*
			用户很可能是直接把浏览器里的完整地址粘进来（带 `/youyaboot-admin/…`、`#/`）。
			这里只存 origin —— 脚本是拿 SERVER_URL 拼 "/youyaboot-admin/…" 的，
			带路径就会叠成两段，登录 405。
		*/
		const serverUrl = normalizeServerUrl(rawUrl);
		if (serverUrl === "") {
			throw new PanelError(
				"bad-server-url",
				"服务器地址要是 http/https 地址，只填协议 + 主机 + 端口，例如 http://192.168.18.100:18080（收到的是：" + rawUrl + "）",
				{ serverUrl: rawUrl }
			);
		}
		const saved = await updateConfig((config) => {
			let server = id === "" ? undefined : config.servers.find((item) => item.id === id);
			if (server === undefined) {
				server = {
					id: id === "" ? newServerId() : id,
					label: "",
					serverUrl: "",
					username: "",
					password: "",
					adminUsername: "",
					adminPassword: "",
					adminTenant: "",
					env: "",
					projects: []
				};
				config.servers.push(server);
			}
			server.label = envValue(source.label ?? "");
			server.serverUrl = serverUrl;
			/* 和后台账号同一套规矩：不给 username 就保留原值（只改标签/地址时别把账号抹了）。 */
			if (typeof source.username === "string") server.username = envValue(source.username);
			/*
			 * 后台那三个字段跟两个密码同一套规矩：不给这个字段就保留原值，给了（包括空串）才动。
			 * 以前 adminUsername 是无条件覆盖，调用方漏传就会把已有的后台账号悄悄抹掉。
			 */
			if (typeof source.adminUsername === "string") server.adminUsername = envValue(source.adminUsername);
			if (typeof source.adminTenant === "string") server.adminTenant = envValue(source.adminTenant).trim();
			server.env = envValue(source.env ?? "");
			if (typeof source.password === "string") server.password = secretValue(source.password);
			if (typeof source.adminPassword === "string") server.adminPassword = secretValue(source.adminPassword);
			return server;
		});
		return { server: publicServer(saved) };
	},

	/**
	 * 删一个服务器档案（args: { id }）。
	 * 引用它的工作区绑定一并清空 —— 留着会指到一个不存在的档案上。
	 */
	async projectDeleteServer(ctx, args) {
		const endpoint = NAMESPACE + "/projectDeleteServer";
		const id = args !== null && typeof args === "object" && typeof args.id === "string" ? args.id : "";
		if (id === "") throw new PanelError("bad-request", endpoint + " 需要 id", {});
		const removed = await updateConfig((config) => {
			const before = config.servers.length;
			config.servers = config.servers.filter((item) => item.id !== id);
			for (const key of Object.keys(config.workspaces)) {
				if (config.workspaces[key].serverId !== id) continue;
				config.workspaces[key].serverId = "";
				/* 项目号只在这台服务器上有意义：档案没了还留着，重新绑定前会显示一个查不到的项目。 */
				config.workspaces[key].projectUuid = "";
			}
			return before !== config.servers.length;
		});
		return { ok: true, removed };
	},

	/**
	 * 手动维护某个服务器档案下的项目清单。
	 *
	 * args: { serverId, projects: [{ uuid, name? }] } —— **全量替换**（改名的语义就是
	 * 用同一个 uuid 再存一次）。返回 { server, projects }。
	 *
	 * 为什么要有它：候选项目原先只从 `.env` 的注释里捡，而新铺出来的 `.env` 一条注释
	 * 都没有 —— 下拉里空着，脚本就没得拉，整条路卡在第一步。清单挂在**档案**上而不是
	 * 工作区上：项目是服务器上的资源，同一台服务器下的工作区看到的是同一份。
	 */
	async projectSetProjects(ctx, args) {
		const endpoint = NAMESPACE + "/projectSetProjects";
		const raw = args !== null && typeof args === "object" ? args : {};
		const serverId = typeof raw.serverId === "string" ? raw.serverId : "";
		if (serverId === "") throw new PanelError("bad-request", endpoint + " 需要 serverId", {});
		const cleaned = cleanProjects(raw.projects);
		const saved = await updateConfig((config) => {
			const server = config.servers.find((item) => item.id === serverId);
			if (server === undefined) {
				throw new PanelError("not-found", endpoint + " 找不到这个服务器档案：" + serverId, { serverId });
			}
			server.projects = cleaned;
			return server;
		});
		return { server: publicServer(saved), projects: cleaned };
	},

	/**
	 * 记住「这个工作区用哪个档案、哪个项目」。
	 * args: { path, serverId, projectUuid }。只动配置，不碰 .env —— 落盘走 projectApplyConfig。
	 */
	async projectBindWorkspace(ctx, args) {
		const endpoint = NAMESPACE + "/projectBindWorkspace";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const raw = args !== null && typeof args === "object" ? args : {};
		const serverId = typeof raw.serverId === "string" ? raw.serverId : "";
		const projectUuid = envValue(raw.projectUuid ?? "");
		const binding = await updateConfig((config) => {
			if (serverId !== "" && !config.servers.some((item) => item.id === serverId)) {
				throw new PanelError("not-found", endpoint + " 找不到这个服务器档案：" + serverId, { serverId });
			}
			config.workspaces[workspaceKey(root)] = { serverId, projectUuid };
			return { serverId, projectUuid };
		});
		return { path: root, binding };
	},

	/**
	 * 把配置写进工作区的 .env（脚本只认 .env 与 process.env）。
	 *
	 * args: { path, serverId?, projectUuid? } —— 不给就用已绑定的。
	 * 有 .env 先备份、注释行不动。返回写进去的键名，**不含密码值**。
	 */
	async projectApplyConfig(ctx, args) {
		const endpoint = NAMESPACE + "/projectApplyConfig";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		const raw = args !== null && typeof args === "object" ? args : {};
		const serverId = typeof raw.serverId === "string" ? raw.serverId : "";
		const projectUuid = typeof raw.projectUuid === "string" ? raw.projectUuid : "";
		const applied = await applyConfigToEnv(root, serverId, projectUuid);
		if (applied === null) {
			throw new PanelError(
				"no-server",
				endpoint + " 还没有可用的服务器档案（先在页签里加一个地址 / 账号）",
				{ path: root }
			);
		}
		return {
			path: applied.path,
			created: applied.created,
			backup: applied.backup,
			written: applied.written,
			unchanged: applied.unchanged,
			projectUuid: applied.projectUuid,
			server: publicServer(applied.server)
		};
	},

	/**
	 * 把插件自带的脚手架铺到工作区根下。
	 *
	 * args: { path }。**已存在的文件一律不动** —— 平台拉过的目录里那几个
	 * source-*.js 可能已经比模板新。只补缺的，返回 {copied, skipped, modules, bundled, needDeps}。
	 * 重复点只会一直回 `copied: []` + 一排 skipped，**不会重复生成、也不会覆盖**；
	 * 真正干活的是 scaffoldCopy，并发去重由 scaffoldInto 管。
	 */
	async projectScaffold(ctx, args) {
		const endpoint = NAMESPACE + "/projectScaffold";
		const root = requirePath(args, endpoint);
		ownerOf(ctx, root, endpoint);
		return await scaffoldInto(root, endpoint);
	},

	/**
	 * 装模板要用的 npm 包（axios / archiver / form-data / unzipper）。
	 *
	 * 正常情况下**根本不需要装**：随插件发布的 `scaffold/vendor` 已经带了一份
	 * （见 SCAFFOLD_VENDOR 的注释），这里直接回 reused。只有 vendor 被删掉、
	 * 或想换成自己那版时才会真的走 npm；而客户机器上的 Node 往往没有 npm，
	 * 那条路会回 no-npm —— 那时提示里会让人重新装一次插件。
	 */
	async projectScaffoldDeps(ctx, args) {
		const endpoint = NAMESPACE + "/projectScaffoldDeps";
		const modules = await scaffoldModules();
		if (modules !== "") return { ok: true, reused: true, bundled: modules === SCAFFOLD_VENDOR, modules, busy: false, code: 0 };
		if (scaffoldInstall.busy) return { ok: true, reused: false, modules: "", busy: true, code: null };
		const npm = await npmCli();
		if (npm === "") {
			throw new PanelError(
				"no-npm",
				endpoint + " 找不到 npm（没在 " + dirname(process.execPath) + " 里找到 npm-cli.js），而且插件自带的依赖包 scaffold/vendor 也不在，请重装一次插件（或手动跑 npm install axios archiver form-data unzipper）",
				{ node: process.execPath }
			);
		}
		await mkdir(SCAFFOLD_DEPS_DIR, { recursive: true });
		const pid = startScaffoldInstall(npm);
		return { ok: true, reused: false, modules: "", busy: true, code: null, pid };
	}
};

/* ------------------------------------------------- HTTP 信封 */

/** RPC 请求体上限（字节）。见 readArgs 里的说明。 */
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

/** 拆 client-request 信封取 args；裸参数体也认。 */
async function readArgs(request) {
	/*
		请求体要有个上限：面板前端最多也就送几千个 rel，但 HTTP 这一层是
		「谁都能连」的本地端口，真有人拿它灌几十兆 JSON，parse 出来的对象能把
		进程内存顶满。宽到不影响正常调用（8MB），窄到挡得住误发的大包。
	*/
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
		throw new PanelError("too-large", "请求体太大（" + declared + " 字节，上限 " + MAX_REQUEST_BYTES + "）", {});
	}
	let text = "";
	try {
		text = await request.text();
	} catch {
		return {};
	}
	if (text.length > MAX_REQUEST_BYTES) {
		throw new PanelError("too-large", "请求体太大（" + text.length + " 字节，上限 " + MAX_REQUEST_BYTES + "）", {});
	}
	if (text.trim() === "") return {};
	let body;
	try {
		body = JSON.parse(text);
	} catch {
		throw new PanelError("bad-request", "请求体不是合法 JSON", {});
	}
	if (body === null || typeof body !== "object") return {};
	const args = body.payload !== null && typeof body.payload === "object" ? body.payload.args : undefined;
	if (args !== null && typeof args === "object") return args;
	return body;
}

function jsonResponse(payload, status) {
	return Response.json(payload, {
		status: status ?? 200,
		headers: { "cache-control": "no-store" }
	});
}

async function serve(ctx, method, request) {
	try {
		const handler = HANDLERS[method];
		if (handler === undefined) {
			return jsonResponse({ ok: false, error: { code: "not-implemented", message: "未实现的主机方法：" + method } });
		}
		const args = await readArgs(request);
		const value = await handler(ctx, args);
		return jsonResponse({ ok: true, value });
	} catch (error) {
		if (error instanceof PanelError) {
			return jsonResponse({ ok: false, error: { code: error.code, message: error.message, detail: error.detail } });
		}
		return jsonResponse({ ok: false, error: { code: "internal", message: messageOf(error) } });
	}
}

/* ------------------------------------------------- 装配 */

export function apply(ctx) {
	const connection = serviceOf(ctx, "connection");
	if (connection === undefined || connection.fetch === undefined || typeof connection.fetch.register !== "function") {
		/* 不抛错：抛错会让插件激活失败，进而拖累整个 profile。 */
		console.warn("[dsh-project-panel] connection.fetch.register 不可用，工程面板 RPC 未挂载。");
		return;
	}
	for (const method of Object.keys(HANDLERS)) {
		ctx.effect(
			() => connection.fetch.register({
				path: ROUTE_PREFIX + method,
				methods: ["POST"],
				requestBody: "buffered",
				fetch: (request) => serve(ctx, method, request)
			}),
			"dsh-project-panel: " + method + " route"
		);
	}
}
