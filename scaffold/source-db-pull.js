#!/usr/bin/env node
/**
 * source-db-pull.js - 从线上拉取数据库配置（完全覆盖本地）
 *
 * 用法: node source-db-pull.js [project_uuid]
 *
 * 环境变量:
 *   SERVER_URL   - 服务器地址 (默认: http://localhost:8080)
 *   USERNAME     - 用户名
 *   PASSWORD     - 密码
 *
 * 示例:
 *   node source-db-pull.js aaaabbbbccccddddeeeeffff00001111
 */

const fs = require('fs');
const path = require('path');
const utils = require('./utils');
const axios = utils.loadDep('axios');
const unzipper = utils.loadDep('unzipper');

// 加载 .env（统一走 utils，别在这里再抄一份 —— CRLF 的坑只需要在 utils 里修一次）
utils.loadEnv();

const SERVER_URL = process.env.SERVER_URL || 'http://localhost:8080';
const PROJECT_UUID = process.argv[2] || process.env.PROJECT_UUID || '';
const USERNAME = process.env.USERNAME || '';
const PASSWORD = process.env.PASSWORD || '';

if (!PROJECT_UUID) {
    console.error('❌ 错误: 请提供项目UUID或配置 .env 中的 PROJECT_UUID');
    console.error('');
    console.error('用法:');
    console.error('  node source-db-pull.js <project_uuid>');
    console.error('  或在 .env 中配置 PROJECT_UUID 后直接运行:');
    console.error('  node source-db-pull.js');
    process.exit(1);
}

const OUTPUT_DIR = utils.resolveProjectDir(PROJECT_UUID);
const DATABASES_DIR = path.join(OUTPUT_DIR, 'databases');

// Cookie 存储
let cookieString = '';

async function login() {
    console.log('[1/4] 登录获取授权...');
    // 后台管理登录优先（多数业务接口认它的会话），那对凭据不对时接着试业务账号登录。
    const candidates = utils.loginCandidates(SERVER_URL);
    let lastError = '';

    for (const cfg of candidates) {
        try {
            const response = await axios.post(cfg.url, cfg.body, {
                headers: {
                    'Content-Type': 'application/json'
                },
                /* 30 秒内一个字节都没回来就当失败，别让脚本无限挂着。 */
                timeout: 30000
            });

            // 从响应头中提取 cookie
            const setCookie = response.headers['set-cookie'];
            if (setCookie && Array.isArray(setCookie)) {
                cookieString = setCookie.map(c => c.split(';')[0]).join('; ');
            }

            if (utils.isLoginOk(response.data)) {
                if (cfg.mode === 'server' && candidates.length > 1) {
                    console.log('  · 后台账号登录没通过，已改用业务账号登录');
                }
                console.log('✓ 登录成功');
                return true;
            }
            lastError = JSON.stringify(response.data);
        } catch (error) {
            lastError = error.message;
        }
    }

    console.error(`✗ 登录失败: ${lastError}`);
    return false;
}

async function downloadProject() {
    console.log('');
    console.log('[2/4] 从服务器下载项目...');

    const zipPath = path.join(OUTPUT_DIR, `.temp-db-${Date.now()}.zip`);
    // 下载完整项目（包含 database）
    const downloadUrl = `${SERVER_URL}/youyaboot-admin/magicalcoder/user/project/local-export?projectUuid=${PROJECT_UUID}&includeTypes=database`;

    console.log(`下载URL: ${downloadUrl}`);

    try {
        const response = await axios({
            method: 'get',
            url: downloadUrl,
            headers: {
                'Cookie': cookieString
            },
            responseType: 'arraybuffer',
            /* 同 page-pull：连续 120 秒没有数据才失败，持续传输的大包不受影响。 */
            timeout: 120000
        });

        if (!response.data || response.data.length === 0) {
            console.error('✗ 下载失败: 返回为空');
            return null;
        }

        fs.writeFileSync(zipPath, response.data);

        const fileSize = response.data.length;
        const fileSizeStr = fileSize > 1024 * 1024
            ? `${(fileSize / 1024 / 1024).toFixed(2)} MB`
            : `${(fileSize / 1024).toFixed(2)} KB`;
        console.log(`✓ 项目已下载: ${fileSizeStr}`);
        return zipPath;
    } catch (error) {
        console.error(`✗ 下载失败: ${error.message}`);
        return null;
    }
}

async function extractAndProcessDatabases(zipPath) {
    console.log('');
    console.log('[3/4] 解压并处理数据库配置...');

    const extractDir = path.join(OUTPUT_DIR, `.temp-extract-db-${Date.now()}`);

    try {
        fs.mkdirSync(extractDir, { recursive: true });

        // 使用 unzipper 解压
        const pendingEntries = [];
        let skippedEntries = 0;

        await new Promise((resolve, reject) => {
            fs.createReadStream(zipPath)
                .pipe(unzipper.Parse())
                .on('entry', (entry) => {
                    /*
                        压缩包里可能存在 `../` 或绝对路径的条目：直接拼会写到输出目录外面去。
                        解不出安全路径的条目一律丢弃，并计数告警。
                    */
                    const filePath = utils.safeJoin(extractDir, entry.path);
                    if (filePath === null) {
                        skippedEntries += 1;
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

                        pendingEntries.push(new Promise((res) => {
                            writeStream.on('finish', res);
                            writeStream.on('error', res);
                        }));
                    }
                })
                .on('close', async () => {
                    await Promise.all(pendingEntries);
                    resolve();
                })
                .on('error', reject);
        });

        if (skippedEntries > 0) {
            console.log(`  ⚠ 跳过了 ${skippedEntries} 个越界的压缩包条目`);
        }

        // 查找解压后的 databases 目录
        let onlineDatabasesDir = null;

        // 先在根目录查找 databases
        const rootItems = fs.readdirSync(extractDir);
        for (const item of rootItems) {
            const itemPath = path.join(extractDir, item);
            if (fs.statSync(itemPath).isDirectory() && item === 'databases') {
                onlineDatabasesDir = itemPath;
                break;
            }
        }

        // 如果根目录没有，在子目录中查找
        if (!onlineDatabasesDir) {
            for (const item of rootItems) {
                const itemPath = path.join(extractDir, item);
                if (fs.statSync(itemPath).isDirectory()) {
                    const subItems = fs.readdirSync(itemPath);
                    for (const subItem of subItems) {
                        const subPath = path.join(itemPath, subItem);
                        if (fs.statSync(subPath).isDirectory() && subItem === 'databases') {
                            onlineDatabasesDir = subPath;
                            break;
                        }
                    }
                }
                if (onlineDatabasesDir) break;
            }
        }

        if (!onlineDatabasesDir) {
            console.error('✗ 服务端返回的包里没有 databases 目录，本地数据库配置未改动');
            return false;
        }

        // 先把清单完整解析出来，再决定要不要动本地目录
        const tempProcessed = await processDatabasesJson(onlineDatabasesDir);

        if (tempProcessed.length === 0) {
            /*
                以前这里先删本地 databases 再写：清单为空时本地表结构被清空，循环一次都不执行，
                还打印「处理完成」。现在清单为空直接中止，本地一个文件都不动。
            */
            console.error('✗ 服务端返回的数据库配置为空（或全部解析失败），本地数据库配置未改动');
            return false;
        }

        // 删除旧的 databases 目录
        if (fs.existsSync(DATABASES_DIR)) {
            await deleteDirectoryRecursive(DATABASES_DIR);
        }

        // 重新创建并写入新的结构
        fs.mkdirSync(DATABASES_DIR, { recursive: true });
        for (const { dbName, tables } of tempProcessed) {
            /* 库名 / 表名来自服务端 JSON，带 `..` 或斜杠的同样不能拼出 DATABASES_DIR。 */
            const dbSubDir = utils.safeJoin(DATABASES_DIR, dbName);
            if (dbSubDir === null) {
                console.error(`✗ 跳过越界的库名: ${dbName}`);
                continue;
            }
            fs.mkdirSync(dbSubDir, { recursive: true });
            for (const { tableName, tableData } of tables) {
                const tableFilePath = utils.safeJoin(dbSubDir, `${tableName}.json`);
                if (tableFilePath === null) {
                    console.error(`✗ 跳过越界的表名: ${tableName}`);
                    continue;
                }
                fs.writeFileSync(tableFilePath, JSON.stringify(tableData, null, 2), 'utf-8');
            }
        }
        console.log(`✓ 处理了 ${tempProcessed.length} 个数据库配置`);
        console.log(`✓ 生成了 ${tempProcessed.reduce((sum, db) => sum + db.tables.length, 0)} 个表文件`);

        // 清理临时目录
        await deleteDirectoryRecursive(extractDir);

        console.log('✓ 处理完成');
        return true;
    } catch (error) {
        console.error(`✗ 处理失败: ${error.message}`);
        try {
            if (fs.existsSync(extractDir)) await deleteDirectoryRecursive(extractDir);
        } catch { /* 清理失败不影响结果 */ }
        return false;
    }
}

async function deleteDirectoryRecursive(dirPath) {
    if (!fs.existsSync(dirPath)) {
        return;
    }

    const items = fs.readdirSync(dirPath);
    for (const item of items) {
        const itemPath = path.join(dirPath, item);
        const stat = fs.statSync(itemPath);

        if (stat.isDirectory()) {
            await deleteDirectoryRecursive(itemPath);
        } else {
            fs.unlinkSync(itemPath);
        }
    }

    fs.rmdirSync(dirPath);
}

async function processDatabasesJson(databasesDir) {
    if (!fs.existsSync(databasesDir)) {
        return [];
    }

    const items = fs.readdirSync(databasesDir);
    const processed = [];

    for (const item of items) {
        const itemPath = path.join(databasesDir, item);

        if (path.extname(item) === '.json') {
            try {
                const dbData = utils.readJsonFile(itemPath);

                const dbName = dbData.name || path.basename(item, '.json');
                const tables = [];

                if (dbData.children && Array.isArray(dbData.children)) {
                    for (const child of dbData.children) {
                        const tableName = child.name || child.uuid;
                        tables.push({ tableName, tableData: child });
                    }
                }

                processed.push({ dbName, tables });
            } catch (error) {
                console.log(`  ⚠ 跳过无效数据库配置: ${item}`);
            }
        }
    }

    return processed;
}

async function main() {
    console.log('========================================');
    console.log('  拉取数据库配置 (完全覆盖本地)');
    console.log('========================================');
    console.log(`服务器地址: ${SERVER_URL}`);
    console.log(`项目UUID:  ${PROJECT_UUID}`);
    console.log(`输出目录:  ${OUTPUT_DIR}`);
    console.log('========================================');
    console.log('');

    try {
        // 确保目录存在
        if (!fs.existsSync(OUTPUT_DIR)) {
            fs.mkdirSync(OUTPUT_DIR, { recursive: true });
        }

        // 步骤 1: 登录
        const loginSuccess = await login();
        if (!loginSuccess) {
            process.exit(1);
        }

        // 步骤 2: 下载项目
        const zipPath = await downloadProject();
        if (!zipPath) {
            process.exit(1);
        }

        // 步骤 3: 解压并处理
        const success = await extractAndProcessDatabases(zipPath);
        if (!success) {
            if (fs.existsSync(zipPath)) {
                fs.unlinkSync(zipPath);
            }
            process.exit(1);
        }

        // 步骤 4: 清理 ZIP 文件
        if (fs.existsSync(zipPath)) {
            fs.unlinkSync(zipPath);
        }

        /*
            整片覆盖戳：databases 每次都是整片删掉按服务端重建，走到这里这一片
            已经是线上那一版了。面板据此整片重记成已推送 —— 不再按文件区分
            「新增 / 改过」。
        */
        if (fs.existsSync(DATABASES_DIR)) {
            utils.appendSyncScope('databases', DATABASES_DIR);
        }

        console.log('');
        console.log('========================================');
        console.log('✅ 拉取成功!');
        console.log('========================================');
        console.log('');
        console.log(`数据库配置已保存到: ${DATABASES_DIR}`);
        console.log('');

    } catch (error) {
        console.error('');
        console.error('❌ 执行出错:', error.message);
        process.exit(1);
    }
}

main();
