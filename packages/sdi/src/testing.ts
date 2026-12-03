// Test helpers for sending invoices to SdI (for tests only: import '@olopad/sdi/testing'):
// an in-memory intermediary, FakeProvider, behind the same boundary as the real ones (./provider.ts),
// so an application's sender and follow-up are tested on their rules, never on an HTTP format.
// Only a provider module's own tests (./providers/*.test.ts) know its wire. It keeps the invoices it
// took in SdI's terms, moves each along `progress` at its reads, and records every call; its knobs
// make it less kind than a real one: a list that shows a sent invoice only
// `listDelayMs` after it took it (on its own `clock`), a list that is down, a send whose answer is
// lost after it took the invoice, a failure queued for any call, credentials it refuses, and a
// transmitted file it rewrote or signed (providerRewrite, p7mOf, chunkedP7mOf).


import { readXml } from './fatturapa.js';
import {
  SdiProviderError,
  type SdiCredentialField,
  type SdiInvoice,
  type SdiProvider,
  type SdiProviderAnswer,
  type SdiProviderCall,
  type SdiProviderErrorKind,
  type SdiProviderModule,
  type SdiProviderOptions,
  type SdiTransmitted,
  type SdiEnvironment,
} from './provider.js';
import type { Logger, LogMeta } from './logger.js';

/** Credentials the fake accepts (made up). */
export const FAKE_CREDENTIALS: Readonly<Record<string, string>> = { clientId: 'fake-client-01', clientSecret: 'fake-secret-kq7wz3xm9d' };
/** Others, for the other environment or a refusal. */
export const OTHER_CREDENTIALS: Readonly<Record<string, string>> = { clientId: 'fake-client-02', clientSecret: 'fake-secret-pv4ht8yr2c' };

const FAKE_FIELDS: readonly SdiCredentialField[] = [
  { key: 'clientId', prompt: "the fake's client id", valid: (v) => /^[\x21-\x7e]{1,200}$/.test(v) },
  { key: 'clientSecret', prompt: "the fake's client secret", valid: (v) => /^[\x21-\x7e]{1,200}$/.test(v) },
];

/** One invoice as the fake keeps it: what it lists, the XML it took, and where it is along `progress`. */
export interface FakeInvoice extends SdiInvoice {
  /** The XML it was sent with. */
  xml: string;
  /** How far along `progress` its reads have moved it. */
  step: number;
  /** When a send made it (the fake's clock): listed only listDelayMs after. A seeded one is listed at once. */
  postedAt?: number;
  /**
   * What its list's row shows instead of its own fields (find only): a row without its number or
   * date, say, that the list's filter by number still returns.
   */
  listedAs?: Partial<SdiInvoice>;
}

/** What an invoice's next reads show, in order (the last one stays). */
export interface FakeProgress {
  sdiStatus: string | null;
  /** The intermediary couldn't transmit it (it never reached SdI). */
  failed?: boolean;
  sdiMessage?: string | null;
  sdiId?: string | null;
}

/** A call a client made (whatever came of it). */
export interface FakeCall {
  environment: SdiEnvironment;
  call: SdiProviderCall;
  /** The fake's clock when it was made. */
  at: number;
}

/**
 * A failure to give a call before the fake's own answer: an SdiProviderError (nothing happened at the
 * intermediary), or 'lost': the call went through (a send took the invoice) but its answer was lost
 * (uncertain on a send, unavailable on any other call).
 */
export type FakeFailure = SdiProviderError | 'lost';

const DEFAULT_STATUS: Record<SdiProviderErrorKind, number | null> = { auth: 401, config: 404, not_found: 404, refused: 400, unavailable: 503, uncertain: null };

/** An error as a real provider throws it: `words` are the intermediary's own (untrusted, never in the message). */
export function fakeError(kind: SdiProviderErrorKind, opts: { call?: SdiProviderCall; status?: number | null; words?: string | null } = {}): SdiProviderError {
  const status = opts.status === undefined ? DEFAULT_STATUS[kind] : opts.status;
  return new SdiProviderError(kind, status, null, `Fake intermediary ${opts.call ?? 'call'}: ${status === null ? 'no answer' : `HTTP ${status}`}`, opts.words ?? null);
}

/** A rewrite of DatiTrasmissione "to ensure correct routing", as intermediaries do: their own transmitter and progressivo. */
export function providerRewrite(xml: string): string {
  return xml
    .replace(/<IdTrasmittente><IdPaese>[A-Z]{2}<\/IdPaese><IdCodice>[^<]*<\/IdCodice><\/IdTrasmittente>/, '<IdTrasmittente><IdPaese>IT</IdPaese><IdCodice>10000000001</IdCodice></IdTrasmittente>')
    .replace(/<ProgressivoInvio>[^<]*<\/ProgressivoInvio>/, '<ProgressivoInvio>FK00001</ProgressivoInvio>');
}

/** A CAdES-like envelope (DER-ish bytes around the XML, as a p7m carries it). */
export function p7mOf(xml: string): Buffer {
  return Buffer.concat([Buffer.from([0x30, 0x80, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02, 0xa0, 0x80, 0x04, 0x82, 0x0b, 0xb8]), Buffer.from(xml, 'utf8'), Buffer.from([0x00, 0x00, 0xa0, 0x82, 0x01, 0x10, 0x30, 0x82, 0xff, 0xfe])]);
}

/** A BER length: short form, or long form in as few bytes as it takes. */
function berLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** One BER element: definite length, or indefinite (constructed only: 0x80, its content, then 00 00). */
function ber(tag: number, content: Buffer, indefinite: boolean): Buffer {
  return indefinite ? Buffer.concat([Buffer.from([tag, 0x80]), content, Buffer.from([0, 0])]) : Buffer.concat([Buffer.from([tag]), berLength(content.length), content]);
}

/**
 * A CMS SignedData p7m (as CAdES envelopes often are) whose content, the XML, is a constructed OCTET
 * STRING of `chunk`-byte pieces (the cuts fall inside the text, even inside a character): read as it
 * sits in the envelope, the XML is broken by the chunks' headers. Indefinite lengths throughout,
 * or definite ones (`definite`). The signature itself is left out: nothing reads it.
 */
export function chunkedP7mOf(xml: string, opts: { chunk?: number; definite?: boolean } = {}): Buffer {
  const indefinite = opts.definite !== true;
  const bytes = Buffer.from(xml, 'utf8');
  const size = opts.chunk ?? 1000;
  const chunks: Buffer[] = [];
  for (let i = 0; i < bytes.length; i += size) chunks.push(ber(0x04, bytes.subarray(i, i + size), false));
  const oid = (hex: string) => Buffer.from(`06${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`, 'hex');
  const eContent = ber(0xa0, ber(0x24, Buffer.concat(chunks), indefinite), indefinite);
  const encap = ber(0x30, Buffer.concat([oid('2a864886f70d010701'), eContent]), indefinite);
  // version 1, digestAlgorithms { sha-256 }, encapContentInfo, signerInfos {}.
  const digest = Buffer.from('310f300d06096086480165030402010500', 'hex');
  const signed = ber(0x30, Buffer.concat([Buffer.from([0x02, 0x01, 0x01]), digest, encap, Buffer.from([0x31, 0x00])]), indefinite);
  return ber(0x30, Buffer.concat([oid('2a864886f70d010702'), ber(0xa0, signed, indefinite)]), indefinite);
}

function textOf(xml: string, path: string): string | null {
  try {
    return readXml(xml).elements.find((e) => e.path === path)?.text?.trim() ?? null;
  } catch {
    return null;
  }
}

const SENDER = 'FatturaElettronicaHeader/CedentePrestatore/DatiAnagrafici/IdFiscaleIVA/IdCodice';
const NUMBER = 'FatturaElettronicaBody/DatiGenerali/DatiGeneraliDocumento/Numero';
const DATE = 'FatturaElettronicaBody/DatiGenerali/DatiGeneraliDocumento/Data';

/** What a caller gets of a kept invoice: a copy in SdI's terms, without the fake's own fields. */
function listed(inv: FakeInvoice): SdiInvoice {
  const { xml: _xml, step: _step, postedAt: _postedAt, listedAs: _listedAs, ...rest } = inv;
  return { ...rest };
}

/** The in-memory intermediary (see the header): an SdiProviderModule, taken for a real one. */
export class FakeProvider implements SdiProviderModule {
  readonly id = 'fake-intermediary';
  readonly name = 'Fake intermediary';
  readonly credentialsHint = "the fake's reserved area";
  readonly endpoints: Readonly<Record<SdiEnvironment, string>> = { PRODUCTION: 'https://intermediary.invalid/prod', SANDBOX: 'https://intermediary.invalid/test' };
  readonly credentialFields = FAKE_FIELDS;
  /** Its credentials on the wire, like an HTTP Basic header: base64 of "clientId:clientSecret". */
  wireSecrets(c: Readonly<Record<string, string>>): string[] {
    return [Buffer.from(`${c.clientId}:${c.clientSecret}`, 'utf8').toString('base64')];
  }
  readonly invoices: FakeInvoice[] = [];
  readonly calls: FakeCall[] = [];
  /** The credentials it accepts, per environment. */
  accepted: Record<SdiEnvironment, Readonly<Record<string, string>>> = { PRODUCTION: FAKE_CREDENTIALS, SANDBOX: FAKE_CREDENTIALS };
  /** How each sent invoice moves at its reads (get). */
  progress: FakeProgress[] = [{ sdiStatus: 'SENT' }, { sdiStatus: 'DELIVERED', sdiId: '4567890123' }];
  /** What it transmitted for an invoice it took (transmittedXml): its rewrite of DatiTrasmissione by default. */
  transmit: (xml: string) => Buffer | string = providerRewrite;
  /** Its own clock (the test's): when it took an invoice, and when its list shows it. */
  clock: () => number;
  /** Its list (find) shows an invoice a send made only this long after it (0: at once). */
  listDelayMs = 0;
  /** Its list is down: every find fails `unavailable`. */
  listDown = false;
  /** The list goes down when a send's answer is lost (one incident: listDown from then on). */
  downAfterLoss = false;
  /** Runs when a send's answer is lost, after it took the invoice (another invoice listed, say). */
  afterLoss: (() => void) | null = null;
  private readonly queued = new Map<SdiProviderCall, FakeFailure[]>();
  private nextId = 1;

  constructor(opts: { clock?: () => number } = {}) {
    this.clock = opts.clock ?? Date.now;
  }

  /** Failures for a call's next uses, before its own answer (see FakeFailure). */
  fail(call: SdiProviderCall, ...failures: FakeFailure[]): void {
    this.queued.set(call, [...(this.queued.get(call) ?? []), ...failures]);
  }

  /** The next `n` sends take the invoice, but their answers are lost. */
  loseSends(n: number): void {
    this.fail('send', ...Array.from({ length: n }, () => 'lost' as const));
  }

  /** The calls made of one kind (in one environment, when given). */
  callsOf(call: SdiProviderCall, environment?: SdiEnvironment): FakeCall[] {
    return this.calls.filter((c) => c.call === call && (environment === undefined || c.environment === environment));
  }

  /** An invoice it has already (as its list and its reads show it), sent with this XML. */
  seed(xml: string, over: Partial<FakeInvoice> = {}): FakeInvoice {
    const inv: FakeInvoice = {
      id: `seed-${String(this.invoices.length + 1).padStart(4, '0')}`,
      direction: 'outgoing',
      fiscalId: textOf(xml, SENDER),
      documentNumber: textOf(xml, NUMBER),
      issueDate: textOf(xml, DATE),
      sdiStatus: 'SENT',
      failed: false,
      sdiId: null,
      sdiFileName: `IT${textOf(xml, SENDER) ?? '00000000000'}_FK009.xml`,
      sdiMessage: null,
      sdiAt: null,
      remoteMessage: null,
      xml,
      step: 0,
      ...over,
    };
    this.invoices.push(inv);
    return inv;
  }

  client(environment: SdiEnvironment, credentials: () => Readonly<Record<string, string>> | null, opts: SdiProviderOptions = {}): SdiProvider {
    return new FakeClient(this, environment, credentials, opts);
  }

  /** The next queued failure of a call, if any. */
  next(call: SdiProviderCall): FakeFailure | undefined {
    return this.queued.get(call)?.shift();
  }

  /** A send it takes: the invoice kept, as a real one answers it. */
  take(xml: string): FakeInvoice {
    const sender = textOf(xml, SENDER);
    if (!sender) throw fakeError('refused', { call: 'send', words: 'Invalid XML structure' });
    const inv: FakeInvoice = {
      id: `fake-${String(this.nextId++).padStart(6, '0')}`,
      direction: 'outgoing',
      fiscalId: sender,
      documentNumber: textOf(xml, NUMBER),
      issueDate: textOf(xml, DATE),
      sdiStatus: 'BOOKED',
      failed: false,
      sdiId: null,
      sdiFileName: `IT${sender}_FK001.xml`,
      sdiMessage: null,
      sdiAt: null,
      createdAt: new Date(this.clock()).toISOString(),
      remoteMessage: null,
      xml,
      step: 0,
      postedAt: this.clock(),
    };
    this.invoices.push(inv);
    return inv;
  }

  /** A read moves the invoice one step along `progress`. */
  read(id: string): FakeInvoice {
    const inv = this.invoices.find((i) => i.id === id);
    if (!inv) throw fakeError('not_found', { call: 'get' });
    const p = this.progress[Math.min(inv.step, this.progress.length - 1)];
    if (p && inv.step < this.progress.length) {
      Object.assign(inv, { sdiStatus: p.sdiStatus, failed: p.failed === true, sdiMessage: p.sdiMessage ?? null, sdiId: p.sdiId ?? inv.sdiId, sdiAt: new Date(this.clock()).toISOString() });
      inv.step++;
    }
    return inv;
  }

  /** The sender's invoices with this number its list shows now. */
  list(q: { fiscalId: string; number: string }): FakeInvoice[] {
    const now = this.clock();
    return this.invoices.filter((i) => (i.postedAt === undefined || now >= i.postedAt + this.listDelayMs) && i.documentNumber === q.number && i.direction !== 'incoming');
  }
}

/** One environment's client of the fake: credentials checked at each call, every call recorded and reported. */
class FakeClient implements SdiProvider {
  constructor(
    private readonly fake: FakeProvider,
    readonly environment: SdiEnvironment,
    private readonly credentials: () => Readonly<Record<string, string>> | null,
    private readonly opts: SdiProviderOptions,
  ) {}

  isSetUp(): boolean {
    return this.credentials() !== null;
  }

  async check(): Promise<void> {
    await this.call('check', () => undefined);
  }

  async send(xml: Uint8Array): Promise<SdiInvoice> {
    return this.call('send', () => listed(this.fake.take(Buffer.from(xml).toString('utf8'))));
  }

  async get(id: string): Promise<SdiInvoice> {
    return this.call('get', () => listed(this.fake.read(id)));
  }

  async find(q: { fiscalId: string; number: string }): Promise<SdiInvoice[]> {
    return this.call('find', () => {
      if (this.fake.listDown) throw fakeError('unavailable', { call: 'find' });
      return this.fake.list(q).map((inv) => ({ ...listed(inv), ...inv.listedAs }));
    });
  }

  async transmittedXml(id: string): Promise<SdiTransmitted> {
    return this.call('transmitted XML', () => {
      const inv = this.fake.invoices.find((i) => i.id === id);
      if (!inv) throw fakeError('not_found', { call: 'transmitted XML' });
      const out = this.fake.transmit(inv.xml);
      // Its record's mark, as get gives it (a list's row may say otherwise: listedAs).
      return { xml: typeof out === 'string' ? Buffer.from(out, 'utf8') : out, ...(inv.environment ? { environment: inv.environment } : {}) };
    });
  }

  private answered(answer: SdiProviderAnswer): void {
    this.opts.onAnswer?.(answer);
  }

  /** One call: recorded; its credentials, a queued failure, then its own answer, each reported as a real client does. */
  private async call<T>(call: SdiProviderCall, run: () => T): Promise<T> {
    this.fake.calls.push({ environment: this.environment, call, at: this.fake.clock() });
    const values = this.credentials();
    if (values === null) throw fakeError('auth', { call, status: null });
    const accepted = this.fake.accepted[this.environment];
    if (Object.keys(accepted).length !== Object.keys(values).length || Object.entries(accepted).some(([k, v]) => values[k] !== v)) {
      this.answered({ call, credentials: 'refused', status: 401, code: null });
      throw fakeError('auth', { call });
    }
    const failure = this.fake.next(call);
    if (failure instanceof SdiProviderError) {
      this.answered({ call, credentials: failure.kind === 'auth' ? 'refused' : null, status: failure.status, code: failure.code });
      throw failure;
    }
    let result: T;
    try {
      result = run();
    } catch (err) {
      if (err instanceof SdiProviderError) this.answered({ call, credentials: err.kind === 'auth' ? 'refused' : null, status: err.status, code: err.code });
      throw err;
    }
    if (failure === 'lost') {
      this.answered({ call, credentials: null, status: null, code: null });
      if (call === 'send') {
        if (this.fake.downAfterLoss) this.fake.listDown = true;
        this.fake.afterLoss?.();
      }
      throw fakeError(call === 'send' ? 'uncertain' : 'unavailable', { call, status: null });
    }
    this.answered({ call, credentials: 'accepted', status: 200, code: null });
    return result;
  }
}

/** A logger that keeps its records, for tests. */
export function recordingLogger(): Logger & { entries: { level: string; msg: string; meta?: LogMeta }[] } {
  const entries: { level: string; msg: string; meta?: LogMeta }[] = [];
  const make = (bindings: LogMeta): Logger => ({
    debug: (msg, meta) => entries.push({ level: 'debug', msg, meta: { ...bindings, ...meta } }),
    info: (msg, meta) => entries.push({ level: 'info', msg, meta: { ...bindings, ...meta } }),
    warn: (msg, meta) => entries.push({ level: 'warn', msg, meta: { ...bindings, ...meta } }),
    error: (msg, meta) => entries.push({ level: 'error', msg, meta: { ...bindings, ...meta } }),
    child: (more) => make({ ...bindings, ...more }),
  });
  return Object.assign(make({}), { entries });
}
