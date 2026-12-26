import * as z from 'zod';

// Параметры адреса страницы (searchParams): значение может прийти строкой или списком.

/** Первое значение параметра. */
export const firstParam = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

/** Идентификатор из адреса. Чужое значение отбрасывается: страница открывается с начала, а не падает на разборе. */
export const uuidParam = (value: string | string[] | undefined): string | undefined => z.uuid().safeParse(firstParam(value)).data;

/** Номер записи в пути адреса: от 1, до 12 цифр, без ведущего нуля. Остальное не номер, страница отвечает 404. */
export const isRecordNumber = (value: string): boolean => /^[1-9]\d{0,11}$/.test(value);
