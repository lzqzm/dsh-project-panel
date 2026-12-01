#!/usr/bin/env node
/**
 * utils.js - MagicalCoder LocalDev 公共工具模块
 *
 * 提供:
 * - 环境加载（.env）
 * - 登录和 Cookie 管理
 * - API 请求封装
 * - 文件压缩和解压
 * - 目录扫描
 * - UUID 生成
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

/**
 * 取一个外部依赖（axios / archiver / form-data / unzipper）。
 *
 * 正常情况下直接 require：面板跑脚本时会注入 NODE_PATH，装过 node_modules 的目录
 * 也能直接找到。都找不到时退回面板铺过来的 `.mc-deps/deps.cjs` —— 那是随插件发布
 * 的一份 bundle，客户机器上什么都不用装也能跑。手动在终端跑脚本（没有 NODE_PATH）
 * 走的也是这条兜底。
 */
function loadDep(name) {
    try {
        return require(name);
    } catch (error) {
        const bundled = path.join(__dirname, '.mc-deps', 'deps.cjs');
        if (fs.existsSync(bundled)) {
            let deps;
            try {
                deps = require(bundled);
            } catch (bundleError) {
                throw new Error('内置依赖包加载失败（' + bundled + '）：' + bundleError.message);
            }
            // bundle 里 form-data 的键叫 FormData；两种写法都认。
            const picked = deps[name] !== undefined ? deps[name] : (name === 'form-data' ? deps.FormData : undefined);
            if (picked !== undefined) return picked;
        }
        throw new Error(
            '缺少依赖 ' + name + '，也没找到内置依赖包 ' + bundled + '。\n' +
            '请用「工程面板 → 铺脚手架」重新铺一次；或在当前目录跑 ' +
            'npm install axios archiver form-data unzipper。\n' +
            '原始错误：' + error.message
        );
    }
}

const archiver = loadDep('archiver');
const unzipper = loadDep('unzipper');

/**
 * 面板写 .env 时会给「带首尾空格 / # / 引号」的值加双引号（见 host 的 envWrite），
 * 这里还原：只有被双引号整段包住的才去引号 + 反转义。
 */
function unwrapEnvValue(text) {
    if (text.length >= 2 && text.charAt(0) === '"' && text.charAt(text.length - 1) === '"') {
        return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    return text;
}

/**
 * 加载 .env 文件（强制覆盖系统环境变量）
 *
 * 默认读**脚本所在目录**的 .env —— 平时脚本就铺在工程根，所以 = 工程根的 .env。
 * 但面板内部调用某些脚本时用的是插件自带的副本（工作区还没铺脚手架），那时
 * __dirname 是插件的 scaffold/ 目录，读不到用户工程的 .env，所以允许传路径。
 * 调用方（source-page-check.js）会按「脚本目录没有就退回进程工作目录」判断。
 */
function loadEnv(file) {
    const envFile = file === undefined ? path.join(__dirname, '.env') : file;
    if (fs.existsSync(envFile)) {
        // 去掉 BOM：用记事本「另存为 UTF-8」会在文件开头写上 EF BB BF，
        // 不剥掉的话第一个键会变成 "\uFEFFSERVER_URL"，永远匹配不上（表现和 CRLF 那个坑一样）。
        const envContent = fs.readFileSync(envFile, 'utf-8').replace(/^\uFEFF/, '');
        envContent.split('\n').forEach(line => {
            // 先 trim：.env 若是 CRLF 行尾，非多行模式下 (.*)$ 到不了行尾（JS 里 . 不匹配 \r），
            // 整行都匹配不上 —— 结果是所有变量读不到，登录退化成拿系统环境变量 USERNAME（当前账户名）去试。
            const match = line.trim().match(/^([^=]+)=(.*)$/);
            if (match) {
                const key = match[1].trim();
                const value = unwrapEnvValue(match[2].trim());
                // 强制覆盖环境变量
                process.env[key] = value;
            }
        });
    }
}

/**
 * 读 JSON 文件并剥掉 BOM。
 *
 * 记事本「另存为 UTF-8」会在文件开头写 EF BB BF，`JSON.parse` 遇到它直接抛
 * `Unexpected token`；之前各脚本都是裸 parse，带 BOM 的 meta.json / page.json
 * 会被当成坏文件跳过（推送上去少一个接口，还不容易发现）。
 */
function readJsonFile(file) {
    const text = fs.readFileSync(file, 'utf-8').replace(/^\uFEFF/, '');
    return JSON.parse(text);
}

/**
 * 判断一个 meta.json 是 API 还是目录。
 *
 * 推送时不能按「第几层目录」判：原来顶级目录 = 目录、子级 = API，于是
 *   - API 直接放在 apis/ 下（没建分组目录）→ 被当成目录，推上去就丢了；
 *   - 分组目录再分一层 → 被当成 API，推了个目录对象上去。
 * API 的 meta 一定带 method / fullPath（见 project-rules.md），目录对象的 meta 没有。
 *
 * @returns {'api' | 'directory' | 'unknown'}
 */
function classifyApiMeta(meta) {
    if (meta === null || typeof meta !== 'object') return 'unknown';
    if (typeof meta.method === 'string' && meta.method !== '') return 'api';
    if (typeof meta.fullPath === 'string' && meta.fullPath !== '') return 'api';
    return 'directory';
}

/** 生成 UUID v4（去掉横杠，平台要这种形态）。 */
function generateUUID() {
    return crypto.randomUUID().replace(/-/g, '');
}

/**
 * 工程目录里的来源标记：记住这个目录是从哪台服务器上拉的。
 *
 * 项目 uuid 只在一台服务器内唯一。两台服务器上有同一个 uuid 的工程时，以前两边
 * 都落进 `<uuid>/`，后拉的直接盖掉先拉的，连 `.cookies` 都共用（会话还会串）。
 * 现在目录名按来源服务器区分，这个文件负责「认得出来」：同名冲突时靠它挑目录。
 */
const SOURCE_FILE = '.project-source.json';

/** 服务器地址 → 能当目录名用的短标识（`http://1.2.3.4:28080` → `1.2.3.4-28080`）。 */
function serverKey(serverUrl) {
    const raw = String(serverUrl || '').trim();
    if (raw === '') return '';
    const hostPort = raw.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '').split('/')[0];
    const dotted = hostPort.replace(/:(\d+)$/, '-$1');
    const cleaned = dotted.replace(/[^A-Za-z0-9._-]/g, '_');
    /* 和 host 侧 serverDirKeyOf 对齐：`.` / `..` 当目录名会指向上级目录。 */
    if (cleaned === '' || /^\.+$/.test(cleaned)) return 'unknown';
    return cleaned;
}

/** 读工程目录的来源标记；没有 / 坏了都当没有。 */
function readSource(dir) {
    const file = path.join(dir, SOURCE_FILE);
    if (!fs.existsSync(file)) return null;
    try {
        const info = JSON.parse(fs.readFileSync(file, 'utf-8'));
        if (info === null || typeof info !== 'object') return null;
        return info;
    } catch (e) {
        return null;
    }
}

/**
 * 写来源标记（合并已有键）。
 *
 * 内容没变就不落盘 —— 每个脚本都会调一次 resolveProjectDir，每次都重写文件
 * 会让 mtime 一直在动，推送账本会把它当成「刚改过」。
 */
function writeSource(dir, info) {
    const file = path.join(dir, SOURCE_FILE);
    const merged = Object.assign({}, readSource(dir) || {}, info);
    const text = JSON.stringify(merged, null, 2) + '\n';
    try {
        if (fs.existsSync(file) && fs.readFileSync(file, 'utf-8') === text) return merged;
    } catch (e) { /* 读不动就照写 */ }
    fs.writeFileSync(file, text, 'utf-8');
    return merged;
}

/**
 * 推送 **或拉取** 成功后，在工作区根写一行「同步戳」：`.push-log.jsonl`。
 *
 * 一句话：**这个目录此刻的内容，和服务端是一致的。**
 *
 * 为什么需要它：面板的推送账本原来只在「经由面板发起的运行」结束时刷新，
 * 而 AI 会话 / 手动在终端里跑 `node source-page-push.js …` 也能推送成功 ——
 * 面板不知道，于是那一片永远停在「待推送」。
 *
 * 拉取这边是同一个坑，而且更冤：克隆 / 拉取下来的文件 mtime 全是新的，如果账本里
 * 还留着这个单元更早的记录（同一台机器上以前推过，或者另一份副本记过），面板就会
 * 判成「本地改过、还没推」—— 明明刚跟服务端同步过，却一片橙。
 *
 * 脚本自己留一行时间戳，面板扫描时拿它比对：单元里所有文件的 mtime 都不晚于这个
 * 戳，就说明「现在磁盘上的内容就是服务端那一版」，直接算已同步；之后再改文件
 * （mtime 变新）就又变回待推送。
 *
 * 只追加一行、几十字节，失败也不影响脚本结果；点开头的文件，文件树里本来就隐藏。
 */
const PUSH_LOG = '.push-log.jsonl';

/**
 * @param {string} zone  pages / apis / databases / "*"
 * @param {string} absPath 与服务器一致的目录
 * @param {{ whole?: boolean }} [options] whole=true 记成「整片覆盖戳」（见 appendSyncScope）
 */
function appendPushMark(zone, absPath, options) {
    try {
        if (typeof absPath !== 'string' || absPath === '') return;
        const rel = path.relative(__dirname, absPath).split(path.sep).join('/');
        /*
            工作区外的目录不记：`..` 开头是上级，跨盘符时 path.relative 直接给绝对路径
            （`C:\Windows\...`），两种都要挡掉，免得写进别人的账。
        */
        if (rel === '' || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) return;
        const mark = { at: Date.now(), zone: String(zone || ''), dir: rel };
        if (options !== undefined && options !== null && options.whole === true) mark.whole = true;
        fs.appendFileSync(path.join(__dirname, PUSH_LOG), JSON.stringify(mark) + '\n', 'utf-8');
        prunePushLog();
    } catch (e) { /* 记账失败不影响脚本结果 */ }
}

/** 语义更直白的别名：拉取 / 克隆成功时也用它，含义是「这个目录与服务器一致了」。 */
const appendSyncMark = appendPushMark;

/**
 * 整片同步戳：克隆 / 拉取全部跑完后，指向工程根（或某个 zone 根）。
 *
 * 和逐单元戳的区别只在**含义**：逐单元戳说「这个单元和服务端一致」，整片戳说
 * 「这一整片刚被云端整体盖过一次」。区别为什么重要：克隆是「以云端为主」，
 * 本地原来改过的页面、接口会被整片换掉 —— 那些单元在账本里记着一个更早的
 * mtime，逐单元自愈怕误伤真改动（只补「新增」不补「改过」），于是一片橙。
 * 面板见到整片戳就把范围内每个单元按当前快照整片重记，不再分新增 / 改过；
 * 之后再动的文件（mtime 晚于戳）照旧变回待推送。
 */
function appendSyncScope(zone, absDir) {
    appendPushMark(zone, absDir, { whole: true });
}

/**
 * 日志只留最近 30 天、最多 20000 行，免得无限增长。
 *
 * 上限不能太小：一次「拉取全部 API」就是一千多行（每个 API 一行戳），太小的话
 * 拉两次就把前面的戳挤掉了，那些单元的记账又得靠面板自己重扫。
 */
function prunePushLog() {
    try {
        const file = path.join(__dirname, PUSH_LOG);
        const lines = fs.readFileSync(file, 'utf-8').split('\n').filter((item) => item.trim() !== '');
        const limit = Date.now() - 30 * 24 * 3600 * 1000;
        const kept = lines.filter((item) => {
            try {
                const one = JSON.parse(item);
                return typeof one.at === 'number' && one.at >= limit;
            } catch (e) { return false; }
        });
        if (kept.length === lines.length && kept.length <= 20000) return;
        fs.writeFileSync(file, kept.slice(-20000).join('\n') + '\n', 'utf-8');
    } catch (e) { /* 清理失败无所谓 */ }
}


/**
 * 决定这次的项目目录 —— 每台服务器一个文件夹，下面再按项目 uuid 分。
 *
 * 目录形如 `<工作区>/<主机-端口>/<项目 uuid>/`：
 *   1. 同一台服务器上的不同项目 → 各占一个 uuid 目录；
 *   2. 不同服务器上的同名 / 同 uuid 项目 → 各在自己的服务器文件夹里，永远不打架
 *      （老办法是给目录加 `@主机-端口` 后缀，一长串挤在根上，看不出谁是谁）。
 *
 * 老工作区（根下直接是 `<uuid>/` 或 `<uuid>@主机-端口/`）不用手工搬：下次拉取 / 推送
 * 走到这里时整个目录 rename 进 `<主机-端口>/`，`.project-source.json` 跟着一起走，
 * 来源标记和 `.cookies` 都不会丢。搬不动（被占用 / 没权限）就原地接着用，
 * 不让推送直接失败。
 *
 * `create: false` 给推送用：目录不存在就别造空的，让调用方按「请先拉取」报错。
 */
function resolveProjectDir(projectUuid, options) {
    const uuid = String(projectUuid || '').trim();
    if (uuid === '') throw new Error('resolveProjectDir: 缺少项目 uuid');
    const opts = options === undefined || options === null ? {} : options;
    const create = opts.create !== false;
    const serverUrl = opts.serverUrl === undefined ? process.env.SERVER_URL || '' : String(opts.serverUrl);
    const here = serverUrl.trim().replace(/\/+$/, '');
    const key = serverKey(here) === '' ? 'unknown' : serverKey(here);

    const isDir = (full) => {
        try {
            return fs.statSync(full).isDirectory();
        } catch (e) {
            return false;
        }
    };
    /**
     * 这个目录是谁拉的：true = 当前服务器，false = 别的服务器，null = 没标记（老目录）。
     * 没标记的老目录当成「可能是我的」—— 由调用处决定要不要认领。
     */
    const sameServer = (dir) => {
        const info = readSource(dir);
        if (info === null) return null;
        return String(info.serverUrl || '').replace(/\/+$/, '') === here;
    };

    const serverDir = path.join(__dirname, key);
    const target = path.join(serverDir, uuid);

    /* 1. 已经在 `<主机-端口>/<uuid>/` 里 —— 正常刷新 / 推送走这条。 */
    if (isDir(target)) {
        if (sameServer(target) !== false) {
            writeSource(target, { serverUrl: here, projectUuid: uuid, serverKey: key });
        }
        /* 被别的服务器占着（文件夹名就是服务器，几乎不可能）也照样用它，别覆盖标记。 */
        return target;
    }

    /* 2. 老结构：把根下那个 `<uuid>/` / `<uuid>@key/` 搬进服务器文件夹。 */
    let legacy = [];
    try {
        legacy = fs.readdirSync(__dirname).filter((name) => {
            if (name !== uuid && name.indexOf(uuid + '@') !== 0) return false;
            return isDir(path.join(__dirname, name));
        });
    } catch (e) {
        legacy = [];
    }
    /*
        同一台服务器可能留下好几个旧目录（老版 `<uuid>/` 和 `<uuid>@主机-端口/` 并存）。
        只搬第一个进服务器文件夹，剩下的不进账、也不替你删 —— 那里面可能有没推上去的
        改动，删不删是人的决定。这里只把话说到位。
    */
    const mine = [];
    for (const name of legacy) {
        if (sameServer(path.join(__dirname, name)) === false) continue; /* 明确是别的服务器的，不碰 */
        mine.push(name);
    }
    for (const name of mine) {
        const old = path.join(__dirname, name);
        try {
            fs.mkdirSync(serverDir, { recursive: true });
            fs.renameSync(old, target);
        } catch (e) {
            /* 搬不动就原地用：老工作区照样能推能拉，只是结构暂时不整齐。 */
            writeSource(old, { serverUrl: here, projectUuid: uuid });
            return old;
        }
        writeSource(target, { serverUrl: here, projectUuid: uuid, serverKey: key });
        const rest = mine.filter((other) => other !== name);
        if (rest.length > 0) {
            console.warn(`⚠ 这个工程在根上有 ${mine.length} 个旧目录，这次只搬了 "${name}"。`);
            console.warn(`  还剩 ${rest.map((item) => '"' + item + '"').join('、')} 在根上；确认里面的改动不需要后手工删掉即可（脚本不会替你删）。`);
        }
        return target;
    }

    /* 3. 都没有 —— 新建（`create: false` 时不建空目录，让调用方报「请先拉取」）。 */
    if (create === true) {
        fs.mkdirSync(target, { recursive: true });
        writeSource(target, { serverUrl: here, projectUuid: uuid, serverKey: key });
    }
    return target;
}

/**
 * 平台登录项目常量：后台管理登录的 projectUuid 必须用它（= 平台登录页 URL 上的 pid）。
 *
 * 用页面 / 项目自己的 uuid 会得到 `{"flag":false,"code":-1,"desc":"用户名或密码错误"}` ——
 * 平台把「项目不对」伪装成了「密码错」，账号密码全对也一样。实测换成这个常量立刻成功。
 * 前端那边（`lib/client.js` 的 `PLATFORM_LOGIN_PROJECT`）用的必须是同一个值。
 */
const PLATFORM_LOGIN_PROJECT = 'beddb82e95d14952b7a80c014c4c19c7';

/**
 * 这次登录要试哪几套，按优先顺序排。
 *
 * 平台有两套登录接口：
 * - `manager/web/login`：后台管理登录，body `{tenantName, username, password, projectUuid}`。
 * - `server/web/login`：设计器登录，body `{userName, password}`。
 *
 * 后台管理登录排前面（多数业务接口认它的会话），业务账号登录兜底。
 *
 * 兜底是实测逼出来的：`.env` 里只要有 ADMIN_USERNAME / ADMIN_PASSWORD，脚本就会
 * 拿它去登录；这对后台凭据一旦填错（或那台服务器上根本没有这个后台账号），
 * 所有脚本一上来就稳定得到 `{"flag":false,"code":-1,"desc":"用户名或密码错误"}` ——
 * 看起来像「业务账号密码错了」，其实业务账号那条路完全是通的。
 * 实测同一台服务器：业务账号登录返回 `code:0`，拿这个会话调 `local-export`
 * 也能正常下到 zip，所以后台登录失败时必须能接着试业务账号。
 */
function loginCandidates(serverUrl) {
    const list = [];
    const adminUser = process.env.ADMIN_USERNAME || '';
    const adminPwd = process.env.ADMIN_PASSWORD || '';
    if (adminUser !== '' && adminPwd !== '') {
        list.push({
            mode: 'manager',
            url: `${serverUrl}/youyaboot-admin/magical_lowcode/manager/web/login`,
            body: {
                tenantName: process.env.ADMIN_TENANT || process.env.TENANT_NAME || 'admin',
                username: adminUser,
                password: adminPwd,
                projectUuid: process.env.ADMIN_LOGIN_PID || PLATFORM_LOGIN_PROJECT
            }
        });
    }
    /*
        业务账号只在 .env 真配了 USERNAME 时才作为候选：原来这里写
        `process.env.USERNAME || ''`，Windows 会给每个进程塞一个同名的系统变量
        （当前登录账户），于是没配 .env 的用户会拿「Administrator」去登录，
        得到的是「用户名或密码错误」，看不出是没配置 —— 把空用户名直接跳过，
        让下面的报错能说清「.env 里缺 USERNAME」。
    */
    const userUser = process.env.USERNAME || '';
    const userPwd = process.env.PASSWORD || '';
    if (userUser !== '') {
        list.push({
            mode: 'server',
            url: `${serverUrl}/youyaboot-admin/magical_lowcode/server/web/login`,
            body: { userName: userUser, password: userPwd }
        });
    }
    return list;
}

/**
 * 首选那套登录。只想要一个地址的调用点用它；要能自动兜底请用 loginCandidates。
 */
function resolveLogin(serverUrl) {
    return loginCandidates(serverUrl)[0];
}

/** 登录响应算不算成功 —— 两套接口的字段名不一样（code / flag）。 */
function isLoginOk(data) {
    return data !== null && typeof data === 'object'
        && (data.code === 0 || data.code === 200 || data.flag === true);
}

/**
 * 登录并获取 Cookie 文件路径
 *
 * 形参 `username` / `password` 保留是为了不动所有调用点，实际取值由 `loginCandidates()`
 * 从 `process.env` 决定（`loadEnv()` 已经把 `.env` 灌进去了）。
 *
 * 后台管理登录失败会接着试业务账号登录（见 loginCandidates 的注释）。
 */
/**
 * curl 用 `-w "\n%{http_code}"` 把状态码接在 body 后面，这里拆回两段。
 *
 * 没有状态码（网络断、curl 自己失败）时返回空串，调用方按「地址/网络」类错误处理；
 * 只有确实是三位数字才当 HTTP 状态码，避免把 body 里恰好以数字结尾的内容误判。
 */
function splitHttpStatus(text) {
    const at = text.lastIndexOf('\n');
    if (at < 0) return { status: '', body: text };
    const tail = text.slice(at + 1).trim();
    if (/^\d{3}$/.test(tail) === false) return { status: '', body: text };
    return { status: tail, body: text.slice(0, at) };
}

/**
 * 把登录失败翻译成「下一步该改什么」。
 *
 * 客户现场最常卡在 405/404：`.project-source.json` 里的 serverUrl 带了
 * `/youyaboot-admin/...`，脚本又拼一层前缀，登录地址变成两段路径。只看
 * `Request failed with status code 405` 根本猜不到这一点，所以这里按状态码分类，
 * 并把实际请求的完整 URL 打出来（URL 里只有路径，没有账号密码）。
 */
function loginFailureText(status, body, url) {
    const code = Number(status);
    if (code === 404) {
        return 'HTTP 404：登录接口不存在（' + url + '）—— 检查 SERVER_URL 是否只填了 http://主机:端口，别带路径';
    }
    if (code === 405) {
        return 'HTTP 405：服务端不接受这个登录方式（' + url + '）—— 多半是 SERVER_URL 带了路径、或账号该用设计器/后台另一套';
    }
    if (code === 401 || code === 403) {
        return 'HTTP ' + code + '：账号或权限不对（' + url + '）—— 检查 .env 的 USERNAME/PASSWORD 或 ADMIN_USERNAME/ADMIN_PASSWORD';
    }
    if (code >= 500) {
        return 'HTTP ' + code + '：服务端错误（' + url + '）—— 稍后重试，或让管理员看服务日志';
    }
    const text = String(body).trim().slice(0, 200);
    return 'HTTP ' + status + '：登录没有返回预期内容（' + url + '）：' + (text === '' ? '（空响应）' : text);
}

function login(serverUrl, username, password, projectDir) {
    const cookiesFile = path.join(projectDir, '.cookies');
    const candidates = loginCandidates(serverUrl);
    if (candidates.length === 0) {
        throw new Error('登录失败: .env 里没有可用的登录账号 —— 请填 USERNAME / PASSWORD（或用 ADMIN_USERNAME / ADMIN_PASSWORD）');
    }
    let lastError = '';

    for (const cfg of candidates) {
        try {
            // 密码不拼进命令行，body 从 stdin 递进去：既躲开 Windows cmd.exe 的引号转义地狱，
            // 也不让密码出现在进程列表里。
            const cmd = `curl -s -c "${cookiesFile}" -X POST "${cfg.url}" -H "Content-Type: application/json" -w "\\n%{http_code}" --data-binary @-`;
            /*
                必须带 timeout：服务器挂住时 curl 会一直等，脚本看起来就是「卡在那不动」，
                面板那头只能等用户手动杀掉。20 秒足够一次登录往返。
            */
            const response = execSync(cmd, { encoding: 'utf-8', input: JSON.stringify(cfg.body), timeout: 20000 });

            /*
                判定统一走 isLoginOk：原来这里只认 `"code":0`，而设计器登录返回的是
                `{"code":200,...}` / `{"flag":true}`，被当成失败后还会继续拿同一套凭据
                再试一次，最后把「登录失败」的锅扣在密码上。响应不是 JSON（登录页 HTML、
                网关错误页）也算失败，把原文截断后带进报错里。
            */
            const grabbed = splitHttpStatus(String(response));
            let data = null;
            try {
                data = JSON.parse(grabbed.body.trim());
            } catch {
                data = null;
            }
            if (isLoginOk(data) === true) {
                return cookiesFile;
            }
            const desc = data !== null && typeof data === 'object' && typeof data.desc === 'string' ? data.desc : '';
            lastError = `登录失败${desc === '' ? '' : '（' + desc + '）'}: ${loginFailureText(grabbed.status, grabbed.body, cfg.url)}`;
        } catch (error) {
            const message = error !== null && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error);
            const out = error !== null && typeof error === 'object' && typeof error.stdout === 'string' ? error.stdout : '';
            const grabbed = splitHttpStatus(out);
            lastError = grabbed.status === ''
                ? `登录失败: 请求没跑通 —— ${message.slice(0, 200)}`
                : `登录失败: ${loginFailureText(grabbed.status, grabbed.body, cfg.url)}`;
        }
    }

    throw new Error(lastError === '' ? '登录失败: 没有可用的登录方式' : lastError);
}

/**
 * 确保登录状态
 */
function ensureLogin(serverUrl, username, password, projectDir) {
    const cookiesFile = path.join(projectDir, '.cookies');

    // 检查 cookie 文件是否存在且有效
    if (fs.existsSync(cookiesFile)) {
        // 检查 cookie 是否过期（简单检查文件修改时间）
        const stats = fs.statSync(cookiesFile);
        const now = Date.now();
        const fileAge = now - stats.mtimeMs;

        // 如果 cookie 文件超过 1 小时，重新登录
        if (fileAge > 3600000) {
            return login(serverUrl, username, password, projectDir);
        }

        return cookiesFile;
    }

    return login(serverUrl, username, password, projectDir);
}

/**
 * 扫描目录下的所有 meta.json 文件
 */
function scanMetaFiles(dirPath, relativePath = '') {
    const results = [];

    if (!fs.existsSync(dirPath)) {
        return results;
    }

    const items = fs.readdirSync(dirPath);

    for (const item of items) {
        const itemPath = path.join(dirPath, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            const metaFile = path.join(itemPath, 'meta.json');
            if (fs.existsSync(metaFile)) {
                try {
                    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
                    results.push({
                        id: meta.id,
                        name: meta.name,
                        path: path.join(relativePath, item),
                        dirPath: itemPath,
                        meta: meta
                    });
                } catch (error) {
                    console.warn(`⚠ 跳过无效 meta.json: ${metaFile}`);
                }
            }

            // 递归扫描子目录
            const childResults = scanMetaFiles(itemPath, path.join(relativePath, item));
            results.push(...childResults);
        }
    }

    return results;
}

/**
 * 扫描目录下的所有 page.json 文件
 */
function scanPageFiles(dirPath, relativePath = '') {
    const results = [];

    if (!fs.existsSync(dirPath)) {
        return results;
    }

    const items = fs.readdirSync(dirPath);

    for (const item of items) {
        const itemPath = path.join(dirPath, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            const pageJsonPath = path.join(itemPath, 'page.json');

            if (fs.existsSync(pageJsonPath)) {
                try {
                    const pageData = JSON.parse(fs.readFileSync(pageJsonPath, 'utf-8'));
                    results.push({
                        uuid: pageData.uuid,
                        name: pageData.name,
                        path: path.join(relativePath, item),
                        dirPath: itemPath,
                        isDir: pageData.dir === true,
                        pageData: pageData
                    });
                } catch (error) {
                    console.warn(`⚠ 跳过无效 page.json: ${pageJsonPath}`);
                }
            }

            // 递归扫描子目录
            const childResults = scanPageFiles(itemPath, path.join(relativePath, item));
            results.push(...childResults);
        }
    }

    return results;
}

/**
 * 把压缩包里的相对条目名拼成「一定落在 base 里」的绝对路径；越界返回 null。
 *
 * 压缩包条目可以是 `../x`、`/abs/x`、`C:\x`（zip-slip）：裸 `path.join` 会照单全收，
 * 解压出来就写到了输出目录外面。所有解压入口都先过这一层。
 */
function safeJoin(base, entryPath) {
    const root = path.resolve(base);
    const target = path.resolve(root, String(entryPath ?? ""));
    const rel = path.relative(root, target);
    if (rel === "") return target;
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
    return target;
}

/**
 * 创建 ZIP 压缩包
 */
function createZip(sourceDir, outputPath) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(outputPath);
        const archive = archiver('zip', { zlib: { level: 9 } });

        output.on('close', () => {
            resolve(outputPath);
        });
        /* 写盘失败（目录不存在 / 磁盘满）时 close 不会来，必须自己把错误送出去。 */
        output.on('error', (err) => {
            reject(err);
        });

        archive.on('error', (err) => {
            reject(err);
        });

        archive.pipe(output);
        archive.directory(sourceDir, false);
        archive.finalize();
    });
}

/**
 * 解压 ZIP 文件
 */
async function extractZip(zipPath, outputDir) {
    try {
        const pendingEntries = [];
        let skipped = 0;

        await new Promise((resolve, reject) => {
            fs.createReadStream(zipPath)
                .pipe(unzipper.Parse())
                .on('entry', (entry) => {
                    const filePath = safeJoin(outputDir, entry.path);
                    if (filePath === null) {
                        skipped += 1;
                        entry.autodrain();
                        return;
                    }
                    const directory = path.dirname(filePath);

                    if (!fs.existsSync(directory)) {
                        fs.mkdirSync(directory, { recursive: true });
                    }

                    if (entry.type === 'Directory') {
                        fs.mkdirSync(filePath, { recursive: true });
                        entry.autodrain();
                    } else {
                        const writeStream = fs.createWriteStream(filePath);
                        entry.pipe(writeStream);

                        // 跟踪每个文件写入完成
                        pendingEntries.push(new Promise((res) => {
                            writeStream.on('finish', res);
                            writeStream.on('error', res);
                        }));
                    }
                })
                .on('close', async () => {
                    // 等待所有文件写入完成
                    await Promise.all(pendingEntries);
                    if (skipped > 0) {
                        console.warn(`⚠ 跳过了 ${skipped} 个越界的压缩包条目`);
                    }
                    resolve();
                })
                .on('error', reject);
        });
    } catch (error) {
        throw new Error(`解压失败: ${error.message}`);
    }
}

/**
 * 复制目录
 */
function copyDirectory(src, dest) {
    if (!fs.existsSync(src)) {
        return;
    }

    if (!fs.existsSync(dest)) {
        fs.mkdirSync(dest, { recursive: true });
    }

    const items = fs.readdirSync(src);

    for (const item of items) {
        const srcPath = path.join(src, item);
        const destPath = path.join(dest, item);
        const stat = fs.statSync(srcPath);

        if (stat.isDirectory()) {
            copyDirectory(srcPath, destPath);
        } else {
            fs.copyFileSync(srcPath, destPath);
        }
    }
}

/**
 * 删除目录
 */
function deleteDirectory(dirPath) {
    if (!fs.existsSync(dirPath)) {
        return;
    }

    const items = fs.readdirSync(dirPath);

    for (const item of items) {
        const itemPath = path.join(dirPath, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            deleteDirectory(itemPath);
        } else {
            fs.unlinkSync(itemPath);
        }
    }

    fs.rmdirSync(dirPath);
}

/**
 * 解析命令行参数
 */
function parseArgs(args) {
    const result = {
        positional: [],
        options: {}
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];

        if (arg.startsWith('-')) {
            // 选项参数
            const key = arg.replace(/^-+/, '');
            const value = args[i + 1];

            if (value && !value.startsWith('-')) {
                result.options[key] = value;
                i++;
            } else {
                result.options[key] = true;
            }
        } else {
            // 位置参数
            result.positional.push(arg);
        }
    }

    return result;
}

/**
 * 生成时间戳（格式：2026-05-18 09:06:44）
 */
function getTimestamp() {
    return new Date().toISOString().replace('T', ' ').substring(0, 19);
}

// 导出所有工具函数
module.exports = {
    SOURCE_FILE,
    loadDep,
    loadEnv,
    readJsonFile,
    classifyApiMeta,
    generateUUID,
    serverKey,
    readSource,
    writeSource,
    appendPushMark,
    appendSyncMark,
    appendSyncScope,
    resolveProjectDir,
    loginCandidates,
    resolveLogin,
    isLoginOk,
    login,
    ensureLogin,
    scanMetaFiles,
    scanPageFiles,
    safeJoin,
    createZip,
    extractZip,
    copyDirectory,
    deleteDirectory,
    parseArgs,
    getTimestamp
};
