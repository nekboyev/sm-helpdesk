import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// Сбои на экранах настройки видны только администратору на странице. Дежурному нужна запись в журнале: в день запуска
// по ней видно, что именно ответил сервис почты или почему не сохранился поиск (план GO1, замечание ревью).

const mock = vi.hoisted(() => ({
  sendInboundTest: vi.fn(), saveSearchSetting: vi.fn(), requestSearchIndex: vi.fn(),
  coded: (error: unknown) => typeof (error as { code?: unknown }).code === 'string',
}));

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock('next-intl/server', () => ({ getLocale: async () => 'ru', getTranslations: async () => () => '' }));
vi.mock('@/modules/hdu/api', () => ({ requireStaffActor: async () => ({ actor: { type: 'staff' } }) }));
vi.mock('@/modules/hdn/api/mail-settings', () => ({ isHdnError: mock.coded, sendInboundTest: mock.sendInboundTest }));
vi.mock('@/modules/hdc/api', () => ({ isHdcError: mock.coded, requestSearchIndex: mock.requestSearchIndex, searchIndexSnapshot: vi.fn() }));
vi.mock('@/modules/hdk/api/errors', () => ({ isHdkError: mock.coded }));
vi.mock('@/modules/hdk/api/search-settings', () => ({
  checkSearchSetting: vi.fn(), saveSearchSetting: mock.saveSearchSetting, searchSettingsText: vi.fn(),
}));

import { inboundTestAction } from '@/app/[locale]/(agent)/agent/settings/mail/actions';
import { indexAction, saveSearchSettingAction } from '@/app/[locale]/(agent)/agent/settings/search/actions';
import { setLogSinkForTests } from '@/lib/log';

const lines: unknown[][] = [];
beforeEach(() => {
  lines.length = 0;
  setLogSinkForTests((...line) => lines.push(line));
});
afterEach(() => setLogSinkForTests(null));

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};
/** Ошибка с текстом, который в журнал попадать не должен. */
const failure = (name: string, extra: object = {}) => Object.assign(new Error('client@example.uz'), { name }, extra);

test('пробное письмо: отказ сервиса почты пишется в журнал со статусом ответа, без адреса', async () => {
  mock.sendInboundTest.mockRejectedValueOnce(failure('MailError', { status: 403 }));
  await expect(inboundTestAction(form({ address: 'support@example.uz' }))).rejects.toThrow('redirect /ru/agent/settings/mail?tab=support&error=test');
  expect(lines).toEqual([['warn', 'settings.mail_test_failed', { error: 'MailError', status: 403 }]]);
});

test('поиск: сбой сохранения и постановки индексации пишется в журнал без текста ошибки', async () => {
  mock.saveSearchSetting.mockRejectedValueOnce(failure('DatabaseError'));
  const setting = form({ kind: 'synonyms', text: 'касса, kassa', intent: 'save' });
  expect(await saveSearchSettingAction(setting)).toEqual({ status: 'problem' });
  mock.requestSearchIndex.mockRejectedValueOnce(failure('TypeError'));
  expect(await indexAction(form({ task: 'sync' }))).toEqual({ ok: false, error: 'failure' });
  expect(lines).toEqual([
    ['warn', 'settings.search_failed', { error: 'DatabaseError', step: 'save' }],
    ['warn', 'settings.search_failed', { error: 'TypeError', step: 'index' }],
  ]);
});

test('ожидаемый отказ модуля в журнал не пишется: причину видит администратор', async () => {
  mock.requestSearchIndex.mockRejectedValueOnce(failure('HdcError', { code: 'forbidden' }));
  expect(await indexAction(form({ task: 'sync' }))).toEqual({ ok: false, error: 'forbidden' });
  expect(lines).toEqual([]);
});
