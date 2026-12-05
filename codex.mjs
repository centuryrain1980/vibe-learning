// 本机的 AI：Codex。
// 用 codex app-server 的 JSON-RPC 协议（stdin/stdout，一行一个 JSON），因为只有它能边写边交出文字：
//   item/agentMessage/delta  -> 一小段新文字
//   item/started             -> 它开始查资料了（webSearch / commandExecution / mcpToolCall）
//   turn/completed           -> 这一轮说完了
//   error                    -> 出错了
// 权限照 CLAUDE_TOOLS 的意思配：能上网查；只读得到这个项目的文件夹和 topic.json 里 sources 写的路径
// （数据目录的 settings.json 里 readAnywhere 为 true 时整台电脑都读得到）；只能往这个项目的 files/ 里写；
// 不能运行命令——Codex 自带的 shell 关掉，文件读写改用 files-mcp.mjs（只给读、列、写三个动作）。
import { spawn, execFile, execFileSync } from 'node:child_process';
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 页面上的 AI 用哪一档模型：跟用户自己在 Codex 里配的一样，不在这里写死。
// 留一个环境变量给特殊情况：VIBE_AI_MODEL（每次调用时读，改了立刻生效）。
const model = () => process.env.VIBE_AI_MODEL || '';

// 一轮最多等多久（毫秒）。画一张图、写一份资料通常一两分钟；
// 超过这个时间还没完，就当作它卡住了，页面照样能给出已经写出来的部分。
const TIMEOUT = Number(process.env.VIBE_AI_TIMEOUT || 10 * 60 * 1000);

// 同一个工具连着调这么多次，就当模型转晕了
const MAX_SAME_TOOL = 12;

// 思考力度：留空 = 沿用学习者自己在 Codex 里配的。
// 想固定（比如某些模型换档就写坏 JSON）就设 VIBE_AI_EFFORT=high。
const effort = () => process.env.VIBE_AI_EFFORT || '';

// 排查「卡在哪一步」时打开：VIBE_AI_TRACE=1，会打印每个阶段用了多少毫秒。
const TRACE = process.env.VIBE_AI_TRACE === '1';

// 从 Codex 里启动服务时，这些环境变量会让它以为自己是嵌套会话
const SESSION_ENV = ['CODEX_SANDBOX', 'CODEX_SANDBOX_NETWORK_DISABLED', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE'];

// 找 codex 这个程序。
// Windows 上 Codex 桌面版（商店应用）装在 WindowsApps 里，目录名带版本号，
// 而且只有「它自己启动的程序」才在 PATH 上带着这个目录。Vibe Learning 的服务不是它启动的，
// PATH 里常常没有 codex，where codex 找不到（页面就报「这台电脑上找不到 codex 命令」）。
// 所以再按装好的应用找它的 codex：问系统要安装目录，升级后自动跟着换，不用改配置。
let codexBinCache = '';
function windowsCodexExe() {
  try {
    const ps = 'Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation';
    const dir = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20000 }).trim();
    if (!dir) return '';
    const exe = path.join(dir, 'app', 'resources', 'codex.exe');
    return fs.existsSync(exe) ? exe : '';
  } catch { return ''; }
}
function codexBin() {
  if (process.env.VIBE_AI_BIN) return process.env.VIBE_AI_BIN;
  try {
    const which = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(which, ['codex'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const first = String(out).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    // 找到了也要确认它还在：PATH 里可能留着升级前的旧路径，那目录已经被删了
    if (first) { try { if (fs.existsSync(first)) return first; } catch { /* 继续找 */ } }
  } catch { /* 下面再找 */ }
  if (codexBinCache) { try { if (fs.existsSync(codexBinCache)) return codexBinCache; } catch { /* 重新找 */ } }
  if (process.platform === 'win32') {
    const exe = windowsCodexExe();
    if (exe) { codexBinCache = exe; return exe; }
  }
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const cands = [
    path.join(home, '.npm-global', 'bin', 'codex'),
    path.join(home, '.local', 'bin', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
  ];
  return cands.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || 'codex';
}

// 结束 Codex 进程。
// 光发 SIGTERM 杀不掉它（实测进程还在），所以 Windows 用 taskkill 结束整棵进程树。
// 这里必须用异步的：同步的会卡住事件循环，stdout 的内容就读不到了。
function killCodex(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', timeout: 10000, windowsHide: true }, () => {});
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* 已经退了 */ }
  // 还活着就强杀
  setTimeout(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch { /* 已经退了 */ } }, 3000).unref?.();
}

// TOML 的字符串：双引号，里面的 \ 和 " 要转义
const tomlStr = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
// TOML 的键：带引号，里面的 \ 和 " 要转义
const tomlKey = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ') + '"';
// TOML 的数组
const tomlArr = (a) => '[' + a.map((v) => tomlStr(v)).join(', ') + ']';

// 用户自己配的 MCP 服务器。学习者自己装的那些能操作电脑（能跑代码、能看屏幕），
// 这里一律关掉：插件带来的用 features.plugins=false 关，config.toml 里的是逐个关的。
// 读 config.toml 是同步的（很快）；codex mcp list 用同步会卡住事件循环，所以放最后异步做。
function userMcpServers() {
  const names = new Set();
  const home = process.env.CODEX_HOME || path.join(process.env.HOME || process.env.USERPROFILE || '', '.codex');
  try {
    const cfg = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
    for (const m of cfg.matchAll(/^\[mcp_servers\.([A-Za-z0-9_-]+)\]/gm)) names.add(m[1]);
  } catch { /* 没有这个文件 */ }
  names.delete('vibe_files');
  return [...names];
}

// 问 Codex 自己要一份服务器清单（有些服务器来自别处，只在列表里出现）。
// 异步跑：这个命令要一两秒，同步的话会卡住事件循环。
function listMcpServers() {
  return new Promise((res) => {
    execFile(codexBin(), ['mcp', 'list'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, windowsHide: true }, (err, out) => {
      if (err) return res([]);
      const names = [];
      for (const line of String(out || '').split(/\r?\n/)) {
        const m = line.match(/^([A-Za-z0-9_-]{2,})\s{2,}\S/);
        if (m && m[1] !== 'Name') names.push(m[1]);
      }
      res(names);
    });
  });
}

// 传给 Codex 的路径统一用正斜杠：Windows 上反斜杠会被当成 URI 路径，
// 报 'invalid sandbox permission path URI ... is invalid on windows'。
const slash = (p) => String(p).replace(/\\/g, '/');
// 权限表：列出来的路径才碰得到。
// readDirs 给 read，writeDirs 给 write；没列出来的路径读不到也写不了。
// wide（readAnywhere）时沙箱只放行项目目录，范围外的读交给 files-mcp.mjs 放行——
// 它本身就是权限的关口（整盘给 read 在 Windows 上不被 Codex 接受）。
function permissionArgs({ readDirs, writeDirs, wide }) {
  const fs = [];
  for (const d of (wide ? [readDirs[0]] : readDirs)) {
    if (d) fs.push(`${tomlKey(slash(d))} = "read"`);
  }
  for (const d of writeDirs) fs.push(`${tomlKey(slash(d))} = "write"`);
  return [
    '-c', 'default_permissions="vibe_learning"',
    '-c', `permissions.vibe_learning.filesystem={ ${fs.join(', ')} }`,
  ];
}

// 起一个 Codex，跑一轮，把文字一段段交出来
// opts: { prompt, cwd, tools, readDirs, writeDirs, wide, onDelta, onStatus }
// tools: learn（能读能查能写 files/）、research（能读能查不写）、none（只说话）
export async function startCodex({ prompt, cwd, tools, readDirs = [], writeDirs = [], wide = false, onDelta = () => {}, onStatus = () => {} }) {
  const t0 = Date.now();
  const at = () => Date.now() - t0;
  const tr = (...a) => { if (TRACE) console.error('[trace ' + at() + 'ms]', ...a); };
  tr('开始 tools=' + tools + ' cwd=' + cwd);
  tr('提示词 ' + prompt.length + ' 个字符');

  const env = { ...process.env };
  for (const k of SESSION_ENV) delete env[k];

  // 用户自己装的 MCP 服务器（能操作电脑的）一律关掉。清单要问 Codex，异步等一下。
  const mcpNames = new Set(userMcpServers());
  for (const n of await listMcpServers()) mcpNames.add(n);
  mcpNames.delete('vibe_files');

  const args = ['app-server', '--listen', 'stdio://'];
  // Windows 上选沙箱后端。默认的 elevated 要用管理员权限装一次才能用，
  // 没装的话 Codex 起不来；mxc 不需要提权，普通用户就能跑。
  // 装好了 elevated 的想用它，设 VIBE_AI_WIN_SANDBOX=elevated。
  if (process.platform === 'win32') {
    args.push('-c', 'windows.sandbox=' + tomlStr(process.env.VIBE_AI_WIN_SANDBOX || 'mxc'));
  }
  // 不跑命令：关掉 shell 工具，也不加载用户自己的插件
  args.push('-c', 'features.shell_tool=false');
  args.push('-c', 'features.plugins=false');
  for (const n of mcpNames) args.push('-c', `mcp_servers.${n}={ command = "", enabled = false }`);
  // 能上网查。VIBE_AI_NO_SEARCH=1 可以关掉：实测等搜索结果要 30 到 60 秒，
  // 是整个回答里最大的一块；关掉之后模型只能用自己知道的东西回答。
  if (tools !== 'none' && process.env.VIBE_AI_NO_SEARCH !== '1') args.push('-c', 'web_search="live"');
  // 读写范围
  if (tools === 'none') {
    // 不给任何文件：连项目文件夹都读不到，只让它说话
    args.push('-c', 'default_permissions="vibe_none"', '-c', 'permissions.vibe_none.filesystem={ }');
  } else {
    args.push(...permissionArgs({
      readDirs: [cwd, ...readDirs],
      writeDirs: tools === 'learn' ? writeDirs : [],
      wide,
    }));
  }
  const MODEL = model();
  const EFFORT = effort();
  if (MODEL) args.push('-c', `model=${tomlStr(MODEL)}`);
  if (EFFORT) args.push('-c', `model_reasoning_effort=${tomlStr(EFFORT)}`);

  // 文件工具：自己起一个小 MCP 服务器，只给读、列、写三个动作
  if (tools !== 'none') {
    const roots = wide ? [] : [cwd, ...readDirs];
    const writable = tools === 'learn' ? writeDirs : [];
    // 空的列表写成占位路径：Codex 不接受空路径
    // wide（readAnywhere）时用 '**'，files-mcp.mjs 认它 = 整台电脑都能读
    const rootStr = roots.map(slash).join('|') || (wide ? '**' : slash(cwd));
    const writeStr = writable.map(slash).join('|') || slash(path.join(cwd, 'files'));
    args.push('-c', `mcp_servers.vibe_files.command=${tomlStr(process.execPath)}`);
    args.push('-c', `mcp_servers.vibe_files.args=${tomlArr([path.join(HERE, 'files-mcp.mjs')])}`);
    // approve = 这些工具的调用一律不单独问（页面上的 AI 没有人可以问）
    args.push('-c', 'mcp_servers.vibe_files.default_tools_approval_mode="approve"');
    args.push('-c', `mcp_servers.vibe_files.env={ VIBE_MCP_ROOTS = ${tomlStr(rootStr)}, VIBE_MCP_WRITE = ${tomlStr(writeStr)}, VIBE_MCP_PROJECT = ${tomlStr(slash(cwd))} }`);
  }

  tr('要起的命令: ' + codexBin() + ' ' + args.join(' '));
  // windowsHide：别在屏幕上弹黑窗口（这个服务是后台起的，没有控制台，子进程会自己开一个）
  const child = spawn(codexBin(), args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  tr('进程已起 pid=' + child.pid);

  let text = '';
  let finalText = ''; // Codex 给的完整回答
  const parts = [];  // 它分几段说的，每一段完整的话都留在这里
  let lastDelta = 0, maxGap = 0, gapSum = 0, gapN = 0;  // 文字之间的间隔，用来查是不是卡住了
  let stderr = '';
  let settle;
  const done = new Promise((r) => { settle = r; });
  let over = false;
  let watchdog = null;
  let lastTool = '';
  let lastToolCount = 0;
  const finish = (o) => {
    if (over) return;
    over = true;
    if (watchdog) clearTimeout(watchdog);
    settle(o);
    killCodex(child);   // app-server 是常驻的，答完不会自己退，得我们结束它
  };

  // JSON-RPC：一行一个 JSON，发出去的是请求，收回来的是通知
  let nextId = 0;
  const pending = new Map();
  const send = (method, params) => {
    const id = ++nextId;
    const msg = { jsonrpc: '2.0', id, method };
    if (params !== undefined) msg.params = params;
    child.stdin.write(JSON.stringify(msg) + '\n');
    return new Promise((res) => pending.set(id, res));
  };
  const notify = (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };

  child.on('error', (e) => finish({ error: e.code === 'ENOENT' ? 'no_cli' : 'upstream_error', message: e.message, text }));
  child.stdin.on('error', () => {});
  child.stderr.on('data', (b) => { stderr = (stderr + b).slice(-4000); });

  // 超时就收尾：已经写出来的文字照样给页面（它解析得出来就用），不然就报超时
  watchdog = setTimeout(() => {
    finish(text ? { text, model: MODEL || 'codex' } : { error: 'upstream_error', message: '等太久了，这一轮没答完', text });
  }, TIMEOUT);

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id != null && pending.has(m.id)) {
      const res = pending.get(m.id);
      pending.delete(m.id);
      res(m);
      return;
    }
    // Codex 反过来发请求（比如要批准某个操作）。不回应它，它就会一直等，这一轮就废了。
    if (m.id != null && typeof m.method === 'string') {
      tr('Codex 反过来请求: ' + m.method);
      const params = m.params || {};
      let result = {};
      if (/approval/i.test(m.method)) {
        // 一律不批准：这一档权限里该做的操作 Codex 自己会做，不需要问
        result = { decision: 'denied', reason: '这一档不允许再问' };
      } else if (params && typeof params === 'object') {
        for (const k of Object.keys(params)) {
          if (typeof params[k] === 'boolean') { result[k] = false; break; }
        }
      }
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n'); } catch { /* 管道关了 */ }
      return;
    }
    if (m.method === 'item/agentMessage/delta') {
      const d = typeof m.params?.delta === 'string' ? m.params.delta : '';
      if (!d) return;
      if (text.length === 0) tr('第一段文字到了');
      text += d;
      if (!over) {
        const now = Date.now();
        const gap = lastDelta ? now - lastDelta : 0;
        if (gap > maxGap) maxGap = gap;
        if (gap > 8000) tr('这段文字等了 ' + (gap/1000).toFixed(1) + ' 秒才到');
        gapSum += gap; gapN++;
        lastDelta = now;
        onDelta(d);
      }
    } else if (m.method === 'item/started') {
      const it = m.params?.item;
      if (!it || over) return;
      // 同一个工具连着调太多次，就是转晕了，收尾
      const key = it.type + ':' + (it.server || '') + ':' + (it.tool || '');
      lastToolCount = key === lastTool ? lastToolCount + 1 : 1;
      lastTool = key;
      if (lastToolCount > MAX_SAME_TOOL) {
        finish(text ? { text, model: MODEL || 'codex' } : { error: 'upstream_error', message: '它转圈了，这一轮没答完', text });
        return;
      }
      tr('它在用工具: ' + it.type + (it.tool ? '/' + it.tool : ''));
      const st = toolStatus(it);
      if (st) { text = ''; onStatus(st); }
    } else if (m.method === 'item/completed') {
      // Codex 给的完整回答（每条 agentMessage 是一整段话），比一段段攒的更准。
      // 它可能先说一段、再去查资料、回来又接着说——每一段都要留着，不然会丢掉前面那段。
      if (m.params?.item?.type === 'agentMessage' && typeof m.params.item.text === 'string') {
        finalText = m.params.item.text;
        parts.push(m.params.item.text);
      }
    } else if (m.method === 'error') {
      tr('收到 error: ' + JSON.stringify(m.params).slice(0, 200));
      if (m.params?.willRetry) return; // 它自己会重试，先不结束
      const msg = String(m.params?.error?.message || '出错了');
      finish({ error: errorCode(msg), message: msg.slice(0, 400), text });
    } else if (m.method === 'turn/completed') {
      // 全篇：它说的每一段接起来。中间查资料前说的话也在里面（那可能是被它自己改掉的草稿，
      // 但丢掉整段更糟；页面最后用的是这一份）。
      const all = parts.length ? parts.join('\n') : text;
      tr('这一轮说完了，全文 ' + all.length + ' 字（' + parts.length + ' 段）');
      if (gapN) tr('写这段文字用了 ' + ((Date.now() - lastDelta)/1000).toFixed(1) + ' 秒，共 ' + gapN + ' 小段 | 最长的一次停顿 ' + (maxGap/1000).toFixed(1) + ' 秒 | 平均每段隔 ' + (gapSum/gapN).toFixed(0) + ' 毫秒');
      if (TRACE) tr('开头 400 字：' + JSON.stringify(all.slice(0, 400)));
      finish(all ? { text: all, model: MODEL || 'codex' } : { error: 'upstream_error', message: '没有回答', text });
    }
  });

  (async () => {
    try {
      const init = await send('initialize', { clientInfo: { name: 'vibe-learning', version: '1' } });
      tr('initialize 回来了 ' + at() + 'ms');
      if (init?.error) {
        finish({ error: 'upstream_error', message: String(init.error.message || 'Codex 起不来').slice(0, 400), text });
        return;
      }
      notify('initialized', null);
      const th = await send('thread/start', { cwd: slash(cwd), approvalPolicy: 'never', ephemeral: true });
      tr('thread/start 回来了 ' + at() + 'ms');
      if (th?.error) {
        finish({ error: 'upstream_error', message: String(th.error.message || 'Codex 起不来').slice(0, 400), text });
        return;
      }
      const threadId = th?.result?.thread?.id;
      if (!threadId) {
        finish({ error: 'upstream_error', message: 'Codex 没给回会话', text });
        return;
      }
      const turn = await send('turn/start', { threadId, input: [{ type: 'text', text: prompt }] });
      tr('turn/start 回来了 ' + at() + 'ms');
      if (turn?.error) {
        finish({ error: errorCode(String(turn.error.message || '')), message: String(turn.error.message || '').slice(0, 400), text });
      }
    } catch (e) {
      finish({ error: 'upstream_error', message: String(e?.message || e).slice(0, 400), text });
    }
  })();

  child.on('close', () => {
    tr('进程退出 code=' + child.exitCode + ' signal=' + child.signalCode);
    if (over) return;
    if (stderr.trim()) console.error(new Date().toISOString(), 'codex：', stderr.trim().slice(-800));
    const out = parts.length ? parts.join('\n') : (finalText || text);
    finish(out ? { text: out, model: MODEL || 'codex' } : { error: errorCode(stderr), message: stderr.trim().slice(-400), text });
  });

  return {
    done,
    kill: () => {
      if (!over) {
        finish({ error: 'cancelled', text });
        killCodex(child);
      }
    },
  };
}

// 它去查资料了：告诉页面在查什么；之前说的话作废，回答以查完之后的为准
function toolStatus(item) {
  const t = item?.type;
  if (t === 'webSearch') return '在查资料';
  if (t === 'commandExecution') return '在查资料';
  if (t === 'mcpToolCall') return item.server === 'vibe_files' ? '在读文件' : '在查资料';
  if (t === 'fileChange') return '在存文件';
  return null;
}

// 把 Codex 的报错认成页面认识的几类
function errorCode(msg) {
  const s = String(msg ?? '');
  if (/not logged in|log ?in|\/login|auth|credential|api key|401/i.test(s)) return 'session_expired';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|Unable to connect|fetch failed|network|socket hang up|timed? ?out/i.test(s)) return 'network';
  if (/rate.?limit|usage limit|limit reached|overloaded|429|529/i.test(s)) return 'rate_limited';
  if (/prompt is too long|too long|context length/i.test(s)) return 'prompt_too_large';
  return 'upstream_error';
}
