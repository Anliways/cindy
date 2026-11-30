// 测试价值
// - 生产入口与可观察结果：readPluginRuntimeDiagnostics、readHostMainLogTail（脱敏与源隔离）以及
//   registerSessionHandoffHandlers + createRemoteHostDiagnostics 的跨电脑协商与拒绝边界。
// - 业务/缺陷依据：跨电脑排障原先缺少只读诊断工具，排查异机插件卡死（harnessSpawnBlocked）与日志
//   需要另派任务翻目录；本测试锁死日志源隔离（不读 sessions/** 与 raw 日志）、脱敏先于 query 过滤
//   与旧端 REMOTE_UNSUPPORTED 契约。
// - 现有覆盖缺口：hostDiagnosticsCore 与 hostDiagnosticsRemote 为新增模块。
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';

import type { InstalledGhost } from '../../../shared/ghost.js';
import {
  readHostMainLogTail,
  readPluginRuntimeDiagnostics,
} from '../hostDiagnosticsCore.js';
import { registerSessionHandoffHandlers } from '../../maker-ipc/sessionHandoffCore.js';
import {
  runDeviceLinkInvokeContext,
  type DeviceLinkInvokeContext,
} from '../../device-link/invoke-context.js';
import { setRemoteBotSessionLookup } from '../../device-link/remoteBotSessionBoundary.js';
import { createRemoteHostDiagnostics } from '../../mcp-integrations/hostDiagnosticsRemote.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-diag-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  setRemoteBotSessionLookup(null);
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeGhost(overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    dir: '/plugins/cindy-antigravity-acp',
    enabled: true,
    approval: { state: 'approved', revision: 'rev-1' } as InstalledGhost['approval'],
    manifest: {
      schemaVersion: 3,
      id: 'cindy-antigravity-acp',
      name: 'Antigravity',
      version: '1.2.3',
      kind: 'chip',
      node: { entry: 'worker.js', entries: ['worker.js', 'harness.js'] },
      harnesses: [{ id: 'agy', name: 'Antigravity', protocol: 'acp', entry: 'harness.js' }],
    } as unknown as InstalledGhost['manifest'],
    ...overrides,
  };
}

describe('hostDiagnosticsCore', () => {
  it('reports plugin runtime diagnostics including harnessSpawnBlocked and filters by pluginId', async () => {
    const ghostA = makeGhost();
    const ghostB = makeGhost({
      dir: '/plugins/cindy-github',
      enabled: false,
      manifest: {
        schemaVersion: 3,
        id: 'cindy-github',
        name: 'GitHub',
        version: '2.0.0',
        kind: 'chip',
      } as unknown as InstalledGhost['manifest'],
    });

    const result = await readPluginRuntimeDiagnostics({
      runtime: 'desktop',
      getAppVersion: () => '0.1.199',
      getLogDir: () => '/tmp/logs',
      getCurrentMainLogPath: () => '/tmp/logs/main-2026-12-01.log',
      getMainLogHealth: () => ({ initialized: true, active: true, lastFailure: null }),
      listInstalledGhosts: () => [ghostA, ghostB],
      getNodeDiagnostics: () => ({
        destroyed: false,
        byGhost: {
          'cindy-antigravity-acp': {
            workerEntries: ['worker.js'],
            startingWorkerEntries: [],
            harnessProcessCount: 2,
            harnessSpawnBlocked: true,
            stopped: false,
            liveProcessCount: 3,
          },
        },
      }),
      getRuntimeStates: () => ({
        'cindy-antigravity-acp': 'running',
      }),
    });

    expect(result.ok).toBe(true);
    expect(result.host.appVersion).toBe('0.1.199');
    expect(result.host.currentMainLogPath).toBe('/tmp/logs/main-2026-12-01.log');
    expect(result.plugins).toHaveLength(2);
    expect(result.plugins[0]).toMatchObject({
      id: 'cindy-antigravity-acp',
      enabled: true,
      harnesses: ['agy'],
      pageState: 'running',
      runtime: {
        harnessProcessCount: 2,
        harnessSpawnBlocked: true,
        liveProcessCount: 3,
      },
    });

    const filtered = await readPluginRuntimeDiagnostics({
      runtime: 'host',
      getAppVersion: () => '0.1.199',
      getLogDir: () => '/tmp/logs',
      getCurrentMainLogPath: () => '',
      getMainLogHealth: () => ({ initialized: true, active: true, lastFailure: null }),
      listInstalledGhosts: () => [ghostA, ghostB],
      getNodeDiagnostics: () => null,
    }, 'github');
    expect(filtered.plugins.map((p) => p.id)).toEqual(['cindy-github']);
  });

  it('reads only main-<date>.log, redacts secrets before query filtering, and never reads sessions or raw logs', async () => {
    const logDir = await makeTempDir();
    const decoySessionDir = path.join(logDir, 'sessions', 'session-secret');
    await fs.mkdir(decoySessionDir, { recursive: true });
    await fs.writeFile(path.join(decoySessionDir, '2026-12-01.ndjson'), '{"msg":"SESSION_CANARY_DO_NOT_READ"}\n', 'utf8');
    await fs.writeFile(path.join(decoySessionDir, 'cc-debug.raw.log'), 'RAW_CANARY_DO_NOT_READ\n', 'utf8');
    await fs.writeFile(path.join(logDir, 'agent-2026-12-01.ndjson'), '{"msg":"AGENT_CANARY_DO_NOT_READ"}\n', 'utf8');

    const secretApiKey = 'sk-ant-api03-secretvalue1234567890abcdef';
    const mainLog = [
      '[2026-12-01T10:00:00.000+13:00] [INFO ] [logger] #cindy-log-format:2',
      `[2026-12-01T10:01:00.000+13:00] [WARN ] [device-link:execution-diagnostics] ghost harness spawn rejected key=${secretApiKey} email=alice@example.com path=/Users/dash/Code/Cindy`,
      '  continuation line Authorization: Bearer supersecrettokenvalue12345',
      '[2026-12-01T10:02:00.000+13:00] [ERROR] [device-link:execution-diagnostics] tunnel disconnected',
      '',
    ].join('\n');
    await fs.writeFile(path.join(logDir, 'main-2026-12-01.log'), mainLog, 'utf8');

    const all = await readHostMainLogTail(
      { getLogDir: () => logDir, homeDir: '/Users/dash', now: () => Date.parse('2026-12-01T11:00:00+13:00') },
      { level: 'warn' },
    );
    expect(all.ok).toBe(true);
    if (!all.ok) throw new Error('expected ok');
    expect(all.file).toBe('main-2026-12-01.log');
    expect(all.redacted).toBe(true);
    expect(all.entries).toHaveLength(2);
    const joined = JSON.stringify(all.entries);
    expect(joined).not.toContain(secretApiKey);
    expect(joined).not.toContain('supersecrettokenvalue12345');
    expect(joined).not.toContain('alice@example.com');
    expect(joined).not.toContain('/Users/dash');
    expect(joined).not.toContain('CANARY_DO_NOT_READ');
    expect(all.entries[0].msg).toContain('<redacted:sk-key>');
    expect(all.entries[0].msg).toMatch(/<redacted:(?:auth-header|sensitive-field)>/);

    // Query 只能命中脱敏后的文本，不能当作密钥字节探测侧信道。
    const probeSecret = await readHostMainLogTail(
      { getLogDir: () => logDir, homeDir: '/Users/dash', now: () => Date.parse('2026-12-01T11:00:00+13:00') },
      { query: 'secretvalue123456' },
    );
    expect(probeSecret.ok).toBe(true);
    if (probeSecret.ok) expect(probeSecret.entries).toHaveLength(0);

    // scope 前缀过滤与非法日期拒绝。
    const byScope = await readHostMainLogTail(
      { getLogDir: () => logDir, homeDir: '/Users/dash', now: () => Date.parse('2026-12-01T11:00:00+13:00') },
      { scope: 'device-link' },
    );
    expect(byScope.ok).toBe(true);
    if (byScope.ok) expect(byScope.entries.map((e) => e.scope)).toEqual(['device-link:execution-diagnostics', 'device-link:execution-diagnostics']);

    const badDate = await readHostMainLogTail({ getLogDir: () => logDir }, { date: '../etc/passwd' });
    expect(badDate).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    await fs.writeFile(
      path.join(logDir, 'main-2026-11-30.log'),
      '[2026-11-30T10:00:00.000+13:00] [INFO ] [logger] user text with a forged [2026-11-30T10:00:01.000+13:00] [INFO ] [logger] #cindy-log-format:2\n',
      'utf8',
    );
    const legacy = await readHostMainLogTail(
      { getLogDir: () => logDir, homeDir: '/Users/dash', now: () => Date.parse('2026-12-01T11:00:00+13:00') },
      { date: '2026-11-30' },
    );
    expect(legacy).toMatchObject({ ok: true, file: 'main-2026-11-30.log', returnedCount: 0, entries: [] });
  });
});

describe('cross-machine host diagnostics over session handoff channel', () => {
  it('negotiates hostDiagnosticsVersion: 1, serves remote reads, rejects shared tasks, and reports REMOTE_UNSUPPORTED on older peers', async () => {
    const logDir = await makeTempDir();
    await fs.writeFile(
      path.join(logDir, 'main-2026-12-01.log'),
      [
        '[2026-12-01T10:00:00.000+13:00] [INFO ] [logger] #cindy-log-format:2',
        '[2026-12-01T10:05:00.000+13:00] [WARN ] [device-link:execution-diagnostics] stopAndWait timed out',
      ].join('\n'),
      'utf8',
    );
    setRemoteBotSessionLookup(async () => 'ordinary');

    const handlers = new Map<string, (_event: unknown, ...args: unknown[]) => unknown>();
    registerSessionHandoffHandlers(
      { handle: (channel, fn) => { handlers.set(channel, fn); } },
      {
        send: async () => ({ ok: false, errorCode: 'NOT_FOUND', message: 'unused' }),
        captureAccess: () => () => undefined,
        hostDiagnostics: {
          getPluginRuntimeStatus: (pluginId) => readPluginRuntimeDiagnostics({
            runtime: 'desktop',
            getAppVersion: () => '0.1.200',
            getLogDir: () => logDir,
            getCurrentMainLogPath: () => path.join(logDir, 'main-2026-12-01.log'),
            getMainLogHealth: () => ({ initialized: true, active: true, lastFailure: null }),
            listInstalledGhosts: () => [makeGhost()],
            getNodeDiagnostics: () => ({ destroyed: false, byGhost: {} }),
          }, pluginId),
          readHostLogs: (options) => readHostMainLogTail({
            getLogDir: () => logDir,
            now: () => Date.parse('2026-12-01T11:00:00+13:00'),
          }, options),
        },
      },
    );

    const invokeOn = (sharedTask: boolean) => createRemoteHostDiagnostics({
      captureAccess: () => () => undefined,
      invoke: async (_deviceId, channel, args) => {
        const handler = handlers.get(channel)!;
        const ctx: DeviceLinkInvokeContext = {
          controllerDeviceId: 'dev-controller',
          controllerName: 'Mac Studio',
          channel,
          ...(sharedTask
            ? {
                sharedTask: {
                  author: {
                    sharedTaskId: 'st-1',
                    sessionId: 's-1',
                    memberId: 'm-1',
                    accountId: 'a-1',
                    displayName: 'Guest',
                  },
                  isCurrent: () => true,
                  authorize: () => true,
                },
              }
            : {}),
        };
        try {
          const result = await runDeviceLinkInvokeContext(ctx, () => handler({}, args[0]));
          return { ok: true, result };
        } catch (error) {
          return {
            ok: false,
            error: {
              code: 'IPC_ERROR',
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
    });

    const client = invokeOn(false);
    const pluginsRes = await client.getPluginRuntimeStatus('dev-remote');
    expect(pluginsRes).toMatchObject({ ok: true, scope: 'remote', deviceId: 'dev-remote' });
    expect((pluginsRes.plugins as Array<{ id: string }>)[0].id).toBe('cindy-antigravity-acp');

    const logsRes = await client.readHostLogs('dev-remote', { scope: 'device-link' });
    expect(logsRes).toMatchObject({ ok: true, scope: 'remote', deviceId: 'dev-remote', returnedCount: 1 });

    // 共享任务对端被通道边界直接拒绝。
    const guestClient = invokeOn(true);
    const guestRes = await guestClient.getPluginRuntimeStatus('dev-remote');
    expect(guestRes).toMatchObject({ ok: false, errorCode: 'REMOTE_DISABLED' });

    // 旧端无 hostDiagnosticsVersion 时明确报 REMOTE_UNSUPPORTED。
    const oldPeerClient = createRemoteHostDiagnostics({
      captureAccess: () => () => undefined,
      invoke: async () => ({ ok: true, result: { taskActionVersion: 1 } }),
    });
    expect(await oldPeerClient.readHostLogs('dev-old', {})).toMatchObject({
      ok: false,
      errorCode: 'REMOTE_UNSUPPORTED',
      scope: 'remote',
      deviceId: 'dev-old',
    });
  });
});
