import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateTestData, schema } from '@qualyx/core';
import { WS, freshDatabase, params, request, signInAs, state } from '../helpers';

vi.mock('@/lib/db', async () => (await import('../helpers')).dbModule);
vi.mock('@/lib/auth', async () => (await import('../helpers')).authModule);

const report = await import('@/app/api/runs/[id]/report/route');

const testData = generateTestData({ seed: 'report', refDate: new Date('2026-12-06T10:00:00Z'), adults: 1, children: 0 });

async function addFinishedRun() {
  const [scenario] = await state.db
    .insert(schema.scenarios)
    .values({ workspaceId: WS, name: 'Checkout', prompt: 'Buy a shirt', url: 'https://shop.example.com' })
    .returning();
  const [run] = await state.db
    .insert(schema.runs)
    .values({ workspaceId: WS, scenarioId: scenario.id, status: 'completed', totalTests: 1, passed: 1, completedAt: new Date() })
    .returning();
  await state.db.insert(schema.testResults).values({
    runId: run.id,
    ruleId: 'checkout',
    ruleName: 'Checkout <script>alert(1)</script>',
    appName: 'Shop',
    status: 'passed',
    severity: 'high',
    startedAt: new Date(),
    completedAt: new Date(),
    duration: 1200,
    validationsJson: [
      { validation: 'Cart shows the shirt', passed: true },
      { validation: 'Order confirmation email arrives', passed: false, skipped: true, details: 'Not checked: stopped before payment' },
    ],
    testDataJson: testData,
  });
  return run;
}

describe('GET /api/runs/[id]/report', () => {
  beforeEach(async () => {
    await freshDatabase();
  });

  it('needs authentication', async () => {
    const run = await addFinishedRun();
    expect((await report.GET(request(`/api/runs/${run.id}/report`), params({ id: run.id }))).status).toBe(401);
  });

  it('returns the generated test data in the JSON report', async () => {
    await signInAs();
    const run = await addFinishedRun();

    const res = await report.GET(request(`/api/runs/${run.id}/report?format=json`), params({ id: run.id }));

    expect(res.status).toBe(200);
    const body = await res.json();
    const results = JSON.stringify(body);
    expect(results).toContain(testData.customer.email);
    expect(results).toContain('"skipped":true');
  });

  it('shows test data, unchecked validations and escapes names in the HTML report', async () => {
    await signInAs();
    const run = await addFinishedRun();

    const html = await (await report.GET(request(`/api/runs/${run.id}/report`), params({ id: run.id }))).text();

    expect(html).toContain('Test data');
    expect(html).toContain(testData.customer.passport.number);
    expect(html).toContain('not checked:');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('returns 404 for unknown and malformed ids', async () => {
    await signInAs();
    expect((await report.GET(request('/x'), params({ id: 'nope' }))).status).toBe(404);
    expect((await report.GET(request('/x'), params({ id: crypto.randomUUID() }))).status).toBe(404);
  });
});
