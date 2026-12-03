// Fattura Elettronica API (fattura-elettronica-api.it, ITALA Tecnologia Informatica S.r.l., an
// intermediary accredited with SdI): its REST API 2.0, as an SdiProvider (../provider.ts).
// One client per environment, bound to that environment's endpoint and credentials only:
//
//   PRODUCTION  https://fattura-elettronica-api.it/ws2.0/prod   one credit a send
//   SANDBOX     https://fattura-elettronica-api.it/ws2.0/test   the same calls, nothing reaches SdI
//
// The endpoints are constants: no env or config overrides them (tests inject fetch). Each request is
// checked against FEA_ROUTES before it leaves:
//
//   GET  /fatture          transmissions and received invoices; query keys solo_trasmissioni, partita_iva, numero_documento, per_page, page
//   GET  /fatture/{id}     one of them (for a transmission: its state, and the XML transmitted when it gives it)
//   POST /fatture          send one: the raw XML (Content-Type application/xml)
//
// Credentials: a client_id and client_secret for each environment (its reserved area makes a credential
// for Test and another for production: they're separate), sent as HTTP Basic
// (base64 of "client_id:client_secret", which its words are cleaned of too: wireSecrets) and nowhere
// else. Every request: redirect 'error'
// (a 307 is never followed, with the XML, to another host), a timeout (20 s; 60 s for the send), only
// the Authorization and Content-Type headers. GETs are tried once more after 1 s on no answer, a 5xx
// or a 429; the send never is, and has no idempotency key. Errors are 400, 401 or 404 with { error }:
// a 400 on the send means the file was refused (nothing transmitted, no credit used); any status it
// doesn't document is uncertain on the send (feaFailureKind). There is no separate validation: the
// send checks the file itself.
//
// Its sdi_stato onto SdiInvoice (in SdI's terms):
//
//   PREN  taken in charge, not transmitted yet   BOOKED
//   INVI  sent to SdI                           SENT
//   CONS  delivered                             DELIVERED
//   NONC  not delivered (issued all the same)   NOT_DELIVERED
//   ACCE, DECO, RIFI  (PA only)                 ACCEPTED, TERMS_EXPIRED, REJECTED
//   ERRO  with SdI's identifier: SdI's scarto   ERROR
//         without one: never reached SdI        failed (a transmission failure)
//
// A record's number, date and sender are read from the XML it carries (sdi_fattura_xml: what went to
// SdI), else from its fields (numero_documento, data_documento, dati_documento): its API description
// doesn't promise the latter on a list's rows, and the lookup needs them (the test endpoint's rows
// carry all of them, seen 2026-11-18). A list is read page by page to its end (a short or empty page
// without Link: rel="next"; a full page, and a Link, always followed), up to FEA_LIST_MAX_PAGES, else
// it is 'unavailable': never one page taken for the whole. Live, its lists never carry a Link, even
// with more pages; they are oldest first, and numero_documento filters before paging. Each record says which environment it is
// (`test`: "1" on the test endpoint), reported as the invoice's `environment`: never adopt
// one marked as the other environment's, nor pass it by (what the mark means isn't documented: a
// test send of the invoice, or your own send if production's records carry "1" too). `get` returns
// a record's mark too, to check a candidate's. Its times have
// no zone (read as Europe/Rome's); its creation time (`data`) isn't read (createdAt stays absent); its ids
// are integers, taken as increasing (not in its description: the order of your own several
// POSTs falls back on it). Its words go in remoteMessage and sdiMessage only (../provider.ts).
//
// An account may hold several companies, and its list is all of theirs: find asks for the supplier's
// only, partita_iva its 11 digits (the spec: "Filtra per P.IVA dell'azienda (utile in scenari
// multi-azienda)"). Seen 2026-12-03 on the test endpoint, an account with two companies: 4
// transmissions without it, the 2 of that company with it (its digits, no IT), and every row of the
// list carrying a partita_iva. An earlier send of the same supplier is taken to be filed under its
// VAT number and kept in, as it was there; what else the filter would leave out it doesn't say (a
// row filed under no company, say), and production hasn't been seen filtering. Rows naming another
// sender are still left to the lookup (earlierSends): a server that ignores the filter changes
// nothing. A row's own partita_iva is never read as its sender: the spec names it the receiving
// company's.

import { isRealDate as isDateString, zonedWallTimeToEpoch } from '../dates.js';
import { cleanText } from '../text.js';
import type { Logger } from '../logger.js';
import { transmittedInvoice } from '../compare.js';
import { SdiProviderError, withoutCredentials, type SdiCredentialField, type SdiInvoice, type SdiProvider, type SdiProviderCall, type SdiProviderErrorKind, type SdiProviderModule, type SdiProviderOptions, type SdiTransmitted, type SdiEnvironment } from '../provider.js';

export const FEA_ENDPOINTS: Readonly<Record<SdiEnvironment, string>> = Object.freeze({
  PRODUCTION: 'https://fattura-elettronica-api.it/ws2.0/prod',
  SANDBOX: 'https://fattura-elettronica-api.it/ws2.0/test',
});

/** Every call the client may make; anything else is refused before any request. */
export const FEA_ROUTES: readonly { method: 'GET' | 'POST'; path: RegExp; query: readonly string[] }[] = [
  { method: 'GET', path: /^\/fatture$/, query: ['solo_trasmissioni', 'partita_iva', 'numero_documento', 'per_page', 'page'] },
  { method: 'GET', path: /^\/fatture\/\d{1,18}$/, query: [] },
  { method: 'POST', path: /^\/fatture$/, query: [] },
];

export const FEA_TIMEOUT_MS = 20_000;
/** The send carries the XML. */
export const FEA_SEND_TIMEOUT_MS = 60_000;
/** The one retry's pause (GETs). */
export const FEA_RETRY_DELAY_MS = 1000;
/** find(): pages of up to this many transmissions of one number… */
export const FEA_LIST_LIMIT = 100;
/** …and at most this many pages: more is 'unavailable' (an invoice it didn't read could be this one). */
export const FEA_LIST_MAX_PAGES = 10;
/** A transmitted XML is a few KB: anything over this isn't one. */
export const FEA_XML_MAX_BYTES = 5 * 1024 * 1024;
/** Its times have no zone: they are Rome's. */
const FEA_ZONE = 'Europe/Rome';

/** A client id: 1 to 200 printable ASCII characters, no colon (HTTP Basic splits at the first), no space. */
export const isFeaClientId = (v: string): boolean => /^[\x21-\x39\x3b-\x7e]{1,200}$/.test(v);
/** A client secret: 1 to 200 printable ASCII characters, no space. */
export const isFeaClientSecret = (v: string): boolean => /^[\x21-\x7e]{1,200}$/.test(v);

const FIELDS: readonly SdiCredentialField[] = [
  { key: 'clientId', prompt: "the client_id of Fattura Elettronica API's credential for this environment", valid: isFeaClientId },
  { key: 'clientSecret', prompt: 'its client_secret', valid: isFeaClientSecret },
];

// ---------------------------------------------------------------------------------------------
// Parsing (defensive: what it sends is untrusted)
// ---------------------------------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One line, cleaned, at most `max` characters; null for anything else or nothing. */
function lineOf(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = cleanText(v);
  return s ? s.slice(0, max) : null;
}

/** A status word ("INVI"). */
function wordOf(v: unknown): string | null {
  return typeof v === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(v.trim()) ? v.trim() : null;
}

/** A plain date ("2026-10-31"), or a date-time's date ("2026-10-31 00:00:00"); else null. */
function plainDateOf(v: unknown): string | null {
  if (isDateString(v)) return v;
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}[T ]/.test(v) && isDateString(v.slice(0, 10)) ? v.slice(0, 10) : null;
}

/** As written, when it is one line of 1..max characters (compared exactly, never cleaned). */
function exactOf(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length >= 1 && v.length <= max && !/[\r\n]/.test(v) ? v : null;
}

/** An identifier: letters, digits, dots, dashes and underscores (a number is written as digits). */
function identifierOf(v: unknown, max: number): string | null {
  const s = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : typeof v === 'string' ? v.trim() : null;
  return s !== null && s.length <= max && /^[A-Za-z0-9._-]+$/.test(s) ? s : null;
}

/** The first of `keys` an object has (not empty). */
function firstOf(o: unknown, keys: readonly string[]): unknown {
  if (!isObject(o)) return undefined;
  for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k];
  return undefined;
}

/** sdi_data_aggiornamento ("2026-11-18 10:12:00", no zone: Rome's) as an ISO instant, between 2000 and 2099; else null. */
export function feaTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(raw.trim());
  if (!m || !isDateString(m[1])) return null;
  try {
    const ms = zonedWallTimeToEpoch(`${m[1]}T${m[2] ?? '00'}:${m[3] ?? '00'}:${m[4] ?? '00'}.000`, FEA_ZONE);
    const at = new Date(ms).toISOString();
    return Number.isFinite(ms) && at >= '2000' && at < '2100' ? at : null;
  } catch {
    return null;
  }
}

/** sdi_stato → [sdiStatus, failed] (the table in the header); ERRO is SdI's scarto only with SdI's identifier. */
function statusOf(word: string | null, sdiId: string | null): [string | null, boolean] {
  switch (word?.toUpperCase()) {
    case 'PREN':
      return ['BOOKED', false];
    case 'INVI':
      return ['SENT', false];
    case 'CONS':
      return ['DELIVERED', false];
    case 'NONC':
      return ['NOT_DELIVERED', false];
    case 'ACCE':
      return ['ACCEPTED', false];
    case 'DECO':
      return ['TERMS_EXPIRED', false];
    case 'RIFI':
      return ['REJECTED', false];
    case 'ERRO':
      return sdiId ? ['ERROR', false] : [null, true];
    default:
      return [word, false];
  }
}

/** The XML an answer carries (the send's sdi_fattura; a GET's sdi_fattura_xml, or sdi_fattura_base64 decoded), or null. */
export function feaTransmitted(v: Record<string, unknown>): Buffer | null {
  const text = typeof v.sdi_fattura_xml === 'string' && v.sdi_fattura_xml ? v.sdi_fattura_xml : typeof v.sdi_fattura === 'string' && v.sdi_fattura ? v.sdi_fattura : null;
  if (text !== null) return text.length <= FEA_XML_MAX_BYTES ? Buffer.from(text, 'utf8') : null;
  const b64 = typeof v.sdi_fattura_base64 === 'string' && /^[A-Za-z0-9+/=\s]+$/.test(v.sdi_fattura_base64) ? v.sdi_fattura_base64 : null;
  if (b64 === null || b64.length > FEA_XML_MAX_BYTES * 2) return null;
  const bytes = Buffer.from(b64, 'base64');
  return bytes.length ? bytes : null;
}

/** The number, date and sender of the XML a record carries (what went to SdI), or null when it has none this client can read. */
function documentOf(v: Record<string, unknown>): { number: string; date: string; vat: string | null } | null {
  const bytes = feaTransmitted(v);
  const read = bytes ? transmittedInvoice(bytes) : null;
  if (!read) return null;
  const { number, date, supplier } = read.parsed.invoice;
  return { number, date, vat: supplier.vat };
}

/**
 * The environment a record says it belongs to: its `test` flag ("1" on every record of the test
 * endpoint, seen 2026-11-18), or null when it doesn't say (a send's answer carries none).
 */
export function feaRecordEnvironment(v: unknown): SdiEnvironment | null {
  if (!isObject(v)) return null;
  const t = v.test;
  if (t === '1' || t === 1 || t === true || t === 'true') return 'SANDBOX';
  if (t === '0' || t === 0 || t === false || t === 'false') return 'PRODUCTION';
  return null;
}

/** One record of its (a send's answer, a GET's, a list's row) as an SdiInvoice, or null when it has no id the client can ask for again. */
export function parseFeaInvoice(v: unknown, remoteMessage: string | null = null): SdiInvoice | null {
  if (!isObject(v)) return null;
  const id = identifierOf(v.id, 18);
  if (!id || !/^\d{1,18}$/.test(id)) return null;
  const doc = isObject(v.dati_documento) ? v.dati_documento : {};
  const xml = documentOf(v);
  const sdiId = identifierOf(v.sdi_identificativo, 64);
  const [sdiStatus, failed] = statusOf(wordOf(v.sdi_stato), sdiId);
  const environment = feaRecordEnvironment(v);
  return {
    id,
    direction: v.ricezione === 1 || v.ricezione === '1' ? 'incoming' : v.ricezione === 0 || v.ricezione === '0' ? 'outgoing' : null,
    fiscalId: identifierOf(xml?.vat, 30) ?? identifierOf(firstOf(doc.mittente, ['PartitaIVA', 'partita_iva', 'piva', 'IdCodice']), 30),
    documentNumber: exactOf(xml?.number, 40) ?? exactOf(v.numero_documento, 40) ?? exactOf(firstOf(doc.documento, ['Numero', 'numero']), 40),
    issueDate: plainDateOf(xml?.date) ?? plainDateOf(v.data_documento) ?? plainDateOf(firstOf(doc.documento, ['Data', 'data'])),
    sdiStatus,
    failed,
    sdiId,
    sdiFileName: lineOf(v.sdi_nome_file, 120),
    sdiMessage: lineOf(v.sdi_messaggio, 2000),
    sdiAt: feaTime(v.sdi_data_aggiornamento),
    ...(environment ? { environment } : {}),
    remoteMessage,
  };
}

interface Answer {
  /** The answer was JSON. */
  json: boolean;
  body: unknown;
  /** Its `error`, one line. */
  remote: string | null;
}

const NO_ANSWER: Answer = { json: false, body: null, remote: null };

/** A JSON answer: an object, an array, or { error }; one that isn't JSON is caught here, never quoted. */
/**
 * ITALA's words in an answer (its `error`, a record's `sdi_messaggio`), each without the credentials
 * the call sent, before anything cuts them: a cut never leaves a piece of one.
 */
function withoutSent(body: unknown, sent: readonly string[]): unknown {
  const clean = (o: Record<string, unknown>): Record<string, unknown> => {
    const out = { ...o };
    for (const k of ['error', 'sdi_messaggio']) if (typeof out[k] === 'string') out[k] = withoutCredentials(out[k] as string, sent);
    return out;
  };
  if (isObject(body)) return clean(body);
  if (Array.isArray(body)) return body.map((row) => (isObject(row) ? clean(row) : row));
  return body;
}

async function readAnswer(res: Response, sent: readonly string[]): Promise<Answer> {
  let text: string;
  try {
    text = await res.text();
  } catch {
    return NO_ANSWER;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return NO_ANSWER;
  }
  const body = withoutSent(parsed, sent);
  return { json: true, body, remote: isObject(body) ? lineOf(body.error, 500) : null };
}

/** A path for a message: its first segment's letters only ("/fatture/…"), never an id. */
function maskedPath(path: string): string {
  const first = /^\/?[A-Za-z_-]{1,40}/.exec(path)?.[0] ?? '';
  return first.length < path.length ? `${first}/…` : first;
}

const isTimeout = (err: unknown): boolean => (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError';

/**
 * An answer that isn't a 2xx, by its status (see SdiProviderErrorKind). ITALA's spec lists 400, 401 and
 * 404. Only a 401 is its refusal of the credentials: a 403 says nothing of them (a proxy's block page
 * could be one), and taken as refused credentials it would stop the follow-up of SdI's answers
 * until the credentials are entered again. On the send only those three are definitive (nothing transmitted): anything
 * else it doesn't document, a 403 among them, could come from something in front of it after it
 * took the invoice, so it is uncertain (looked for, never posted again). On any other call a 403,
 * a 429 or a 5xx is unavailable.
 */
export function feaFailureKind(call: SdiProviderCall, status: number): SdiProviderErrorKind {
  if (status === 401) return 'auth';
  if (status === 404) return 'not_found';
  if (call === 'send') return status === 400 ? 'refused' : 'uncertain';
  if (status === 403 || status === 429 || status >= 500 || status < 400) return 'unavailable';
  return 'refused';
}

interface RequestSpec {
  call: SdiProviderCall;
  method: 'GET' | 'POST';
  path: string;
  query?: readonly (readonly [string, string])[];
  contentType: 'application/json' | 'application/xml';
  body?: Uint8Array;
  timeoutMs: number;
  /** Tried once more after FEA_RETRY_DELAY_MS on no answer, a 5xx or a 429. */
  retry: boolean;
}

/** The Basic credential: base64 of "client_id:client_secret", or null when either is missing or malformed. */
function basicOf(c: Readonly<Record<string, string>> | null): string | null {
  const id = c?.clientId;
  const secret = c?.clientSecret;
  if (typeof id !== 'string' || typeof secret !== 'string' || !isFeaClientId(id) || !isFeaClientSecret(secret)) return null;
  return Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
}

class FeaClient implements SdiProvider {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: Logger | undefined;

  constructor(
    readonly environment: SdiEnvironment,
    private readonly credentials: () => Readonly<Record<string, string>> | null,
    private readonly opts: SdiProviderOptions = {},
  ) {
    const base = FEA_ENDPOINTS[environment];
    if (!base) throw new Error('internal error: no Fattura Elettronica API environment of that name');
    this.base = base;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = opts.logger?.child({ component: 'sdi-provider', provider: 'fattura-elettronica-api', environment });
  }

  isSetUp(): boolean {
    return basicOf(this.credentials()) !== null;
  }

  async check(): Promise<void> {
    const { res, answer } = await this.call({ call: 'check', method: 'GET', path: '/fatture', query: [['per_page', '1']], contentType: 'application/json', timeoutMs: FEA_TIMEOUT_MS, retry: true });
    if (!res.ok) throw this.failure('check', res.status, answer);
    if (!answer.json || !Array.isArray(answer.body)) throw this.unreadable('check', res.status);
  }

  async send(xml: Uint8Array): Promise<SdiInvoice> {
    const { res, answer } = await this.call({ call: 'send', method: 'POST', path: '/fatture', contentType: 'application/xml', body: xml, timeoutMs: FEA_SEND_TIMEOUT_MS, retry: false });
    if (!res.ok) throw this.failure('send', res.status, answer);
    if (!answer.json) throw new SdiProviderError('uncertain', res.status, null, `Fattura Elettronica API send: HTTP ${res.status}, an answer that isn't JSON`);
    const invoice = parseFeaInvoice(answer.body, answer.remote);
    if (!invoice) throw new SdiProviderError('uncertain', res.status, null, `Fattura Elettronica API send: HTTP ${res.status} without an invoice id`, answer.remote);
    // The send's own answer is a transmission, whatever the record says.
    return { ...invoice, direction: 'outgoing' };
  }

  async get(id: string): Promise<SdiInvoice> {
    if (!/^\d{1,18}$/.test(id)) throw new SdiProviderError('not_found', null, null, 'Fattura Elettronica API get: not one of its ids');
    const { res, answer } = await this.call({ call: 'get', method: 'GET', path: `/fatture/${id}`, contentType: 'application/json', timeoutMs: FEA_TIMEOUT_MS, retry: true });
    if (!res.ok) throw this.failure('get', res.status, answer);
    const invoice = answer.json ? parseFeaInvoice(answer.body, answer.remote) : null;
    if (!invoice || invoice.id !== id) throw this.unreadable('get', res.status);
    // Marked as the other environment's or not, as it is: the caller judges (it reads a lookup's
    // candidates by id too).
    return invoice;
  }

  /**
   * The supplier's transmissions with this number (partita_iva: the account's company of that VAT
   * number, see the header), every page of them, up to FEA_LIST_MAX_PAGES: more
   * is 'unavailable'. Its guide ends a list at an empty page and names Link: rel="next" as another
   * way to tell. So the list ends only where both agree: a short (or empty) page without a Link.
   * A full page is followed without one, and a Link is followed even from an empty page. One invoice per id, whatever pages repeat; a page of nothing
   * but ids already read means its `page` isn't taken, so what lies past a full page can't be read:
   * 'unavailable'. One row it can't read makes the whole answer unreadable: an invoice it can't see
   * could be this one. Received invoices are left out; rows naming another sender are left to the
   * lookup (earlierSends).
   */
  async find(q: { fiscalId: string; number: string }): Promise<SdiInvoice[]> {
    if (!/^\d{11}$/.test(q.fiscalId)) throw new Error('refused: a fiscal id here is 11 digits');
    if (!q.number || q.number.length > 20 || /[\r\n]/.test(q.number)) throw new Error('refused: not an invoice number');
    const all: SdiInvoice[] = [];
    const seen = new Set<string>();
    for (let page = 1; ; page++) {
      const query: [string, string][] = [
        ['solo_trasmissioni', 'true'],
        // The 11 digits checked above: never a filter of another form, never none.
        ['partita_iva', q.fiscalId],
        ['numero_documento', q.number],
        ['per_page', String(FEA_LIST_LIMIT)],
        ...(page > 1 ? [['page', String(page)] as [string, string]] : []),
      ];
      const { res, answer } = await this.call({ call: 'find', method: 'GET', path: '/fatture', query, contentType: 'application/json', timeoutMs: FEA_TIMEOUT_MS, retry: true });
      if (!res.ok) throw this.failure('find', res.status, answer);
      if (!answer.json || !Array.isArray(answer.body)) throw this.unreadable('find', res.status);
      const invoices = answer.body.map((d) => parseFeaInvoice(d));
      if (invoices.some((x) => x === null)) throw this.unreadable('find', res.status);
      let fresh = 0;
      for (const inv of invoices as SdiInvoice[]) {
        if (seen.has(inv.id)) continue;
        seen.add(inv.id);
        fresh++;
        // One marked as the other environment's too, with its mark: the caller's to judge, never left out here.
        all.push(inv);
      }
      if (page > 1 && invoices.length > 0 && fresh === 0) {
        throw new SdiProviderError('unavailable', res.status, null, `Fattura Elettronica API find: page ${page} repeats the earlier ones`);
      }
      // The end: a short (or empty) page without a Link. A Link is always followed, even after an
      // empty page (a list that pages before it filters by number), and so is a full page without one.
      const next = /rel="?next"?/i.test(res.headers.get('link') ?? '');
      if (!next && invoices.length < FEA_LIST_LIMIT) break;
      if (page >= FEA_LIST_MAX_PAGES) throw new SdiProviderError('unavailable', res.status, null, `Fattura Elettronica API find: more than ${FEA_LIST_MAX_PAGES} pages`);
    }
    return all.filter((inv) => inv.direction !== 'incoming');
  }

  async transmittedXml(id: string): Promise<SdiTransmitted> {
    if (!/^\d{1,18}$/.test(id)) throw new SdiProviderError('not_found', null, null, 'Fattura Elettronica API transmitted XML: not one of its ids');
    const { res, answer } = await this.call({ call: 'transmitted XML', method: 'GET', path: `/fatture/${id}`, contentType: 'application/json', timeoutMs: FEA_TIMEOUT_MS, retry: true });
    if (!res.ok) throw this.failure('transmitted XML', res.status, answer);
    if (!answer.json || !isObject(answer.body)) throw this.unreadable('transmitted XML', res.status);
    // With its record's mark: never compare one marked as the other environment's, whatever its list's row said.
    const environment = feaRecordEnvironment(answer.body);
    return { xml: feaTransmitted(answer.body) ?? Buffer.alloc(0), ...(environment ? { environment } : {}) };
  }

  // -------------------------------------------------------------------------------------------

  private failure(call: SdiProviderCall, status: number, answer: Answer): SdiProviderError {
    return new SdiProviderError(feaFailureKind(call, status), status, null, `Fattura Elettronica API ${call}: HTTP ${status}`, answer.remote);
  }

  private unreadable(call: SdiProviderCall, status: number): SdiProviderError {
    return new SdiProviderError('unavailable', status, null, `Fattura Elettronica API ${call}: HTTP ${status}, an answer this client can't read`);
  }

  private answered(call: SdiProviderCall, status: number | null): void {
    this.log?.debug('Fattura Elettronica API answered', { call, status });
    const credentials = status === null ? null : status >= 200 && status <= 299 ? 'accepted' : feaFailureKind(call, status) === 'auth' ? 'refused' : null;
    try {
      this.opts.onAnswer?.({ call, credentials, status, code: null });
    } catch {
      /* an observer never breaks a call */
    }
  }

  /** One call: the route checked, the credentials checked, the request (and its one retry where allowed). */
  private async call(spec: RequestSpec): Promise<{ res: Response; answer: Answer }> {
    const keys = (spec.query ?? []).map(([k]) => k);
    if (!FEA_ROUTES.some((r) => r.method === spec.method && r.path.test(spec.path) && keys.every((k) => r.query.includes(k)))) {
      throw new Error(`refused: ${spec.method} ${maskedPath(spec.path)} is not a call this client makes to Fattura Elettronica API`);
    }
    const values = this.credentials();
    const basic = basicOf(values);
    if (basic === null) throw new SdiProviderError('auth', null, null, `Fattura Elettronica API ${spec.call}: no ${this.environment.toLowerCase()} credentials`);
    // Every form of the credentials this request carries: taken out of ITALA's words before they are cut.
    const sent = [...Object.values(values ?? {}), basic, basic.replace(/={1,2}$/, '')];
    const url = new URL(`${this.base}${spec.path}`);
    for (const [k, v] of spec.query ?? []) url.searchParams.append(k, v);
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: spec.method,
          headers: { Authorization: `Basic ${basic}`, 'Content-Type': spec.contentType },
          ...(spec.body !== undefined ? { body: spec.body } : {}),
          redirect: 'error',
          signal: AbortSignal.timeout(spec.timeoutMs),
        });
      } catch (err) {
        // Never the error itself: fetch's own messages may quote the request.
        const timeout = isTimeout(err);
        this.answered(spec.call, null);
        if (spec.retry && attempt === 0) {
          this.log?.warn('Fattura Elettronica API did not answer; trying once more', { call: spec.call, timeout });
          await this.sleep(FEA_RETRY_DELAY_MS);
          continue;
        }
        throw new SdiProviderError(
          spec.call === 'send' ? 'uncertain' : 'unavailable',
          null,
          null,
          timeout ? `Fattura Elettronica API ${spec.call}: no answer in ${spec.timeoutMs / 1000} s` : `Fattura Elettronica API ${spec.call}: no answer (a network error, or a redirect not followed)`,
        );
      }
      const busy = res.status === 429 || res.status >= 500;
      if (busy && spec.retry && attempt === 0) {
        await readAnswer(res, sent);
        this.answered(spec.call, res.status);
        this.log?.warn('Fattura Elettronica API is busy; trying once more', { call: spec.call, status: res.status });
        await this.sleep(FEA_RETRY_DELAY_MS);
        continue;
      }
      const answer = await readAnswer(res, sent);
      this.answered(spec.call, res.status);
      return { res, answer };
    }
  }
}

export const fatturaElettronicaApi: SdiProviderModule = {
  id: 'fattura-elettronica-api',
  name: 'Fattura Elettronica API',
  credentialsHint: 'fattura-elettronica-api.it\'s reserved area ("scheda personale"), a credential for each environment',
  endpoints: FEA_ENDPOINTS,
  credentialFields: FIELDS,
  wireSecrets: (credentials) => {
    const basic = basicOf(credentials);
    return basic ? [basic, basic.replace(/={1,2}$/, '')] : [];
  },
  client: (environment, credentials, opts) => new FeaClient(environment, credentials, opts),
};
