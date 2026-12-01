#!/usr/bin/env node
/**
 * source-page-check.js — 检查「平台上的页面」和本地目录有没有不一致（只读，不改本地文件）。
 *
 * 用法:
 *   node source-page-check.js <page_uuid>
 *
 * 输出（stdout 最后一行是 JSON，供面板解析）:
 *   {"uuid":"...","exists":true,"changed":true,"files":["index.html"],"error":""}
 *   退出码: 0 一致 / 2 有不一致 / 3 平台没有这一页 / 1 失败
 *
 * 为什么要单独一个脚本：P0-3 要的是「本地层」和「平台层」两条信息 —— 本地层靠推送
 * 账本（mtime 快照）就能算，平台层只能真的去问平台。拉取脚本会**覆盖**本地文件，
 * 不能拿来当检查用，所以这里下载到临时目录、比完就删。
 */

const path = require('path');
const fs = require('fs');
const utils = require('./utils');

/** 面板会按「最后一行 JSON」解析，前面的过程输出都走 stderr，别混进 stdout。 */
function say(message) {
    process.stderr.write(message + '\n');
}

function emit(result) {
    process.stdout.write(JSON.stringify(result) + '\n');
}

function readText(file) {
    try {
        return fs.readFileSync(file, 'utf-8');
    } catch {
        return null;
    }
}

/** 比较前统一换行与首尾空白：平台导出和本地保存的换行习惯不一定一样。 */
function normalize(text) {
    if (text === null || text === undefined) return null;
    return String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/** 在解压目录里找 page.json（导出包有时多一层目录）。 */
function findPageJson(dir, depth) {
    if (depth > 3) return null;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return null;
    }
    if (entries.some((one) => one.isFile() && one.name === 'page.json')) return dir;
    for (const one of entries) {
        if (!one.isDirectory()) continue;
        const found = findPageJson(path.join(dir, one.name), depth + 1);
        if (found !== null) return found;
    }
    return null;
}

/** 这个目录就是目标页面吗（page.json 的 uuid 对上才算）。 */
function isPageDir(dir, uuid) {
    const manifest = path.join(dir, 'page.json');
    if (fs.existsSync(manifest) !== true) return false;
    const info = utils.readJsonFile(manifest);
    return info !== null && typeof info === 'object' && String(info.uuid ?? '') === uuid;
}

/** 在工程目录里按 uuid 找本地页面目录（pages 下面可能好几层）。 */
function findLocalPageDir(dir, uuid, depth) {
    if (depth > 8) return null;
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return null;
    }
    if (isPageDir(dir, uuid) === true) return dir;
    for (const one of entries) {
        if (!one.isDirectory() || one.name.startsWith('.') || one.name.startsWith('node_modules')) continue;
        const found = findLocalPageDir(path.join(dir, one.name), uuid, depth + 1);
        if (found !== null) return found;
    }
    return null;
}

function removeDir(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch {
        /* 临时目录删不掉不影响结论 */
    }
}

async function main() {
    const pageUuid = process.argv[2];
    if (!pageUuid) {
        say('✗ 缺少页面 uuid');
        return 1;
    }
    /*
        面板调这个脚本时可能是插件里的副本（工作区还没铺脚手架），这时脚本旁边
        没有 .env；退回进程工作目录（host 把 cwd 设成了工程根）那一份。
    */
    const besideEnv = path.join(__dirname, '.env');
    utils.loadEnv(fs.existsSync(besideEnv) ? besideEnv : path.join(process.cwd(), '.env'));
    const serverUrl = process.env.SERVER_URL || '';
    const projectUuid = process.env.PROJECT_UUID || '';
    if (serverUrl === '' || projectUuid === '') {
        say('✗ .env 里缺 SERVER_URL 或 PROJECT_UUID');
        return 1;
    }
    /*
        host 调这个脚本时把 cwd 设成了工程根，手动在工程根跑也一样；
        只有用户在别的目录直接跑时，才退回 utils.resolveProjectDir
        （它会在脚本所在目录下找 / 建 <主机-端口>/<uuid>）。
    */
    let projectDir = process.cwd();
    if (fs.existsSync(path.join(projectDir, '.env')) !== true) {
        projectDir = utils.resolveProjectDir(projectUuid);
    }
    const axios = utils.loadDep('axios');

    let cookiesFile;
    try {
        cookiesFile = utils.login(serverUrl, '', '', projectDir);
    } catch (error) {
        say('✗ ' + error.message);
        return 1;
    }
    const cookieString = fs
        .readFileSync(cookiesFile, 'utf-8')
        .split(/\r?\n/)
        .filter((line) => line !== '' && line.startsWith('#') === false)
        .map((line) => {
            const parts = line.split('\t');
            return parts.length >= 7 ? parts[5] + '=' + parts[6] : '';
        })
        .filter((one) => one !== '')
        .join('; ');

    const tempDir = path.join(projectDir, '.temp-page-check-' + pageUuid);
    const zipPath = path.join(tempDir, 'page.zip');
    removeDir(tempDir);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
        const url = serverUrl + '/youyaboot-admin/magicalcoder/user/project/page-export?projectUuid=' + encodeURIComponent(projectUuid) + '&pageUuid=' + encodeURIComponent(pageUuid);
        let response;
        try {
            response = await axios({
                method: 'get',
                url,
                headers: { Cookie: cookieString },
                responseType: 'arraybuffer',
                timeout: 120000
            });
        } catch (error) {
            const status = error !== null && typeof error === 'object' && error.response !== undefined ? error.response.status : 0;
            if (status === 404) {
                say('✗ 平台没有这一页（HTTP 404）');
                emit({ uuid: pageUuid, exists: false, changed: false, files: [], error: '平台没有这一页' });
                return 3;
            }
            say('✗ 下载失败: ' + error.message);
            emit({ uuid: pageUuid, exists: false, changed: false, files: [], error: error.message });
            return 1;
        }

        const buffer = Buffer.from(response.data);
        if (buffer.length < 2 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
            const text = buffer.toString('utf-8').slice(0, 500);
            say('✗ 返回的不是压缩包: ' + text);
            emit({ uuid: pageUuid, exists: false, changed: false, files: [], error: '返回的不是压缩包' });
            return 1;
        }
        fs.writeFileSync(zipPath, buffer);
        const extractDir = path.join(tempDir, 'extract');
        fs.mkdirSync(extractDir, { recursive: true });
        await utils.extractZip(zipPath, extractDir);

        const pageDirInZip = findPageJson(extractDir, 0);
        if (pageDirInZip === null) {
            emit({ uuid: pageUuid, exists: true, changed: false, files: [], error: '压缩包里没有 page.json' });
            return 1;
        }
        const remoteJson = utils.readJsonFile(path.join(pageDirInZip, 'page.json'));
        if (remoteJson === null || typeof remoteJson !== 'object') {
            emit({ uuid: pageUuid, exists: true, changed: false, files: [], error: '平台 page.json 解析失败' });
            return 1;
        }

        /*
            比对口径：平台 page.json 里带 html / css / js 三份源码（ANDON 导出实测有），
            优先拿它和本地三个文件比；老数据没有这三个字段时退回去比包内同名文件。
            只报「不一致」不猜方向 —— 本地改过 / 平台改过都可能，交给面板结合账本判断
            （本地账本 clean + 不一致 = 平台改过）。
        */
        const pairs = [
            ['index.html', typeof remoteJson.html === 'string' ? remoteJson.html : readText(path.join(pageDirInZip, 'index.html'))],
            ['page.css', typeof remoteJson.css === 'string' ? remoteJson.css : readText(path.join(pageDirInZip, 'page.css'))],
            ['page.js', typeof remoteJson.js === 'string' ? remoteJson.js : readText(path.join(pageDirInZip, 'page.js'))]
        ];
        const files = [];
        /*
            host 会在第三个参数里给本地页面目录（它扫描时已经知道），直接用，
            省掉从工程根往下扫一遍 —— 大工程里页面几百个，每个都扫一遍会慢到超时。
            手动跑时没有这个参数，还是按 uuid 搜。
        */
        const hint = typeof process.argv[3] === 'string' ? process.argv[3].trim() : '';
        const localPageDir = hint !== '' && isPageDir(hint, pageUuid) === true
            ? hint
            : findLocalPageDir(projectDir, pageUuid, 0);
        if (localPageDir === null) {
            emit({ uuid: pageUuid, exists: true, changed: false, files: [], error: '本地找不到这个页面目录' });
            return 1;
        }
        for (const [name, remote] of pairs) {
            const local = readText(path.join(localPageDir, name));
            const left = normalize(remote);
            const right = normalize(local);
            if (left !== null && left !== right) files.push(name);
        }
        emit({ uuid: pageUuid, exists: true, changed: files.length > 0, files, error: '', localDir: path.relative(projectDir, localPageDir).replace(/\\/g, '/') });
        return files.length > 0 ? 2 : 0;
    } catch (error) {
        say('✗ ' + (error !== null && typeof error === 'object' ? error.message : String(error)));
        emit({ uuid: pageUuid, exists: false, changed: false, files: [], error: String(error) });
        return 1;
    } finally {
        removeDir(tempDir);
    }
}

main()
    .then((code) => {
        process.exitCode = code;
    })
    .catch((error) => {
        say('✗ ' + error.message);
        process.exitCode = 1;
    });
