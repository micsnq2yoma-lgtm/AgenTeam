import type { Task } from '../../../shared/types/task';
import { isManagedScheduledJob } from '../../../shared/managedScheduledJob';

export function isUserRule(task: Task) {
  return !task.deleted && !isManagedScheduledJob(task) && task.effectiveAudience === 'user_automation';
}

export function countActiveRules(tasks: Task[]) {
  return tasks.filter(task => isUserRule(task) && task.status === 'running').length;
}

export function safeRuleText(input?: string) {
  const text = input?.trim() ?? '';
  if (!text || text.length > 180 || /[\r\n\x60<>\\]|…$/.test(text)) return '';
  const internalId = /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/i;
  const path = /(?:^|[\s=:：(])(?:[~.]?\/|[a-z]:\/)|workspace\/|task\.md|file:\/\//i;
  const schedule = /(?:[\d*/,-]+\s+){4}[\d*/,-]+/;
  const instructions = /(?:system|assistant|prompt)\s*[:：]|you are |ignore previous|你是|严禁|必须|请严格|以下步骤|系统指令|agenteam\s|\b(?:node|python3?|bash|powershell|curl)\s+\S+/i;
  const diagnostic = /(?:error|exception)\s*[:：]|execution stopped|usage limit|stack trace|too many requests|\bHTTP\s+[45]\d\d|\bat \S+ \(.+:\d+\)/i;
  return [internalId, path, schedule, instructions, diagnostic].some(pattern => pattern.test(text)) ? '' : text;
}

export function ruleSummary(task: Task) {
  return safeRuleText(task.humanSummary) || safeRuleText(task.description);
}

type Schedule = Pick<Task, 'executionMode' | 'cronExpression' | 'cronTimezone' | 'intervalMinutes' | 'dispatchAt' | 'trigger'>;

export function ruleTime(ms: number, timeZone?: string): string {
  const date = new Date(ms);
  if (!Number.isFinite(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat('sv-SE', { timeZone: timeZone || undefined, month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  } catch {
    return timeZone ? ruleTime(ms) : '';
  }
}

export function cronLabel(expression: string, en: boolean) {
  const custom = en ? 'Custom schedule' : '自定义周期';
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return custom;
  const [m, h, day, month, week] = fields;
  if (month !== '*') return custom;
  if (day === '*' && week === '*') {
    if (h === '*' && (m === '*' || /^\*\/[1-9]\d?$/.test(m))) {
      const n = m === '*' ? 1 : Number(m.slice(2));
      if (n < 60) return en ? (n === 1 ? 'Every minute' : 'Every ' + n + ' minutes') : '每 ' + n + ' 分钟';
    }
    if (m === '0' && (h === '*' || /^\*\/[1-9]\d?$/.test(h))) {
      const n = h === '*' ? 1 : Number(h.slice(2));
      if (n < 24) return en ? (n === 1 ? 'Hourly' : 'Every ' + n + ' hours') : '每 ' + n + ' 小时';
    }
  }
  if (!/^\d{1,2}$/.test(m) || !/^\d{1,2}$/.test(h) || +m > 59 || +h > 23) return custom;
  const time = h.padStart(2, '0') + ':' + m.padStart(2, '0');
  if (week === '*' && /^\d{1,2}$/.test(day) && +day >= 1 && +day <= 31) {
    return (en ? 'Monthly on day ' + Number(day) : '每月' + Number(day) + '日') + ' ' + time;
  }
  if (day !== '*') return custom;
  if (week === '*') return (en ? 'Daily ' : '每天 ') + time;
  if (week === '1-5') return (en ? 'Weekdays ' : '工作日 ') + time;
  if (!/^[0-7](,[0-7])*$/.test(week)) return custom;
  const labels = en ? ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'] : [...'日一二三四五六'];
  return (en ? '' : '每周') + week.split(',').map(i => labels[+i % 7]).join(en ? ', ' : '、') + ' ' + time;
}

export function formatAutomationScheduleLabel(task: Schedule, locale = 'zh-CN'): string {
  const en = locale.startsWith('en');
  if (task.cronExpression) {
    const zone = task.cronTimezone;
    const suffix = zone && zone !== Intl.DateTimeFormat().resolvedOptions().timeZone && /^[A-Za-z_+\-/0-9]+$/.test(zone)
      ? ' · ' + zone : '';
    return cronLabel(task.cronExpression, en) + suffix;
  }
  if (task.executionMode === 'scheduled' && task.dispatchAt) return (en ? 'Once ' : '定时 ') + ruleTime(task.dispatchAt);
  const condition = task.trigger?.detector.type === 'command';
  const mins = task.intervalMinutes;
  if (mins && (condition || task.executionMode === 'recurring' || task.executionMode === 'loop')) {
    const hours = mins % 60 === 0;
    const n = hours ? mins / 60 : mins;
    const interval = en ? 'Every ' + n + (hours ? ' hour' : ' minute') + (n === 1 ? '' : 's')
      : '每 ' + n + (hours ? ' 小时' : ' 分钟');
    return (condition ? (en ? 'Conditional · ' : '条件触发 · ') : '') + interval;
  }
  if (condition) return en ? 'Conditional' : '条件触发';
  return en ? 'Once' : '仅执行一次';
}
