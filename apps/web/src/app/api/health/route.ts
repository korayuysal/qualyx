import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { sql } from 'drizzle-orm';
import { JOB_RUN_SCENARIO, JOB_SCHEDULE_TICK, QUEUE_SCHEMA } from '@qualyx/core';

// Public (uptime monitors call it): no secrets, only up/down, a timestamp and job counts.

/** The worker completes the schedule tick every minute; three missed ticks mean nobody is working the queue. */
const MAX_TICK_AGE_MS = 3 * 60_000;

type QueueRow = { last_tick: Date | string | null; waiting: number | string; active: number | string };

async function queueState() {
  const jobs = sql`${sql.identifier(QUEUE_SCHEMA)}.job`;
  try {
    const result = await db.execute(sql`
      select
        (select max(completed_on) from ${jobs} where name = ${JOB_SCHEDULE_TICK} and state = 'completed') as last_tick,
        (select count(*) from ${jobs} where name = ${JOB_RUN_SCENARIO} and state in ('created', 'retry')) as waiting,
        (select count(*) from ${jobs} where name = ${JOB_RUN_SCENARIO} and state = 'active') as active
    `);
    const row = (result as unknown as { rows: QueueRow[] }).rows[0];
    const lastTick = row.last_tick ? new Date(row.last_tick) : null;
    const running = lastTick !== null && Date.now() - lastTick.getTime() <= MAX_TICK_AGE_MS;
    return {
      status: running ? 'running' : 'stalled',
      lastTickAt: lastTick?.toISOString() ?? null,
      waitingRuns: Number(row.waiting),
      activeRuns: Number(row.active),
    };
  } catch {
    return { status: 'unknown' }; // pg-boss has not created its tables yet
  }
}

export async function GET() {
  try {
    await db.execute(sql`SELECT 1`);
  } catch {
    return NextResponse.json({ status: 'error', db: 'disconnected', queue: { status: 'unknown' } }, { status: 503 });
  }
  const queue = await queueState();
  // 200 while the database is up, so the app stays "up" for deploy checks; "degraded" tells monitors the worker is not.
  return NextResponse.json({ status: queue.status === 'running' ? 'ok' : 'degraded', db: 'connected', queue });
}
