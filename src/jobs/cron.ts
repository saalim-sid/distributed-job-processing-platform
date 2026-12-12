import { parseExpression } from 'cron-parser';

export function nextRunAt(cronExpression: string, timezone: string = 'UTC'): Date {
  try {
    return parseExpression(cronExpression, { tz: timezone }).next().toDate();
  } catch {
    throw new Error(`Invalid cron expression "${cronExpression}" or timezone "${timezone}"`);
  }
}
