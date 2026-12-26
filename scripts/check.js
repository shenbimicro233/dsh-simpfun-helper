/**
 * 最小质量门脚本（dev 工具，不随插件分发；package.json scripts 调用）：
 * - syntax（pnpm lint）：node --check 仓库全部 JS 文件（根入口 + src/tools/test/scripts）。
 * - contracts（pnpm typecheck）：package.json 可解析、exports/files 指向存在文件、locale JSON 可解析。
 * 纯本地检查，零网络、零子进程残留（node --check 即进程结束）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const mode = process.argv[2] ?? 'syntax';

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

if (mode === 'syntax') {
  const files = ['index.js', 'client.js', 'preset-tools.js', ...walk(join(root, 'src')), ...walk(join(root, 'tools')),
    ...(existsSync(join(root, 'test')) ? walk(join(root, 'test')) : []), ...walk(join(root, 'scripts'))];
  let failed = 0;
  for (const file of files) {
    const r = spawnSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    if (r.status !== 0) {
      failed += 1;
      console.error(`[check] ${file}\n${r.stdout.toString()}${r.stderr.toString()}`);
    }
  }
  if (failed > 0) {
    console.error(`[check] ${failed}/${files.length} file(s) failed node --check`);
    process.exit(1);
  }
  console.log(`[check] ${files.length} JS files passed node --check`);
} else if (mode === 'contracts') {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const [key, value] of Object.entries(pkg.exports ?? {})) {
    if (value.includes('*')) {
      // 通配 export（locale/*.json）：校验目录存在且至少有一个匹配文件。
      const dir = join(root, value.split('*')[0]);
      if (!existsSync(dir) || readdirSync(dir).length === 0) throw new Error(`exports "${key}" -> missing ${dir}`);
      continue;
    }
    const target = key === './package.json' ? join(root, 'package.json') : join(root, value);
    if (!existsSync(target)) throw new Error(`exports "${key}" -> missing ${target}`);
  }
  for (const pattern of pkg.files ?? []) {
    const base = pattern.replace(/\*.*$/, '');
    if (base !== '' && !existsSync(join(root, base))) throw new Error(`files "${pattern}" -> missing ${base}`);
  }
  const localeDir = join(root, 'locale');
  for (const name of readdirSync(localeDir)) {
    if (name.endsWith('.json')) JSON.parse(readFileSync(join(localeDir, name), 'utf8'));
  }
  console.log('[check] package contracts OK');
} else {
  console.error('usage: node scripts/check.js [syntax|contracts]');
  process.exit(2);
}
