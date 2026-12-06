import { NextResponse } from 'next/server';
import { z } from 'zod';
import { verifyApiOrSession } from '@/lib/api-auth';
import { parseJsonBody } from '@/lib/http';
import { db } from '@/lib/db';
import { schema, deriveScenarioName, PromptScenarioBodySchema } from '@qualyx/core';
import { parse as parseYaml } from 'yaml';

const ChannelIdsSchema = z.array(z.string().uuid()).max(20);

export async function GET(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const scenarios = await db.select().from(schema.scenarios);
  return NextResponse.json(scenarios);
}

export async function POST(request: Request) {
  const identity = await verifyApiOrSession(request);
  if (!identity.authorized) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const bodyRes = await parseJsonBody<Record<string, unknown>>(request);
  if (!bodyRes.ok) return bodyRes.response;
  const body = bodyRes.data;

  let channelIds: string[] = [];
  if (body.notificationChannelIds !== undefined) {
    const chParsed = ChannelIdsSchema.safeParse(body.notificationChannelIds);
    if (!chParsed.success) {
      return NextResponse.json(
        { error: 'notificationChannelIds must be an array of up to 20 valid UUIDs' },
        { status: 400 },
      );
    }
    channelIds = chParsed.data;
  }

  if (body.prompt !== undefined && body.yamlContent !== undefined) {
    return NextResponse.json(
      { error: 'Provide either a prompt or YAML, not both' },
      { status: 400 },
    );
  }

  if (body.prompt !== undefined) {
    const parsed = PromptScenarioBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid scenario' },
        { status: 400 },
      );
    }
    const { name, description, prompt, url } = parsed.data;
    const finalName = name ?? deriveScenarioName(prompt, url);

    const [scenario] = await db
      .insert(schema.scenarios)
      .values({
        name: finalName,
        description: description || null,
        prompt,
        url,
        severity:
          typeof body.severity === 'string' && ['critical', 'high', 'medium', 'low'].includes(body.severity)
            ? (body.severity as 'critical' | 'high' | 'medium' | 'low')
            : 'medium',
        stepsJson: Array.isArray(body.stepsJson) ? body.stepsJson.map(String) : null,
        validationsJson: Array.isArray(body.validationsJson) ? body.validationsJson.map(String) : null,
        notificationChannelIds: channelIds,
        notifyOn:
          typeof body.notifyOn === 'string' && ['failure', 'always', 'success'].includes(body.notifyOn)
            ? (body.notifyOn as 'failure' | 'always' | 'success')
            : 'failure',
        testDataEnabled: body.testDataEnabled === true,
        paymentTestMode: body.paymentTestMode === true,
        createdBy: identity.userId ?? null,
        updatedBy: identity.userId ?? null,
      })
      .returning();

    return NextResponse.json({ id: scenario.id }, { status: 201 });
  }

  if (body.yamlContent !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const description = typeof body.description === 'string' ? body.description : undefined;
    const yamlContent = String(body.yamlContent);
    if (!name) {
      return NextResponse.json({ error: 'Name is required' }, { status: 400 });
    }
    try {
      parseYaml(yamlContent);
    } catch (e) {
      return NextResponse.json(
        { error: `Invalid YAML: ${e instanceof Error ? e.message : 'Parse error'}` },
        { status: 400 },
      );
    }

    const [scenario] = await db
      .insert(schema.scenarios)
      .values({
        name,
        description: description || null,
        yamlContent,
        notificationChannelIds: channelIds,
        notifyOn:
          typeof body.notifyOn === 'string' && ['failure', 'always', 'success'].includes(body.notifyOn)
            ? (body.notifyOn as 'failure' | 'always' | 'success')
            : 'failure',
        createdBy: identity.userId ?? null,
        updatedBy: identity.userId ?? null,
      })
      .returning();

    return NextResponse.json({ id: scenario.id }, { status: 201 });
  }

  return NextResponse.json(
    { error: 'Either prompt+url or yamlContent is required' },
    { status: 400 },
  );
}
