// The boundary between an application and the SdI intermediary that transmits its invoices. The
// application (its sender, its follow-up of SdI's answers, its never-send-twice rules) sees only
// these types: an SdiProvider per environment, invoices in SdI's own terms, and one error class.
// Each intermediary lives in its own module under ./providers/ (its HTTP calls, its credentials'
// fields, and the mapping of its states onto SdiInvoice). Switching intermediary means writing one
// module and its tests.
//
// What a provider must give (and what the never-twice rules rest on):
//  - send: one POST, never retried by the provider; an outcome it can't be sure of (no answer, a
//    timeout, a 5xx, an answer without an id) is an SdiProviderError 'uncertain', so the caller looks
//    for it before ever sending again; a definitive refusal (nothing reached the intermediary) is
//    'auth', 'refused' or 'not_found'.
//  - find: the supplier's transmissions with an invoice number (all of them, or 'unavailable'): the
//    lookup that adopts an earlier send instead of sending again.
//  - get: one transmission by its id, with SdI's state.
//  - transmittedXml: the file it transmitted (raw XML or a p7m), or empty when it can't give it, with
//    the environment its record marks it as made in: the lookup compares it with its own
//    (./compare.ts); an empty one counts as a file it can't read back, a marked one is never compared.
//  - check: the credentials work.
//
// Their words (remoteMessage, sdiMessage) are untrusted and may quote the invoice: never in a log or
// an error's message; and never the credentials
// (guardedClient, below, takes them out of every client whose words are shown to anyone).

import type { Logger } from './logger.js';

/** The intermediary's two environments: its test endpoint (nothing reaches SdI) and production. */
export type SdiEnvironment = 'PRODUCTION' | 'SANDBOX';

/** One transmission as the intermediary lists it, in SdI's own terms. */
export interface SdiInvoice {
  /** The intermediary's id for it (keep it with the invoice). */
  id: string;
  /** "outgoing" (one of the supplier's transmissions) or "incoming" (an invoice received); null when not said. */
  direction: 'outgoing' | 'incoming' | null;
  /** The supplier's (CedentePrestatore's) VAT number (11 digits, or with its IT prefix) when listed, else null. */
  fiscalId: string | null;
  /** Numero as listed, unchanged: compared exactly. */
  documentNumber: string | null;
  /** The invoice's Data (YYYY-MM-DD) when listed, else null. */
  issueDate: string | null;
  /**
   * Where it stands with SdI, one of SDI_STATUSES (shared): BOOKED (taken in charge, not transmitted
   * yet), SENT, DELIVERED, NOT_DELIVERED, ACCEPTED, TERMS_EXPIRED, REJECTED (PA, refused after
   * delivery), ERROR (SdI's scarto); another word is kept as said (read as still waiting); null when
   * not said.
   */
  sdiStatus: string | null;
  /** The intermediary couldn't transmit it: it never reached SdI (not issued, and no scarto from SdI). */
  failed: boolean;
  /** SdI's identifier; null when there is none yet. */
  sdiId: string | null;
  sdiFileName: string | null;
  /** SdI's or the intermediary's words about it, one line. */
  sdiMessage: string | null;
  /** When SdI's state was last updated, as an ISO instant, else null. */
  sdiAt: string | null;
  /**
   * When the intermediary made it, as an ISO instant, only when it says so with its zone: one whose file
   * can't be read back, made well before your own send, is another invoice. Absent: not said.
   */
  createdAt?: string;
  /**
   * The environment the intermediary marks it as made in, when it says so (absent or null: it doesn't).
   * One marked as the client's other environment is never adopted as a send of this one, nor passed
   * by as nothing: what the mark means isn't documented.
   */
  environment?: SdiEnvironment | null;
  /** The intermediary's own message on the answer it came in. */
  remoteMessage: string | null;
}

/** The calls a provider makes, by the label its errors and logs carry. */
export type SdiProviderCall = 'check' | 'send' | 'get' | 'find' | 'transmitted XML';

/**
 * `auth`: no credentials, or the intermediary refused them; `config`: it has no setup for
 * the supplier; `not_found`: no such invoice; `refused`: another refusal (the file, the account's
 * credit…): nothing was transmitted; `unavailable`: no answer, a timeout, a 5xx, a 429, an answer the
 * client can't read; `uncertain`: the same on a send, which may then have reached it.
 */
export type SdiProviderErrorKind = 'auth' | 'config' | 'not_found' | 'refused' | 'unavailable' | 'uncertain';

export class SdiProviderError extends Error {
  readonly #remoteMessage: string | null;

  constructor(
    readonly kind: SdiProviderErrorKind,
    /** The HTTP status; null when there was no answer. */
    readonly status: number | null,
    /** The intermediary's numeric error code, when it gives one; else null. */
    readonly code: number | null,
    message: string,
    remoteMessage: string | null = null,
  ) {
    super(message);
    this.name = 'SdiProviderError';
    this.#remoteMessage = remoteMessage;
  }

  /**
   * The intermediary's own words, one line: untrusted, and they may quote the invoice. Never in
   * `message`, never logged (a private field: not enumerable, and serializeError doesn't read it).
   */
  get remoteMessage(): string | null {
    return this.#remoteMessage;
  }
}

/** What an intermediary transmitted for one of its records, as the lookup reads it back. */
export interface SdiTransmitted {
  /** The file (raw XML or a p7m), or empty when it can't give it. */
  xml: Buffer;
  /** The environment the record marks it as made in, as SdiInvoice.environment (absent or null: it doesn't say). */
  environment?: SdiEnvironment | null;
}

/** One answer, for a record of whether the credentials work, and for logs. */
export interface SdiProviderAnswer {
  call: SdiProviderCall;
  /** What it says of the credentials: accepted (the call succeeded), refused, or nothing (no answer, another error). */
  credentials: 'accepted' | 'refused' | null;
  /** The HTTP status (null: no answer came) and the intermediary's own error code, for logs. */
  status: number | null;
  code: number | null;
}

/** An intermediary's client for one environment. */
export interface SdiProvider {
  readonly environment: SdiEnvironment;
  /** Well-formed credentials for this environment are configured. */
  isSetUp(): boolean;
  /** The credentials work. */
  check(): Promise<void>;
  /** Sends the file to SdI, once (see the header). */
  send(xml: Uint8Array): Promise<SdiInvoice>;
  get(id: string): Promise<SdiInvoice>;
  /** The supplier's transmissions with this number: `fiscalId` is the supplier's VAT number's 11 digits. */
  find(q: { fiscalId: string; number: string }): Promise<SdiInvoice[]>;
  transmittedXml(id: string): Promise<SdiTransmitted>;
}

/** One credential the intermediary needs, asked at a hidden prompt by `invoices sdi login`. */
export interface SdiCredentialField {
  key: string;
  /** A prompt for it, naming where it is found. */
  prompt: string;
  /** Its form (anything else is refused before it is stored). */
  valid: (value: string) => boolean;
}

/** An intermediary's module (./providers/): who it is, what it needs, and its clients. */
export interface SdiProviderModule {
  /** Stable id, kept in the credentials file: credentials for another provider are never used. */
  id: string;
  /** Its name, as its site and reserved area give it. */
  name: string;
  /** Where its credentials come from, to tell whoever sets them up. */
  credentialsHint: string;
  /** Its endpoints (the client is bound to them). */
  endpoints: Readonly<Record<SdiEnvironment, string>>;
  credentialFields: readonly SdiCredentialField[];
  /**
   * The other forms its credentials take on the wire (an HTTP Basic header's base64), taken out of
   * its words like the values themselves (credentialSecrets): an intermediary that echoes the header
   * it was sent never puts a decodable secret in front of anyone.
   */
  wireSecrets?(credentials: Readonly<Record<string, string>>): string[];
  /** A client for one environment, reading its credentials (field values by key) each call. */
  client(environment: SdiEnvironment, credentials: () => Readonly<Record<string, string>> | null, opts?: SdiProviderOptions): SdiProvider;
}

export interface SdiProviderOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Told of every answer (never a URL, a body or the intermediary's words). */
  onAnswer?: (answer: SdiProviderAnswer) => void;
  logger?: Logger;
}

// ---------------------------------------------------------------------------------------------
// The intermediary's words never carry its credentials
// ---------------------------------------------------------------------------------------------

/** A credential this long is taken out anywhere; a shorter one only as a whole word (a 4-digit id isn't a year's digits). */
const WHOLE_WORD_BELOW = 6;
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Every form of an environment's credentials that may come back in the intermediary's words: their
 * values, and the module's wire forms (wireSecrets). Read at each use, like the credentials.
 */
export function credentialSecrets(provider: Pick<SdiProviderModule, 'wireSecrets'>, credentials: () => Readonly<Record<string, string>> | null): () => readonly string[] | null {
  // Every form read so far stays: words the intermediary stored on a record, quoting the request
  // that made it, still lose credentials a login has replaced since.
  // Only while this process lives: a restart forgets the replaced ones.
  const seen = new Set<string>();
  return () => {
    const values = credentials();
    if (values) {
      let wire: string[] = [];
      try {
        wire = provider.wireSecrets?.(values) ?? [];
      } catch {
        /* the values themselves are still taken out */
      }
      for (const v of [...Object.values(values), ...wire]) if (v) seen.add(v);
    }
    return seen.size ? [...seen] : null;
  };
}

/** A piece of a secret this long or longer is taken out wherever it is (a cut through the secret, or a quote of part of it). */
const CUT_PIECE_MIN = 8;
/** A secret this long has its pieces taken out anywhere; a shorter one only when a piece ends the text (a cut at the end). */
const PIECES_ANYWHERE_FROM = 16;

/**
 * `text` without the credentials (each of `secrets` replaced by "…", whatever the case): an intermediary
 * that echoes what it was sent (a refusal quoting the client id, or the Authorization header) never
 * puts them in front of anyone. A piece of a secret, CUT_PIECE_MIN characters or
 * more, goes as well: anywhere for a secret of PIECES_ANYWHERE_FROM characters or more (the
 * intermediary may cut a quote of it and go on: `"Basic ZmVh…" ricevuto.`), and at the very end
 * (before a final "…" or "..." too) for a shorter one.
 */
export function withoutCredentials(text: string | null, secrets: readonly string[] | null): string | null {
  if (!text || !secrets) return text;
  let out = text;
  const values = secrets.filter((v) => v.length > 0).sort((a, b) => b.length - a.length);
  for (const value of values) {
    const v = escapeRegExp(value);
    out = out.replace(new RegExp(value.length >= WHOLE_WORD_BELOW ? v : `(?<![\\p{L}\\p{N}])${v}(?![\\p{L}\\p{N}])`, 'giu'), '…');
  }
  for (const value of values) out = value.length >= PIECES_ANYWHERE_FROM ? withoutSecretPieces(out, value) : withoutCutSecret(out, value);
  return out;
}

/**
 * Lower case for A-Z only: the same length as `text`, so offsets in it are offsets in `text` (an "İ"
 * lowercases to two code units). Credentials are printable ASCII, so a case-blind match loses nothing.
 */
const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** `text` without any run of CUT_PIECE_MIN or more characters that is a piece of `secret` (whatever the case), each the longest one there. */
function withoutSecretPieces(text: string, secret: string): string {
  const s = asciiLower(secret);
  const starts = new Set<string>();
  for (let i = 0; i + CUT_PIECE_MIN <= s.length; i++) starts.add(s.slice(i, i + CUT_PIECE_MIN));
  const lower = asciiLower(text);
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (i + CUT_PIECE_MIN <= text.length && starts.has(lower.slice(i, i + CUT_PIECE_MIN))) {
      let end = i + CUT_PIECE_MIN;
      while (end < text.length && s.includes(lower.slice(i, end + 1))) end++;
      // The cut's own ellipsis right after it goes with it: one "…" stands for both.
      end += /^(?:…|\.\.\.)/.exec(text.slice(end))?.[0].length ?? 0;
      out += '…';
      i = end;
    } else {
      out += text[i];
      i++;
    }
  }
  return out;
}

/** `text` without a piece of `secret` (its first CUT_PIECE_MIN or more characters) at its very end. */
function withoutCutSecret(text: string, secret: string): string {
  if (secret.length <= CUT_PIECE_MIN) return text;
  const ellipsis = /(?:…|\.\.\.)$/.exec(text)?.[0] ?? '';
  const body = text.slice(0, text.length - ellipsis.length);
  const lower = asciiLower(body);
  const s = asciiLower(secret);
  for (let k = Math.min(s.length - 1, body.length); k >= CUT_PIECE_MIN; k--) {
    if (lower.endsWith(s.slice(0, k))) return `${body.slice(0, body.length - k)}…`;
  }
  return text;
}

/**
 * A client whose answers and errors never carry its own credentials in their words (withoutCredentials
 * on remoteMessage, sdiMessage and an error's message, with credentialSecrets' forms). Use one for
 * every client whose words reach a user, a log or a database.
 */
export function guardedClient(client: SdiProvider, secrets: () => readonly string[] | null): SdiProvider {
  const read = (): readonly string[] | null => {
    try {
      return secrets();
    } catch {
      return null;
    }
  };
  // The credentials read before the call and after it: a login or a logout while it waits still
  // leaves the ones it sent taken out.
  const around = (before: readonly string[] | null): readonly string[] | null => {
    const after = read();
    return before && after ? [...before, ...after] : (before ?? after);
  };
  const clean = (inv: SdiInvoice, values: readonly string[] | null): SdiInvoice => ({
    ...inv,
    sdiMessage: withoutCredentials(inv.sdiMessage, values),
    remoteMessage: withoutCredentials(inv.remoteMessage, values),
  });
  const guard = async <T>(call: () => Promise<T>, cleaned: (result: T, values: readonly string[] | null) => T): Promise<T> => {
    const before = read();
    let result: T;
    try {
      result = await call();
    } catch (err) {
      if (!(err instanceof SdiProviderError)) throw err;
      const values = around(before);
      throw new SdiProviderError(err.kind, err.status, err.code, withoutCredentials(err.message, values) ?? '', withoutCredentials(err.remoteMessage, values));
    }
    return cleaned(result, around(before));
  };
  const same = <T>(result: T): T => result;
  return {
    environment: client.environment,
    isSetUp: () => client.isSetUp(),
    check: () => guard(() => client.check(), same),
    send: (xml) => guard(() => client.send(xml), clean),
    get: (id) => guard(() => client.get(id), clean),
    find: (q) => guard(() => client.find(q), (list, values) => list.map((inv) => clean(inv, values))),
    transmittedXml: (id) => guard(() => client.transmittedXml(id), same),
  };
}
