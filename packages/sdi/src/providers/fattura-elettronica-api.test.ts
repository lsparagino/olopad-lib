// Fattura Elettronica API (ITALA Tecnologia Informatica, fattura-elettronica-api.it), its REST API
// 2.0: the wire-level tests of ./fattura-elettronica-api.ts, the only module that knows its HTTP API.
// Written from ITALA's own documentation (its OpenAPI file "Fattura Elettronica API 2.0" and its
// guide "Documentazione Tecnica REST API 2.0"), not from the module: FakeItala below answers as that
// documentation says (its two servers, HTTP Basic from client_id:client_secret, POST /fatture with the
// XML, GET /fatture with its filters and pages, GET /fatture/{id}, { error } with 400, 401 or 404, the
// X-auth-token header on Basic calls), and the tests hold the module to it and to the boundary
// (../provider.ts): a send never retried, an outcome it can't be sure of 'uncertain', find all of
// them or 'unavailable', ITALA's words never in a message, a log or an observed answer. A fake fetch
// only: no test touches the network. Every value is made up.

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { CLIENT_VAT, OTHER_CLIENT_VAT, SUPPLIER_VAT, invoiceXml } from '../fixtures.js';
import { recordingLogger } from '../testing.js';
import { transmittedInvoice } from '../compare.js';
import { earlierSends } from '../lookup.js';
import { SdiProviderError, credentialSecrets, guardedClient, withoutCredentials, type SdiInvoice, type SdiProviderAnswer, type SdiEnvironment } from '../provider.js';
import { FAKE_CREDENTIALS, OTHER_CREDENTIALS, p7mOf, providerRewrite } from '../testing.js';
import { FEA_ENDPOINTS, FEA_ROUTES, fatturaElettronicaApi, feaRecordEnvironment, isFeaClientId, isFeaClientSecret } from './fattura-elettronica-api.js';

type Env = SdiEnvironment;
type Row = Record<string, unknown>;
type Credentials = Readonly<Record<string, string>> | null;

/** The spec's servers (api.yaml `servers`; the guide's "Endpoint"). */
const SERVERS: Readonly<Record<Env, string>> = {
  SANDBOX: 'https://fattura-elettronica-api.it/ws2.0/test',
  PRODUCTION: 'https://fattura-elettronica-api.it/ws2.0/prod',
};
const HOST = 'fattura-elettronica-api.it';
/** GET /fatture's query parameters, as the spec lists them (api.yaml paths./fatture.get.parameters). */
const LIST_PARAMETERS = [
  'unread',
  'date_from',
  'date_to',
  'id_from',
  'id_to',
  'sdi_id_from',
  'sdi_id_to',
  'sdi_id',
  'partita_iva',
  'solo_ricezioni',
  'solo_trasmissioni',
  'origine',
  'partita_iva_controparte',
  'numero_documento',
  'anno_documento',
  'tipo_documento',
  'per_page',
  'page',
];
const NUMBER = '12/2026';
const DATE = '2026-11-17';
/** Another company of the same account (made up): its sends are listed with the supplier's unless filtered. */
const OTHER_COMPANY_VAT = '02222222222';
const XML = invoiceXml({ number: NUMBER, date: DATE });
const XML_BYTES = new TextEncoder().encode(XML);
/** SdI's identifier of a transmission (an integer in the spec). */
const SDI_ID = 4567890123;
/** The Bearer token every Basic-authenticated answer carries (X-auth-token): never used, kept or told. */
const AUTH_TOKEN = 'xauth-fake-token-0000aaaa1111bbbb';

/** HTTP Basic as the guide builds it: base64 of client_id, ":" and client_secret. */
const basic = (c: Readonly<Record<string, string>>): string => `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`, 'utf8').toString('base64')}`;

/** RFC 7617: the user-id ends at the first colon. */
function basicOf(header: string | undefined): { id: string; secret: string } | null {
  const m = /^Basic ([A-Za-z0-9+/]+=*)$/.exec(header ?? '');
  if (!m) return null;
  const text = Buffer.from(m[1]!, 'base64').toString('utf8');
  const colon = text.indexOf(':');
  return colon < 0 ? null : { id: text.slice(0, colon), secret: text.slice(colon + 1) };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

interface RowOptions {
  id: number;
  ricezione?: 0 | 1;
  xml?: string;
  number?: string;
  date?: string;
  state?: string;
  sdiId?: number | string | null;
  message?: string | null;
  updated?: string;
  /** Its `test` flag (live, 2026-11-18: "1" on every record of the test endpoint); null for none. */
  test?: string | null;
  /** The account's company it is filed under (its partita_iva): a transmission's sender, a received invoice's recipient. */
  company?: string;
}

/**
 * A FatturaAggiornamento (api.yaml) as GET /fatture and GET /fatture/{id} give it: a transmission
 * (ricezione 0) unless said. numero_documento and data_documento are the guide's (its webhook
 * example, "il medesimo oggetto ritornato dalla chiamata API GET [endpoint]/fatture"); dati_documento's
 * documento names its fields as the spec's Documento does (Numero, Data), mittente as Destinatario (PartitaIVA).
 */
function row(o: RowOptions): Row {
  const xml = o.xml ?? XML;
  const number = o.number ?? NUMBER;
  const date = o.date ?? DATE;
  const received = o.ricezione === 1;
  const company = o.company ?? SUPPLIER_VAT;
  return {
    ricezione: received ? 1 : 0,
    id: o.id,
    // "P.IVA dell'azienda destinataria": the company of the account that receives it. Live
    // (2026-12-03), every row of the list carries one, a transmission's too: here, the company it is filed under.
    partita_iva: company,
    sdi_fattura_base64: Buffer.from(xml, 'utf8').toString('base64'),
    sdi_fattura_xml: xml,
    sdi_identificativo: o.sdiId === undefined ? SDI_ID : o.sdiId,
    ...(received ? {} : { sdi_stato: o.state ?? 'CONS' }),
    sdi_data_aggiornamento: o.updated ?? '2026-11-18 10:12:00',
    sdi_messaggio: o.message ?? null,
    sdi_nome_file: `IT10000000001_${String(o.id).padStart(5, '0')}.xml`,
    origine: received ? 'S' : 'A',
    ...(o.test != null ? { test: o.test } : {}),
    numero_documento: number,
    data_documento: date,
    dati_documento: {
      mittente: { PartitaIVA: received ? OTHER_CLIENT_VAT : company, Denominazione: received ? 'FORNITORE ESEMPIO SRL' : 'ESEMPIO SRL' },
      destinatario: { PartitaIVA: received ? company : CLIENT_VAT, Denominazione: received ? 'ESEMPIO SRL' : 'CLIENTE ESEMPIO SRL' },
      documento: { tipo: 'FATT', Data: date, Numero: number },
      righe: [{ Descrizione: 'Consulenza', PrezzoUnitario: '1000.00', AliquotaIVA: 0 }],
      num_allegati: 0,
      num_corpi: 1,
    },
  };
}

/** The send's answer (api.yaml FatturaInviata). */
function sentAnswer(r: Row): Row {
  return { id: r.id, sdi_identificativo: r.sdi_identificativo, sdi_nome_file: r.sdi_nome_file, sdi_fattura: r.sdi_fattura_xml, sdi_stato: r.sdi_stato, sdi_messaggio: r.sdi_messaggio };
}

/** Numero and Data of a FatturaPA file's DatiGeneraliDocumento. */
function documentOf(xml: string): { number?: string; date?: string } {
  const head = /<DatiGeneraliDocumento>.*?<\/DatiGeneraliDocumento>/s.exec(xml)?.[0] ?? '';
  return { number: /<Numero>([^<]*)<\/Numero>/.exec(head)?.[1], date: /<Data>([^<]*)<\/Data>/.exec(head)?.[1] };
}

/** One request as the fake server saw it. */
interface Sent {
  method: string;
  url: string;
  host: string;
  env: Env | null;
  /** After the environment's base: "/fatture/4101". */
  path: string;
  /** Its route, the id masked: "GET /fatture/{id}". */
  route: string;
  query: [string, string][];
  /** By lower-cased name. */
  headers: Record<string, string>;
  body: Buffer | null;
  redirect: RequestInit['redirect'];
  signal: boolean;
  /** The Link header its answer carried (a list with a next page). */
  next?: string;
}

type Reply = Response | Error | ((req: Sent) => Response);

/** ITALA's API as its documentation describes it, one account per environment, in memory. */
class FakeItala {
  readonly requests: Sent[] = [];
  /** The account's API credentials (its "scheda personale") per environment. */
  accounts: Record<Env, Readonly<Record<string, string>>> = { SANDBOX: FAKE_CREDENTIALS, PRODUCTION: OTHER_CREDENTIALS };
  readonly rows: Record<Env, Row[]> = { SANDBOX: [], PRODUCTION: [] };
  /** A send's record at first: PREN, taken in charge with SdI's identifier not there yet (the guide's note on the send). */
  sendState: { state: string; sdiId: number | null; message: string | null } = { state: 'PREN', sdiId: null, message: null };
  /** A server that doesn't apply the list's filters (to see the client's own). */
  ignoreFilters = false;
  /** A server that never sends Link: rel="next" (its guide's other way to end a list: an empty page). */
  linkHeader = true;
  /** A server that doesn't take `page` (every page its first). */
  ignorePage = false;
  /** A server that pages the account's rows first and filters the page by number after (its Link from the rows before the filter). */
  pageThenFilter = false;
  /** The number each record has in ITALA's own store, which its filter reads (whatever its JSON restates). */
  private readonly numbers = new WeakMap<Row, string>();
  /** The account's company each record is filed under in ITALA's store, which its partita_iva filter reads. */
  private readonly companies = new WeakMap<Row, string>();
  private nextId = 4101;
  private readonly queued = new Map<string, Reply[]>();

  /** Answers for a route's next requests, before the fake's own: a Response, an Error fetch throws, or a function. */
  queue(route: string, ...replies: Reply[]): void {
    this.queued.set(route, [...(this.queued.get(route) ?? []), ...replies]);
  }

  calls(route: string): Sent[] {
    return this.requests.filter((r) => r.route === route);
  }

  add(env: Env, o: Omit<RowOptions, 'id'> & { id?: number }): Row {
    const id = o.id ?? this.nextId;
    this.nextId = Math.max(this.nextId, id + 1);
    const r = row({ ...o, id, test: o.test === undefined ? (env === 'SANDBOX' ? '1' : '0') : o.test });
    this.numbers.set(r, o.number ?? NUMBER);
    this.companies.set(r, o.company ?? SUPPLIER_VAT);
    this.rows[env].push(r);
    return r;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const env = (Object.keys(SERVERS) as Env[]).find((e) => url.href.startsWith(`${SERVERS[e]}/`)) ?? null;
    const path = env ? url.pathname.slice(new URL(SERVERS[env]).pathname.length) : url.pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const body = init?.body == null ? null : Buffer.from(typeof init.body === 'string' ? init.body : (init.body as Uint8Array));
    const req: Sent = {
      method,
      url: url.href,
      host: url.host,
      env,
      path,
      route: `${method} ${path.replace(/^\/fatture\/\d+$/, '/fatture/{id}')}`,
      query: [...url.searchParams],
      headers,
      body,
      redirect: init?.redirect,
      signal: init?.signal instanceof AbortSignal,
    };
    this.requests.push(req);
    const reply = this.queued.get(req.route)?.shift();
    if (reply instanceof Error) throw reply;
    const res = typeof reply === 'function' ? reply(req) : (reply ?? this.answer(req));
    // fetch with redirect 'error' fails on a redirect (undici: "fetch failed"): never followed, with the XML, elsewhere.
    if (res.status >= 300 && res.status < 400 && init?.redirect === 'error') throw new TypeError('fetch failed');
    return res;
  };

  private answer(req: Sent): Response {
    if (!req.env || req.host !== HOST) return json(404, { error: 'Risorsa non trovata' });
    const given = basicOf(req.headers.authorization);
    const account = this.accounts[req.env];
    if (!given || given.id !== account.clientId || given.secret !== account.clientSecret) return json(401, { error: 'Autenticazione mancante o non valida' });
    // "Nelle risposte alle chiamate con Basic Auth vengono restituiti gli header X-auth-token e X-auth-expires".
    const auth = { 'x-auth-token': AUTH_TOKEN, 'x-auth-expires': '2026-11-18 11:12:00' };
    if (req.route === 'POST /fatture') return this.take(req.env, req, auth);
    if (req.route === 'GET /fatture') return this.list(req.env, req, auth);
    if (req.route === 'GET /fatture/{id}') {
      const r = this.rows[req.env].find((x) => String(x.id) === req.path.slice('/fatture/'.length));
      return r ? json(200, r, auth) : json(404, { error: 'Fattura non trovata' });
    }
    return json(404, { error: 'Risorsa non trovata' });
  }

  /** POST /fatture with the XML: "il documento viene trasmesso così com'è" after its DatiTrasmissione is rewritten. */
  private take(env: Env, req: Sent, auth: Record<string, string>): Response {
    if (req.headers['content-type'] !== 'application/xml') return json(400, { error: 'Content-Type non valido' });
    const xml = req.body?.toString('utf8') ?? '';
    if (!xml.includes('<FatturaElettronicaBody>')) return json(400, { error: 'XML della fattura non valido' });
    // Filed under the account's company that is its supplier (CedentePrestatore's IdCodice).
    const company = /<CedentePrestatore>.*?<IdCodice>([^<]*)<\/IdCodice>/s.exec(xml)?.[1];
    const r = this.add(env, { xml: providerRewrite(xml), state: this.sendState.state, sdiId: this.sendState.sdiId, message: this.sendState.message, ...documentOf(xml), ...(company ? { company } : {}) });
    return json(200, sentAnswer(r), auth);
  }

  /** GET /fatture: its filters, per_page (1..1000, default 100), page, and Link: <url> rel="next" when there is more. */
  private list(env: Env, req: Sent, auth: Record<string, string>): Response {
    const q = new URLSearchParams(req.query);
    const perPage = Number(q.get('per_page') ?? '100');
    const page = this.ignorePage ? 1 : Number(q.get('page') ?? '1');
    if (!Number.isInteger(perPage) || perPage < 1 || perPage > 1000 || !Number.isInteger(page) || page < 1) return json(400, { error: 'Parametri di paginazione non validi' });
    let rows = this.rows[env];
    const company = q.get('partita_iva');
    if (this.pageThenFilter) {
      const from = (page - 1) * perPage;
      const slice = rows.slice(from, from + perPage);
      const n = q.get('numero_documento');
      const shown = slice.filter((r) => (q.get('solo_trasmissioni') !== 'true' || r.ricezione === 0) && (n === null || this.numbers.get(r) === n) && (company === null || this.companies.get(r) === company));
      if (rows.length <= from + perPage) return json(200, shown, auth);
      const next = new URL(req.url);
      next.searchParams.set('page', String(page + 1));
      req.next = `<${next.href}> rel="next"`;
      return json(200, shown, { ...auth, link: req.next });
    }
    if (!this.ignoreFilters) {
      if (q.get('solo_trasmissioni') === 'true') rows = rows.filter((r) => r.ricezione === 0);
      if (q.get('solo_ricezioni') === 'true') rows = rows.filter((r) => r.ricezione === 1);
      const n = q.get('numero_documento');
      if (n !== null) rows = rows.filter((r) => this.numbers.get(r) === n);
      // "Filtra per P.IVA dell'azienda": live (2026-12-03), the digits alone, no IT.
      if (company !== null) rows = rows.filter((r) => this.companies.get(r) === company);
    }
    const start = (page - 1) * perPage;
    if (rows.length <= start + perPage || !this.linkHeader) return json(200, rows.slice(start, start + perPage), auth);
    // "Se esiste una pagina successiva, la risposta include l'header Link: <url> rel="next"".
    const next = new URL(req.url);
    next.searchParams.set('page', String(page + 1));
    req.next = `<${next.href}> rel="next"`;
    return json(200, rows.slice(start, start + perPage), { ...auth, link: req.next });
  }
}

function setup(opts: { environment?: Env; credentials?: Credentials | (() => Credentials); fake?: FakeItala; onAnswer?: (a: SdiProviderAnswer) => void } = {}) {
  const fake = opts.fake ?? new FakeItala();
  const environment = opts.environment ?? 'SANDBOX';
  const given = opts.credentials === undefined ? fake.accounts[environment] : opts.credentials;
  const credentials = typeof given === 'function' ? given : () => given;
  const sleeps: number[] = [];
  const answers: SdiProviderAnswer[] = [];
  const logger = recordingLogger();
  const client = fatturaElettronicaApi.client(environment, credentials, {
    fetchImpl: fake.fetch,
    sleep: async (ms) => void sleeps.push(ms),
    onAnswer: opts.onAnswer ?? ((a) => answers.push(a)),
    logger,
  });
  return { fake, client, sleeps, answers, logger };
}

async function failure(p: Promise<unknown>): Promise<SdiProviderError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SdiProviderError) return err;
    throw err;
  }
  throw new Error('expected an SdiProviderError');
}

const find = { fiscalId: SUPPLIER_VAT, number: NUMBER };

describe("the module: ITALA's servers, its credentials, its three calls", () => {
  it("is bound to the spec's two servers, constants: nothing in its source reads the environment or names another host", () => {
    expect(FEA_ENDPOINTS).toEqual(SERVERS);
    expect(fatturaElettronicaApi.endpoints).toEqual(SERVERS);
    expect(Object.isFrozen(FEA_ENDPOINTS)).toBe(true);
    expect(fatturaElettronicaApi.id).toBe('fattura-elettronica-api');
    const source = readFileSync(new URL('./fattura-elettronica-api.ts', import.meta.url), 'utf8');
    expect([...new Set([...source.matchAll(/https?:\/\/[^\s'"`)]+/g)].map((m) => m[0]))].sort()).toEqual([SERVERS.PRODUCTION, SERVERS.SANDBOX]);
    expect(source).not.toMatch(/process\.env/);
    expect(() => fatturaElettronicaApi.client('STAGING' as Env, () => FAKE_CREDENTIALS)).toThrow();
  });

  it('asks for the API\'s client_id and client_secret (the reserved area\'s "scheda personale"), in a form HTTP Basic can carry', () => {
    expect(fatturaElettronicaApi.credentialFields.map((f) => f.key)).toEqual(['clientId', 'clientSecret']);
    expect(fatturaElettronicaApi.credentialsHint).toMatch(/scheda personale/);
    const [idField, secretField] = fatturaElettronicaApi.credentialFields;
    expect(idField!.prompt).toMatch(/client_id/);
    expect(secretField!.prompt).toMatch(/client_secret/);
    // A CR/LF or a space (a header injection, a pasted line), a tab, anything but printable ASCII, nothing, over 200 characters.
    const bad = ['', 'ab\r\nX-Injected: 1', 'ab\n', 'a b', ' ab', 'ab ', 'a\tb', 'àb', '\u00a0ab', 'x'.repeat(201)];
    for (const v of bad) {
      expect(isFeaClientId(v), JSON.stringify(v)).toBe(false);
      expect(isFeaClientSecret(v), JSON.stringify(v)).toBe(false);
      expect(idField!.valid(v)).toBe(false);
      expect(secretField!.valid(v)).toBe(false);
    }
    // Basic ends the user-id at its first colon: none in the id; the secret may have one.
    expect(isFeaClientId('fake:client')).toBe(false);
    expect(isFeaClientSecret('fake:secret:0123')).toBe(true);
    for (const c of [FAKE_CREDENTIALS, OTHER_CREDENTIALS]) {
      expect(isFeaClientId(c.clientId!)).toBe(true);
      expect(isFeaClientSecret(c.clientSecret!)).toBe(true);
    }
    expect(isFeaClientId('x'.repeat(200))).toBe(true);
  });

  it("makes only POST /fatture, GET /fatture and GET /fatture/{id}: every other call of the spec, and any other query key, is refused before a request leaves", async () => {
    const allowed = (method: string, path: string) => FEA_ROUTES.some((r) => r.method === method && r.path.test(path));
    expect([allowed('POST', '/fatture'), allowed('GET', '/fatture'), allowed('GET', '/fatture/4101')]).toEqual([true, true, true]);
    // Its list's query keys are the spec's own, and never `unread` (the lookup must see every transmission, read or not).
    for (const r of FEA_ROUTES) for (const k of r.query) expect(LIST_PARAMETERS).toContain(k);
    expect(FEA_ROUTES.flatMap((r) => r.query)).not.toContain('unread');

    const { client, fake } = setup();
    const call = (client as unknown as { call: (spec: object) => Promise<unknown> }).call.bind(client);
    const spec = { call: 'get', contentType: 'application/json', timeoutMs: 1000, retry: false };
    const others: [string, string, [string, string][]?][] = [
      ['POST', '/authentication'],
      ['GET', '/fatture/4101/pdf'],
      ['GET', '/fatture/4101/allegati'],
      ['GET', '/fatture/4101/notifica'],
      ['POST', '/aziende'],
      ['GET', '/aziende'],
      ['GET', '/aziende/7'],
      ['PUT', '/aziende/7'],
      ['DELETE', '/aziende/7'],
      ['GET', '/firma-digitale'],
      // One-off charge of the account: never.
      ['POST', '/firma-digitale'],
      ['PUT', '/firma-digitale'],
      ['POST', '/firma-digitale/7'],
      ['PUT', '/fatture'],
      ['DELETE', '/fatture/4101'],
      ['POST', '/fatture/4101'],
      ['GET', '/fatture/../aziende'],
      ['GET', '/fatture/4101/../../aziende'],
      ['GET', '/fatture', [['unread', 'true']]],
      ['GET', '/fatture', [['date_from', '2026-01-01']]],
      ['GET', '/fatture', [['partita_iva_controparte', `IT${CLIENT_VAT}`]]],
      ['GET', '/fatture/4101', [['num_corpo', '2']]],
    ];
    for (const [method, path, query] of others) {
      expect(allowed(method, path) && !query, `${method} ${path}`).toBe(false);
      const err = await call({ ...spec, method, path, ...(query ? { query } : {}) }).then(
        () => null,
        (e: unknown) => e as Error,
      );
      expect(err?.message, `${method} ${path}`).toMatch(/^refused: /);
      expect(err?.message).not.toMatch(/4101|\/7\b|aziende\/7/);
    }
    expect(fake.requests).toEqual([]);

    // Its own calls, each on its route.
    await client.check();
    const sent = await client.send(XML_BYTES);
    await client.get(sent.id);
    await client.find(find);
    await client.transmittedXml(sent.id);
    expect(fake.requests.map((r) => r.route)).toEqual(['GET /fatture', 'POST /fatture', 'GET /fatture/{id}', 'GET /fatture', 'GET /fatture/{id}']);
  });

  it("each environment calls its own server with its own account's credentials, as HTTP Basic, and nothing else that could leak", async () => {
    const fake = new FakeItala();
    const sandbox = setup({ fake });
    const production = setup({ fake, environment: 'PRODUCTION' });
    await sandbox.client.check();
    await production.client.check();
    const sent = await sandbox.client.send(XML_BYTES);
    await sandbox.client.get(sent.id);
    await sandbox.client.find(find);
    await sandbox.client.transmittedXml(sent.id);
    expect(basic(FAKE_CREDENTIALS)).toBe(`Basic ${Buffer.from('fake-client-01:fake-secret-kq7wz3xm9d').toString('base64')}`);
    expect(fake.requests.map((r) => [r.method, r.url.split('?')[0], r.headers.authorization])).toEqual([
      ['GET', `${SERVERS.SANDBOX}/fatture`, basic(FAKE_CREDENTIALS)],
      ['GET', `${SERVERS.PRODUCTION}/fatture`, basic(OTHER_CREDENTIALS)],
      ['POST', `${SERVERS.SANDBOX}/fatture`, basic(FAKE_CREDENTIALS)],
      ['GET', `${SERVERS.SANDBOX}/fatture/${sent.id}`, basic(FAKE_CREDENTIALS)],
      ['GET', `${SERVERS.SANDBOX}/fatture`, basic(FAKE_CREDENTIALS)],
      ['GET', `${SERVERS.SANDBOX}/fatture/${sent.id}`, basic(FAKE_CREDENTIALS)],
    ]);
    for (const r of fake.requests) {
      // Authorization (and a Content-Type): no other header, no Bearer from the answers' X-auth-token.
      expect(Object.keys(r.headers).filter((k) => k !== 'content-type')).toEqual(['authorization']);
      expect(r.headers.authorization).toMatch(/^Basic /);
      expect(JSON.stringify(r.headers)).not.toContain(AUTH_TOKEN);
      expect(r.redirect).toBe('error');
      expect(r.signal).toBe(true);
      expect(r.url).not.toMatch(/fake-(client|secret)|client_id|client_secret/);
      expect(r.body?.toString('utf8') ?? '').not.toMatch(/fake-(client|secret)|Basic /);
    }
    // The other account's credentials are refused by a server: 401, 'auth'.
    const crossed = await failure(setup({ fake, environment: 'PRODUCTION', credentials: FAKE_CREDENTIALS }).client.check());
    expect([crossed.kind, crossed.status, crossed.code]).toEqual(['auth', 401, null]);
  });

  it("without credentials, or with ones Basic can't carry (a CR/LF, a space, a colon in the id, one missing): 'auth' before any request, at every call", async () => {
    const fake = new FakeItala();
    const sets: Credentials[] = [
      null,
      {},
      { clientId: FAKE_CREDENTIALS.clientId! },
      { clientSecret: FAKE_CREDENTIALS.clientSecret! },
      { ...FAKE_CREDENTIALS, clientId: 'fake-client-01\r\nX-Injected: 1' },
      { ...FAKE_CREDENTIALS, clientSecret: 'fake-secret-kq7wz3xm9d\r\nX-Injected: 1' },
      { ...FAKE_CREDENTIALS, clientId: 'fake client 01' },
      { ...FAKE_CREDENTIALS, clientSecret: 'fake secret kq7wz3xm9d' },
      { ...FAKE_CREDENTIALS, clientId: 'fake:client-01' },
      { ...FAKE_CREDENTIALS, clientSecret: '' },
      { ...FAKE_CREDENTIALS, clientId: 'x'.repeat(201) },
    ];
    for (const credentials of sets) {
      const { client, answers, logger } = setup({ fake, credentials });
      expect(client.isSetUp(), JSON.stringify(credentials)).toBe(false);
      for (const run of [() => client.check(), () => client.send(XML_BYTES), () => client.get('4101'), () => client.find(find), () => client.transmittedXml('4101')]) {
        const err = await failure(run());
        expect([err.kind, err.status, err.code, err.remoteMessage]).toEqual(['auth', null, null, null]);
        expect(err.message).not.toMatch(/fake-|fake |X-Injected|xxxx/);
      }
      expect(answers).toEqual([]);
      expect(JSON.stringify(logger.entries)).not.toMatch(/fake-|X-Injected/);
    }
    expect(fake.requests).toEqual([]);
    expect(setup({ fake }).client.isSetUp()).toBe(true);
    // A colon in the secret is fine: the server splits at the first one.
    fake.accounts.SANDBOX = { clientId: 'fake-client-05', clientSecret: 'fake:secret:05' };
    await setup({ fake }).client.check();
    expect(fake.requests.at(-1)!.headers.authorization).toBe(basic({ clientId: 'fake-client-05', clientSecret: 'fake:secret:05' }));
  });

  it('reads its credentials at each call: a login while the worker runs is used at the next request', async () => {
    const fake = new FakeItala();
    let current: Credentials = null;
    const { client } = setup({ fake, credentials: () => current });
    expect((await failure(client.check())).kind).toBe('auth');
    expect(fake.requests).toEqual([]);
    current = FAKE_CREDENTIALS;
    expect(client.isSetUp()).toBe(true);
    await client.check();
    fake.accounts.SANDBOX = OTHER_CREDENTIALS;
    current = OTHER_CREDENTIALS;
    await client.check();
    expect(fake.requests.map((r) => r.headers.authorization)).toEqual([basic(FAKE_CREDENTIALS), basic(OTHER_CREDENTIALS)]);
  });
});

describe('send: POST /fatture with the XML, once', () => {
  it('posts the file as it is (Content-Type application/xml) and reads the answer (FatturaInviata): PREN is taken in charge, not at SdI yet', async () => {
    const { client, fake } = setup();
    const inv = await client.send(XML_BYTES);
    const [req] = fake.calls('POST /fatture');
    expect(req!.headers['content-type']).toBe('application/xml');
    expect(req!.body!.equals(Buffer.from(XML_BYTES))).toBe(true);
    expect(req!.query).toEqual([]);
    expect(inv).toMatchObject({ id: '4101', direction: 'outgoing', sdiStatus: 'BOOKED', failed: false, sdiId: null, sdiFileName: 'IT10000000001_04101.xml', sdiMessage: null, sdiAt: null, remoteMessage: null });
    // It gives no creation time: createdAt stays absent.
    expect(inv.createdAt).toBeUndefined();
  });

  it("maps the send's states (INVI, PREN, ERRO): ERRO with SdI's identifier is SdI's scarto, without one it never reached SdI", async () => {
    const cases: [FakeItala['sendState'], Partial<SdiInvoice>][] = [
      [{ state: 'INVI', sdiId: SDI_ID, message: null }, { sdiStatus: 'SENT', failed: false, sdiId: String(SDI_ID), sdiMessage: null }],
      [{ state: 'PREN', sdiId: null, message: null }, { sdiStatus: 'BOOKED', failed: false, sdiId: null, sdiMessage: null }],
      [{ state: 'ERRO', sdiId: null, message: 'Errore nella trasmissione al SdI' }, { sdiStatus: null, failed: true, sdiId: null, sdiMessage: 'Errore nella trasmissione al SdI' }],
      [{ state: 'ERRO', sdiId: SDI_ID, message: '00404 Fattura duplicata' }, { sdiStatus: 'ERROR', failed: false, sdiId: String(SDI_ID), sdiMessage: '00404 Fattura duplicata' }],
    ];
    for (const [state, expected] of cases) {
      const { client, fake } = setup();
      fake.sendState = state;
      expect(await client.send(XML_BYTES), state.state).toMatchObject({ id: '4101', direction: 'outgoing', remoteMessage: null, ...expected });
    }
  });

  it("is never tried twice: no answer, a timeout, a redirect, a 5xx or a 429 are 'uncertain' (it may have reached ITALA), after one request", async () => {
    const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const replies: [string, () => Reply, number | null][] = [
      ['a network error', () => new TypeError('fetch failed'), null],
      ['a timeout', timeout, null],
      ['an abort', aborted, null],
      ['a redirect', () => new Response(null, { status: 307, headers: { location: 'https://elsewhere.example/fatture' } }), null],
      ['a 500', () => json(500, { error: 'Errore interno' }), 500],
      ['a 502 page', () => new Response('<html>Bad Gateway</html>', { status: 502 }), 502],
      ['a 503', () => json(503, {}), 503],
      ['a 504', () => json(504, {}), 504],
      ['a 429', () => json(429, { error: 'Troppe richieste' }), 429],
    ];
    for (const [what, reply, status] of replies) {
      const { client, fake, sleeps } = setup();
      fake.queue('POST /fatture', reply());
      const err = await failure(client.send(XML_BYTES));
      expect([what, err.kind, err.status], what).toEqual([what, 'uncertain', status]);
      expect(fake.calls('POST /fatture'), what).toHaveLength(1);
      expect(sleeps, what).toEqual([]);
    }
  });

  it("a 2xx it can't read as one transmission (no id, an id that isn't ITALA's integer, not JSON, a list) is 'uncertain' too", async () => {
    const cases: [string, () => Response, string | null][] = [
      ['no id', () => json(200, { sdi_identificativo: null, sdi_stato: 'PREN', sdi_messaggio: null }), null],
      ['an id that is no number', () => json(200, { id: 'abc-1', sdi_stato: 'PREN' }), null],
      ['a negative id', () => json(200, { id: -4101, sdi_stato: 'PREN' }), null],
      ['a fractional id', () => json(200, { id: 4101.5, sdi_stato: 'PREN' }), null],
      ['an empty answer', () => new Response('', { status: 200 }), null],
      ['not JSON', () => new Response('<html>OK</html>', { status: 200 }), null],
      ['a list', () => json(200, [{ id: 4101, sdi_stato: 'PREN' }]), null],
      ['an error with a 200', () => json(200, { error: 'Impossibile elaborare la richiesta' }), 'Impossibile elaborare la richiesta'],
      ['a 201 without an id', () => json(201, {}), null],
    ];
    for (const [what, reply, words] of cases) {
      const { client, fake, sleeps } = setup();
      fake.queue('POST /fatture', reply());
      const err = await failure(client.send(XML_BYTES));
      expect([what, err.kind, err.remoteMessage], what).toEqual([what, 'uncertain', words]);
      if (words) expect(err.message).not.toContain(words);
      expect(fake.calls('POST /fatture'), what).toHaveLength(1);
      expect(sleeps, what).toEqual([]);
    }
  });

  it("its documented refusals are definitive (nothing transmitted): 400 'refused', 401 'auth', 404 'not_found'; any other 4xx (a 403 from a proxy, say) is uncertain, never posted again; ITALA's words only in remoteMessage", async () => {
    const words = `Il file XML non è valido: Numero ${NUMBER} del cedente IT${SUPPLIER_VAT}\nriga 2`;
    const cases: [number, string][] = [
      [400, 'refused'],
      [401, 'auth'],
      [404, 'not_found'],
      [402, 'uncertain'],
      [403, 'uncertain'],
      [409, 'uncertain'],
      [413, 'uncertain'],
      [422, 'uncertain'],
    ];
    for (const [status, kind] of cases) {
      const { client, fake, sleeps } = setup();
      fake.queue('POST /fatture', json(status, { error: words }));
      const err = await failure(client.send(XML_BYTES));
      expect([status, err.kind, err.status, err.code], String(status)).toEqual([status, kind, status, null]);
      expect(err.name).toBe('SdiProviderError');
      // One line, as said.
      expect(err.remoteMessage).toBe(`Il file XML non è valido: Numero ${NUMBER} del cedente IT${SUPPLIER_VAT} riga 2`);
      expect(err.message).toContain(String(status));
      for (const leak of [NUMBER, SUPPLIER_VAT, 'non è valido', 'riga 2']) expect(`${err.message}\n${err.stack}`, String(status)).not.toContain(leak);
      expect(JSON.stringify(err)).not.toContain('valido');
      expect(Object.keys(err)).not.toContain('remoteMessage');
      expect(fake.calls('POST /fatture')).toHaveLength(1);
      expect(sleeps).toEqual([]);
    }
    // The spec's own refusal of a file it can't take: 400 with { error }.
    const { client } = setup();
    const err = await failure(client.send(new TextEncoder().encode('<?xml version="1.0"?><x/>')));
    expect([err.kind, err.status, err.remoteMessage]).toEqual(['refused', 400, 'XML della fattura non valido']);
  });
});

describe('get: GET /fatture/{id}', () => {
  it("reads one transmission (FatturaAggiornamento), its update time (yyyy-mm-dd hh:mm:ss, no zone) as Europe/Rome's, winter and summer", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101, state: 'CONS', updated: '2026-11-18 10:12:00' });
    fake.add('SANDBOX', { id: 4102, state: 'INVI', updated: '2026-07-01 10:00:00' });
    const { client } = setup({ fake });
    expect(await client.get('4101')).toEqual({
      id: '4101',
      direction: 'outgoing',
      fiscalId: SUPPLIER_VAT,
      documentNumber: NUMBER,
      issueDate: DATE,
      sdiStatus: 'DELIVERED',
      failed: false,
      sdiId: String(SDI_ID),
      sdiFileName: 'IT10000000001_04101.xml',
      sdiMessage: null,
      sdiAt: '2026-11-18T09:12:00.000Z',
      // Its `test` flag ("1" on the test endpoint), as the record's environment.
      environment: 'SANDBOX',
      remoteMessage: null,
    });
    expect((await client.get('4102')).sdiAt).toBe('2026-07-01T08:00:00.000Z');
    expect(fake.requests.map((r) => [r.method, r.path, r.query])).toEqual([
      ['GET', '/fatture/4101', []],
      ['GET', '/fatture/4102', []],
    ]);
  });

  it("maps every sdi_stato of the spec as the spec means it (the PA ones included); ERRO is SdI's scarto only with SdI's identifier", async () => {
    // [sdi_stato, sdi_identificativo, sdiStatus, failed], with the spec's legend.
    const table: [string, number | null, string | null, boolean][] = [
      ['PREN', null, 'BOOKED', false], // Prenotato: taken in charge, not transmitted to SdI yet: waiting, never failed
      ['INVI', SDI_ID, 'SENT', false], // Inviato
      ['CONS', SDI_ID, 'DELIVERED', false], // Consegnato
      ['NONC', SDI_ID, 'NOT_DELIVERED', false], // Non Consegnato: the obligation is met all the same (issued)
      ['ACCE', SDI_ID, 'ACCEPTED', false], // Accettato (PA only)
      ['RIFI', SDI_ID, 'REJECTED', false], // Rifiutato (PA only): refused after delivery
      ['DECO', SDI_ID, 'TERMS_EXPIRED', false], // Decorrenza termini: implicit acceptance (PA only)
      ['ERRO', SDI_ID, 'ERROR', false], // Errore with SdI's identifier: SdI had it, and refused it
      ['ERRO', null, null, true], // Errore without one: it never reached SdI
    ];
    const fake = new FakeItala();
    table.forEach(([state, sdiId], i) => fake.add('SANDBOX', { id: 5001 + i, state, sdiId, message: state === 'ERRO' ? `Messaggio ${i}` : null }));
    const { client } = setup({ fake });
    for (const [i, [state, sdiId, sdiStatus, failed]] of table.entries()) {
      const inv = await client.get(String(5001 + i));
      expect([state, sdiId, inv.sdiStatus, inv.failed]).toEqual([state, sdiId, sdiStatus, failed]);
      expect(inv.sdiId).toBe(sdiId === null ? null : String(sdiId));
      expect(inv.sdiMessage).toBe(state === 'ERRO' ? `Messaggio ${i}` : null);
    }
    // A word the spec doesn't list is kept as said (read as still waiting), never failed.
    fake.add('SANDBOX', { id: 5100, state: 'ELAB' });
    expect(await client.get('5100')).toMatchObject({ sdiStatus: 'ELAB', failed: false });
    // SdI's identifier as a string (the guide's webhook example writes it so) is the same identifier.
    fake.add('SANDBOX', { id: 5101, state: 'CONS', sdiId: String(SDI_ID) });
    expect((await client.get('5101')).sdiId).toBe(String(SDI_ID));
  });

  it("a time it can't read is no time: a zero date, nothing, and never a zoned one misread as Rome's", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101, updated: '0000-00-00 00:00:00' });
    fake.add('SANDBOX', { id: 4102, updated: '' });
    fake.add('SANDBOX', { id: 4103, updated: '2026-11-18T10:12:00Z' });
    const { client } = setup({ fake });
    expect((await client.get('4101')).sdiAt).toBeNull();
    expect((await client.get('4102')).sdiAt).toBeNull();
    expect([null, '2026-11-18T10:12:00.000Z']).toContain((await client.get('4103')).sdiAt);
  });

  it('is tried once more after 1 s on no answer, a 5xx or a 429, then gives up (unavailable); a 400, 401, 403 or 404 is not tried again (a 403 unavailable: never refused credentials)', async () => {
    for (const first of [() => new TypeError('fetch failed'), () => json(500, {}), () => json(503, { error: 'Manutenzione' }), () => json(429, {})]) {
      const fake = new FakeItala();
      fake.add('SANDBOX', { id: 4101 });
      const { client, sleeps, logger } = setup({ fake });
      fake.queue('GET /fatture/{id}', first());
      expect((await client.get('4101')).id).toBe('4101');
      expect(sleeps).toEqual([1000]);
      expect(fake.calls('GET /fatture/{id}')).toHaveLength(2);
      expect(logger.entries.filter((e) => e.level === 'warn').map((e) => e.meta?.call)).toEqual(['get']);
    }
    const fake = new FakeItala();
    const { client, sleeps } = setup({ fake });
    fake.queue('GET /fatture/{id}', json(503, {}), json(503, {}));
    const busy = await failure(client.get('4101'));
    expect([busy.kind, busy.status]).toEqual(['unavailable', 503]);
    fake.queue('GET /fatture/{id}', new TypeError('fetch failed'), new TypeError('fetch failed'));
    const silent = await failure(client.get('4101'));
    expect([silent.kind, silent.status]).toEqual(['unavailable', null]);
    expect(sleeps).toEqual([1000, 1000]);
    expect(fake.calls('GET /fatture/{id}')).toHaveLength(4);
    for (const [status, kind] of [
      [400, 'refused'],
      [401, 'auth'],
      [403, 'unavailable'],
      [404, 'not_found'],
    ] as const) {
      const f = new FakeItala();
      const s = setup({ fake: f });
      f.queue('GET /fatture/{id}', json(status, { error: 'Fattura non trovata' }));
      const err = await failure(s.client.get('4101'));
      expect([err.kind, err.status, err.remoteMessage]).toEqual([kind, status, 'Fattura non trovata']);
      expect(err.message).not.toContain('non trovata');
      expect(f.calls('GET /fatture/{id}')).toHaveLength(1);
      expect(s.sleeps).toEqual([]);
    }
    // An id the account doesn't have: the spec's 404 (NotFound).
    const missing = await failure(setup().client.get('9999'));
    expect([missing.kind, missing.status]).toEqual(['not_found', 404]);
  });

  it("an id that isn't ITALA's (an integer) is not_found before any request, for get and transmittedXml", async () => {
    const { client, fake } = setup();
    for (const id of ['', 'abc', '4101/pdf', '4101/notifica', '../aziende', '4101?num_corpo=2', ' 4101', '4101 ', '-1', '1e3', '0x10', '４１０１', '1'.repeat(19)]) {
      for (const run of [() => client.get(id), () => client.transmittedXml(id)]) {
        const err = await failure(run());
        expect([JSON.stringify(id), err.kind, err.status]).toEqual([JSON.stringify(id), 'not_found', null]);
      }
    }
    expect(fake.requests).toEqual([]);
  });

  it("an answer it can't read (not JSON, a list, another id, no id) is 'unavailable', its content never quoted", async () => {
    const page = `<html>${SUPPLIER_VAT} IT60X0542811101000000123456</html>`;
    const cases: [string, () => Response][] = [
      ['not JSON', () => new Response(page, { status: 200 })],
      ['a list', () => json(200, [row({ id: 4101 })])],
      ['another id', () => json(200, row({ id: 4102 }))],
      ['no id', () => json(200, { ...row({ id: 4101 }), id: null })],
    ];
    for (const [what, reply] of cases) {
      const { client, fake } = setup();
      fake.queue('GET /fatture/{id}', reply());
      const err = await failure(client.get('4101'));
      expect([what, err.kind, err.status], what).toEqual([what, 'unavailable', 200]);
      expect(`${err.message}\n${err.stack}\n${err.remoteMessage}`).not.toMatch(new RegExp(`${SUPPLIER_VAT}|IT60X|<html>`));
    }
  });
});

describe("find: GET /fatture, the account's transmissions of one number", () => {
  it("asks for the supplier's transmissions of exactly that number (solo_trasmissioni, partita_iva, numero_documento, per_page: the spec's parameters) and reads each", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101, state: 'ERRO', sdiId: SDI_ID, message: '00200 File non conforme al formato' });
    fake.add('SANDBOX', { id: 4102, state: 'CONS' });
    fake.add('SANDBOX', { id: 4103, number: '13/2026', state: 'INVI' });
    fake.add('SANDBOX', { id: 4104, ricezione: 1 });
    const { client } = setup({ fake });
    const found = await client.find(find);
    expect(found.map((i) => [i.id, i.direction, i.documentNumber, i.issueDate, i.fiscalId, i.sdiStatus, i.failed])).toEqual([
      ['4101', 'outgoing', NUMBER, DATE, SUPPLIER_VAT, 'ERROR', false],
      ['4102', 'outgoing', NUMBER, DATE, SUPPLIER_VAT, 'DELIVERED', false],
    ]);
    const [req] = fake.calls('GET /fatture');
    expect(Object.fromEntries(req!.query)).toEqual({ solo_trasmissioni: 'true', partita_iva: SUPPLIER_VAT, numero_documento: NUMBER, per_page: '100' });
    expect(req!.query).toHaveLength(4);
    expect(req!.url).toContain('numero_documento=12%2F2026');
    for (const [k] of req!.query) expect(LIST_PARAMETERS).toContain(k);
    // Every transmission, read or not: never only the unread updates.
    expect(req!.query.map(([k]) => k)).not.toContain('unread');
    expect(Number(Object.fromEntries(req!.query).per_page)).toBeLessThanOrEqual(1000);
  });

  it('leaves out received invoices (ricezione 1), even from a server that lists them', async () => {
    const fake = new FakeItala();
    fake.ignoreFilters = true;
    fake.add('SANDBOX', { id: 4101, ricezione: 1 });
    fake.add('SANDBOX', { id: 4102 });
    const { client } = setup({ fake });
    expect((await client.find(find)).map((i) => [i.id, i.direction])).toEqual([['4102', 'outgoing']]);
  });

  it("on an account with several companies, asks for the supplier's only (partita_iva, its 11 digits, no IT: seen live); a server that ignores the filter changes nothing, the lookup leaves the other company's out", async () => {
    // Live (test endpoint, 2026-12-03): two companies, two transmissions each; 4 rows without the filter, that company's 2 with it.
    const fake = new FakeItala();
    const otherXml = XML.replace(`<IdCodice>${SUPPLIER_VAT}</IdCodice>`, `<IdCodice>${OTHER_COMPANY_VAT}</IdCodice>`);
    fake.add('SANDBOX', { id: 4101, state: 'ERRO', sdiId: SDI_ID, message: '00200 File non conforme al formato' });
    fake.add('SANDBOX', { id: 4102, company: OTHER_COMPANY_VAT, xml: otherXml, state: 'CONS' });
    fake.add('SANDBOX', { id: 4103, state: 'CONS' });
    fake.add('SANDBOX', { id: 4104, company: OTHER_COMPANY_VAT, xml: otherXml, state: 'INVI' });
    const { client } = setup({ fake });
    expect((await client.find(find)).map((i) => [i.id, i.fiscalId])).toEqual([
      ['4101', SUPPLIER_VAT],
      ['4103', SUPPLIER_VAT],
    ]);
    expect((await client.find({ fiscalId: OTHER_COMPANY_VAT, number: NUMBER })).map((i) => [i.id, i.fiscalId])).toEqual([
      ['4102', OTHER_COMPANY_VAT],
      ['4104', OTHER_COMPANY_VAT],
    ]);
    expect(fake.calls('GET /fatture').map((r) => new URLSearchParams(r.query).getAll('partita_iva'))).toEqual([[SUPPLIER_VAT], [OTHER_COMPANY_VAT]]);

    // A server that ignores it lists every company's: find leaves them to the lookup, which keeps the supplier's.
    const unfiltered = new FakeItala();
    unfiltered.ignoreFilters = true;
    for (const r of fake.rows.SANDBOX) unfiltered.rows.SANDBOX.push(r);
    const listed = await setup({ fake: unfiltered }).client.find(find);
    expect(listed.map((i) => i.id)).toEqual(['4101', '4102', '4103', '4104']);
    expect(earlierSends(listed, { fiscalId: SUPPLIER_VAT, number: NUMBER, date: DATE }).map((i) => i.id)).toEqual(['4103']);
    expect(earlierSends(listed, { fiscalId: SUPPLIER_VAT, number: NUMBER, date: DATE }, { keepRefused: true }).map((i) => i.id)).toEqual(['4101', '4103']);
  });

  /** A row without the XML it carries (sdi_fattura_xml, sdi_fattura_base64): only its fields say what it is. */
  const withoutXml = (r: Row): Row => {
    delete r.sdi_fattura_xml;
    delete r.sdi_fattura_base64;
    return r;
  };

  it("reads a row's number, date and sender from the XML it carries (what went to SdI), else from numero_documento and data_documento, else from dati_documento", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101 });
    // The XML wins over fields that disagree with it.
    const misfiled = fake.add('SANDBOX', { id: 4102 });
    misfiled.numero_documento = '99/2026';
    misfiled.data_documento = '2026-01-01';
    (misfiled.dati_documento as Record<string, unknown>).mittente = { PartitaIVA: CLIENT_VAT };
    const second = withoutXml(fake.add('SANDBOX', { id: 4103 }));
    delete second.numero_documento;
    delete second.data_documento;
    // The OpenAPI schema's FatturaAggiornamento restates neither, and leaves dati_documento.documento's keys open:
    // a row ITALA's filter found by its number that names no number or date, and carries no XML, is still listed, both null
    // (the lookup then takes it for a candidate: earlierSends).
    const third = withoutXml(fake.add('SANDBOX', { id: 4104 }));
    delete third.numero_documento;
    delete third.data_documento;
    third.dati_documento = { num_allegati: 0, num_corpi: 1 };
    const { client } = setup({ fake });
    expect((await client.find(find)).map((i) => [i.id, i.documentNumber, i.issueDate, i.fiscalId])).toEqual([
      ['4101', NUMBER, DATE, SUPPLIER_VAT],
      ['4102', NUMBER, DATE, SUPPLIER_VAT],
      ['4103', NUMBER, DATE, SUPPLIER_VAT],
      ['4104', null, null, null],
    ]);
  });

  it("never takes partita_iva (the spec: the receiving company's) for the sender's VAT number: only the XML or dati_documento.mittente says who sent it", async () => {
    const fake = new FakeItala();
    const r = withoutXml(fake.add('SANDBOX', { id: 4101 }));
    r.partita_iva = CLIENT_VAT;
    delete (r.dati_documento as Record<string, unknown>).mittente;
    const { client } = setup({ fake });
    const [inv] = await client.find(find);
    expect(inv!.fiscalId).toBeNull();
  });

  it("one row it can't read (no id, an id that isn't an integer, not an object) makes the whole answer 'unavailable': an invoice it can't see could be this one", async () => {
    const bad: unknown[] = [{ ...row({ id: 4102 }), id: undefined }, { ...row({ id: 4102 }), id: 'abc' }, { ...row({ id: 4102 }), id: null }, 'riga', null, [row({ id: 4102 })]];
    for (const b of bad) {
      const { client, fake } = setup();
      fake.queue('GET /fatture', json(200, [row({ id: 4101 }), b]));
      const err = await failure(client.find(find));
      expect([JSON.stringify(b)?.slice(0, 40), err.kind, err.status]).toEqual([JSON.stringify(b)?.slice(0, 40), 'unavailable', 200]);
    }
    for (const reply of [() => json(200, { error: 'Errore' }), () => json(200, row({ id: 4101 })), () => new Response(`<html>${SUPPLIER_VAT}</html>`, { status: 200 })]) {
      const { client, fake } = setup();
      fake.queue('GET /fatture', reply());
      const err = await failure(client.find(find));
      expect([err.kind, err.status]).toEqual(['unavailable', 200]);
      expect(`${err.message}\n${err.stack}`).not.toContain(SUPPLIER_VAT);
    }
    // An empty list is an answer: nothing sent with that number.
    expect(await setup().client.find(find)).toEqual([]);
  });

  it('is tried once more after 1 s on no answer, a 5xx or a 429; then unavailable', async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101 });
    const { client, sleeps } = setup({ fake });
    fake.queue('GET /fatture', json(502, {}));
    expect((await client.find(find)).map((i) => i.id)).toEqual(['4101']);
    fake.queue('GET /fatture', json(429, {}), new TypeError('fetch failed'));
    const err = await failure(client.find(find));
    expect([err.kind, err.status]).toEqual(['unavailable', null]);
    expect(sleeps).toEqual([1000, 1000]);
    expect(fake.calls('GET /fatture')).toHaveLength(4);
  });

  it('refuses, before any request, a fiscal id that is not 11 digits (never a partita_iva of another form, nor a list without one) or a number that is not one', async () => {
    const { client, fake } = setup();
    const queries = [
      { fiscalId: `IT${SUPPLIER_VAT}`, number: NUMBER },
      { fiscalId: '123', number: NUMBER },
      { fiscalId: '', number: NUMBER },
      { fiscalId: ` ${SUPPLIER_VAT}`, number: NUMBER },
      { fiscalId: `${SUPPLIER_VAT}0`, number: NUMBER },
      { fiscalId: `${SUPPLIER_VAT}\r\n`, number: NUMBER },
      { fiscalId: SUPPLIER_VAT, number: '' },
      { fiscalId: SUPPLIER_VAT, number: '1'.repeat(21) },
      { fiscalId: SUPPLIER_VAT, number: `${NUMBER}\r\n` },
    ];
    for (const q of queries) await expect(client.find(q), JSON.stringify(q)).rejects.toThrow(/refused/);
    expect(fake.requests).toEqual([]);
  });

  it('a list with a next page (the spec\'s Link: <url> rel="next") is read to its end, or \'unavailable\': never its first page alone', async () => {
    // More transmissions of the number than one page of 100 holds: attempts ITALA couldn't transmit, then the one it did.
    const fake = new FakeItala();
    for (let i = 0; i < 100; i++) fake.add('SANDBOX', { state: 'ERRO', sdiId: null, message: 'Errore nella trasmissione al SdI' });
    const last = fake.add('SANDBOX', { state: 'CONS' });
    const { client } = setup({ fake });
    let outcome: string;
    try {
      const found = await client.find(find);
      outcome = found.some((i) => i.id === String(last.id)) ? 'all of them' : `the first page alone (${found.length} of 101)`;
    } catch (err) {
      outcome = err instanceof SdiProviderError ? err.kind : `an error: ${(err as Error).message}`;
    }
    // ITALA said there was more.
    expect(fake.calls('GET /fatture')[0]?.next).toMatch(/rel="next"$/);
    expect(['all of them', 'unavailable']).toContain(outcome);
  });

  it('a full page without a Link is read on, to an empty page or a short one (its guide: an empty list means no more pages); a short page alone is one call', async () => {
    const fake = new FakeItala();
    fake.linkHeader = false;
    for (let i = 0; i < 100; i++) fake.add('SANDBOX', { state: 'ERRO', sdiId: null, message: 'Errore nella trasmissione al SdI' });
    const last = fake.add('SANDBOX', { state: 'CONS' });
    const { client } = setup({ fake });
    const found = await client.find(find);
    expect(found).toHaveLength(101);
    expect(found.some((i) => i.id === String(last.id))).toBe(true);
    expect(fake.calls('GET /fatture').map((r) => new URLSearchParams(r.query).get('page'))).toEqual([null, '2']);
    expect(fake.calls('GET /fatture').every((r) => r.next === undefined)).toBe(true);

    // Exactly a page's worth: the next page, empty, ends it.
    const exact = new FakeItala();
    exact.linkHeader = false;
    for (let i = 0; i < 100; i++) exact.add('SANDBOX', { state: 'CONS' });
    expect(await setup({ fake: exact }).client.find(find)).toHaveLength(100);
    expect(exact.calls('GET /fatture')).toHaveLength(2);

    // One transmission: one call.
    const one = new FakeItala();
    one.add('SANDBOX', { state: 'CONS' });
    expect(await setup({ fake: one }).client.find(find)).toHaveLength(1);
    expect(one.calls('GET /fatture')).toHaveLength(1);
  });

  it('a list that pages before it filters by number: an empty page with a Link is followed to the row on a later page, never the end', async () => {
    const fake = new FakeItala();
    fake.pageThenFilter = true;
    for (let i = 0; i < 150; i++) fake.add('SANDBOX', { state: 'CONS', number: `${i + 1}/2025` });
    const ours = fake.add('SANDBOX', { state: 'INVI' });
    const { client } = setup({ fake });
    const found = await client.find(find);
    expect(found.map((i) => i.id)).toEqual([String(ours.id)]);
    const pages = fake.calls('GET /fatture').map((r) => ({ page: new URLSearchParams(r.query).get('page'), link: r.next !== undefined }));
    expect(pages).toEqual([
      { page: null, link: true },
      { page: '2', link: false },
    ]);
    // Past FEA_LIST_MAX_PAGES of such pages: 'unavailable', never "none".
    const long = new FakeItala();
    long.pageThenFilter = true;
    for (let i = 0; i < 1100; i++) long.add('SANDBOX', { state: 'CONS', number: `${i + 1}/2024` });
    const err = await failure(setup({ fake: long }).client.find(find));
    expect([err.kind, err.message]).toEqual(['unavailable', 'Fattura Elettronica API find: more than 10 pages']);
  });

  it("each record carries the environment its `test` flag names ('1' on the test endpoint, seen live): a lookup lists every one, the other environment's too, for the sender to judge; none without the flag", async () => {
    // Were production to list a test record (a `test --real` of this number): listed, marked, never left out here.
    const fake = new FakeItala();
    const testRecord = fake.add('PRODUCTION', { test: '1', state: 'CONS' });
    const own = fake.add('PRODUCTION', { state: 'INVI' });
    const unflagged = fake.add('PRODUCTION', { test: null, state: 'INVI' });
    const { client, logger } = setup({ fake, environment: 'PRODUCTION' });
    expect((await client.find(find)).map((i) => [i.id, i.environment ?? null])).toEqual([
      [String(testRecord.id), 'SANDBOX'],
      [String(own.id), 'PRODUCTION'],
      [String(unflagged.id), null],
    ]);
    // Its file is read like any other: the sender never compares one marked as the other's.
    // Its file is read with its record's mark: the sender never compares one marked as the other's.
    const read = await client.transmittedXml(String(testRecord.id));
    expect([read.xml.length > 0, read.environment]).toEqual([true, 'SANDBOX']);
    expect((await client.get(String(own.id))).environment).toBe('PRODUCTION');
    expect((await client.get(String(unflagged.id))).environment).toBeUndefined();
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([]);
    // The test endpoint's own records ('1') are its; a production one there ('0') is marked so.
    const t = new FakeItala();
    const mine = t.add('SANDBOX', { state: 'CONS' });
    const prod = t.add('SANDBOX', { test: '0', state: 'CONS' });
    expect((await setup({ fake: t }).client.find(find)).map((i) => [i.id, i.environment])).toEqual([
      [String(mine.id), 'SANDBOX'],
      [String(prod.id), 'PRODUCTION'],
    ]);
    // The flag's other spellings; none at all says nothing.
    expect([{ test: 1 }, { test: true }, { test: 'true' }, { test: 0 }, { test: 'false' }, { test: 'x' }, {}, null].map((r) => feaRecordEnvironment(r))).toEqual(['SANDBOX', 'SANDBOX', 'SANDBOX', 'PRODUCTION', 'PRODUCTION', null, null, null]);
  });

  it("its own record read by its id and marked as the other environment's is returned as it is, with its mark (the sender and the follower judge it, and log it)", async () => {
    // Were production's own records to carry test '1' (the flag meaning something else).
    const fake = new FakeItala();
    const sent = fake.add('PRODUCTION', { test: '1', state: 'CONS' });
    const { client, logger } = setup({ fake, environment: 'PRODUCTION' });
    const followed = await client.get(String(sent.id));
    expect([followed.id, followed.sdiStatus, followed.environment]).toEqual([String(sent.id), 'DELIVERED', 'SANDBOX']);
    expect((await client.transmittedXml(String(sent.id))).environment).toBe('SANDBOX');
    expect((await client.find(find)).map((i) => [i.id, i.environment])).toEqual([[String(sent.id), 'SANDBOX']]);
    expect(logger.entries.filter((e) => e.level === 'error')).toEqual([]);
  });

  it("a server that doesn't take `page` (each page its first): 'unavailable' at the page that repeats, never its first page taken for the whole", async () => {
    for (const linkHeader of [true, false]) {
      const fake = new FakeItala();
      fake.ignorePage = true;
      fake.linkHeader = linkHeader;
      for (let i = 0; i < 101; i++) fake.add('SANDBOX', { state: 'CONS' });
      const { client } = setup({ fake });
      const err = await failure(client.find(find));
      expect([err.kind, err.status], String(linkHeader)).toEqual(['unavailable', 200]);
      expect(err.message).toBe('Fattura Elettronica API find: page 2 repeats the earlier ones');
      expect(fake.calls('GET /fatture'), String(linkHeader)).toHaveLength(2);
    }
  });

  it('one invoice per id: a row listed twice (on a page, or on the next one) is one invoice', async () => {
    const fake = new FakeItala();
    const a = fake.add('SANDBOX', { state: 'INVI' });
    const b = fake.add('SANDBOX', { state: 'CONS' });
    const { client } = setup({ fake });
    fake.queue('GET /fatture', json(200, [a, b, a]));
    expect((await client.find(find)).map((i) => i.id)).toEqual([String(a.id), String(b.id)]);
    // A full page, then a next one starting with its last row (a page that slid): each id once.
    const rows = Array.from({ length: 100 }, () => fake.add('SANDBOX', { state: 'CONS' }));
    const extra = fake.add('SANDBOX', { state: 'CONS' });
    fake.queue('GET /fatture', json(200, rows), json(200, [rows[99], extra]));
    const found = await client.find(find);
    expect(found).toHaveLength(101);
    expect(new Set(found.map((i) => i.id)).size).toBe(101);
  });
});

describe('transmittedXml: the file ITALA transmitted, from its record', () => {
  it("reads sdi_fattura_xml (decoded from any signature), else sdi_fattura (the send's), else sdi_fattura_base64 (the original, maybe a p7m); empty when the record has none", async () => {
    const fake = new FakeItala();
    const { client } = setup({ fake });
    const sent = await client.send(XML_BYTES);
    const transmitted = (await client.transmittedXml(sent.id)).xml;
    // ITALA rewrote DatiTrasmissione (its own references and progressivo): what it transmitted, not the bytes that were sent.
    expect(transmitted.toString('utf8')).toBe(providerRewrite(XML));
    expect(transmitted.equals(Buffer.from(XML_BYTES))).toBe(false);
    expect(transmittedInvoice(transmitted)?.parsed.invoice.number).toBe(NUMBER);

    const onlySent = fake.add('SANDBOX', { id: 4201 });
    delete onlySent.sdi_fattura_xml;
    delete onlySent.sdi_fattura_base64;
    onlySent.sdi_fattura = XML;
    expect((await client.transmittedXml('4201')).xml.toString('utf8')).toBe(XML);

    const p7m = p7mOf(XML);
    const signed = fake.add('SANDBOX', { id: 4202 });
    delete signed.sdi_fattura_xml;
    signed.sdi_fattura_base64 = p7m.toString('base64');
    expect((await client.transmittedXml('4202')).xml.equals(p7m)).toBe(true);
    expect(transmittedInvoice((await client.transmittedXml('4202')).xml)?.parsed.invoice.number).toBe(NUMBER);

    // Base64 in lines of 76 (MIME), as some answers wrap it.
    const wrapped = fake.add('SANDBOX', { id: 4203 });
    delete wrapped.sdi_fattura_xml;
    wrapped.sdi_fattura_base64 = (p7m.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
    expect((await client.transmittedXml('4203')).xml.equals(p7m)).toBe(true);

    // Both: one of them, whole.
    const both = fake.add('SANDBOX', { id: 4204 });
    both.sdi_fattura_base64 = p7m.toString('base64');
    const either = (await client.transmittedXml('4204')).xml;
    expect(either.equals(Buffer.from(XML, 'utf8')) || either.equals(p7m)).toBe(true);

    const none = fake.add('SANDBOX', { id: 4205 });
    delete none.sdi_fattura_xml;
    delete none.sdi_fattura_base64;
    expect((await client.transmittedXml('4205')).xml).toHaveLength(0);

    expect(fake.calls('GET /fatture/{id}').map((r) => [r.path, r.query])).toEqual(
      [sent.id, '4201', '4202', '4202', '4203', '4204', '4205'].map((id) => [`/fatture/${id}`, []]),
    );
  });

  it("an id it doesn't have is not_found; a busy server twice or an answer that isn't a record is 'unavailable'", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101 });
    const { client, sleeps } = setup({ fake });
    const missing = await failure(client.transmittedXml('9999'));
    expect([missing.kind, missing.status, missing.remoteMessage]).toEqual(['not_found', 404, 'Fattura non trovata']);
    fake.queue('GET /fatture/{id}', json(503, {}), json(503, {}));
    expect((await failure(client.transmittedXml('4101'))).kind).toBe('unavailable');
    expect(sleeps).toEqual([1000]);
    for (const reply of [() => json(200, [row({ id: 4101 })]), () => new Response('<html/>', { status: 200 })]) {
      fake.queue('GET /fatture/{id}', reply());
      expect((await failure(client.transmittedXml('4101'))).kind).toBe('unavailable');
    }
  });
});

describe('check: the credentials work', () => {
  it('is one cheap read, GET /fatture of one row (per_page=1): fine on an empty account and on a full one', async () => {
    const fake = new FakeItala();
    const { client } = setup({ fake });
    await expect(client.check()).resolves.toBeUndefined();
    fake.add('SANDBOX', { id: 4101 });
    fake.add('SANDBOX', { id: 4102 });
    await expect(client.check()).resolves.toBeUndefined();
    expect(fake.requests.map((r) => [r.route, r.query, r.body])).toEqual([
      ['GET /fatture', [['per_page', '1']], null],
      ['GET /fatture', [['per_page', '1']], null],
    ]);
  });

  it("credentials the server refuses: 'auth'; an answer it can't read, or a server busy twice: 'unavailable'", async () => {
    const fake = new FakeItala();
    const refused = await failure(setup({ fake, credentials: { clientId: 'fake-client-09', clientSecret: 'fake-secret-0000000009' } }).client.check());
    expect([refused.kind, refused.status, refused.remoteMessage]).toEqual(['auth', 401, 'Autenticazione mancante o non valida']);
    const { client, sleeps } = setup({ fake });
    fake.queue('GET /fatture', json(200, { error: 'Errore' }));
    expect((await failure(client.check())).kind).toBe('unavailable');
    fake.queue('GET /fatture', json(500, {}), json(503, {}));
    const busy = await failure(client.check());
    expect([busy.kind, busy.status]).toEqual(['unavailable', 503]);
    expect(sleeps).toEqual([1000]);
  });
});

describe("what it tells and logs: the call and the status, never a URL, a body or ITALA's words", () => {
  it('onAnswer: credentials accepted on a 2xx, refused on a 401 only (a 403, a proxy\'s block page say, tells nothing of them), nothing otherwise or with no answer', async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101 });
    const { client, answers } = setup({ fake });
    await client.check();
    fake.queue('GET /fatture/{id}', json(503, {}));
    await client.get('4101');
    fake.queue('POST /fatture', json(400, { error: 'XML della fattura non valido' }));
    await failure(client.send(XML_BYTES));
    await failure(client.get('9999'));
    await client.find(find);
    await client.transmittedXml('4101');
    fake.queue('GET /fatture', json(401, { error: 'Autenticazione mancante o non valida' }));
    await failure(client.check());
    fake.queue('GET /fatture', json(403, { error: 'Accesso negato' }));
    await failure(client.check());
    fake.queue('POST /fatture', new TypeError('fetch failed'));
    await failure(client.send(XML_BYTES));
    expect(answers).toEqual([
      { call: 'check', credentials: 'accepted', status: 200, code: null },
      { call: 'get', credentials: null, status: 503, code: null },
      { call: 'get', credentials: 'accepted', status: 200, code: null },
      { call: 'send', credentials: null, status: 400, code: null },
      { call: 'get', credentials: null, status: 404, code: null },
      { call: 'find', credentials: 'accepted', status: 200, code: null },
      { call: 'transmitted XML', credentials: 'accepted', status: 200, code: null },
      { call: 'check', credentials: 'refused', status: 401, code: null },
      { call: 'check', credentials: null, status: 403, code: null },
      { call: 'send', credentials: null, status: null, code: null },
    ]);
  });

  it("its words lose the credentials it sent before they are cut: an error straddling 500 characters, an sdi_messaggio straddling 2000, leave no piece of one", async () => {
    const fake = new FakeItala();
    const { client } = setup({ fake });
    const c = fake.accounts.SANDBOX;
    const b64 = Buffer.from(`${c.clientId}:${c.clientSecret}`, 'utf8').toString('base64');
    const pieces = (text: string | null): string[] =>
      [c.clientId!, c.clientSecret!, b64].flatMap((secret) => {
        const found: string[] = [];
        for (let k = 8; k <= secret.length; k++) if ((text ?? '').toLowerCase().includes(secret.slice(0, k).toLowerCase())) found.push(secret.slice(0, k));
        return found.slice(-1);
      });
    // The header's base64 starting just before the 500th character of the error.
    fake.queue('POST /fatture', json(400, { error: `${'x'.repeat(470)} Authorization: Basic ${b64} client_secret ${c.clientSecret}` }));
    const refused = await failure(client.send(XML_BYTES));
    expect(refused.remoteMessage!.length).toBeLessThanOrEqual(500);
    expect(pieces(refused.remoteMessage)).toEqual([]);
    // A record's sdi_messaggio with the secret straddling its 2000th character.
    const r = fake.add('SANDBOX', { id: 4301, state: 'ERRO', sdiId: 77, message: `${'y'.repeat(1980)} ${c.clientSecret}` });
    expect(r.id).toBe(4301);
    const got = await client.get('4301');
    expect(got.sdiMessage!.length).toBeLessThanOrEqual(2000);
    expect(pieces(got.sdiMessage)).toEqual([]);
    // Whole echoes come out as "…".
    fake.queue('POST /fatture', json(400, { error: `client_id ${c.clientId}, Basic ${b64}` }));
    expect((await failure(client.send(XML_BYTES))).remoteMessage).toBe('client_id …, Basic …');
  });

  it("wireSecrets: the Authorization header's base64 (with and without its padding), which the boundary takes out of ITALA's words like the values", async () => {
    const { client, fake } = setup();
    await client.check();
    const header = fake.requests[0]!.headers.authorization!;
    expect(header).toMatch(/^Basic [A-Za-z0-9+/]+=*$/);
    const b64 = header.slice('Basic '.length);
    expect(fatturaElettronicaApi.wireSecrets!(FAKE_CREDENTIALS)).toEqual([b64, b64.replace(/=+$/, '')]);
    const secrets = credentialSecrets(fatturaElettronicaApi, () => FAKE_CREDENTIALS)()!;
    expect(withoutCredentials(`Header non valido: ${header}`, secrets)).toBe('Header non valido: Basic …');
    expect(withoutCredentials(`token ${b64.replace(/=+$/, '')}.`, secrets)).toBe('token ….');
    // Credentials it would never send: no wire form.
    expect(fatturaElettronicaApi.wireSecrets!({ clientId: 'a:b', clientSecret: 'x' })).toEqual([]);
    expect(fatturaElettronicaApi.wireSecrets!({})).toEqual([]);
  });

  it("guarded, a refusal echoing the Authorization header and the client id carries neither", async () => {
    const fake = new FakeItala();
    const values = (): Readonly<Record<string, string>> => fake.accounts.SANDBOX;
    const client = guardedClient(fatturaElettronicaApi.client('SANDBOX', values, { fetchImpl: fake.fetch, sleep: async () => {} }), credentialSecrets(fatturaElettronicaApi, values));
    fake.queue('POST /fatture', (req) => json(400, { error: `Richiesta non valida (${req.headers.authorization}; client_id ${FAKE_CREDENTIALS.clientId})` }));
    const err = await failure(client.send(XML_BYTES));
    expect(err.kind).toBe('refused');
    expect(err.remoteMessage).toBe('Richiesta non valida (Basic …; client_id …)');
  });

  it('an observer that throws never breaks a call', async () => {
    const { client } = setup({
      onAnswer: () => {
        throw new Error('observer');
      },
    });
    await expect(client.check()).resolves.toBeUndefined();
    expect((await client.send(XML_BYTES)).id).toBe('4101');
  });

  it("never a URL, a query, a body, ITALA's or SdI's words, its X-auth-token or a credential in what it tells, logs or throws", async () => {
    const fake = new FakeItala();
    fake.add('SANDBOX', { id: 4101, state: 'ERRO', sdiId: SDI_ID, message: `Scarto ${NUMBER} IT${SUPPLIER_VAT} PAROLE-DI-SDI` });
    const { client, answers, logger } = setup({ fake });
    await client.check();
    await client.find(find);
    await client.get('4101');
    await client.transmittedXml('4101');
    await client.send(XML_BYTES);
    const errors: SdiProviderError[] = [];
    fake.queue('GET /fatture/{id}', new TypeError('fetch failed'), json(500, { error: `PAROLE-DI-ITALA ${NUMBER}` }));
    errors.push(await failure(client.get('4101')));
    fake.queue('POST /fatture', json(400, { error: `PAROLE-DI-ITALA ${NUMBER} IT${SUPPLIER_VAT}` }));
    errors.push(await failure(client.send(XML_BYTES)));
    fake.queue('GET /fatture', new Response(`<html>PAROLE-DI-ITALA ${SUPPLIER_VAT}</html>`, { status: 200 }));
    errors.push(await failure(client.find(find)));
    fake.queue('GET /fatture', json(401, { error: `PAROLE-DI-ITALA ${FAKE_CREDENTIALS.clientSecret}` }));
    errors.push(await failure(client.check()));
    const told = JSON.stringify([answers, logger.entries, errors.map((e) => [e.message, e.stack, { ...e }, JSON.stringify(e)])]);
    const secrets = [HOST, 'ws2.0', '/fatture/4101', 'numero_documento', NUMBER, '12%2F2026', SUPPLIER_VAT, 'PAROLE-DI', AUTH_TOKEN, FAKE_CREDENTIALS.clientId!, FAKE_CREDENTIALS.clientSecret!, basic(FAKE_CREDENTIALS).slice(6), '<html>', 'FatturaElettronica'];
    for (const secret of secrets) expect(told, secret).not.toContain(secret);
    // Their words stay in remoteMessage, which neither a spread nor JSON sees.
    expect(errors[1]!.remoteMessage).toBe(`PAROLE-DI-ITALA ${NUMBER} IT${SUPPLIER_VAT}`);
    // The logs carry the environment, the call and the status.
    expect(logger.entries.find((e) => e.meta?.call === 'find')?.meta).toMatchObject({ environment: 'SANDBOX', call: 'find', status: 200 });
  });

  it("fetch's own error (it may quote the Authorization header) never reaches a message, a log or an observed answer", async () => {
    const seen: RequestInit[] = [];
    const quoting: typeof fetch = async (_input, init) => {
      seen.push(init ?? {});
      throw new TypeError(`Headers.append: "${(init?.headers as Record<string, string>).Authorization}" is an invalid header value.`);
    };
    const logger = recordingLogger();
    const answers: SdiProviderAnswer[] = [];
    const client = fatturaElettronicaApi.client('SANDBOX', () => FAKE_CREDENTIALS, { fetchImpl: quoting, sleep: async () => undefined, logger, onAnswer: (a) => answers.push(a) });
    const errors = [await failure(client.check()), await failure(client.send(XML_BYTES))];
    // The check once more, the send once.
    expect(seen).toHaveLength(3);
    expect(errors.map((e) => [e.kind, e.status])).toEqual([
      ['unavailable', null],
      ['uncertain', null],
    ]);
    const told = JSON.stringify([errors.map((e) => [e.message, e.stack, e.remoteMessage, e.cause]), logger.entries, answers]);
    for (const secret of [basic(FAKE_CREDENTIALS).slice(6), FAKE_CREDENTIALS.clientSecret!, 'invalid header value']) expect(told).not.toContain(secret);
  });
});

describe('against a server as the spec describes it', () => {
  it('a send followed to its end: taken in charge (PREN), sent (INVI), delivered (CONS); listed by its number; the file it transmitted read back', async () => {
    const fake = new FakeItala();
    const { client } = setup({ fake });
    const sent = await client.send(XML_BYTES);
    expect(sent).toMatchObject({ id: '4101', sdiStatus: 'BOOKED', failed: false, sdiId: null });
    const record = fake.rows.SANDBOX[0]!;
    Object.assign(record, { sdi_stato: 'INVI', sdi_identificativo: SDI_ID, sdi_data_aggiornamento: '2026-11-18 10:13:00' });
    expect(await client.get(sent.id)).toMatchObject({ sdiStatus: 'SENT', sdiId: String(SDI_ID), sdiAt: '2026-11-18T09:13:00.000Z' });
    Object.assign(record, { sdi_stato: 'CONS', sdi_data_aggiornamento: '2026-11-18 10:20:00' });
    const found = await client.find(find);
    expect(found).toEqual([await client.get(sent.id)]);
    expect(found[0]).toMatchObject({ direction: 'outgoing', documentNumber: NUMBER, issueDate: DATE, fiscalId: SUPPLIER_VAT, sdiStatus: 'DELIVERED', sdiAt: '2026-11-18T09:20:00.000Z' });
    expect((await client.transmittedXml(sent.id)).xml.toString('utf8')).toBe(providerRewrite(XML));
    // The production account knows nothing of the sandbox's.
    const production = setup({ fake, environment: 'PRODUCTION' });
    expect(await production.client.find(find)).toEqual([]);
    expect((await failure(production.client.get(sent.id))).kind).toBe('not_found');
  });
});
