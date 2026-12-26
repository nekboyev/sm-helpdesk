import { Socket } from 'node:net';
import { PgBoss } from 'pg-boss';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { GET as robots } from '@/app/(public)/robots.txt/route';
import { GET as sitemapRu } from '@/app/(public)/sitemap-ru.xml/route';
import { GET as llms } from '@/app/(public)/llms.txt/route';
import { POST as chatMessage } from '@/app/api/chat/messages/route';
import { POST as chatHandoff } from '@/app/api/chat/visitor-handoff/route';
import { POST as chatStart } from '@/app/api/chat/visitor-session/route';
import { GET as chatWidget } from '@/app/api/chat/visitor-widget/route';
import { POST as kbAnswer } from '@/app/api/kb/answer/route';
import { POST as kbFeedback } from '@/app/api/kb/feedback/route';
import { GET as kbSearch } from '@/app/api/kb/search/route';
import { POST as kbView } from '@/app/api/kb/view/route';
import * as mcp from '@/app/api/mcp/route';
import * as channelHook from '@/app/api/webhooks/channels/[key]/route';
import * as telephonyHook from '@/app/api/webhooks/telephony/[key]/route';
import { POST as trackerHook } from '@/app/api/webhooks/tracker/route';
import { parseAiEnv, parseCdnEnv, parseEnv, parseLinkCheckEnv } from '@/env';
import { LOCALES } from '@/i18n/locales';
import { aiConfig } from '@/modules/hda/api/config';
import { getAiClient } from '@/modules/hda/client';
import { bossOptions } from '@/modules/hdc/api';
import { MemoryJobQueue, setJobQueueForTests } from '@/modules/hdc/testing';
import { publicArticlePage, publicFeed, publicHome, publicPopular, publicReleases, publicSiteCodes } from '@/modules/hdk/api/public';
import { createTicket } from '@/modules/hdt/api';
import { provisionFromSmartup } from '@/modules/hdu/core/provision';
import { SCHEDULES, startWorker } from '@/worker/main';
import { migrate } from '../../scripts/db/migrate.mjs';
import { clientCtx, newSmartupUser, staffWithRole } from './helpers/auth';
import { appUrl, dropMigratedObjects, pools } from './helpers/db';

// Граница этапа 1 (план GO1, раздел 5.1, работа 7; план RDY1, 7г): каналы, телефония, чат на сайте, открытая справка,
// AI-сотрудники, помощник и таск-менеджер в первый запуск не входят, но их код есть в образе. Переключателя этапов в
// коде нет: функция молчит, пока для неё не создан аккаунт, ключ или настройка. Здесь проверяется это состояние "ничего
// не создано" на обработчиках адресов и на очереди фонового процесса.
//
// Что уже доказано рядом и не повторяется: выключенный аккаунт чата сайта (site-chat), чат кабинета по умолчанию выключен
// (org-chat-enabled), признак AI новой организации (hdu-ai-consent), ответ AI по справке по умолчанию выключен
// (kb-answer-settings), события AI-сотруднику без адреса (hda-agent-events), запись звонка (call-recordings и
// call-recording-listen), неверные и отозванные токены MCP (hda-mcp-server), биллинг и HRM без ключей (org-billing,
// hrm-verifix). Пункты меню: tests/unit/agent-nav.test.ts.

const HUB = process.env.HUB_URL as string;
const RANDOM_KEY = 'k'.repeat(43);

type Snapshot = Map<string, { rows: number; hash: string }>;

/** Число строк и отпечаток содержимого каждой таблицы портала, таблиц входа и очереди задач. */
async function snapshot(): Promise<Snapshot> {
  const tables = await pools.root.query<{ name: string }>(
    `select format('%I.%I', schemaname, tablename) as name from pg_tables
     where schemaname in ('public', 'auth') or (schemaname = 'pgboss' and tablename = 'job')`,
  );
  const each = tables.rows.map(({ name }) => `select '${name}' as name, count(*)::int as rows, md5(coalesce(string_agg(t::text, E'\\n' order by t::text), '')) as hash from ${name} t`);
  const result = await pools.root.query<{ name: string; rows: number; hash: string }>(each.join(' union all '));
  return new Map(result.rows.map(({ name, rows, hash }) => [name, { rows, hash }]));
}

/** Таблицы, в которых после снимка что-то появилось, исчезло или изменилось. */
async function touchedSince(before: Snapshot): Promise<string[]> {
  return [...(await snapshot())].filter(([name, now]) => before.get(name)?.hash !== now.hash).map(([name]) => name).sort();
}

const request = (path: string, init: { body?: unknown; headers?: Record<string, string> } = {}) =>
  new Request(`${HUB}${path}`, {
    method: init.body === undefined ? 'GET' : 'POST',
    headers: { 'x-forwarded-for': '203.0.113.5', ...(init.body === undefined ? {} : { 'content-type': 'application/json', origin: HUB, 'sec-fetch-site': 'same-origin' }), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
const codeOf = async (response: Response) => ((await response.json()) as { code: string }).code;

/** Первый вход клиента через Smartup, как в день запуска: организацию создаёт вход, а не строка теста. */
async function firstClient() {
  const { server, user } = await newSmartupUser();
  const profile = { id: '1001', name: 'Алишер', companyId: '501', companyName: 'Первая организация' };
  const { orgId } = (await provisionFromSmartup(user.id, server.code, profile)) as { orgId: string };
  return { orgId, ctx: await clientCtx({ userId: user.id }) };
}
const TICKET = { description: 'При сохранении заказа выходит ошибка ORA-01403', type: 'bug', impact: 'blocker', locale: 'ru' };

let jobs: MemoryJobQueue;
let migrated: { filled: string[]; settings: unknown[]; rules: string[] };

beforeAll(async () => {
  // Перед каждым тестом таблицы очищаются, поэтому строки, которые оставляют сами миграции, читаются здесь.
  await dropMigratedObjects();
  await migrate();
  migrated = {
    filled: [...(await snapshot())].filter(([, table]) => table.rows > 0).map(([name]) => name).sort(),
    settings: (await pools.root.query('select code, value from hdc_settings order by code')).rows,
    rules: (await pools.root.query('select pcode from hdw_rules order by pcode')).rows.map((row) => row.pcode as string),
  };
});
beforeEach(() => {
  jobs = new MemoryJobQueue();
  setJobQueueForTests(jobs);
});
afterEach(() => {
  setJobQueueForTests(null);
  vi.restoreAllMocks();
});

test('база сразу после миграций: ни аккаунтов каналов, ни токенов, ни вебхуков, ни статей; из настроек только срок хранения', () => {
  // Перечень точный: миграция, которая заведёт строку ещё в одной таблице или включит настройку, требует решения.
  expect(migrated).toEqual({
    filled: ['hdc_audit_log', 'hdc_settings', 'hdk_space_members', 'hdk_space_translations', 'hdk_spaces', 'hdk_templates', 'hdw_rules'].map((name) => `public.${name}`),
    settings: [{ code: 'retention.client_data_enabled', value: true }],
    rules: ['csat_low_manager', 'p1_oncall', 'sla_breach_lead'],
  });
});

test('окружение рабочего адреса без ключей каналов, AI и таск-менеджера: режимы по умолчанию ничего не включают', () => {
  // Только обязательное для production на настоящем адресе (src/env.ts), значения вымышленные.
  const env = {
    NODE_ENV: 'production',
    HUB_URL: 'https://hub.example.test',
    HUB_DOMAIN: 'hub.example.test',
    DATABASE_URL_APP: 'postgres://hub_app:app-secret@db:5432/hub',
    DATABASE_URL_AUTH: 'postgres://hub_auth:auth-secret@db:5432/hub',
    BETTER_AUTH_SECRET: 'session-secret-of-at-least-32-chars!',
    EMBED_TOKEN_SECRET: 'widget-secret-of-at-least-32-chars!!',
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
    CLIENT_IP_HEADER: 'cf-connecting-ip',
    FILE_STORAGE: 'r2',
    R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
    R2_BUCKET: 'hub-files',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    CLAMAV_HOST: 'clamav',
    TURNSTILE_SITE_KEY: 'site',
    TURNSTILE_SECRET: 'secret',
    MAIL_TRANSPORT: 'resend',
    RESEND_API_KEY: 'key',
    MAIL_FROM: 'hub@mail.example.test',
    RESEND_WEBHOOK_SECRET: `whsec_${Buffer.alloc(24, 3).toString('base64')}`,
  };
  expect(parseEnv(env)).toMatchObject({ DEV_TRACKER: 'manual', HUB_TEST_CHANNEL: '0', HUB_TEST_PBX: '0', HUB_SHOWCASE: '0', OCR: 'off' });
  expect([parseAiEnv(env).mode, parseLinkCheckEnv(env).mode, parseCdnEnv(env).mode]).toEqual(['none', 'stub', 'stub']);
});

test('вебхуки каналов, АТС и таск-менеджера: 404 на любой ключ, в базе и очереди ничего', async () => {
  const before = await snapshot();
  const at = { params: Promise.resolve({ key: RANDOM_KEY }) };
  const update = { update_id: 1, message: { message_id: 1, date: 1_798_000_000, chat: { id: 7, type: 'private' }, from: { id: 7, first_name: 'Гость' }, text: 'Здравствуйте' } };
  const call = { event: 'call-start', uuid: 'call-1', direction: 'inbound', caller: '998901110201', callee: '712000000', date: 1_798_000_000 };
  const answers = {
    channel: await channelHook.POST(request(`/api/webhooks/channels/${RANDOM_KEY}`, { body: update, headers: { 'x-telegram-bot-api-secret-token': RANDOM_KEY } }), at),
    channelConfirm: await channelHook.GET(request(`/api/webhooks/channels/${RANDOM_KEY}?hub.mode=subscribe&hub.verify_token=${RANDOM_KEY}&hub.challenge=42`), at),
    telephony: await telephonyHook.POST(request(`/api/webhooks/telephony/${RANDOM_KEY}`, { body: call }), at),
    telephonyRead: await telephonyHook.GET(request(`/api/webhooks/telephony/${RANDOM_KEY}`), at),
    tracker: await trackerHook(request('/api/webhooks/tracker', { body: { event: 'task.status_changed', ref: 'DEV-1', status: 'done' } })),
  };
  expect(Object.fromEntries(Object.entries(answers).map(([name, response]) => [name, response.status]))).toEqual({ channel: 404, channelConfirm: 404, telephony: 404, telephonyRead: 404, tracker: 404 });
  expect(await touchedSince(before)).toEqual([]);
  expect(jobs.sent).toEqual([]);
});

test('чат на сайте без аккаунта не начинается: ни сессии посетителя, ни гостя, ни обращения', async () => {
  const before = await snapshot();
  const visitor = { name: 'Посетитель', phone: '+998901112233', locale: 'ru' };
  // Без ключа (основной чат сайта) и с выдуманным ключом виджета ответ один: чат выключен.
  for (const widget of [null, 'a'.repeat(32)]) {
    const started = await chatStart(request('/api/chat/visitor-session', { body: { ...visitor, widget } }));
    expect([started.status, await codeOf(started)]).toEqual([403, 'site_chat_off']);
    const greeting = await chatWidget(request(`/api/chat/visitor-widget${widget ? `?key=${widget}` : ''}`));
    expect([greeting.status, await codeOf(greeting)]).toEqual([403, 'site_chat_off']);
  }
  const headers = { authorization: `Visitor ${RANDOM_KEY}` };
  expect((await chatMessage(request('/api/chat/messages', { body: { text: 'Здравствуйте' }, headers }))).status).toBe(404);
  expect((await chatHandoff(request('/api/chat/visitor-handoff', { body: {}, headers }))).status).toBe(404);
  expect(await touchedSince(before)).toEqual([]);
  expect(jobs.sent).toEqual([]);
});

test('сервер MCP без выпущенных токенов отказывает, от попытки остаётся только счётчик частоты', async () => {
  const before = await snapshot();
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  const attempts: Record<string, string>[] = [{}, { authorization: `Bearer hub_at_${'A'.repeat(43)}` }];
  for (const headers of attempts) expect((await mcp.POST(request('/api/mcp', { body, headers }))).status).toBe(401);
  expect((await mcp.GET(request('/api/mcp'))).status).toBe(405);
  expect(await touchedSince(before)).toEqual(['public.hdc_rate_limits']);
  expect(jobs.sent).toEqual([]);
});

/** Следы посетителя открытой справки: счётчик частоты и строка журнала поиска. Поиск открыт и на пустой базе. */
const VISITOR_TRACES = ['public.hdc_rate_limits', 'public.hdk_search_log'];

test('открытая справка на пустой базе: нет разделов, статей, релизов и ответа AI; посетитель не пишет ничего, кроме счётчика и журнала поиска', async () => {
  const before = await snapshot();
  for (const locale of LOCALES) {
    expect((await publicHome({ locale })).spaces.flatMap((space) => space.sections)).toEqual([]);
    expect(await publicPopular({ locale })).toEqual([]);
    expect(await publicReleases({ locale })).toEqual([]);
    expect(await publicFeed({ locale })).toEqual([]);
    expect(await publicArticlePage({ ref: '1', locale })).toBeNull();
  }
  expect(await publicSiteCodes()).toEqual([]);
  // Карта сайта и llms.txt не называют ни одной статьи и ни одного раздела.
  for (const response of [await sitemapRu(request('/sitemap-ru.xml')), await llms(), await robots()]) expect(await response.text()).not.toMatch(/\/kb\/(a|s)\//);

  const found = await kbSearch(request(`/api/kb/search?zone=site&locale=ru&q=${encodeURIComponent('закрыть смену в кассе')}`));
  expect(await found.json()).toMatchObject({ articles: [], answer: false });
  const asked = await kbAnswer(request('/api/kb/answer?zone=site', { body: { question: 'Как закрыть смену в кассе?', locale: 'ru' } }));
  expect(await asked.json()).toEqual({ status: 'no_answer', articles: [] });
  expect((await kbFeedback(request('/api/kb/feedback', { body: { number: 1, locale: 'ru', helpful: true } }))).status).toBe(404);
  expect((await kbView(request('/api/kb/view', { body: { number: 1, locale: 'ru' } }))).status).toBe(204);
  expect((await touchedSince(before)).filter((name) => !VISITOR_TRACES.includes(name))).toEqual([]);
  expect(jobs.sent).toEqual([]);
});

test('первая организация без единой настройки AI: её обращение не попадает ни к помощнику, ни в разбор', async () => {
  expect(getAiClient()).toBeNull();
  expect(await aiConfig()).toMatchObject({ enabled: false, newOrgDefault: false, freeMode: 'off', readActions: false });
  const { ctx } = await firstClient();
  const { ticketId } = await createTicket(ctx, TICKET);
  expect((await pools.root.query('select ai_state from hdt_tickets where ticket_id = $1', [ticketId])).rows).toEqual([{ ai_state: 'none' }]);
  // Положительная сторона: само обращение цепочку этапа 1 запустило, значит пустой список AI не случаен.
  expect(jobs.sent.map((job) => job.name)).toContain('automation.process');
  expect(jobs.sent.filter((job) => /^(ai|agent|kb)\./.test(job.name))).toEqual([]);
});

/** Расписания этапа 1. Всё остальное из SCHEDULES обязано молчать, новое расписание попадает в проверку само. */
const STAGE_1_SCHEDULES: readonly string[] = [
  'attachment.sweep',
  'tickets.minute',
  'outbox.dispatch',
  'automation.process',
  'ops.watch',
  'ops.admin_digest',
  'ops.heartbeat',
  'maintenance.cleanup',
  'retention.client_data',
  'kb.reconcile',
  'ideas.moderation_digest',
  'ideas.cycle',
  'search.sync',
  'search.reconcile',
];

test('фоновый процесс: каждое расписание вне этапа 1 выполняется, но ничего не пишет, не ставит в очередь и не соединяется с сетью', async () => {
  // Есть и обращение, и сотрудники всех ролей: сводке или напоминанию было бы о чём и кому писать.
  for (const role of ['admin', 'care', 'agent_l1', 'agent_l2', 'product'] as const) await staffWithRole(role);
  await createTicket((await firstClient()).ctx, TICKET);
  setJobQueueForTests(null);
  // Очистка перед тестом возвращает пространства знаний и этим ставит сброс кеша; после миграций очередь пуста (первый тест).
  await pools.root.query('delete from hdk_cdn_purges');

  // Любое исходящее соединение процесса проходит через Socket.connect; соединения с базой не считаются.
  const databasePort = Number(new URL(appUrl).port);
  const dialled: unknown[] = [];
  const connect = Socket.prototype.connect as (...args: unknown[]) => Socket;
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: unknown[]) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (Number(typeof target === 'object' ? (target as { port?: unknown }).port : target) !== databasePort) dialled.push(target);
    return connect.apply(this, args);
  } as never);
  // Проверка самой ловушки: запрос наружу в неё попадает.
  await expect(fetch('https://outside.invalid/')).rejects.toThrow();
  expect(dialled).toHaveLength(1);
  dialled.length = 0;

  const deferred = SCHEDULES.map((schedule) => schedule.name).filter((name) => !STAGE_1_SCHEDULES.includes(name));
  expect(SCHEDULES).toHaveLength(deferred.length + STAGE_1_SCHEDULES.length);
  const queue = async () => (await pools.root.query<{ name: string; state: string }>('select name, state::text from pgboss.job order by name')).rows;
  const worker = await startWorker({ connectionString: appUrl, pollingIntervalSeconds: 0.5, schedules: false });
  const boss = new PgBoss(bossOptions(appUrl, 'sender'));
  boss.on('error', () => {});
  await boss.start();
  const before = await snapshot();
  try {
    // Как расписание: задача без данных.
    for (const name of deferred) await boss.send(name);
    await expect.poll(async () => (await queue()).filter((job) => job.state === 'created' || job.state === 'active'), { timeout: 60_000, interval: 250 }).toEqual([]);
  } finally {
    await boss.stop({ graceful: false });
    await worker.stop();
  }
  // По одной выполненной задаче на расписание: ни повторов из-за сбоя, ни новых задач (писем, вызовов модели, доставок).
  expect(await queue()).toEqual([...deferred].sort().map((name) => ({ name, state: 'completed' })));
  expect((await touchedSince(before)).filter((name) => name !== 'pgboss.job')).toEqual([]);
  expect(dialled).toEqual([]);
}, 90_000);
