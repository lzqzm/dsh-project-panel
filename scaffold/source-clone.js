#!/usr/bin/env node
/**
 * source-clone.js - 从低代码平台拉取项目，生成项目目录
 *
 * 用法: node source-clone.js [project_uuid]
 *
 * 环境变量:
 *   SERVER_URL      - 服务器地址 (默认: http://localhost:8080)
 *   USERNAME       - 用户名
 *   PASSWORD       - 密码
 *   PULL_FILE      - 指定要拉取的文件类型（JSON数组格式）
 *                    可选值: 'page', 'api', 'database'
 *                    示例: PULL_FILE=[ 'page', 'api', 'database']
 *                    默认: 全部类型
 *
 * 示例:
 *   # 拉取所有文件
 *   node source-clone.js aaaabbbbccccddddeeeeffff00001111
 *
 *   # 只拉取页面
 *   # 在 .env 中配置: PULL_FILE=[ 'page']
 *   node source-clone.js aaaabbbbccccddddeeeeffff00001111
 *
 *   # 只拉取页面和API
 *   # 在 .env 中配置: PULL_FILE=[ 'page', 'api']
 *   node source-clone.js aaaabbbbccccddddeeeeffff00001111
 */

const { execFileSync } = require('child_process');
const path = require('path');
const utils = require('./utils');

// 加载 .env（统一走 utils：CRLF 行尾的坑只需要在 utils 里修一次）
//
// 注意：这里必须是**强制覆盖** —— Windows 自带一个 USERNAME 环境变量（当前登录账户名），
// 写成 if (!process.env[key]) 的话 .env 里的登录名会被它顶掉。
utils.loadEnv();

const PROJECT_UUID = process.argv[2] || process.env.PROJECT_UUID || '';

if (!PROJECT_UUID) {
    console.error('❌ 错误: 请提供项目UUID或配置 .env 中的 PROJECT_UUID');
    console.error('');
    console.error('用法:');
    console.error('  node source-clone.js <project_uuid>');
    console.error('  或在 .env 中配置 PROJECT_UUID 后直接运行:');
    console.error('  node source-clone.js');
    process.exit(1);
}

// 解析 PULL_FILE 配置，默认为全部类型
let PULL_FILE = ['page', 'api', 'database'];
if (process.env.PULL_FILE) {
    try {
        const envValue = process.env.PULL_FILE.trim();
        // 尝试使用 JSON.parse 解析（支持双引号）
        if (envValue.startsWith('[')) {
            try {
                const parsed = JSON.parse(envValue);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    PULL_FILE = parsed;
                }
            } catch (e) {
                // JSON 解析失败，尝试手动解析单引号格式
                const match = envValue.match(/\[([^\]]+)\]/);
                if (match) {
                    const items = match[1].split(',').map(s => {
                        s = s.trim();
                        // 移除单引号或双引号
                        s = s.replace(/^['"]|['"]$/g, '');
                        return s.trim();
                    }).filter(s => s);
                    if (items.length > 0) {
                        PULL_FILE = items;
                    }
                }
            }
        } else if (envValue.includes(',')) {
            // 支持逗号分隔的格式: page,api,database
            PULL_FILE = envValue.split(',').map(s => s.trim()).filter(s => s);
        }
    } catch (error) {
        console.warn('⚠ PULL_FILE 配置格式错误，使用默认值');
    }
}

function runScript(scriptName, args = []) {
    const scriptPath = path.join(__dirname, scriptName);

    console.log(`  执行: node ${scriptName} ${args.join(' ')}`);
    console.log('');

    try {
        /*
            用 process.execPath 起子进程：PATH 里的 `node` 指向哪个版本不确定（客户机器上
            可能压根没有 node，桌面端用的是内置的那份）。execFileSync 直接传数组，文件名
            带空格也不用拼引号。
        */
        execFileSync(process.execPath, [scriptPath, ...args], {
            stdio: 'inherit',
            cwd: __dirname,
            /* 单个子脚本挂死（服务器不回包、curl 卡住）时别让整次克隆永远停在「执行中」。 */
            timeout: 30 * 60 * 1000
        });
        console.log('');
        return true;
    } catch (error) {
        console.error(`✗ ${scriptName} 执行失败`);
        return false;
    }
}

async function main() {
    console.log('========================================');
    console.log('  MagicalCoder Source Pull (Node.js)');
    console.log('========================================');
    console.log(`项目UUID:  ${PROJECT_UUID}`);
    // 只打印真会拉的：PULL_FILE 里没实现的类型（比如 component）以前照样列出来，
    // 看着像拉了，其实被静默跳过。
    const PULL_SUPPORTED = ['page', 'api', 'database'];
    const pullWanted = PULL_FILE.filter(t => PULL_SUPPORTED.includes(t));
    const pullIgnored = PULL_FILE.filter(t => PULL_SUPPORTED.includes(t) === false);
    console.log(`拉取类型:  ${pullWanted.join(', ')}`);
    if (pullIgnored.length > 0) {
        console.log(`⚠ 忽略:    ${pullIgnored.join(', ')}（这个脚本只拉 ${PULL_SUPPORTED.join(' / ')}）`);
    }
    console.log('========================================');
    console.log('');

    let allSuccess = true;
    // 拉取数据库
    if (PULL_FILE.includes('database')) {
        console.log('[3/?] 拉取数据库配置...');
        if (!runScript('source-db-pull.js', [PROJECT_UUID])) {
            allSuccess = false;
        }
    }
    // 拉取 API
    if (PULL_FILE.includes('api')) {
        console.log('[1/?] 拉取 API...');
        if (!runScript('source-api-pull.js', ['-a'])) {
            allSuccess = false;
        }
    }

    // 拉取页面
    if (PULL_FILE.includes('page')) {
        console.log('[2/?] 拉取页面...');
        if (!runScript('source-page-pull.js', ['-a'])) {
            allSuccess = false;
        }
    }

    console.log('========================================');
    if (allSuccess) {
        /*
            整工程覆盖戳：克隆的含义是「以云端为主，这一整个工程目录整体换了一遍」。
            三个子脚本各自写了自己那片的整片戳，这里再加一条工程根级别的，把
            「一次克隆 = 一个整体」记清楚，也兜住将来新增的 zone。

            只有三种都拉、且都成功时才写：PULL_FILE 只配了 page 的话，apis /
            databases 这次根本没动过，本地可能还留着没推的改动 —— 一条工程根的
            整片戳会把那两片也记成已推送，等于替用户把真改动抹平。
        */
        const pulledAllZones = PULL_SUPPORTED.every((type) => PULL_FILE.includes(type));
        if (pulledAllZones) {
            try {
                const projectDir = utils.resolveProjectDir(PROJECT_UUID, { create: false });
                if (projectDir) utils.appendSyncScope('*', projectDir);
            } catch (e) { /* 记账失败不影响拉取结果 */ }
        }
        console.log('✅ 拉取成功!');
    } else {
        console.log('⚠ 部分拉取失败，请检查上面的错误信息');
        /* 面板按退出码判成败：只要有一片没拉到，就不能算成功。 */
        process.exitCode = 1;
    }
    console.log('========================================');
}

main();
