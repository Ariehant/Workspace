import {
  formatDay as formatRegionDay,
  formatPlainNumber,
  formatTimeOfDay,
  formatWeekday,
  numberFormat as regionNumberFormat,
  region,
} from '@workspace/core';
import type { DateFormat, NumberFormat, PropertyConfig, TimeFormat } from './schema';

const CURRENCIES: Partial<Record<NumberFormat, string>> = {
  dollar: 'USD',
  euro: 'EUR',
  pound: 'GBP',
  yen: 'JPY',
  rupee: 'INR',
  yuan: 'CNY',
  won: 'KRW',
  real: 'BRL',
  franc: 'CHF',
  australianDollar: 'AUD',
  canadianDollar: 'CAD',
  singaporeDollar: 'SGD',
  hongKongDollar: 'HKD',
  newZealandDollar: 'NZD',
  newTaiwanDollar: 'TWD',
  ruble: 'RUB',
  lira: 'TRY',
  rupiah: 'IDR',
  krona: 'SEK',
  norwegianKrone: 'NOK',
  danishKrone: 'DKK',
  mexicanPeso: 'MXN',
  rand: 'ZAR',
  zloty: 'PLN',
  baht: 'THB',
  forint: 'HUF',
  koruna: 'CZK',
  shekel: 'ILS',
  chileanPeso: 'CLP',
  philippinePeso: 'PHP',
  dirham: 'AED',
  colombianPeso: 'COP',
  riyal: 'SAR',
  ringgit: 'MYR',
  leu: 'RON',
  argentinePeso: 'ARS',
  uruguayanPeso: 'UYU',
  peruvianSol: 'PEN',
};

export const NUMBER_FORMATS: { id: NumberFormat; label: string }[] = [
  { id: 'number', label: 'Number' },
  { id: 'commas', label: 'Number with commas' },
  { id: 'percent', label: 'Percent' },
  { id: 'dollar', label: 'US dollar' },
  { id: 'euro', label: 'Euro' },
  { id: 'pound', label: 'Pound' },
  { id: 'yen', label: 'Yen' },
  { id: 'rupee', label: 'Rupee' },
  { id: 'yuan', label: 'Yuan' },
  { id: 'won', label: 'Won' },
  { id: 'real', label: 'Real' },
  { id: 'franc', label: 'Franc' },
  { id: 'australianDollar', label: 'Australian dollar' },
  { id: 'canadianDollar', label: 'Canadian dollar' },
  { id: 'singaporeDollar', label: 'Singapore dollar' },
  { id: 'hongKongDollar', label: 'Hong Kong dollar' },
  { id: 'newZealandDollar', label: 'New Zealand dollar' },
  { id: 'newTaiwanDollar', label: 'New Taiwan dollar' },
  { id: 'ruble', label: 'Ruble' },
  { id: 'lira', label: 'Lira' },
  { id: 'rupiah', label: 'Rupiah' },
  { id: 'krona', label: 'Krona' },
  { id: 'norwegianKrone', label: 'Norwegian krone' },
  { id: 'danishKrone', label: 'Danish krone' },
  { id: 'mexicanPeso', label: 'Mexican peso' },
  { id: 'rand', label: 'Rand' },
  { id: 'zloty', label: 'Zloty' },
  { id: 'baht', label: 'Baht' },
  { id: 'forint', label: 'Forint' },
  { id: 'koruna', label: 'Koruna' },
  { id: 'shekel', label: 'Shekel' },
  { id: 'chileanPeso', label: 'Chilean peso' },
  { id: 'philippinePeso', label: 'Philippine peso' },
  { id: 'dirham', label: 'Dirham' },
  { id: 'colombianPeso', label: 'Colombian peso' },
  { id: 'riyal', label: 'Riyal' },
  { id: 'ringgit', label: 'Ringgit' },
  { id: 'leu', label: 'Leu' },
  { id: 'argentinePeso', label: 'Argentine peso' },
  { id: 'uruguayanPeso', label: 'Uruguayan peso' },
  { id: 'peruvianSol', label: 'Peruvian sol' },
];

export const DATE_FORMATS: { id: DateFormat; label: string }[] = [
  { id: 'full', label: 'Full date' },
  { id: 'mdy', label: 'Month/Day/Year' },
  { id: 'dmy', label: 'Day/Month/Year' },
  { id: 'ymd', label: 'Year/Month/Day' },
  { id: 'relative', label: 'Relative' },
];

export const TIME_FORMATS: { id: TimeFormat; label: string }[] = [
  { id: '12h', label: '12 hour' },
  { id: '24h', label: '24 hour' },
];

/** The region's number formatter for a format and precision (cached by the region module). */
function numberFormat(format: string, precision: number | undefined): Intl.NumberFormat {
  const digits =
    precision !== undefined
      ? { minimumFractionDigits: precision, maximumFractionDigits: precision }
      : {};
  return regionNumberFormat(
    format === 'commas' || format === 'percent'
      ? { maximumFractionDigits: 10, ...digits }
      : { style: 'currency', currency: CURRENCIES[format as NumberFormat] ?? 'USD', ...digits },
  );
}

/** A number as its property shows it: `1,234.5`, `12%`, `$3.00`, ... */
export function formatNumber(n: number, config: PropertyConfig = {}): string {
  const format = config.numberFormat ?? 'number';
  if (format === 'number') {
    // Without separators between thousands, but with the region's decimal sign.
    return config.precision !== undefined
      ? regionNumberFormat({
          minimumFractionDigits: config.precision,
          maximumFractionDigits: config.precision,
          useGrouping: false,
        }).format(n)
      : formatPlainNumber(n);
  }
  const text = numberFormat(format, config.precision).format(n);
  // Notion's percent shows the number as typed: 12 -> 12%.
  return format === 'percent' ? `${text}%` : text;
}

const DAY_MS = 86_400_000;

/** Local Date for a stored `YYYY-MM-DD[THH:mm]`. */
export function dateFromString(s: string): Date {
  const [day, time] = s.split('T');
  const [y, m, d] = day!.split('-').map(Number);
  const [hh, mm] = (time ?? '00:00').split(':').map(Number);
  return new Date(y!, m! - 1, d!, hh, mm);
}

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/** Whole days from `now`'s day to `date`'s day (negative in the past). */
export function dayOffset(date: Date, now: Date): number {
  return Math.round((startOfDay(date).getTime() - startOfDay(now).getTime()) / DAY_MS);
}

function formatDay(date: Date, format: DateFormat, now: Date): string {
  if (format !== 'relative') return formatRegionDay(date, format);
  const days = dayOffset(date, now);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  if (days === -1) return 'Yesterday';
  if (days > 1 && days < 7) return formatWeekday(date);
  if (days < -1 && days > -7) return `Last ${formatWeekday(date)}`;
  return formatRegionDay(date, 'full');
}

/** A property's date and time formats: its own, or the person's (Language and region). */
const dateFormatOf = (config: PropertyConfig): DateFormat => config.dateFormat ?? region().date;
const timeFormatOf = (config: PropertyConfig): TimeFormat => config.timeFormat ?? region().time;

/** A stored date (`YYYY-MM-DD[THH:mm]`) in the property's date and time format. */
export function formatDateString(s: string, config: PropertyConfig = {}, now = new Date()): string {
  const date = dateFromString(s);
  const day = formatDay(date, dateFormatOf(config), now);
  return s.includes('T') ? `${day} ${formatTimeOfDay(date, timeFormatOf(config))}` : day;
}

/** A timestamp (created / edited time), always with the time. */
export function formatTimestamp(ms: number, config: PropertyConfig = {}, now = new Date()): string {
  const date = new Date(ms);
  return `${formatDay(date, dateFormatOf(config), now)} ${formatTimeOfDay(
    date,
    timeFormatOf(config),
  )}`;
}
