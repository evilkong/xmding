#!/usr/bin/env node
'use strict';

/**
 * xmding 包校验器 —— whale-plugin/1（4 级 Node 插件），独立于 build.js 的 ZIP 解读实现。
 *
 *   node verify.js                     校验 dist/ 里最新的包
 *   node verify.js <zip路径>           校验指定包
 *
 * build.js 生成、verify.js 复核，两者不共享 ZIP 解析/校验代码。
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const DIST = path.join(__dirname, 'dist');
const LIMITS = { zip: 16 * 1024 * 1024, manifest: 32 * 1024, code: 8 * 1024 * 1024, settings: 64 * 1024 };
const PROVIDERS = ['tool.run@1', 'app.start@1', 'app.stop@1'];
const CALLS = [
  'contacts.list@1', 'message.send@1', 'message.sendImage@1', 'message.status@1',
  'relay.start@1', 'relay.status@1', 'relay.stop@1',
];
const HASH = /^[0-9a-f]{64}$/;
const EPOCH = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

let fails = 0;
let warns = 0;
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m) => { fails++; console.log(`  ✗ ${m}`); };
const warn = (m) => { warns++; console.log(`  ! ${m}`); };

/* ------------------------------------------------ 独立 ZIP 解析（读中央目录） */

function readZip(buf) {
  let eocd = -1;
  const min = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 结束记录（不是合法 ZIP）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > buf.length) throw new Error('中央目录越界');

  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`第 ${n + 1} 项中央目录签名错误`);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');

    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`${name}: 本地头签名错误`);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.slice(dataStart, dataStart + csize);

    let data;
    if (method === 0) data = raw;
    else if (method === 8) data = zlib.inflateRawSync(raw);
    else throw new Error(`${name}: 不支持的压缩方式 ${method}`);

    if (data.length !== usize) throw new Error(`${name}: 解压后大小不符`);
    if (crc32(data) !== crc) throw new Error(`${name}: CRC 校验失败`);

    entries.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function crc32(buf) {
  const table = crc32.t || (crc32.t = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  let crc = -1;
  for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xff];
  return (crc ^ -1) >>> 0;
}

function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function pickZip() {
  const arg = process.argv[2];
  if (arg) {
    if (!fs.existsSync(arg)) { console.error(`找不到文件：${arg}`); process.exit(1); }
    return path.resolve(arg);
  }
  if (!fs.existsSync(DIST)) { console.error('dist/ 不存在，请先执行 node build.js'); process.exit(1); }
  const zips = fs.readdirSync(DIST).filter((n) => n.endsWith('.zip'));
  if (!zips.length) { console.error('dist/ 里没有 zip，请先执行 node build.js'); process.exit(1); }
  return path.join(DIST, zips.sort().pop());
}

/* ------------------------------------------------------------------ 主流程 */

function main() {
  const zipPath = pickZip();
  const buf = fs.readFileSync(zipPath);
  console.log(`\n校验 ${path.basename(zipPath)}\n`);

  /* 1. 体积与摘要 */
  console.log('包体积与摘要');
  if (buf.length <= LIMITS.zip) ok(`${buf.length} 字节，在上限 16 MiB 内`);
  else bad(`${buf.length} 字节，超过 16 MiB`);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  ok(`SHA-256 ${sha}`);

  const metaFile = zipPath.replace(/\.zip$/, '.json');
  if (fs.existsSync(metaFile)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (meta.sha256 === sha) ok('与 build.js 记录的 SHA-256 一致');
      else bad(`SHA-256 不一致：记录 ${meta.sha256}`);
    } catch (e) { warn(`校验信息无法解析：${e.message}`); }
    // 复核 grant 摘要与清单/源码字节
    try {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      verifyGrantMeta(meta);
    } catch (e) { warn(`grant 信息校验跳过：${e.message}`); }
  } else {
    warn('没有同名 .json 校验信息，跳过一致性比对');
  }

  /* 2. 结构 */
  console.log('\n包结构');
  let entries;
  try {
    entries = readZip(buf);
  } catch (err) {
    bad(`ZIP 解析失败：${err.message}`);
    return done();
  }

  const names = entries.map((e) => e.name);
  ok(`共 ${entries.length} 个文件：${names.join(', ')}`);
  const extra = names.filter((n) => n !== 'plugin.json' && n !== 'plugin.js');
  if (extra.length) bad(`根目录有多余文件（只允许 plugin.json + plugin.js）：${extra.join(', ')}`);
  else ok('根目录只有 plugin.json 和 plugin.js');
  const nested = names.filter((n) => n.includes('/'));
  if (nested.length) bad(`存在子目录：${nested.join(', ')}`);
  else ok('没有子目录');
  for (const need of ['plugin.json', 'plugin.js']) {
    if (!names.includes(need)) bad(`缺少 ${need}`);
  }
  if (fails) return done();

  /* 3. 清单（新协议） */
  console.log('\n清单 plugin.json');
  const manifestEntry = entries.find((e) => e.name === 'plugin.json');
  const raw = manifestEntry.data;
  if (raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) bad('plugin.json 带 UTF-8 BOM');
  else ok('plugin.json 无 BOM');
  if (raw.length <= LIMITS.manifest) ok(`${raw.length} 字节，在 32 KiB 上限内`);
  else bad(`plugin.json ${raw.length} 字节，超过 32 KiB`);

  let m;
  try { m = JSON.parse(raw.toString('utf8')); }
  catch (e) { bad(`plugin.json 不是合法 JSON：${e.message}`); return done(); }

  if (m.format === 'whale-plugin/1') ok('format = whale-plugin/1');
  else bad(`format 应为 whale-plugin/1，实际 ${m.format}`);
  if (m.level === 4) ok('level = 4');
  else bad(`level 应为 4，实际 ${m.level}`);
  if (/^[a-z][a-z0-9-]{0,47}$/.test(m.id || '')) ok(`id = ${m.id}`);
  else bad(`id 格式非法：${m.id}`);
  if (/^\d+\.\d+\.\d+$/.test(m.version || '')) ok(`version = ${m.version}`);
  else bad(`version 非法：${m.version}`);
  if (cmpVersion(m.version || '0.0.0', '2.0.5') >= 0) ok('version >= 2.0.5（升级版）');
  else bad(`version 应 >= 2.0.5，实际 ${m.version}`);
  if (cmpVersion(m.minAppVersion || '0.0.0', '4.3.0') >= 0) ok(`minAppVersion = ${m.minAppVersion}`);
  else bad(`minAppVersion 应 >= 4.3.0，实际 ${m.minAppVersion}`);
  if (m.entry === 'plugin.js') ok('entry = plugin.js');
  else bad(`entry 应为 plugin.js，实际 ${m.entry}`);
  if (m.runtime === 'node-full') ok('runtime = node-full');
  else bad(`runtime 应为 node-full，实际 ${m.runtime}`);
  if (m.name && m.author && m.description) ok(`name/author/description 齐全：${m.name} / ${m.author}`);
  else bad('name/author/description 不能为空');

  for (const p of PROVIDERS) {
    const decl = m.provides && m.provides[p];
    const expected = { 'tool.run@1': 'tool/manual', 'app.start@1': 'observe/all', 'app.stop@1': 'observe/all' }[p];
    if (decl && `${decl.mode}/${decl.scope}` === expected) ok(`provides.${p} = ${expected}`);
    else bad(`provides.${p} 应为 ${expected}，实际 ${decl ? decl.mode + '/' + decl.scope : '缺失'}`);
  }
  if (Array.isArray(m.calls) && m.calls.join(',') === CALLS.join(',')) ok(`calls 恰好 ${CALLS.length} 项且顺序正确`);
  else bad(`calls 应为 [${CALLS.join(', ')}]，实际 ${JSON.stringify(m.calls)}`);
  if (m.settingsSchema && m.settingsSchema.type === 'object') ok('settingsSchema.type = object');
  else bad('settingsSchema.type 必须是 object');
  if (m.executionTimeoutMs === undefined || (Number.isInteger(m.executionTimeoutMs)
      && m.executionTimeoutMs >= 100 && m.executionTimeoutMs <= 120000)) {
    ok(`executionTimeoutMs = ${m.executionTimeoutMs ?? 30000}`);
  } else bad(`executionTimeoutMs 越界：${m.executionTimeoutMs}`);

  /* 4. 源码 */
  console.log('\n源码 plugin.js');
  const code = entries.find((e) => e.name === 'plugin.js').data;
  if (code[0] === 0xEF && code[1] === 0xBB && code[2] === 0xBF) bad('plugin.js 带 UTF-8 BOM');
  else ok('plugin.js 无 BOM');
  if (code.length <= LIMITS.code) ok(`${code.length} 字节，在 8 MiB 上限内`);
  else bad(`${code.length} 字节，超过 8 MiB`);
  const text = code.toString('utf8');
  if (text.includes('\uFFFD')) bad('含非法 UTF-8 替换字符');
  else ok('UTF-8 编码有效');
  if (/exports\.providers/.test(text)) ok('导出 exports.providers（新协议必需）');
  else bad('缺少 exports.providers');
  if (!/require\(\s*['"]node:http['"]\s*\)/.test(text) && !/\.listen\s*\(/.test(text)) {
    ok('未自行监听端口（转发交给宿主 relay）');
  } else warn('疑似包含自监听端口代码，请人工确认');
  if (!/require\(\s*['"]whale['"]\s*\)/.test(text)) ok('不依赖 require(whale)，用 context.host.call');
  else warn('使用了 require(whale)，确认是否仍需要');
  try {
    new (require('node:vm').Script)(text, { filename: 'plugin.js' });
    ok('语法检查通过');
  } catch (e) {
    bad(`语法错误：${e.message}`);
  }

  /* 5. 授权摘要（由 build.js 记录，部署时写 grant.json） */
  console.log('\n授权 grant（构建记录）');
  verifyGrantMetaSafe(metaFile, raw, code);

  done();
}

function verifyGrantMeta(meta) {
  const g = meta.grant;
  if (!g) { bad('校验信息缺少 grant 段'); return; }
  if (g.epoch && EPOCH.test(g.epoch)) ok('grant.epoch 格式合法'); else bad('grant.epoch 非法');
  for (const key of ['packageHash', 'manifestHash', 'entryHash']) {
    if (HASH.test(String(g[key] || ''))) ok(`grant.${key} 是 64-hex`); else bad(`grant.${key} 非 64-hex`);
  }
  if (g.settings && typeof g.settings === 'object' && !Array.isArray(g.settings)) ok('grant.settings 是对象');
  else bad('grant.settings 必须是对象');
  if (g.settings && Buffer.byteLength(JSON.stringify(g.settings)) <= LIMITS.settings) ok('grant.settings 在 64 KiB 内');
  else if (g.settings) bad('grant.settings 超过 64 KiB');
}

function verifyGrantMetaSafe(metaFile, manifestBytes, entryBytes) {
  if (!fs.existsSync(metaFile)) { warn('无校验信息，跳过 grant 摘要复核'); return; }
  let meta;
  try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); }
  catch (e) { warn(`校验信息无法解析：${e.message}`); return; }
  const g = meta.grant;
  if (!g) { warn('校验信息没有 grant 段，跳过摘要复核'); return; }
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  if (g.manifestHash === sha(manifestBytes)) ok('manifestHash 与 plugin.json 字节一致');
  else bad(`manifestHash 不符：记录 ${g.manifestHash}，实际 ${sha(manifestBytes)}`);
  if (g.entryHash === sha(entryBytes)) ok('entryHash 与 plugin.js 字节一致');
  else bad(`entryHash 不符：记录 ${g.entryHash}，实际 ${sha(entryBytes)}`);
}

function done() {
  console.log('');
  if (fails) {
    console.log(`校验未通过：${fails} 个错误${warns ? `，${warns} 个警告` : ''}\n`);
    process.exitCode = 1;
  } else {
    console.log(`校验通过${warns ? `（${warns} 个警告）` : ''}。可本地安装或投稿。\n`);
  }
}

main();
