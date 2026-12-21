/**
 * Notion's database properties (data source schemas) and page property values → ours.
 */
import { newId } from '@workspace/core';
import {
  OPTION_COLORS,
  checkFormula,
  type DateValue,
  type FileValue,
  type NumberFormat,
  type OptionColor,
  type Property,
  type PropertyConfig,
  type PropertyType,
  type RichSpan,
  type RollupCalculation,
  type SelectOption,
  type StatusGroup,
} from '@workspace/database';
import { notionId, plainText, type NotionPropertySchema, type NotionRichText } from './types';

const SIMPLE: Record<string, PropertyType> = {
  title: 'title',
  rich_text: 'text',
  number: 'number',
  select: 'select',
  multi_select: 'multiSelect',
  status: 'status',
  date: 'date',
  checkbox: 'checkbox',
  url: 'url',
  email: 'email',
  phone_number: 'phone',
  files: 'files',
  people: 'person',
  created_time: 'createdTime',
  created_by: 'createdBy',
  last_edited_time: 'lastEditedTime',
  last_edited_by: 'lastEditedBy',
  unique_id: 'uniqueId',
  formula: 'formula',
  relation: 'relation',
  rollup: 'rollup',
  button: 'button',
};

const NUMBER_FORMATS: Record<string, NumberFormat> = {
  number: 'number',
  number_with_commas: 'commas',
  percent: 'percent',
  dollar: 'dollar',
  euro: 'euro',
  pound: 'pound',
  yen: 'yen',
  rupee: 'rupee',
  yuan: 'yuan',
  won: 'won',
  real: 'real',
  franc: 'franc',
  australian_dollar: 'australianDollar',
  canadian_dollar: 'canadianDollar',
  singapore_dollar: 'singaporeDollar',
  hong_kong_dollar: 'hongKongDollar',
  new_zealand_dollar: 'newZealandDollar',
  new_taiwan_dollar: 'newTaiwanDollar',
  ruble: 'ruble',
  lira: 'lira',
  rupiah: 'rupiah',
  krona: 'krona',
  norwegian_krone: 'norwegianKrone',
  danish_krone: 'danishKrone',
  mexican_peso: 'mexicanPeso',
  rand: 'rand',
  zloty: 'zloty',
  baht: 'baht',
  forint: 'forint',
  koruna: 'koruna',
  shekel: 'shekel',
  chilean_peso: 'chileanPeso',
  philippine_peso: 'philippinePeso',
  dirham: 'dirham',
  colombian_peso: 'colombianPeso',
  riyal: 'riyal',
  ringgit: 'ringgit',
  leu: 'leu',
  argentine_peso: 'argentinePeso',
  uruguayan_peso: 'uruguayanPeso',
  peruvian_sol: 'peruvianSol',
};

const ROLLUP_FUNCTIONS: Record<string, RollupCalculation> = {
  show_original: 'showOriginal',
  show_unique: 'showUnique',
  count: 'countAll',
  count_values: 'countValues',
  unique: 'countUnique',
  count_unique_values: 'countUnique',
  empty: 'countEmpty',
  count_empty: 'countEmpty',
  not_empty: 'countNotEmpty',
  count_not_empty: 'countNotEmpty',
  percent_empty: 'percentEmpty',
  percent_not_empty: 'percentNotEmpty',
  sum: 'sum',
  average: 'average',
  median: 'median',
  min: 'min',
  max: 'max',
  range: 'range',
  earliest_date: 'earliest',
  latest_date: 'latest',
  date_range: 'dateRange',
  checked: 'checked',
  unchecked: 'unchecked',
  percent_checked: 'percentChecked',
  percent_unchecked: 'percentUnchecked',
};

const optionColor = (c: unknown): OptionColor =>
  typeof c === 'string' && (OPTION_COLORS as readonly string[]).includes(c)
    ? (c as OptionColor)
    : 'default';

interface NotionOption {
  id: string;
  name: string;
  color?: string;
}

/** A Notion option list → ours, keeping Notion's ids (they're unique within a property). */
function options(raw: unknown): SelectOption[] {
  const list = ((raw as { options?: NotionOption[] } | undefined)?.options ?? []).filter(
    (o) => o && typeof o.name === 'string',
  );
  return list.map((o) => ({
    id: o.id || newId(),
    name: o.name.replace(/,/g, ' ').trim() || 'Untitled',
    color: optionColor(o.color),
  }));
}

/** Notion's status groups (To-do, In progress, Complete) → each option's group. */
function statusOptions(raw: unknown): SelectOption[] {
  const status = raw as
    { options?: NotionOption[]; groups?: { name?: string; option_ids?: string[] }[] } | undefined;
  const list = options(status);
  const groupOf = new Map<string, StatusGroup>();
  (status?.groups ?? []).forEach((g, i) => {
    const name = (g.name ?? '').toLowerCase();
    const group: StatusGroup = /complete|done/.test(name)
      ? 'complete'
      : /progress|doing/.test(name)
        ? 'inProgress'
        : /to.?do|not started/.test(name)
          ? 'todo'
          : (['todo', 'inProgress', 'complete'] as const)[Math.min(i, 2)]!;
    for (const id of g.option_ids ?? []) groupOf.set(id, group);
  });
  return list.map((o, i) => ({
    ...o,
    group: groupOf.get(o.id) ?? (i === 0 ? 'todo' : 'complete'),
  }));
}

/** What a Notion property becomes; relations, rollups and formulas are finished later. */
export interface PlannedProperty {
  notionId: string;
  name: string;
  type: PropertyType;
  config: PropertyConfig;
  /** Set once the other databases exist (relation, rollup) or every property does (formula). */
  pending?: 'relation' | 'rollup' | 'formula';
  /** Notion's settings for a pending property. */
  raw?: Record<string, unknown>;
  description?: string;
}

/** A property's schema → ours (unknown types become text, with a warning). */
export function planProperty(
  schema: NotionPropertySchema,
  warn: (message: string) => void,
  where: string,
): PlannedProperty {
  const name = schema.name.trim() || 'Untitled';
  const raw = (schema[schema.type] ?? {}) as Record<string, unknown>;
  const base = {
    notionId: schema.id,
    name,
    ...(schema.description ? { description: schema.description } : {}),
  };
  const type = SIMPLE[schema.type];
  if (!type) {
    warn(
      `“${name}” in “${where}” (a Notion ${schema.type.replace(/_/g, ' ')}) came across as text`,
    );
    return { ...base, type: 'text', config: {} };
  }
  switch (type) {
    case 'number': {
      const format = NUMBER_FORMATS[String(raw.format ?? 'number')];
      if (!format && raw.format) {
        warn(
          `“${name}” in “${where}”: the number format ${String(raw.format)} became a plain number`,
        );
      }
      return {
        ...base,
        type,
        config: format && format !== 'number' ? { numberFormat: format } : {},
      };
    }
    case 'select':
    case 'multiSelect':
      return { ...base, type, config: { options: options(raw) } };
    case 'status':
      return { ...base, type, config: { options: statusOptions(raw) } };
    case 'uniqueId':
      return {
        ...base,
        type,
        config: { prefix: typeof raw.prefix === 'string' ? raw.prefix : '' },
      };
    case 'formula':
    case 'relation':
    case 'rollup':
      return { ...base, type, config: {}, pending: type, raw };
    case 'button':
      warn(
        `The button “${name}” in “${where}” came across without its actions: Notion doesn't share what buttons do`,
      );
      return { ...base, type, config: { button: { label: name, color: 'default', steps: [] } } };
    default:
      return { ...base, type, config: {} };
  }
}

/**
 * Notion's property ids in a formula (`{{notion:block_property:<id>:…}}`) → `prop("Name")`.
 * `nameOf` is told whether the token follows a dot (`current.prop("Done")`: a property of a
 * related page) and gets the token's other parts.
 */
export function formulaSource(
  expression: string,
  nameOf: (notionPropertyId: string, related: boolean, rest: string) => string | null,
): string {
  return expression.replace(
    /(\.\s*)?\{\{notion:block_property:([^:}]+)((?::[^}]*)?)\}\}/g,
    (all, dot: string | undefined, id: string, rest: string) => {
      let key = id;
      try {
        key = decodeURIComponent(key);
      } catch {
        // as it is
      }
      const related = dot !== undefined;
      const name = nameOf(key, related, rest) ?? nameOf(id, related, rest);
      return name ? `${dot ?? ''}prop(${JSON.stringify(name)})` : all;
    },
  );
}

/** A formula as ours, if our engine takes it: else null (it becomes text). */
export function checkedFormula(
  source: string,
  properties: readonly Property[],
  selfId: string,
): string | null {
  if (/\{\{notion:/.test(source)) return null;
  return checkFormula(source, properties, selfId).error ? null : source;
}

/** Notion's rollup function → ours; null when we have none like it (per-group counts). */
export const rollupCalculation = (fn: unknown): RollupCalculation | null =>
  ROLLUP_FUNCTIONS[String(fn ?? 'show_original')] ?? null;

// --- Values -------------------------------------------------------------------------

export interface ValueContext {
  /** Our row id for a Notion page (relations), null if it wasn't imported. */
  rowOf(notionPageId: string): string | null;
  userOf(notionUserId: string): string | null;
  file(url: string, name: string, hosted: boolean): Promise<string | null>;
  /** Part of a value didn't come across (for the report). */
  lost?(what: LostValue, property: Property): void;
}

/** What of a value can be left out: related pages or people not imported, files, time zones. */
export type LostValue = 'relation' | 'person' | 'file' | 'timeZone';

/** A Notion date with its own time zone, or a time that isn't UTC: the zone is dropped. */
const hasZone = (d: { start?: string; time_zone?: string | null }) =>
  !!d.time_zone || (!!d.start && d.start.length > 10 && !/(Z|[+-]00:00)$/.test(d.start));

/** Rich text → our text cell's formatting. */
export function richSpans(rich: NotionRichText[] | undefined): RichSpan[] {
  return (rich ?? []).map((r) => {
    const a = r.annotations ?? {};
    const color = typeof a.color === 'string' && a.color !== 'default' ? a.color : undefined;
    const link = r.text?.link?.url ?? r.href ?? undefined;
    return {
      text: r.plain_text ?? r.text?.content ?? '',
      ...(a.bold ? { bold: true as const } : {}),
      ...(a.italic ? { italic: true as const } : {}),
      ...(a.underline ? { underline: true as const } : {}),
      ...(a.strikethrough ? { strike: true as const } : {}),
      ...(a.code ? { code: true as const } : {}),
      ...(color ? { color } : {}),
      ...(link && /^(https?:|mailto:)/.test(link) ? { link } : {}),
    };
  });
}

/** Notion's date (`2026-01-02` or `2026-01-02T10:00:00.000+05:30`) as we store it: wall time. */
export function dateString(raw: string): string {
  return raw.length > 10 ? raw.slice(0, 16) : raw.slice(0, 10);
}

export interface CellValue {
  value: unknown;
  rich?: RichSpan[];
  /** A select's or status's option that the schema didn't list (added to it). */
  newOptions?: SelectOption[];
}

/** A page's value for one of our properties (null: leave empty). */
export async function cellValue(
  p: Property,
  raw: Record<string, unknown>,
  ctx: ValueContext,
): Promise<CellValue | null> {
  const v = raw[raw.type as string];
  if (v === null || v === undefined) return null;
  switch (p.type) {
    case 'text': {
      if (raw.type !== 'rich_text') return { value: textOf(raw) || null };
      const spans = richSpans(v as NotionRichText[]);
      const text = spans.map((s) => s.text).join('');
      return text ? { value: text, rich: spans } : null;
    }
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? { value: v } : null;
    case 'select':
    case 'status': {
      const o = v as NotionOption;
      return optionValue(p, [o]);
    }
    case 'multiSelect':
      return optionValue(p, v as NotionOption[], true);
    case 'date': {
      const d = v as { start?: string; end?: string | null; time_zone?: string | null };
      if (!d.start) return null;
      if (hasZone(d)) ctx.lost?.('timeZone', p);
      const value: DateValue = { start: dateString(d.start) };
      if (d.end) value.end = dateString(d.end);
      return { value };
    }
    case 'checkbox':
      return { value: v === true };
    case 'url':
    case 'email':
    case 'phone':
      return typeof v === 'string' && v ? { value: v } : null;
    case 'files': {
      const files: FileValue[] = [];
      for (const f of v as {
        name?: string;
        type?: string;
        file?: { url: string };
        external?: { url: string };
      }[]) {
        const hosted = f.file?.url;
        const url = hosted ?? f.external?.url;
        if (!url) continue;
        const name = (f.name || url.split('/').pop() || 'file').slice(0, 200);
        const id = await ctx.file(url, name, !!hosted);
        if (id) files.push({ id, name });
        else if (!hosted) files.push({ url, name });
        else ctx.lost?.('file', p);
      }
      return files.length ? { value: files } : null;
    }
    case 'person': {
      const ids = (v as { id: string }[]).flatMap((u) => {
        const id = ctx.userOf(u.id);
        if (!id) ctx.lost?.('person', p);
        return id ? [id] : [];
      });
      return ids.length ? { value: [...new Set(ids)] } : null;
    }
    case 'relation': {
      const ids = (v as { id: string }[]).flatMap((r) => {
        const id = ctx.rowOf(notionId(r.id));
        if (!id) ctx.lost?.('relation', p);
        return id ? [id] : [];
      });
      return ids.length ? { value: [...new Set(ids)] } : null;
    }
    default:
      return null;
  }
}

function optionValue(p: Property, list: NotionOption[], many = false): CellValue | null {
  const known = p.config.options ?? [];
  const added: SelectOption[] = [];
  const ids = list.flatMap((o) => {
    if (!o) return [];
    const found =
      known.find((x) => x.id === o.id) ??
      known.find((x) => x.name === o.name) ??
      added.find((x) => x.name === o.name);
    if (found) return [found.id];
    if (!o.name) return [];
    const made: SelectOption = {
      id: o.id || newId(),
      name: o.name.replace(/,/g, ' '),
      color: optionColor(o.color),
      ...(p.type === 'status' ? { group: 'todo' as const } : {}),
    };
    added.push(made);
    return [made.id];
  });
  if (!ids.length) return null;
  return { value: many ? ids : ids[0], ...(added.length ? { newOptions: added } : {}) };
}

/** Any property value as plain text (for a property that came across as text). */
export function textOf(raw: Record<string, unknown>): string {
  const v = raw[raw.type as string];
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    return v
      .map((x) =>
        typeof x === 'object' && x && 'plain_text' in x
          ? String((x as { plain_text: string }).plain_text)
          : typeof x === 'object' && x && 'name' in x
            ? String((x as { name: string }).name)
            : '',
      )
      .join(v.some((x) => typeof x === 'object' && x && 'plain_text' in x) ? '' : ', ');
  }
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (typeof o.name === 'string') return o.name;
    if (typeof o.start === 'string') return o.end ? `${o.start} → ${String(o.end)}` : o.start;
    if (o.type && o[o.type as string] !== undefined) return textOf(o);
    if (typeof o.prefix === 'string' || typeof o.number === 'number')
      return `${o.prefix ? `${String(o.prefix)}-` : ''}${String(o.number ?? '')}`;
  }
  return '';
}

export { plainText };
