import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { format } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const suite = join(root, 'out', 'smoke', 'suite.js');
const smokeRoot = process.env.FISHSTOCK_SMOKE_ROOT;
if (smokeRoot) {
  mkdirSync(smokeRoot, { recursive: true });
}
const temporaryRoot = mkdtempSync(
  join(smokeRoot ?? tmpdir(), smokeRoot ? 'run-' : 'fishstock-smoke-'),
);
const userDataDir = join(temporaryRoot, 'user-data');
const extensionsDir = join(temporaryRoot, 'extensions');
mkdirSync(userDataDir);
mkdirSync(extensionsDir);

function resolveCodeCli() {
  const configured = process.env.FISHSTOCK_VSCODE_EXECUTABLE;
  if (configured) {
    return { command: configured, args: [], env: process.env };
  }
  if (process.platform !== 'win32') {
    return { command: 'code', args: [], env: process.env };
  }

  const lookup = spawnSync('where.exe', ['code.cmd'], { encoding: 'utf8' });
  const commandPath = lookup.stdout?.split(/\r?\n/).find(Boolean);
  if (!commandPath) {
    throw new Error('未找到 VS Code CLI；请设置 FISHSTOCK_VSCODE_EXECUTABLE');
  }
  const installRoot = resolve(dirname(commandPath), '..');
  const executable = join(installRoot, 'Code.exe');
  const cli = readdirSync(installRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(installRoot, entry.name, 'resources', 'app', 'out', 'cli.js'))
    .filter(existsSync)
    .sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0];
  if (!existsSync(executable) || !cli) {
    throw new Error(`VS Code CLI 安装不完整：${installRoot}`);
  }
  return {
    command: executable,
    args: [cli],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' },
  };
}

const code = resolveCodeCli();
const args = [
  ...code.args,
  '--new-window',
  '--wait',
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  `--user-data-dir=${userDataDir}`,
  `--extensions-dir=${extensionsDir}`,
  `--extensionDevelopmentPath=${root}`,
  `--extensionTestsPath=${suite}`,
  root,
];

try {
  // 第二次启动复用隔离配置，验证首次写入的汇率能跨 Extension Host 保留。
  for (const reload of ['0', '1']) {
    const resultFile = join(temporaryRoot, `result-${reload}.txt`);
    const result = spawnSync(code.command, args, {
      cwd: root,
      env: { ...code.env, FISHSTOCK_SMOKE_RELOAD: reload, FISHSTOCK_SMOKE_RESULT: resultFile },
      stdio: 'inherit',
      timeout: 120_000,
    });
    if (result.error) {
      throw result.error;
    }
    const report = existsSync(resultFile) ? readFileSync(resultFile, 'utf8') : '未收到测试完成标记';
    if (result.status !== 0 || report !== 'ok') {
      throw new Error(`第 ${Number(reload) + 1} 次 Extension Host 冒烟测试失败，退出码 ${result.status ?? '未知'}，${report}`);
    }
  }
} finally {
  try {
    rmSync(temporaryRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 250,
    });
  } catch (error) {
    // Windows 可能短暂占用刚退出的 Extension Host 文件；清理失败不应掩盖测试结果。
    process.stderr.write(
      `${format('无法删除隔离冒烟目录 %s：%s\n', temporaryRoot, error instanceof Error ? error.message : String(error))}`,
    );
  }
}
