#!/usr/bin/env node
/**
 * source-page-push.js - 推送页面到线上
 *
 * 用法: node source-page-push.js [page-uuid]
 *
 * 参数:
 *   page-uuid  - 页面 UUID 或目录 UUID
 *                如果是目录 UUID，则推送该目录及目录下的所有页面
 *                如果是页面 UUID，则只推送该页面
 *                使用 -a 推送所有页面
 *
 * 示例:
 *   node source-page-push.js abc123          # 推送单个页面
 *   node source-page-push.js -a              # 推送所有页面
 *
 * 环境变量:
 *   SERVER_URL   - 服务器地址 (默认: http://localhost:8080)
 *   USERNAME     - 用户名
 *   PASSWORD     - 密码
 *   PROJECT_UUID - 项目 UUID
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const utils = require('./utils');
const archiver = utils.loadDep('archiver');
const axios = utils.loadDep('axios');

// 加载 .env 环境变量
utils.loadEnv();

const SERVER_URL = process.env.SERVER_URL || 'http://localhost:8080';
const PROJECT_UUID = process.env.PROJECT_UUID || '';
const USERNAME = process.env.USERNAME || '';
const PASSWORD = process.env.PASSWORD || '';

const pageUuid = process.argv[2];

// 判断是否是推送所有页面
const pushAll = pageUuid === '-a';

if (!pushAll && !pageUuid) {
    console.error('❌ 错误: 请提供页面 UUID 或使用 -a 推送所有页面');
    console.error('');
    console.error('用法:');
    console.error('  node source-page-push.js <page-uuid>   # 推送单个页面或目录');
    console.error('  node source-page-push.js -a              # 推送所有页面');
    console.error('');
    console.error('示例:');
    console.error('  node source-page-push.js abc123');
    console.error('  node source-page-push.js -a');
    process.exit(1);
}

// 确定项目目录
let projectDir;
if (PROJECT_UUID) {
    projectDir = utils.resolveProjectDir(PROJECT_UUID, { create: false });
} else {
    // 尝试从 manifest.json 获取
    const dirs = fs.readdirSync(__dirname);
    for (const dir of dirs) {
        const manifestPath = path.join(__dirname, dir, 'manifest.json');
        if (fs.existsSync(manifestPath)) {
            try {
                const manifest = utils.readJsonFile(manifestPath);
                if (manifest.projectUuid) {
                    projectDir = path.join(__dirname, dir);
                    break;
                }
            } catch (e) {
                // 跳过
            }
        }
    }
}

if (!projectDir || !fs.existsSync(projectDir)) {
    console.error('❌ 错误: 项目目录不存在');
    console.error('请确保在 .env 中配置了 PROJECT_UUID，或先运行 source-clone.js');
    process.exit(1);
}

const pagesDir = path.join(projectDir, 'pages');


// 准备页面：将 html、css、javascript 合并到 page.json
function preparePage(pageDir) {
    const pageJsonPath = path.join(pageDir, 'page.json');
    const htmlFile = path.join(pageDir, 'index.html');
    const cssFile = path.join(pageDir, 'page.css');
    const jsFile = path.join(pageDir, 'page.js');

    if (!fs.existsSync(pageJsonPath)) {
        return null;
    }

    try {
        const pageData = utils.readJsonFile(pageJsonPath);

        // 读取 html、css、js 并合并到 pageData
        if (fs.existsSync(htmlFile)) {
            pageData.html = fs.readFileSync(htmlFile, 'utf-8');
        }
        if (fs.existsSync(cssFile)) {
            pageData.css = fs.readFileSync(cssFile, 'utf-8');
        }
        if (fs.existsSync(jsFile)) {
            pageData.javascript = fs.readFileSync(jsFile, 'utf-8');
        }

        // 写回 page.json
        fs.writeFileSync(pageJsonPath, JSON.stringify(pageData, null, 2), 'utf-8');
        return pageData;
    } catch (error) {
        console.error(`  错误: 准备页面失败 ${pageDir}: ${error.message}`);
        return null;
    }
}

// 扫描并准备所有页面
function prepareAllPages(scanDir, relativePath = '') {
    const prepared = [];

    if (!fs.existsSync(scanDir)) {
        return prepared;
    }

    const items = fs.readdirSync(scanDir);

    for (const item of items) {
        const itemPath = path.join(scanDir, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            const pageJsonPath = path.join(itemPath, 'page.json');
            const currentRelativePath = relativePath ? `${relativePath}/${item}` : item;

            if (fs.existsSync(pageJsonPath)) {
                // 这是一个页面目录，准备它
                const result = preparePage(itemPath);
                if (result) {
                    console.log(`  准备页面: ${currentRelativePath}`);
                    prepared.push({ path: itemPath, relativePath: currentRelativePath });
                }
            }

            // 递归扫描子目录
            const childPrepared = prepareAllPages(itemPath, currentRelativePath);
            prepared.push(...childPrepared);
        }
    }

    return prepared;
}

// 还原页面（将备份的 page.json 恢复）
function restorePage(pageDir) {
    const pageJsonPath = path.join(pageDir, 'page.json');
    const htmlFile = path.join(pageDir, 'index.html');
    const cssFile = path.join(pageDir, 'page.css');
    const jsFile = path.join(pageDir, 'page.js');

    if (!fs.existsSync(pageJsonPath)) {
        return;
    }

    try {
        const pageData = utils.readJsonFile(pageJsonPath);

        // 分离出 html、css、javascript 到独立文件
        if (pageData.html) {
            fs.writeFileSync(htmlFile, pageData.html, 'utf-8');
            delete pageData.html;
        }
        if (pageData.css) {
            fs.writeFileSync(cssFile, pageData.css, 'utf-8');
            delete pageData.css;
        }
        if (pageData.javascript) {
            fs.writeFileSync(jsFile, pageData.javascript, 'utf-8');
            delete pageData.javascript;
        }

        // 写回 page.json（只保留简单字段）
        const simplePageData = {
            uuid: pageData.uuid,
            name: pageData.name,
            dir: pageData.dir
        };
        fs.writeFileSync(pageJsonPath, JSON.stringify(simplePageData, null, 2), 'utf-8');
    } catch (error) {
        // 忽略错误
    }
}

// 扫描并还原所有页面
function restoreAllPages(scanDir) {
    if (!fs.existsSync(scanDir)) {
        return;
    }

    const items = fs.readdirSync(scanDir);

    for (const item of items) {
        const itemPath = path.join(scanDir, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            const pageJsonPath = path.join(itemPath, 'page.json');

            if (fs.existsSync(pageJsonPath)) {
                // 这是一个页面目录，还原它
                restorePage(itemPath);
            }

            // 递归还原子目录
            restoreAllPages(itemPath);
        }
    }
}

// 创建 ZIP 包
function createZip(sourceDir, outputPath) {
    return new Promise((resolve, reject) => {
        const output = fs.createWriteStream(outputPath);
        const archive = archiver('zip', { zlib: { level: 9 } });

        output.on('close', () => {
            resolve(outputPath);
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
 * 页面推送专用登录：固定走设计器（server）登录。
 * 注意不能复用 utils.resolveLogin：它在 .env 配了 ADMIN_USERNAME/ADMIN_PASSWORD 时
 * 会改用后台管理（manager）登录，而 page-import 不认 manager 会话，
 * 会稳定返回「业务异常[-2]登录已超时，请重新登录」。
 */
async function loginForPagePush() {
    const loginResponse = await axios.post(
        `${SERVER_URL}/youyaboot-admin/magical_lowcode/server/web/login`,
        { userName: USERNAME, password: PASSWORD },
        { headers: { 'Content-Type': 'application/json' }, timeout: 30000 }
    );

    const setCookie = loginResponse.headers['set-cookie'];
    let cookie = '';
    if (Array.isArray(setCookie)) {
        cookie = setCookie.map(c => c.split(';')[0]).join('; ');
    } else if (typeof setCookie === 'string') {
        cookie = setCookie.split(';')[0];
    }

    if (!(loginResponse.data && (loginResponse.data.code === 0 || loginResponse.data.flag === true))) {
        throw new Error(`登录返回异常: ${JSON.stringify(loginResponse.data)}`);
    }
    if (!cookie) {
        // 登录说成功却没给会话 Cookie，后续上传必然被判未登录，
        // 这里直接报出真实原因，避免被误导成「登录已超时」。
        throw new Error('登录接口未返回会话 Cookie（Set-Cookie 缺失），无法继续上传');
    }

    return cookie;
}

/**
 * 查页面树里有没有这个 uuid。
 *
 * page-import 偶尔返回 code 0 但并没有真的落库（客户实测：新建页面推上去，
 * 平台树里没有这一页）。推完再查一次树，能把这种「假成功」当场抓出来。
 * 返回 true / false；查不了（网络、接口报错）返回 null，调用方不据此判失败。
 */
async function pageExistsInTree(uuid, cookie) {
    const url = `${SERVER_URL}/youyaboot-admin/magicalcoder/user/project/page-tree?projectUuid=${PROJECT_UUID}`;
    try {
        const response = await axios.get(url, {
            headers: { 'Cookie': cookie },
            timeout: 30000
        });
        const data = response.data;
        if (data === null || typeof data !== 'object') return null;
        if (data.code !== 0 && data.code !== 200) return null;
        const walk = (nodes) => {
            if (Array.isArray(nodes) !== true) return false;
            for (const one of nodes) {
                if (one === null || typeof one !== 'object') continue;
                if (String(one.uuid ?? '') === uuid) return true;
                if (walk(one.children) === true) return true;
            }
            return false;
        };
        return walk(data.data);
    } catch (error) {
        console.warn(`  （校验页面树失败：${error.message}，跳过校验）`);
        return null;
    }
}

/**
 * 在平台上新建一个页面（平台自己的接口，页面 uuid 由平台生成）。
 *
 * 客户在平台页面管理里手动新建时，浏览器发的是：
 *   POST /youyaboot-admin/magical_lowcode/user/page/save
 *   { projectUuid, catalogUuid, dir: false, name, desc }
 * 返回 data 就是新页面的 uuid。
 *
 * 关键在 catalogUuid：它决定页面挂在哪个目录下。page-import 不认嵌套层级，
 * 所以「新建页面」要先走这里把页面建到正确的父目录，再用 import 推内容。
 */
async function createPageOnPlatform(catalogUuid, name, cookie) {
    const url = `${SERVER_URL}/youyaboot-admin/magical_lowcode/user/page/save`;
    const body = {
        projectUuid: PROJECT_UUID,
        catalogUuid: catalogUuid,
        dir: false,
        name: name,
        desc: ''
    };
    const response = await axios.post(url, body, {
        headers: { 'Content-Type': 'application/json', 'Cookie': cookie },
        timeout: 30000
    });
    const data = response.data;
    if (data === null || typeof data !== 'object') return '';
    if (data.flag !== true && data.code !== 0 && data.code !== 200) return '';
    return typeof data.data === 'string' ? data.data : '';
}

/**
 * 平台自己建页时 uuid 由平台生成，本地要跟着改：
 * page.json 的 uuid、三件套里的 mc-page-id、以及 `.panel-pending-pages.json` 的键。
 * 不改的话，下次推送会拿旧 uuid 去平台查，永远找不到。
 */
function applyPlatformUuid(localDir, localUuid, platformUuid, projectRoot) {
    if (typeof localUuid !== 'string' || typeof platformUuid !== 'string') return;
    if (localUuid === '' || platformUuid === '' || localUuid === platformUuid) return;

    const jsonPath = path.join(localDir, 'page.json');
    if (fs.existsSync(jsonPath) === true) {
        const data = utils.readJsonFile(jsonPath);
        data.uuid = platformUuid;
        fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
    }

    for (const name of ['index.html', 'page.css', 'page.js']) {
        const file = path.join(localDir, name);
        if (fs.existsSync(file) !== true) continue;
        const text = fs.readFileSync(file, 'utf-8');
        if (text.includes(localUuid) !== true) continue;
        fs.writeFileSync(file, text.split(localUuid).join(platformUuid), 'utf-8');
    }

    const pendingPath = path.join(projectRoot, '.panel-pending-pages.json');
    if (fs.existsSync(pendingPath) === true) {
        const pending = utils.readJsonFile(pendingPath);
        if (pending !== null && typeof pending === 'object' && pending.pages !== null && typeof pending.pages === 'object') {
            if (pending.pages[localUuid] !== undefined) {
                pending.pages[platformUuid] = pending.pages[localUuid];
                delete pending.pages[localUuid];
                fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n', 'utf-8');
            }
        }
    }

    console.log(`✓ 本地 uuid 已同步为平台 uuid: ${platformUuid}`);
}

async function main() {
    console.log('========================================');
    console.log('  推送页面到线上');
    console.log('========================================');
    console.log(`服务器地址: ${SERVER_URL}`);
    console.log(`项目目录:  ${projectDir}`);
    console.log(`页面 UUID: ${pushAll ? '(所有页面)' : pageUuid}`);
    console.log('========================================');
    console.log('');

    let tempDir = null;
    let tempZipPath = null;

    try {
        // 检查 pages 目录
        if (!fs.existsSync(pagesDir)) {
            console.error('❌ 错误: pages 目录不存在');
            process.exit(1);
        }

        // 步骤 1: 登录
        console.log('[1/5] 登录...');
        
        // Cookie 存储
        // 必须用设计器（server）会话：page-import 若收到后台管理（manager）会话，
        // 服务端会稳定返回「业务异常[-2]登录已超时，请重新登录」，所以不复用 utils.resolveLogin。
        let cookieString = '';

        try {
            cookieString = await loginForPagePush();
            console.log('✓ 登录成功');
        } catch (error) {
            console.error(`✗ 登录失败: ${error.message}`);
            process.exit(1);
        }

        // 步骤 2: 确定要推送的目标
        console.log('');
        console.log('[2/5] 确定推送目标...');

        let targetPath;
        let targetUuid;

        if (pushAll) {
            targetPath = pagesDir;
            targetUuid = ''; // 推送所有
            console.log('✓ 推送模式: 所有页面');
            console.log(`✓ 目标路径: ${targetPath}`);
        } else {
            // 扫描找到目标页面
            const existingPages = utils.scanPageFiles(pagesDir);
            for (const p of existingPages) {
            }

            const targetPage = existingPages.find(p => p.uuid === pageUuid || (p.pageData && p.pageData.uuid === pageUuid));

            if (!targetPage) {
                console.error(`✗ 错误: 找不到页面 (uuid: ${pageUuid})`);
                process.exit(1);
            }

            targetPath = targetPage.dirPath;
            targetUuid = targetPage.pageData ? targetPage.pageData.uuid : (targetPage.uuid || '');
            console.log(`✓ 找到页面: ${targetPage.path || targetPage.name}`);
            console.log(`✓ 目标路径: ${targetPath}`);
            console.log(`✓ 目标 UUID: ${targetUuid}`);
        }

        /*
            新建页面（平台还没有这个 uuid）时，page-import 只更新、不会创建：
            实测返回 {new:0, updated:1}。所以先调平台的 page/save 按 catalogUuid
            把页面建到正确父目录，拿到平台 uuid，再用 import 推内容。
        */
        let pushUuid = String(targetUuid ?? '');
        const localUuid = pushUuid;
        if (localUuid !== '') {
            const parentJsonPath = path.join(path.dirname(targetPath), 'page.json');
            let catalogUuid = '';
            if (fs.existsSync(parentJsonPath) === true) {
                const parentData = utils.readJsonFile(parentJsonPath);
                catalogUuid = String((parentData && parentData.uuid) || '');
            }

            const exists = await pageExistsInTree(localUuid, cookieString);
            if (exists === false) {
                if (catalogUuid === '') {
                    console.warn('⚠ 这一页在平台上没有，本地也找不到父目录 uuid —— 只能按原 uuid 推送，位置可能会在根目录');
                } else {
                    console.log(`  平台上没有这一页，先建到目录 ${catalogUuid} 下...`);
                    try {
                        const created = await createPageOnPlatform(catalogUuid, path.basename(targetPath), cookieString);
                        if (created !== '') {
                            pushUuid = created;
                            console.log(`  ✓ 平台已建页: ${created}（本地 uuid 之后回写）`);
                        } else {
                            console.warn('  ⚠ 平台建页失败（返回里没有 uuid），继续按原 uuid 推送');
                        }
                    } catch (error) {
                        console.warn(`  ⚠ 平台建页失败：${error.message}`);
                    }
                }
            } else {
                console.log('✓ 平台已有这一页，直接推内容');
            }
        }

        // 步骤 3: 准备页面（合并 html/css/js 到 page.json）
        console.log('');
        console.log('[3/5] 准备页面...');

        tempDir = path.join(projectDir, `.temp_page_push_${Date.now()}`);
        fs.mkdirSync(tempDir, { recursive: true });

        // 创建临时 pages 目录
        const tempPagesDir = path.join(tempDir, 'pages');
        fs.mkdirSync(tempPagesDir, { recursive: true });

        // 复制并准备页面
        function copyAndPreparePage(srcPageDir, destPageDir, relativePath, uuidOverride, fromUuid) {
            if (!fs.existsSync(srcPageDir)) return;

            fs.mkdirSync(destPageDir, { recursive: true });

            const pageJsonPath = path.join(srcPageDir, 'page.json');
            const htmlFile = path.join(srcPageDir, 'index.html');
            const cssFile = path.join(srcPageDir, 'page.css');
            const jsFile = path.join(srcPageDir, 'page.js');

            console.log(`  准备页面: ${relativePath}`);

            // 读取并合并到 pageData
            const pageData = utils.readJsonFile(pageJsonPath);

            /* 平台给了新 uuid（新建页）时，zip 里也要用平台 uuid，否则 import 还是找不到。 */
            const retarget = typeof uuidOverride === 'string' && uuidOverride !== '' && uuidOverride !== fromUuid;
            const swapId = (text) => {
                if (retarget !== true || typeof fromUuid !== 'string' || fromUuid === '') return text;
                return text.split(fromUuid).join(uuidOverride);
            };
            if (retarget === true) pageData.uuid = uuidOverride;

            if (fs.existsSync(htmlFile)) {
                pageData.html = swapId(fs.readFileSync(htmlFile, 'utf-8'));
            }
            if (fs.existsSync(cssFile)) {
                pageData.css = swapId(fs.readFileSync(cssFile, 'utf-8'));
            }
            if (fs.existsSync(jsFile)) {
                pageData.javascript = swapId(fs.readFileSync(jsFile, 'utf-8'));
            }

            // 写入合并后的 page.json
            fs.writeFileSync(path.join(destPageDir, 'page.json'), JSON.stringify(pageData, null, 2), 'utf-8');
        }

        // 递归复制目录下的所有页面
        function copyAllPages(srcDir, destDir, relativePath = '') {
            if (!fs.existsSync(srcDir)) return;

            const items = fs.readdirSync(srcDir);
            for (const item of items) {
                const srcItemPath = path.join(srcDir, item);
                const destItemPath = path.join(destDir, item);
                const stat = fs.statSync(srcItemPath);

                if (stat.isDirectory()) {
                    const pageJsonPath = path.join(srcItemPath, 'page.json');
                    const currentRelativePath = relativePath ? `${relativePath}/${item}` : item;

                    if (fs.existsSync(pageJsonPath)) {
                        // 这是一个页面目录，复制并准备
                        copyAndPreparePage(srcItemPath, destItemPath, currentRelativePath);
                    }

                    // 递归处理子目录
                    copyAllPages(srcItemPath, destItemPath, currentRelativePath);
                }
            }
        }

        // 检查目标路径是否直接是一个页面目录（有 page.json）
        const targetPageJsonPath = path.join(targetPath, 'page.json');
        if (fs.existsSync(targetPageJsonPath)) {
            // targetPath 直接是一个页面目录

            /*
                平台 page-import 只处理 zip 根层的页面目录。
                实测（客户环境）：zip 里放「需求管理-试例/page.json + 需求管理-试例/测试2/page.json」
                时，平台返回 {new:0, updated:1} —— 只更新了根层那条目录记录，嵌套的页面被忽略。
                所以这里把单个页面平铺到根层，先保证平台能建出来；父目录怎么挂，
                等确认平台的挂载参数再补（下面会打印父目录 uuid，方便对照）。
            */
            const pageDirName = path.basename(targetPath);
            const destPageDir = path.join(tempPagesDir, pageDirName);
            /* 平台新建过的话，pushUuid 与本地 uuid 不同，zip 里要换成平台的。 */
            copyAndPreparePage(targetPath, destPageDir, pageDirName, pushUuid, localUuid);

            // 如果是目录（dir: true），递归复制所有子页面（同样平铺，平台只认根层）
            const targetPageData = utils.readJsonFile(targetPageJsonPath);
            if (targetPageData.dir === true) {
                copyAllPages(targetPath, tempPagesDir);
            }
        } else {
            // targetPath 是 pages 目录或普通目录，需要遍历
            copyAllPages(targetPath, tempPagesDir);
        }
        console.log('✓ 页面准备完成');

        function printDir(dir, prefix = '') {
            if (!fs.existsSync(dir)) return;
            const items = fs.readdirSync(dir);
            for (const item of items) {
                const itemPath = path.join(dir, item);
                const stat = fs.statSync(itemPath);
                if (stat.isDirectory()) {
                    console.log(`  ${prefix}${item}/`);
                    printDir(itemPath, prefix + '  ');
                } else {
                    const size = stat.size;
                    console.log(`  ${prefix}${item} (${size} bytes)`);
                }
            }
        }
        printDir(tempPagesDir);

        /* 诊断用：单个页面推送时把父目录 uuid 也打出来，方便对照平台树。 */
        if (targetUuid !== undefined && String(targetUuid) !== '') {
            const parentJsonPath = path.join(path.dirname(targetPath), 'page.json');
            if (fs.existsSync(parentJsonPath)) {
                const parentData = utils.readJsonFile(parentJsonPath);
                console.log('  父目录 uuid: ' + String((parentData && parentData.uuid) || '（无）'));
            }
        }

        // 步骤 4: 打包为 ZIP
        console.log('');
        console.log('[4/5] 打包页面...');

        tempZipPath = path.join(projectDir, `.temp-push-page-${Date.now()}.zip`);
        await createZip(tempPagesDir, tempZipPath);

        const fileSize = fs.statSync(tempZipPath).size;
        const fileSizeStr = fileSize > 1024 * 1024
            ? `${(fileSize / 1024 / 1024).toFixed(2)} MB`
            : `${(fileSize / 1024).toFixed(2)} KB`;
        console.log(`✓ 已打包: ${fileSizeStr}`);

        // 步骤 5: 上传到服务器
        console.log('');
        console.log('[5/5] 上传到服务器...');

        const importUrl = `${SERVER_URL}/youyaboot-admin/magicalcoder/user/project/page-import?projectUuid=${PROJECT_UUID}&pageUuid=${pushUuid || ''}`;

        // 上传（会话失效时自动重新登录并重试一次）
        const uploadOnce = async () => {
            const formData = new (utils.loadDep('form-data'))();
            formData.append('file', fs.createReadStream(tempZipPath));

            const resp = await axios.post(importUrl, formData, {
                headers: {
                    ...formData.getHeaders(),
                    'Cookie': cookieString
                },
                /* 上传大包给 5 分钟：同样是「连续 5 分钟没动静」才失败，传输中不受影响。 */
                timeout: 300000
            });
            return resp.data;
        };

        const isUploadOk = (r) => !!(r && (r.code === 0 || r.flag === true));

        let result = await uploadOnce();
        if (!isUploadOk(result)) {
            const msg = String((result && result.msg) || '');
            const sessionExpired = !!(result && (
                result.code === -2 ||
                msg.includes('业务异常[-2]') ||
                msg.includes('登录已超时')
            ));
            if (sessionExpired) {
                console.log('⚠ 会话已失效，重新登录后重试...');
                try {
                    cookieString = await loginForPagePush();
                } catch (error) {
                    console.error(`✗ 重新登录失败: ${error.message}`);
                    process.exit(1);
                }
                result = await uploadOnce();
            }
        }

        /*
            清理放到「判定上传结果」之后，且吞掉清理错误：
            原来先 unlink 再判结果，文件被占用/已不存在时 unlink 抛错，直接跳进
            catch 报「推送失败」—— 线上其实已经更新了，用户会以为是失败又推一遍。
        */
        try {
            fs.unlinkSync(tempZipPath);
        } catch { /* 删不掉留着，下次跑再清 */ }
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch { /* 同上 */ }

        if (isUploadOk(result)) {
            console.log('✓ 上传成功');

            /*
                平台对 page-import 的返回有时是「code 0 但没真的落库」——
                客户反馈过新建页面推上去以后平台上没有。这里推完再查一次页面树，
                确认目标 uuid 真的在树里；不在就不写推送戳、以非 0 退出，
                免得面板显示「已推送」而平台其实没有这一页。
            */
            const verifyUuid = pushUuid !== '' ? pushUuid : String(targetUuid ?? '');
            if (verifyUuid !== '') {
                const inTree = await pageExistsInTree(verifyUuid, cookieString);
                if (inTree === false) {
                    console.warn('⚠ 平台返回成功，但页面树里找不到这一页（uuid ' + verifyUuid + '）');
                    console.warn('  平台返回: ' + JSON.stringify(result));
                    console.warn('  这一页可能被平台跳过了 —— 可在平台「页面管理」里手动新建后，用「拉取这个页面」拉下来对齐。');
                    process.exit(2);
                }
                console.log('✓ 页面树已确认');
            }

            /* 平台建页时 uuid 由平台生成，本地要跟着改，否则下次又对不上。 */
            applyPlatformUuid(targetPath, localUuid, pushUuid, projectDir);

            /* 给面板留个戳：不管是谁跑的（AI、终端、面板），推完就记一行。 */
            utils.appendPushMark('pages', targetPath);
        } else {
            console.error(`✗ 上传失败: ${(result && result.msg) || JSON.stringify(result)}`);
            process.exit(1);
        }



        console.log('');
        console.log('========================================');
        console.log('✅ 推送成功!');
        console.log('========================================');
        console.log('');
        console.log('提示: 线上的页面代码已更新');
        console.log('');

    } catch (error) {
        console.error('');
        console.error('❌ 推送失败:', error.message);

        // 清理临时目录和压缩包（失败路径也要清，否则工程目录会残留 .temp-push-page-*.zip）
        if (tempDir && fs.existsSync(tempDir)) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
        if (tempZipPath && fs.existsSync(tempZipPath)) {
            try { fs.unlinkSync(tempZipPath); } catch { /* 清理失败不掩盖原始错误 */ }
        }
        process.exit(1);
    }
}

main();
