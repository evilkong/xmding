'use strict';
/**
 * xmding 功能回归测试（对已部署的本机 WhaleGirl 新协议插件口发真实请求）
 *   node smoke.js
 * 只调用只读/预检接口，不会真的往微信发消息。
 *
 * 新协议 /api/plugins/run 要求 body={capability:'tool.run@1', id:'xmding', input:{...}}。
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

/**
 * Token 不写死在源码里（避免随仓库外泄）。
 * 读取优先级：环境变量 XMDING_TOKEN → 参数 --token=xxx → WhaleGirl 的 config.json。
 */
function resolveToken() {
  const fromEnv = process.env.XMDING_TOKEN;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();

  const arg = process.argv.find((a) => a.startsWith('--token='));
  if (arg) return arg.slice('--token='.length).trim();

  const candidates = [
    process.env.WHALE_ROOT,
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WhaleGirl'),
    'C:\\Program Files\\WhaleGirl',
  ].filter(Boolean);
  for (const root of candidates) {
    try {
      const cfg = JSON.parse(
        fs.readFileSync(path.join(root, 'config.json'), 'utf8').replace(/^\uFEFF/, '')
      );
      const token = cfg?.gateway?.wechat?.inboundToken;
      if (token && String(token).trim()) return String(token).trim();
    } catch { /* 试下一个 */ }
  }
  return '';
}

const TOKEN = resolveToken();
const HOST = process.env.WHALE_HOST || '127.0.0.1';
const PORT = Number(process.env.WHALE_PORT) || 8787;

if (!TOKEN) {
  console.error('\n缺少 token。请用以下任一方式提供：');
  console.error('  set XMDING_TOKEN=<token>        (或 $env:XMDING_TOKEN="<token>")');
  console.error('  node smoke.js --token=<token>');
  console.error('  把 WhaleGirl 的 config.json 放到默认位置，脚本会自动读取\n');
  process.exit(2);
}

/** 手动运行 tool.run@1，返回插件结果或抛出宿主错误。 */
function post(input) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({
      capability: 'tool.run@1', id: 'xmding', input,
    }), 'utf8');
    const req = http.request({
      host: HOST, port: PORT, path: '/api/plugins/run', method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length,
        'x-bot-token': TOKEN,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = JSON.parse(text); }
        catch { return reject(new Error('bad json: ' + text.slice(0, 200))); }
        if (res.statusCode !== 200 || parsed.ok !== true) {
          return reject(new Error(`HTTP ${res.statusCode} ${parsed.error || ''}`));
        }
        resolve(parsed.result);
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/** 只读查询 /api/plugins/status 与 /healthz，验证插件已加载、relay 在监听。 */
function getJson(pathname) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: HOST, port: PORT, path: pathname, method: 'GET',
      headers: { 'x-bot-token': TOKEN },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); }
        catch { reject(new Error('bad json: ' + text.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? '  → ' + detail : ''}`); }
}

(async () => {
  console.log('\nxmding 功能回归（whale-plugin/1）\n');

  // 0. 插件状态：新协议运行时启用 + xmding 已加载
  const status = await getJson('/api/plugins/status');
  check('插件状态接口 200', status.status === 200 && status.body.ok === true, JSON.stringify(status.body).slice(0, 160));
  check('插件总开关已开启', status.body.enabled === true, String(status.body.enabled));
  const loaded = (status.body.items || []).find((x) => x.id === 'xmding');
  check('xmding 已加载（level 4）', Boolean(loaded) && loaded.level === 4, JSON.stringify(loaded));
  check('xmding 版本 >= 2.0.5', Boolean(loaded) && /^2\.\d+\.\d+$/.test(loaded.version || '') === true
    && loaded.version.localeCompare('2.0.5') >= 0, loaded && loaded.version);

  // 1. ping（返回 4 级协议信息 + relay 状态）
  const ping = await post({ action: 'ping' });
  check('ping 返回 ok', ping.ok === true, JSON.stringify(ping).slice(0, 200));
  check('ping 报告 level=4', ping.level === 4, String(ping.level));
  check('ping 带版本号', typeof ping.version === 'string' && ping.version.length > 0, ping.version);
  check('ping 声明不自行监听端口', Array.isArray(ping.removed)
    && ping.removed.some((x) => x.includes('监听')), JSON.stringify(ping.removed || []));
  check('ping 能查到 relay 状态', ping.relay && typeof ping.relay.listening === 'boolean',
    JSON.stringify(ping.relay));

  // 2. list（只读联系人）
  const list = await post({ action: 'list', q: '研发' });
  check('list 返回 ok', list.ok === true, JSON.stringify(list).slice(0, 160));
  check('list 返回数组', Array.isArray(list.items));
  check('list 命中预期群', (list.items || []).some((x) => x.name === '久客研发中心'),
    JSON.stringify((list.items || []).map((x) => x.name)).slice(0, 160));

  // 3. dryRun 按名称
  const dry = await post({ action: 'send', to: '久客研发中心', text: 'x', dryRun: true });
  check('dryRun 成功', dry.ok === true, JSON.stringify(dry).slice(0, 200));
  check('dryRun 标记 dryRun', dry.dryRun === true);
  check('dryRun 未入队', dry.queued === undefined, JSON.stringify(dry.queued));
  check('按名称解析出 resolved', Boolean(dry.resolved && dry.resolved.chatId), JSON.stringify(dry.resolved));
  check('解析出 chatroom ID', /@chatroom$/.test((dry.resolved && dry.resolved.chatId) || ''), dry.resolved && dry.resolved.chatId);
  check('planned.chatType=group', dry.planned && dry.planned.chatType === 'group', JSON.stringify(dry.planned));

  // 4. dryRun 按 ID
  const byId = await post({ action: 'send', chatId: '23632011396@chatroom', text: 'x', dryRun: true });
  check('按 chatId 解析', byId.ok === true && Boolean(byId.resolved && byId.resolved.chatId), JSON.stringify(byId).slice(0, 160));

  // 5. 歧义拒发
  const amb = await post({ action: 'send', to: '研发中心', text: 'x', dryRun: true });
  check('歧义被拒', amb.ok === false && amb.code === 'ambiguous_target', JSON.stringify(amb).slice(0, 160));
  check('歧义给出候选', Array.isArray(amb.candidates) && amb.candidates.length >= 2,
    JSON.stringify(amb.candidates || []).slice(0, 160));

  // 6. 找不到
  const nf = await post({ action: 'send', to: '绝对不存在的群zzz999', text: 'x' });
  check('不存在被拒', nf.ok === false && nf.code === 'target_not_found', JSON.stringify(nf).slice(0, 160));

  // 7. 缺目标
  const mt = await post({ action: 'send', text: 'x' });
  check('缺目标被拒', mt.ok === false && mt.code === 'missing_target', JSON.stringify(mt).slice(0, 160));

  // 8. 空正文
  const et = await post({ action: 'send', to: '久客研发中心' });
  check('空正文被拒', et.ok === false && et.code === 'missing_text', JSON.stringify(et).slice(0, 160));

  // 9. 超长正文
  const long = await post({ action: 'send', to: '久客研发中心', text: 'a'.repeat(4001) });
  check('超长正文被拒', long.ok === false && long.code === 'text_too_long', long.code);

  // 10. 非法 delivery
  const badD = await post({ action: 'send', to: '久客研发中心', text: 'x', delivery: 'video' });
  check('非法 delivery 被拒', badD.ok === false && badD.code === 'invalid_delivery', badD.code);

  // 11. 非法 action
  const badA = await post({ action: 'drop' });
  check('非法 action 被拒', badA.ok === false && badA.code === 'unsupported_action', badA.code);

  // 12. status 缺 id
  const noId = await post({ action: 'status' });
  check('status 缺 id 被拒', noId.ok === false && noId.code === 'missing_id', JSON.stringify(noId).slice(0, 160));

  // 13. 特殊字符群名
  const weird = await post({ action: 'send', to: '一⃔窝⃔子⃔ネф̶ イω', text: 'x', dryRun: true });
  check('特殊字符群名可处理', weird.ok === true || weird.code === 'target_not_found',
    JSON.stringify(weird).slice(0, 160));

  console.log(`\n结果：${pass} 通过，${fail} 失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常：', e); process.exit(1); });
