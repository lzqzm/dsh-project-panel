#!/usr/bin/env node
/**
 * source-api-push.js - 推送 API 到线上
 *
 * 用法: node source-api-push.js [api-id]
 *
 * 参数:
 *   api-id     - API ID 或目录 ID
 *                如果是目录 ID，则推送该目录及目录下的所有 API
 *                如果是 API ID，则只推送该 API
 *
 * 示例:
 *   node source-api-push.js abc123
 *   node source-api-push.js abc123
 *
 * 环境变量:
 *   SERVER_URL   - 服务器地址 (默认: http://localhost:8080)
 *   USERNAME     - 用户名
 *   PASSWORD     - 密码
 *   PROJECT_UUID - 项目 UUID
 */

// 设置控制台编码为 UTF-8
try {
    require('child_process').execSync('chcp 65001 > nul', { stdio: 'ignore', shell: true });
} catch {
    // chcp 没有/没权限都无所谓：下面 stdout 还会再 setEncoding('utf8')，中文也照常。
}

// 设置 process.stdout 和 process.stderr 的编码
if (process.stdout && process.stdout.setEncoding) {
    process.stdout.setEncoding('utf8');
}
if (process.stderr && process.stderr.setEncoding) {
    process.stderr.setEncoding('utf8');
}

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const utils = require('./utils');
const archiver = utils.loadDep('archiver');

// 加载 .env 环境变量
utils.loadEnv();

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

const SERVER_URL = process.env.SERVER_URL || 'http://localhost:8080';
const PROJECT_UUID = process.env.PROJECT_UUID || '';
const USERNAME = process.env.USERNAME || '';
const PASSWORD = process.env.PASSWORD || '';

const apiId = process.argv[2];

// 判断是否是推送所有 API
const pushAll = apiId === '-a';

if (!pushAll && !apiId) {
    console.error('❌ 错误: 请提供 API ID 或使用 -a 推送所有 API');
    console.error('');
    console.error('用法:');
    console.error('  node source-api-push.js <api-id>   # 推送单个 API 或目录');
    console.error('  node source-api-push.js -a          # 推送所有 API');
    console.error('');
    console.error('示例:');
    console.error('  node source-api-push.js abc123');
    console.error('  node source-api-push.js -a');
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

const apisDir = path.join(projectDir, 'apis');
const cookiesFile = path.join(projectDir, '.cookies');

async function main() {
    console.log('========================================');
    console.log('  推送 API 到线上');
    console.log('========================================');
    console.log(`服务器地址: ${SERVER_URL}`);
    console.log(`项目目录:  ${projectDir}`);
    console.log(`API ID:    ${pushAll ? '(所有 API)' : apiId}`);
    console.log('========================================');
    console.log('');

    let tempDir = null;

    try {
        // 检查 apis 目录
        if (!fs.existsSync(apisDir)) {
            console.error('❌ 错误: apis 目录不存在');
            process.exit(1);
        }

        // 步骤 1: 登录
        console.log('[1/5] 登录...');
        // 密码不拼进命令行：那样会出现在进程列表里，而且密码含 " 或 $ 时还会把命令拼坏。
        // 改成 --data-binary @- 从 stdin 喂 JSON body。
        /*
            api-import 只认设计器（server）会话：拿后台管理（manager）会话去上传，
            平台会稳定返回「业务异常[-2]登录已超时，请重新登录」—— 实际是会话类型不对。
            所以这里只取 loginCandidates 里的 server 候选；不改它的全局顺序，
            其它脚本（拉取等）还要用后台会话。
        */
        const candidates = utils.loginCandidates(SERVER_URL).filter(c => c.mode === 'server');
        if (candidates.length === 0) {
            console.error('✗ 登录失败: API 推送只认设计器会话 —— 请在 .env 里填设计器账号 USERNAME / PASSWORD（ADMIN_USERNAME / ADMIN_PASSWORD 是后台管理账号，不能用来导入 API）');
            process.exit(1);
        }
        let loggedIn = false;
        let lastError = '';

        for (const cfg of candidates) {
            try {
                const loginCmd = `curl -s -c "${cookiesFile}" -X POST "${cfg.url}" -H "Content-Type: application/json" --data-binary @-`;
                const loginResponse = execSync(loginCmd, {
                    encoding: 'utf-8',
                    input: JSON.stringify(cfg.body),
                    /* 服务器挂住时别让这个脚本无限等下去。 */
                    timeout: 20000
                });

                /*
                    判定统一走 utils.isLoginOk（code 0/200 与 flag:true 都算成功）。
                    原来只认 `"code":0`，设计器登录返回 200 时会被当失败，继续用同一套
                    凭据再试，最后报「登录失败」却看不出是判定写窄了。
                */
                let data = null;
                try {
                    data = JSON.parse(String(loginResponse).trim());
                } catch {
                    data = null;
                }
                if (utils.isLoginOk(data) === true) {
                    loggedIn = true;
                    break;
                }
                lastError = String(loginResponse).slice(0, 300);
            } catch (error) {
                /* 某个候选连不上/超时，不能把整个推送带崩，记下来试下一个。 */
                lastError = error.message;
            }
        }

        if (!loggedIn) {
            console.error(`✗ 登录失败（设计器会话）: ${lastError}`);
            console.error('  · API 推送只认设计器会话 —— 请在 .env 里确认设计器账号 USERNAME / PASSWORD（ADMIN_USERNAME / ADMIN_PASSWORD 是后台管理账号，不能用来导入 API；Windows 未配 USERNAME 时会拿系统登录名去试）');
            process.exit(1);
        }
        console.log('✓ 登录成功（设计器会话）');

        // 步骤 2: 确定要推送的目标
        console.log('');
        console.log('[2/5] 确定推送目标...');

        let targetPath;
        let targetId;
        let isDirectory = false;

        if (pushAll) {
            targetPath = apisDir;
            targetId = '';
            console.log('✓ 推送模式: 所有 API');
            console.log(`✓ 目标路径: ${targetPath}`);
        } else {
            // 扫描 apis 目录找到目标
            const existingDirs = utils.scanMetaFiles(apisDir);

            // 确定是目录还是 API
            // 先检查是否是目录 ID
            const dirMeta = existingDirs.find(d => d.id == apiId || d.meta.id == apiId);
            if (dirMeta) {
                targetPath = dirMeta.dirPath;
                targetId = apiId;
                isDirectory = true;
                console.log(`✓ 找到目录: ${dirMeta.path || dirMeta.name}`);
            } else {
                // 检查是否是 API ID
                for (const dir of existingDirs) {
                    const apiSubDirs = fs.readdirSync(dir.dirPath).filter(item => {
                        const itemPath = path.join(dir.dirPath, item);
                        return fs.statSync(itemPath).isDirectory();
                    });

                    for (const apiSubDir of apiSubDirs) {
                        const apiMetaPath = path.join(dir.dirPath, apiSubDir, 'meta.json');
                        if (fs.existsSync(apiMetaPath)) {
                            try {
                                const apiMeta = utils.readJsonFile(apiMetaPath);
                                if (apiMeta.id == apiId || apiMeta.id === apiId) {
                                    targetPath = path.join(dir.dirPath, apiSubDir);
                                    targetId = apiId;
                                    console.log(`✓ 找到 API: ${dir.path || dir.name}/${apiSubDir}`);
                                    break;
                                }
                            } catch (e) {
                                // 跳过
                            }
                        }
                    }
                    if (targetPath) break;
                }
            }

            if (!targetPath) {
                console.error(`✗ 错误: 找不到 API 或目录 (id: ${apiId})`);
                process.exit(1);
            }
            console.log(`✓ 目标路径: ${targetPath}`);
        }

        // 步骤 3: 准备 API（将 script.js 合并到 meta.json）
        console.log('');
        console.log('[3/5] 准备 API...');

        tempDir = path.join(projectDir, `.temp_api_push_${Date.now()}`);
        fs.mkdirSync(tempDir, { recursive: true });

        // 创建临时 apis 目录
        const tempApisDir = path.join(tempDir, 'apis');
        fs.mkdirSync(tempApisDir, { recursive: true });

        // 复制并准备 API
        function copyAndPrepareApi(srcApiDir, destApiDir, relativePath) {
            if (!fs.existsSync(srcApiDir)) return;

            fs.mkdirSync(destApiDir, { recursive: true });

            const metaJsonPath = path.join(srcApiDir, 'meta.json');
            const scriptFile = path.join(srcApiDir, 'script.js');

            console.log(`  准备 API: ${relativePath}`);

            // 读取并合并到 metaData（走 readJsonFile：会剥 BOM）
            const metaData = utils.readJsonFile(metaJsonPath);

            if (fs.existsSync(scriptFile)) {
                metaData.script = fs.readFileSync(scriptFile, 'utf-8');
                // 同时复制 script.js 文件
                fs.copyFileSync(scriptFile, path.join(destApiDir, 'script.js'));
            }

            // 写入合并后的 meta.json
            fs.writeFileSync(path.join(destApiDir, 'meta.json'), JSON.stringify(metaData, null, 2), 'utf-8');
        }

        // 递归复制目录下的所有 API
        function copyAllApis(srcDir, destDir, relativePath = '') {
            if (!fs.existsSync(srcDir)) return;

            const items = fs.readdirSync(srcDir);
            for (const item of items) {
                const srcItemPath = path.join(srcDir, item);
                const destItemPath = path.join(destDir, item);
                const stat = fs.statSync(srcItemPath);

                if (stat.isDirectory()) {
                    const metaJsonPath = path.join(srcItemPath, 'meta.json');
                    const currentRelativePath = relativePath ? `${relativePath}/${item}` : item;

                    if (fs.existsSync(metaJsonPath)) {
                        // 这是一个 API 目录，复制并准备
                        copyAndPrepareApi(srcItemPath, destItemPath, currentRelativePath);
                    }

                    // 递归处理子目录
                    copyAllApis(srcItemPath, destItemPath, currentRelativePath);
                }
            }
        }

        // 检查目标路径是否直接是一个 API 目录（有 meta.json）
        const targetMetaJsonPath = path.join(targetPath, 'meta.json');
        if (fs.existsSync(targetMetaJsonPath)) {
            // targetPath 直接是一个 API 目录

            // 复制到 tempApisDir 下的 API 名称子目录
            const apiName = path.basename(targetPath);
            const destApiDir = path.join(tempApisDir, apiName);
            copyAndPrepareApi(targetPath, destApiDir, apiName);

            // 递归复制所有子目录和文件
            copyAllApis(targetPath, destApiDir, apiName);
        } else {
            // targetPath 是 apis 目录或普通目录，需要遍历
            copyAllApis(targetPath, tempApisDir);
        }
        console.log('✓ API 准备完成');

        // 步骤 4: 生成 api-directory.json
        console.log('');
        console.log('[4/5] 生成 api-directory.json...');

        const allDirMetas = [];
        const allApiList = [];

        function collectApiInfo(srcDir, relativePath = '') {
            if (!fs.existsSync(srcDir)) return;

            const items = fs.readdirSync(srcDir);
            for (const item of items) {
                const itemPath = path.join(srcDir, item);
                const stat = fs.statSync(itemPath);

                if (stat.isDirectory()) {
                    const metaJsonPath = path.join(itemPath, 'meta.json');

                    if (fs.existsSync(metaJsonPath)) {
                        try {
                            const metaData = utils.readJsonFile(metaJsonPath);

                            /*
                                不能只按「第几层目录」判型（见 utils.classifyApiMeta 的注释）：
                                API 直接放在 apis/ 下会被当成目录推丢，多一层分组目录又会被当成 API。
                            */
                            if (utils.classifyApiMeta(metaData) === 'api') {
                                allApiList.push(metaData);
                            } else {
                                allDirMetas.push(metaData);
                            }
                        } catch (e) {
                            // 跳过
                        }
                    }

                    const currentRelativePath = relativePath ? `${relativePath}/${item}` : item;
                    collectApiInfo(itemPath, currentRelativePath);
                }
            }
        }

        collectApiInfo(tempApisDir);

        const apiDirectory = {
            directories: allDirMetas,
            apiInfos: allApiList,
            deleteOld: false,
            projectId: null
        };

        fs.writeFileSync(
            path.join(tempApisDir, 'api-directory.json'),
            JSON.stringify(apiDirectory, null, 2),
            'utf-8'
        );

        console.log(`✓ 已生成 api-directory.json: ${allDirMetas.length} 个目录, ${allApiList.length} 个 API`);

        // 步骤 5: 打包为 ZIP
        console.log('');
        console.log('[5/5] 打包 API...');

        const tempZipPath = path.join(projectDir, `.temp-push-api-${Date.now()}.zip`);
        await createZip(tempApisDir, tempZipPath);

        const fileSize = fs.statSync(tempZipPath).size;
        const fileSizeStr = fileSize > 1024 * 1024
            ? `${(fileSize / 1024 / 1024).toFixed(2)} MB`
            : `${(fileSize / 1024).toFixed(2)} KB`;
        console.log(`✓ 已打包: ${fileSizeStr}`);

        // 步骤 5: 上传到服务器
        console.log('');
        console.log('[5/5] 上传到服务器...');

        const importUrl = `${SERVER_URL}/youyaboot-admin/magicalcoder/user/project/api-import?projectUuid=${PROJECT_UUID}&apiId=${targetId || ''}`;

        // 使用 curl 上传文件（--max-time 兜住大包/网络卡住的情况）
        const uploadCmd = `curl -s --max-time 300 -b "${cookiesFile}" -X POST "${importUrl}" -F "file=@${tempZipPath}"`;
        /* curl 自己带 --max-time，这里再兜一层：超时直接抛错，不会让面板以为脚本还活着。 */
        const uploadResponse = execSync(uploadCmd, { encoding: 'utf-8', timeout: 360000 });

        try {
            const result = JSON.parse(uploadResponse);
            if (result.code === 0) {
                console.log('✓ 上传成功');
                /* 给面板留个戳：不管是谁跑的（AI、终端、面板），推完就记一行。 */
                utils.appendPushMark('apis', targetPath);
            } else {
                console.error(`✗ 上传失败: ${result.msg || uploadResponse}`);
                process.exit(1);
            }
        } catch (e) {
            console.error(`✗ 上传失败: ${uploadResponse}`);
            process.exit(1);
        }

        /*
            清理放在「确认上传成功」之后，而且自己吞错误：
            原来先 unlink 再判结果，文件被占用时会抛 EPERM，直接跳进 catch 报
            「推送失败」—— 实际上线上已经传上去了。临时文件删不掉不影响结果。
        */
        try {
            fs.unlinkSync(tempZipPath);
        } catch { /* 删不掉留着，下次跑会再清 */ }
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch { /* 同上 */ }

        // 清理 cookies（删不掉也不影响已经成功的结果）
        if (fs.existsSync(cookiesFile)) {
            try {
                fs.unlinkSync(cookiesFile);
            } catch { /* 忽略 */ }
        }

        console.log('');
        console.log('========================================');
        console.log('✅ 推送成功!');
        console.log('========================================');
        console.log('');
        console.log('提示: 线上 API 已更新');
        console.log('');

    } catch (error) {
        console.error('');
        console.error('❌ 推送失败:', error.message);

        // 清理临时目录
        if (tempDir && fs.existsSync(tempDir)) {
            try {
                fs.rmSync(tempDir, { recursive: true, force: true });
            } catch { /* 清理失败不该盖掉真正的错误 */ }
        }

        if (fs.existsSync(cookiesFile)) {
            try {
                fs.unlinkSync(cookiesFile);
            } catch { /* 同上 */ }
        }
        process.exit(1);
    }
}

main();
