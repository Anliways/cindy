/**
 * scheduler/list.ts — schedule_list tool
 *
 * 本机结果透传 Scheduler.list(filter?) 返回值，与 maker.schedule.list() IPC 同形（plan
 * §C.6 硬规则：禁止 snake/camel 二次转换或裁字段，MCP / GUI 必须看到同一份数据）。
 * 其它电脑的结果来自对方的同一 IPC，按电脑分组。
 */

import { z } from 'zod';

import { SCHEDULE_STATUS } from './_enums.js';
import { readDeviceShape, readOnDevices } from './_devices.js';
import type { SchedulerMcpDeps } from '../types.js';
import type { SchedulerToolRegistry } from '../cindy_schedulerToolRegistry.js';

/** Case-insensitive substring match over the fields a user would recognize a schedule by. */
export function filterSchedulesByText(rows: unknown, query: string | undefined): unknown {
  const needle = query?.trim().toLowerCase();
  if (!needle || !Array.isArray(rows)) return rows;
  return rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const schedule = row as Record<string, unknown>;
    return [
      schedule.id,
      schedule.name,
      schedule.prompt,
      schedule.targetSessionId,
      (schedule.prTrigger as { url?: string } | undefined)?.url,
      schedule.workingDir,
      (schedule.preRunHook as { command?: unknown } | undefined)?.command,
      (schedule.scriptConfig as { command?: unknown } | undefined)?.command,
    ].some((value) => typeof value === 'string' && value.toLowerCase().includes(needle));
  });
}

function normalizeTargetSessionFilter(targetSessionId: string | undefined): string | null {
  const trimmed = targetSessionId?.trim();
  if (!trimmed) return null;
  const idx = trimmed.indexOf('::');
  const bare = idx >= 0 ? trimmed.slice(idx + 2).trim() : trimmed;
  return bare || null;
}

function targetSessionMatches(raw: string, targetSessionId: string | undefined, deviceId?: string): boolean {
  const requested = targetSessionId?.trim() ?? '';
  if (!requested) return true;
  const rawBare = normalizeTargetSessionFilter(raw);
  const requestedBare = normalizeTargetSessionFilter(requested);
  if (!rawBare || !requestedBare || rawBare !== requestedBare) return false;
  // A qualified request must remain scoped to the named computer. Bare requests
  // intentionally match the qualified remote value after readOnDevices prefixes it.
  const requestedDevice = requested.includes('::') ? requested.slice(0, requested.indexOf('::')).trim() : null;
  const rawDevice = raw.includes('::') ? raw.slice(0, raw.indexOf('::')).trim() : deviceId ?? null;
  return !requestedDevice || requestedDevice === rawDevice;
}

export function filterSchedulesByTargetSession(rows: unknown, targetSessionId: string | undefined, deviceId?: string): unknown {
  if (!normalizeTargetSessionFilter(targetSessionId) || !Array.isArray(rows)) return rows;
  return rows.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const raw = (row as Record<string, unknown>).targetSessionId;
    if (typeof raw !== 'string') return false;
    return targetSessionMatches(raw, targetSessionId, deviceId);
  });
}

const COMPACT_SCHEDULE_KEYS = [
  'id',
  'name',
  'status',
  'kind',
  'jobType',
  'executionMode',
  'recurring',
  'cronExpr',
  'intervalMs',
  'timezone',
  'manual',
  'targetSessionId',
  'workingDir',
  'agentKind',
  'modelAgentKind',
  'model',
  'providerId',
  'modelAgentDeviceId',
  'agentDeviceId',
  'modelGroupId',
  'prTrigger',
  'nextFireAt',
  'lastFiredAt',
  'lastRunStatus',
  'silentWhenIdle',
  'notify',
  'expireAt',
] as const;

/** 显式 compact=true 时的轻量摘要投影：省略大段 prompt / preRunHook / scriptConfig 正文，避免列表超 50KB 溢出。 */
export function compactSchedules(rows: unknown): unknown {
  if (!Array.isArray(rows)) return rows;
  return rows.map((row) => {
    if (!row || typeof row !== 'object') return row;
    const schedule = row as Record<string, unknown>;
    const summary: Record<string, unknown> = {};
    for (const key of COMPACT_SCHEDULE_KEYS) {
      if (schedule[key] !== undefined) summary[key] = schedule[key];
    }
    if (typeof schedule.prompt === 'string') summary.promptChars = schedule.prompt.length;
    if (schedule.preRunHook && typeof schedule.preRunHook === 'object') {
      summary.hasPreRunHook = true;
    }
    if (schedule.scriptConfig && typeof schedule.scriptConfig === 'object') {
      summary.hasScriptConfig = true;
    }
    return summary;
  });
}

export function registerScheduleListTool(
  registry: SchedulerToolRegistry,
  deps: SchedulerMcpDeps,
): void {
  registry.register({
    name: 'schedule_list',
    category: 'scheduler',
    description:
      '列出定时任务。默认只列本机的（与本机 GUI 列表同源同形）；定时任务保存在各自的电脑上，要确认「有没有 / 是否在跑」须传 device="all" 把其它电脑一并查到，结果按电脑分组，没查到的电脑会写明原因（partial=true 时不能断言不存在）。可按 status（active / paused / expired）、targetSessionId（精确匹配绑定任务 id）和 query（按名称、提示词、绑定任务 id、工作目录、检查脚本命令做文本匹配，如 PR 链接）筛选。默认返回 Schedule[] 完整字段；数量较多时推荐传 compact=true 只返回关键摘要（省略长 prompt / 脚本正文），需要详情再对单条调 schedule_get。',
    inputShape: {
      status: z
        .enum(SCHEDULE_STATUS)
        .optional()
        .describe('过滤指定状态；不传 = 不按状态过滤'),
      targetSessionId: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('精确筛选绑定到指定任务 id 的定时任务（支持传裸 sessionId 或 deviceId::sessionId）。'),
      query: z
        .string()
        .min(1)
        .max(512)
        .optional()
        .describe('文本筛选（不区分大小写的子串匹配），如 PR 链接、任务 id 或名称片段。'),
      compact: z
        .boolean()
        .optional()
        .describe('true = 返回轻量摘要（省略 prompt / preRunHook / scriptConfig 正文，防止列表过大触发输出溢出）；省略或 false = 返回完整 Schedule[]。'),
      ...readDeviceShape,
    },
    handler: async ({ status, targetSessionId, query, compact, device }) =>
      readOnDevices(
        deps,
        device,
        (scheduler) => scheduler.list(status ? { status } : undefined),
        {
          op: 'list',
          args: [status ? { status } : undefined],
          map: (rows, deviceId) => {
            const byTarget = filterSchedulesByTargetSession(rows, targetSessionId, deviceId);
            const filtered = filterSchedulesByText(byTarget, query);
            return compact ? compactSchedules(filtered) : filtered;
          },
        },
        // 本机结果自带范围,避免把「本机没有」读成「哪台电脑都没有」。
        deps.remote ? { note: '仅本机；其它电脑用 device="all"。' } : {},
      ),
  });
}
