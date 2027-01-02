import { createHash } from 'node:crypto';

// The error log (Admin → System → App errors): what gets stored about an unexpected error, and how repeats are
// grouped. Kept free of Nest and Prisma so it can be tested on its own and called from the exception filter, which
// is created outside dependency injection.

export const ERROR_SOURCES = ['API', 'PARTNERS', 'ADMIN', 'LOCAL', 'RIDER'] as const;
export type ErrorSource = (typeof ERROR_SOURCES)[number];

export interface ErrorReport {
  source: ErrorSource;
  message: string;
  stack?: string | null;
  where?: string | null;
  release?: string | null;
  correlationId?: string | null;
  userAgent?: string | null;
}

const MAX_MESSAGE = 500;
const MAX_STACK = 4000;

/**
 * Removes what could identify a person or open a door before anything is stored: emails, phone and other long
 * numbers, tokens, and query strings (which can carry codes and search terms).
 */
export function scrub(text: string): string {
  return text
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id') // record ids say nothing useful and look like numbers
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[token]') // JWTs
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [token]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/(https?:\/\/[^\s?#"')]+)\?[^\s#"')]*/g, '$1?…') // query strings in URLs
    .replace(/\+?\d[\d -]{4,}\d/g, '[number]') // login codes (6 digits), phones, accounts and longer runs
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (/\d/.test(m) && /[a-z]/i.test(m) ? '[token]' : m)); // long random keys
}

/** Route or page without ids and query: "/stores/3f0c…/orders?tab=NEW" → "/stores/:id/orders". */
export function normalizeWhere(where: string): string {
  return where
    .split(/[?#]/)[0]
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\/(DEL|LGO|DZR)-[\w-]+/g, '/:ref')
    .replace(/\/\d+(?=\/|$)/g, '/:n')
    .slice(0, 200);
}

/** The first stack line that points at our code, without line/column numbers (they move with every build). */
function topFrame(stack?: string | null): string {
  const line = (stack ?? '').split('\n').find((l) => /^\s*at\s|@/.test(l) && !/node_modules|node:internal/.test(l)) ?? '';
  return line.replace(/:\d+:\d+/g, '').replace(/\?[^)\s]*/g, '').replace(/-[A-Za-z0-9_]{8}\.js/g, '.js').trim();
}

/** Same source + same message shape + same place in the code = the same error. */
export function fingerprint(r: Pick<ErrorReport, 'source' | 'message' | 'stack'>): string {
  const shape = r.message.replace(/\d+/g, '#').replace(/'[^']*'|"[^"]*"/g, "'…'").slice(0, 200);
  return createHash('sha256').update(`${r.source}|${shape}|${topFrame(r.stack)}`).digest('hex').slice(0, 40);
}

/** The row to store for a report: scrubbed and trimmed. */
export function prepare(r: ErrorReport) {
  const message = scrub(r.message || 'Unknown error').slice(0, MAX_MESSAGE);
  const stack = r.stack ? scrub(r.stack).slice(0, MAX_STACK) : null;
  return {
    source: r.source,
    fingerprint: fingerprint({ source: r.source, message, stack }),
    message,
    stack,
    where: r.where ? scrub(normalizeWhere(r.where)) : null,
    release: r.release?.slice(0, 40) ?? null,
    lastCorrelationId: r.correlationId?.slice(0, 80) ?? null,
    userAgent: r.userAgent?.slice(0, 200) ?? null,
  };
}

// The exception filter hands errors here; ErrorLogService plugs in the database writer at start-up.
type Sink = (r: ErrorReport) => Promise<void>;
let sink: Sink | null = null;
export const setErrorSink = (s: Sink | null) => {
  sink = s;
};
/** Records an error without ever throwing or slowing the response that failed. */
export function reportError(r: ErrorReport): void {
  if (!sink) return;
  sink(r).catch(() => undefined);
}
