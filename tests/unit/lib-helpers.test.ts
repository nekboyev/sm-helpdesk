import { expect, test } from 'vitest';
import { cookieValue } from '@/lib/cookies';
import { readFileSync } from 'node:fs';
import { firstParam, isRecordNumber, uuidParam } from '@/lib/search-params';

// Общие помощники вместо копий в каждой странице и модуле (проверка main, Q10).

test('первое значение параметра адреса', () => {
  expect(firstParam('a')).toBe('a');
  expect(firstParam(['a', 'b'])).toBe('a');
  expect(firstParam(undefined)).toBeUndefined();
  expect(firstParam([])).toBeUndefined();
});

test('идентификатор из адреса: чужое значение отбрасывается, а не роняет страницу', () => {
  const id = '0199b1a0-7c1e-7d3a-9f00-0123456789ab';
  expect(uuidParam(id)).toBe(id);
  expect(uuidParam([id, 'x'])).toBe(id);
  for (const value of ['2', '', `${id}'`, '-'.repeat(36), '11111111-1111-1111-1111-111111111111', undefined]) expect(uuidParam(value)).toBeUndefined();
});

test('номер записи из адреса: ноль, ведущий ноль и лишние знаки не номер', () => {
  for (const value of ['1', '1004', '999999999999']) expect(isRecordNumber(value)).toBe(true);
  for (const value of ['0', '000', '01', '', '-1', '1.5', '1000000000000', '1 ', 'x']) expect(isRecordNumber(value)).toBe(false);
});

test('страницы статьи и отчёта берут номер и идентификаторы из адреса общей проверкой', () => {
  // Своё мягкое правило пропускало значение, которое отвергает запрос модуля: вместо 404 или списка был экран ошибки.
  const page = (path: string) => readFileSync(`src/app/[locale]/(agent)/agent/${path}/page.tsx`, 'utf8');
  for (const path of ['solutions/[number]', 'solutions/[number]/preview', 'kb/review/[number]']) expect(page(path), path).toMatch(/!isRecordNumber\(\w+\)\) notFound\(\)/);
  const report = page('kb/report');
  for (const name of ['module', 'section', 'tag']) expect(report, name).toContain(`uuidParam(query.${name})`);
  expect(report).not.toContain('UUID.test');
});

test('значение куки по имени без раскодирования, похожее имя не подходит', () => {
  const header = 'hub_locale=ru; xhub_server=evil; hub_server=mock; t=a%2Bb=c';
  expect(cookieValue(header, 'hub_server')).toBe('mock');
  expect(cookieValue(header, 't')).toBe('a%2Bb=c');
  expect(cookieValue(header, 'nope')).toBeUndefined();
  expect(cookieValue(null, 'hub_server')).toBeUndefined();
});
