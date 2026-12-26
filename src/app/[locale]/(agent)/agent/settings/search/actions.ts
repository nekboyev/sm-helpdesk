'use server';

import * as z from 'zod';
import { isHdcError, requestSearchIndex, searchIndexSnapshot } from '@/modules/hdc/api';
import { isHdkError } from '@/modules/hdk/api/errors';
import { checkSearchSetting, saveSearchSetting, searchSettingsText } from '@/modules/hdk/api/search-settings';
import { requireStaffActor } from '@/modules/hdu/api';
import { logEvent } from '@/lib/log';
import { changeCount, KINDS } from './view';

const command = z.strictObject({
  kind: z.enum(KINDS),
  text: z.string().max(100_000),
  intent: z.enum(['check', 'save']),
  clear: z.boolean(),
});

/** На странице общая фраза, причина для дежурного в журнале. Без текста ошибки: в нём бывают значения настройки. */
const logFailure = (step: 'check' | 'save' | 'index', error: unknown) =>
  logEvent('warn', 'settings.search_failed', { error: error instanceof Error ? error.name : 'unknown', step });

export type EditorResult =
  | { status: 'saved'; text: string }
  | { status: 'checked' }
  | { status: 'line'; line: number }
  | { status: 'invalid_input' | 'stale_session' | 'forbidden' | 'clear' | 'problem' };

export async function saveSearchSettingAction(form: FormData): Promise<EditorResult> {
  const staff = await requireStaffActor({ roles: ['admin'] });
  const input = command.safeParse({
    kind: form.get('kind'), text: form.get('text'), intent: form.get('intent'), clear: form.get('clear') === 'on',
  });
  if (!input.success) return { status: 'invalid_input' };
  const { kind, text, intent, clear } = input.data;
  try {
    if (intent === 'save' && !changeCount(text) && !clear) return { status: 'clear' };
    const result = intent === 'check' ? checkSearchSetting(staff, { kind, text }) : await saveSearchSetting(staff, { kind, text });
    if (!result.ok) return { status: 'line', line: result.line };
    return intent === 'check' ? { status: 'checked' } : { status: 'saved', text: (await searchSettingsText(staff))[kind] };
  } catch (error) {
    if (isHdkError(error) && (error.code === 'invalid_input' || error.code === 'stale_session' || error.code === 'forbidden')) return { status: error.code };
    logFailure(intent, error);
    return { status: 'problem' };
  }
}

export async function refreshIndexAction() {
  return searchIndexSnapshot(await requireStaffActor({ roles: ['admin'] }));
}

export async function indexAction(data: FormData) {
  const staff = await requireStaffActor({ roles: ['admin'] });
  const task = data.get('task');
  try {
    await requestSearchIndex(staff, task === 'sync' ? { task } : {
      task, collection: data.get('collection'), confirm: data.get('confirm') === 'yes',
    });
    return { ok: true, task: task === 'sync' ? 'sync' : 'reindex' } as const;
  } catch (error) {
    if (isHdcError(error)) return { ok: false, error: error.code } as const;
    logFailure('index', error);
    return { ok: false, error: 'failure' } as const;
  }
}
