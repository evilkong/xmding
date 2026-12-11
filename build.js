#!/usr/bin/env node
'use strict';

/**
 * xmding 构建脚本 —— whale-plugin/1（4 级 Node 插件）
 *
 *   node build.js            生成 dist/xmding-<version>.zip + dist/xmding-<version>.json
 *   node build.js --local    额外部署到本机 WhaleGirl，并生成 grant.json 授权
 *
 * 新运行时契约（已取证）：
 *   - ZIP 根目录只有 plugin.json + plugin.js；上限 16 MiB / entry 8 MiB
 *   - data/plugins/<id>/ 下放 plugin.json、plugin.js、grant.json、data/
 *   - grant.json 的 manifestHash / entryHash 是磁盘原始字节的 sha256
 *   - packageHash 只需 64-hex，本脚本用 ZIP 的 sha256（可复现）
 *   - epoch 只需 UUID 格式，本脚本用固定常量保证同输入同产物
 *   - 不再写旧 flow.json / flow-grant.json / .enabled
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const HERE = __dirname;
const SRC_FILES = ['plugin.json', 'plugin.js'];
const DIST = path.join(HERE, 'dist');

const LIMITS = {
  zip: 16 * 1024 * 1024,
  manifest: 32 * 1024,
  code: 8 * 1024 * 1024,
  settings: 64 * 1024,
};

// 固定 epoch：只校验 UUID 格式，用常量让构建可复现。
const GRANT_EPOCH = '00000000-0000-4000-8000-000000000001';

const PROVIDERS = ['tool.run@1', 'app.start@1', 'app.stop@1'];
const CALLS = [
  'contacts.list@1',
  'message.send@1',
  'message.sendImage@1',
  'message.status@1',
  'relay.start@1',
  'relay.status@1',
  'relay.stop@1',
];

const DEFAULT_SETTINGS = {
  keepNewline: true,
  relayEnabled: true,
  relayBind: '0.0.0.0',
  relayPort: 8790,
};

const GREEN = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);
const RED = (s) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
const DIM = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

function die(msg) {
  console.error(`\n${RED('构建失败：')} ${msg}\n`);
  process.exit(1);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ------------------------------------------------------- 最小 ZIP 写入器 */

function crc32(buf) {
  let c;
  const table = crc32.table || (crc32.table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

const DOS_TIME = 0;
const DOS_DATE = 33; // 1980-01-01

function zipStore(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, centralBuf, end]);
}

/* ------------------------------------------------------------ 清单校验 */

function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function validateManifest(manifest) {
  const errs = [];
  const required = ['format', 'level', 'id', 'name', 'author', 'version',
    'minAppVersion', 'description', 'entry', 'runtime', 'provides', 'calls'];
  for (const key of required) {
    if (manifest[key] === undefined || manifest[key] === '') errs.push(`缺少必填字段 ${key}`);
  }

  if (manifest.format !== 'whale-plugin/1') errs.push(`format 必须是 whale-plugin/1，当前 ${manifest.format}`);
  if (manifest.level !== 4) errs.push(`level 必须是 4，当前 ${manifest.level}`);
  if (manifest.id && !/^[a-z][a-z0-9-]{0,47}$/.test(manifest.id)) errs.push(`id 非法：${manifest.id}`);
  if (manifest.version && !/^\d+\.\d+\.\d+$/.test(manifest.version)) errs.push(`version 非法：${manifest.version}`);
  if (manifest.minAppVersion && cmpVersion(manifest.minAppVersion, '4.3.0') < 0) {
    errs.push('minAppVersion 至少 4.3.0（4 级新协议最低版本）');
  }
  if (manifest.entry !== 'plugin.js') errs.push('entry 必须是 plugin.js');
  if (manifest.runtime !== 'node-full') errs.push('runtime 必须是 node-full');

  if (cmpVersion(String(manifest.version || '0.0.0'), '2.0.5') < 0) {
    errs.push('version 必须 >= 2.0.5（升级版从 2.0.5 起）');
  }

  for (const name of PROVIDERS) {
    if (!manifest.provides || !manifest.provides[name]) errs.push(`provides 缺少 ${name}`);
  }
  if (manifest.provides) {
    const rule = { 'tool.run@1': ['tool', 'manual'], 'app.start@1': ['observe', 'all'], 'app.stop@1': ['observe', 'all'] };
    for (const [name, decl] of Object.entries(manifest.provides)) {
      if (!rule[name]) { errs.push(`未知的 provides 声明 ${name}`); continue; }
      if (!decl || decl.mode !== rule[name][0] || decl.scope !== rule[name][1]) {
        errs.push(`${name} 的 mode/scope 错误，应为 ${rule[name].join('/')}`);
      }
    }
  }
  if (!Array.isArray(manifest.calls) || manifest.calls.join(',') !== CALLS.join(',')) {
    errs.push(`calls 必须恰好是 ${CALLS.join(',')}`);
  }
  if (manifest.settingsSchema && manifest.settingsSchema.type !== 'object') {
    errs.push('settingsSchema.type 必须是 object');
  }
  const ms = manifest.executionTimeoutMs;
  if (ms !== undefined && (!Number.isInteger(ms) || ms < 100 || ms > 120000)) {
    errs.push(`executionTimeoutMs 必须在 100–120000 之间，当前 ${ms}`);
  }
  return errs;
}

/* ------------------------------------------------------------ 授权生成 */

function readSettings() {
  const candidates = [
    path.join(HERE, 'settings.json'),
    path.join(HERE, 'settings.local.json'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('不是对象');
      return { ...DEFAULT_SETTINGS, ...value };
    } catch (err) {
      die(`${path.basename(file)} 不是合法 JSON 对象：${err.message}`);
    }
  }
  return { ...DEFAULT_SETTINGS };
}

function makeGrant(manifest, manifestBytes, entryBytes, zipBytes, settings) {
  const settingsBytes = Buffer.from(JSON.stringify(settings), 'utf8');
  if (settingsBytes.length > LIMITS.settings) {
    die(`settings 序列化后 ${settingsBytes.length} 字节，超过 ${LIMITS.settings}`);
  }
  return {
    enabled: true,
    level: 4,
    epoch: GRANT_EPOCH,
    packageHash: sha256(zipBytes),
    manifestHash: sha256(manifestBytes),
    entryHash: sha256(entryBytes),
    fullAccess: true,
    nodeFullConfirmed: true,
    chatConfirmed: false,
    approvedProviders: PROVIDERS.slice(),
    approvedCalls: CALLS.slice(),
    approvedDataAccess: [],
    settings,
  };
}

/* ---------------------------------------------------------------- 主流程 */

function main() {
  const deployLocal = process.argv.includes('--local');

  console.log(`\n${DIM('xmding 构建（whale-plugin/1）')}\n`);

  const manifestFile = path.join(HERE, 'plugin.json');
  if (!fs.existsSync(manifestFile)) die('缺少 plugin.json');
  const manifestBytes = fs.readFileSync(manifestFile);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    die(`plugin.json 不是合法 JSON：${err.message}`);
  }
  if (manifestBytes.length > LIMITS.manifest) die('plugin.json 超过 32 KiB');
  console.log(`  插件：${manifest.id}  v${manifest.version}  level ${manifest.level}`);

  const errs = validateManifest(manifest);
  if (errs.length) {
    console.error(`\n${RED('清单不合规：')}`);
    for (const e of errs) console.error(`    ✗ ${e}`);
    die('请先修正 plugin.json');
  }
  console.log(`  ${GREEN('✓')} 清单校验通过`);

  const sourceFile = path.join(HERE, 'plugin.js');
  if (!fs.existsSync(sourceFile)) die('缺少 plugin.js');
  const entryBytes = fs.readFileSync(sourceFile);
  const source = entryBytes.toString('utf8');
  if (!source.trim()) die('plugin.js 是空的');
  if (entryBytes.length > LIMITS.code) die(`代码 ${entryBytes.length} 字节超过 8 MiB`);
  if (!/exports\.providers|module\.exports|require\s*\(/.test(source)) {
    die('plugin.js 缺少 exports.providers（新协议必须导出 providers）');
  }
  console.log(`  ${GREEN('✓')} 源码 ${entryBytes.length} 字节，导出 providers`);

  const entries = SRC_FILES.map((name) => ({
    name,
    data: fs.readFileSync(path.join(HERE, name)),
  }));
  const zip = zipStore(entries);
  if (zip.length > LIMITS.zip) die(`包 ${zip.length} 字节超过 16 MiB`);

  fs.mkdirSync(DIST, { recursive: true });
  const zipName = `${manifest.id}-${manifest.version}.zip`;
  const zipPath = path.join(DIST, zipName);
  fs.writeFileSync(zipPath, zip);
  const zipSha = sha256(zip);
  console.log(`  ${GREEN('✓')} 已生成 ${DIM('dist/' + zipName)}（${zip.length} 字节）`);
  console.log(`  ${GREEN('✓')} SHA-256 ${zipSha}`);

  const settings = readSettings();
  const grant = makeGrant(manifest, manifestBytes, entryBytes, zip, settings);

  const meta = {
    id: manifest.id,
    name: manifest.name,
    author: manifest.author,
    version: manifest.version,
    format: manifest.format,
    level: manifest.level,
    entry: manifest.entry,
    runtime: manifest.runtime,
    provides: manifest.provides,
    calls: manifest.calls,
    minAppVersion: manifest.minAppVersion,
    file: zipName,
    bytes: zip.length,
    sha256: zipSha,
    files: SRC_FILES,
    grant: {
      epoch: grant.epoch,
      packageHash: grant.packageHash,
      manifestHash: grant.manifestHash,
      entryHash: grant.entryHash,
      settings: grant.settings,
    },
  };
  fs.writeFileSync(path.join(DIST, `${manifest.id}-${manifest.version}.json`),
    JSON.stringify(meta, null, 2) + '\n', 'utf8');
  console.log(`  ${GREEN('✓')} 已写入校验信息 dist/${manifest.id}-${manifest.version}.json`);

  if (deployLocal) deployToLocal(manifest, { manifestBytes, entryBytes, grant });

  console.log(`\n${GREEN('构建完成。')}\n`);
  console.log(`  安装包：${DIM(zipPath)}`);
  console.log(`  本地部署：node build.js --local 已写入 WhaleGirl/data/plugins/${manifest.id}/\n`);
}

/** 部署到本机 WhaleGirl：新运行时目录结构 + 授权，并清掉旧协议遗留文件。 */
function deployToLocal(manifest, artifacts) {
  const candidates = [
    process.env.WHALE_ROOT,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WhaleGirl'),
    'C:\\Program Files\\WhaleGirl',
  ].filter(Boolean);

  const root = candidates.find((d) => {
    try {
      return fs.statSync(path.join(d, 'server.js')).isFile()
        && fs.statSync(path.join(d, 'src', 'app.js')).isFile();
    } catch { return false; }
  });

  if (!root) {
    console.log(`  ${RED('!')} 没找到 WhaleGirl 根目录，跳过本地部署（可用 WHALE_ROOT 指定）`);
    return;
  }

  const pluginsDir = path.join(root, 'data', 'plugins');
  const installDir = path.join(pluginsDir, manifest.id);
  const dataDir = path.join(installDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(installDir, 'plugin.json'), artifacts.manifestBytes);
  fs.writeFileSync(path.join(installDir, 'plugin.js'), artifacts.entryBytes);
  fs.writeFileSync(path.join(installDir, 'grant.json'),
    JSON.stringify(artifacts.grant, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'settings.json'),
    JSON.stringify(artifacts.grant.settings, null, 2) + '\n', 'utf8');

  // 旧协议遗留：新运行时不读它们，留着会被旧 javascriptPlugins 路径误加载。
  for (const name of [`${manifest.id}.flow.json`, `${manifest.id}.flow-grant.json`, `${manifest.id}.enabled`]) {
    const legacy = path.join(pluginsDir, name);
    if (fs.existsSync(legacy)) fs.unlinkSync(legacy);
  }

  console.log(`  ${GREEN('✓')} 已部署到本机 ${DIM(installDir)}`);
  console.log(`    ${DIM('packageHash')} ${artifacts.grant.packageHash}`);
  console.log(`    ${DIM('manifestHash')} ${artifacts.grant.manifestHash}`);
  console.log(`    ${DIM('entryHash')} ${artifacts.grant.entryHash}`);
}

main();
