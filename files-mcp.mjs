// 给页面上的 AI 用的文件工具（一个只做文件读写的 MCP 服务器）。
// 为什么不用 Codex 自带的 shell：那个工具能运行任意命令，而学习页面上的 AI 不该能运行命令。
// 这里只给三个动作：读一个文件、列一个文件夹、写一个文件；能碰哪些路径由外面传进来。
// 走 MCP 是因为 Codex 只有通过 MCP 才能拿到这种「只能用文件、不能执行命令」的能力。
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';

// 能读的文件夹（用 | 分开）、能写的文件夹（用 | 分开）
// '**' 是特殊值：整台电脑都能读（学习者在 settings.json 里开了 readAnywhere）
const rawRoots = (process.env.VIBE_MCP_ROOTS || '').split('|').filter(Boolean);
const WIDE = rawRoots.includes('**');

// 项目文件夹：所有相对路径都按它算，不靠进程碰巧在哪儿
const PROJECT = path.resolve(process.env.VIBE_MCP_PROJECT || process.cwd());

// 取路径的「真实样子」：把符号链接、目录联接（junction）、8.3 短名都变成同一个写法。
// 文件还不存在（要新建）时，找到最近存在的那层祖先，取它的真实路径再把剩下的接回去。
function realish(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...tail); }
    catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;   // 一直找不到 existent 的祖先
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}
const ROOTS = rawRoots.filter((p) => p !== '**').map((p) => realish(path.resolve(p)));
const WRITABLE = (process.env.VIBE_MCP_WRITE || '').split('|').filter(Boolean).map((p) => realish(path.resolve(p)));

// 设备路径（\\.\ 、\\?\ 开头）能绕过很多检查，一律不碰
const isDevice = (s) => /^[\\/]{2}[.?][\\/]/.test(s);
// 网络共享（\\server\share）：默认不碰，除非它就在允许的文件夹里
const isUnc = (s) => /^[\\/]{2}[^\\/]/.test(s);

// 判断 target 在不在 root 里面：用 path.relative，跨盘符会自动算成绝对路径而被挡掉
const inside = (root, target) => {
  const rel = path.relative(root, target);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;      // 跨盘符
  return rel !== '..' && !rel.startsWith('..' + path.sep);
};
const insideAny = (roots, target) => roots.some((r) => inside(r, target));

// 把 AI 给的路径变成一个能检查的绝对路径。挡掉设备路径；相对路径按项目文件夹算。
function safePath(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (isDevice(s)) return null;
  const abs = path.isAbsolute(s) ? path.normalize(s) : path.resolve(PROJECT, s);
  return realish(abs);
}
const canRead = (p) => {
  if (!p) return false;
  if (insideAny(ROOTS, p)) return true;
  if (WIDE && !isUnc(p)) return true;
  return false;
};
const canWrite = (p) => p && insideAny(WRITABLE, p);

const TOOLS = [
  {
    name: 'read_file',
    description: '读一个文件的内容。path 是文件的绝对路径。',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'list_dir',
    description: '列一个文件夹里有什么。path 是文件夹的绝对路径。',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: '写一个文件（会覆盖）。path 是文件的绝对路径，content 是要写的内容。',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
  },
];

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, msg) => send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(msg) } });

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  const { id, method, params } = m;
  if (method === 'initialize') {
    return reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vibe-files', version: '1' } });
  }
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const name = params?.name;
    const a = params?.arguments || {};
    const p = safePath(a.path);
    if (!p) return fail(id, '这个路径不能用：' + a.path);
    if (name === 'read_file') {
      if (!canRead(p)) return fail(id, '这个路径不在允许读取的范围里：' + a.path);
      try { return reply(id, { content: [{ type: 'text', text: fs.readFileSync(p, 'utf8') }] }); }
      catch (e) { return fail(id, '读不了：' + e.message); }
    }
    if (name === 'list_dir') {
      if (!canRead(p)) return fail(id, '这个路径不在允许读取的范围里：' + a.path);
      try {
        const items = fs.readdirSync(p, { withFileTypes: true }).map((d) => (d.isDirectory() ? d.name + '/' : d.name));
        return reply(id, { content: [{ type: 'text', text: items.join('\n') }] });
      } catch (e) { return fail(id, '列不了：' + e.message); }
    }
    if (name === 'write_file') {
      if (!canWrite(p)) return fail(id, '这个路径不能写：' + a.path);
      try {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, String(a.content ?? ''));
        return reply(id, { content: [{ type: 'text', text: '写好了：' + a.path }] });
      } catch (e) { return fail(id, '写不了：' + e.message); }
    }
    return fail(id, '没有这个工具：' + name);
  }
  if (method === 'resources/list') return reply(id, { resources: [] });
  if (method === 'resources/templates/list') return reply(id, { resourceTemplates: [] });
  if (id != null) reply(id, {});
});
