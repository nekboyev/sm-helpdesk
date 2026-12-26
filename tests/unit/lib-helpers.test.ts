import { expect, test } from 'vitest';
import { cookieValue } from '@/lib/cookies';
import { firstParam, uuidParam } from '@/lib/search-params';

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

test('значение куки по имени без раскодирования, похожее имя не подходит', () => {
  const header = 'hub_locale=ru; xhub_server=evil; hub_server=mock; t=a%2Bb=c';
  expect(cookieValue(header, 'hub_server')).toBe('mock');
  expect(cookieValue(header, 't')).toBe('a%2Bb=c');
  expect(cookieValue(header, 'nope')).toBeUndefined();
  expect(cookieValue(null, 'hub_server')).toBeUndefined();
});
