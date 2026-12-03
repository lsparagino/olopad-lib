// A strict reader of FatturaPA files (FPR12 and FPA12, one invoice a file). These files are flat,
// machine-written XML, so a small reader does: elements, attributes, text with the five predefined
// entities and character references, comments and CDATA. Anything else (a DOCTYPE, an entity of its
// own, a processing instruction other than the XML declaration, mixed content, a second invoice in
// the file) is refused, never guessed: an InvoiceFormatError says what. The reader keeps where each
// element's text sits in the file, so a caller can edit a few values and leave every other byte.
//
// A signed copy (an enveloped <ds:Signature> before the root's end tag, as the Agenzia delle
// Entrate's portal saves one) is read as the same invoice (`signed`), its signature skipped, and
// withoutSignature() gives the unsigned form back.
//
// Dependency-free and pure.

import { isRealDate } from './dates.js';

/** A FatturaPA file is a few KB; a signed copy a little more. */
export const MAX_INVOICE_BYTES = 1024 * 1024;

export class InvoiceFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvoiceFormatError';
  }
}

/** One element: its path below the root ("FatturaElettronicaBody/DatiGenerali/…", local names). */
export interface XmlElement {
  id: number;
  parent: number | null;
  path: string;
  /** Text elements only: the decoded text; null for an element with children. */
  text: string | null;
  /** Where its content sits between its tags (start === end for an empty or self-closed one). */
  contentStart: number;
  contentEnd: number;
  selfClosed: boolean;
}

export interface XmlDoc {
  /** The whole file, a byte-order mark included. */
  source: string;
  /** "<?xml …?>", or null when the file has none. */
  declaration: { start: number; end: number } | null;
  root: { name: string; attributes: Record<string, string>; startTagStart: number; startTagEnd: number; endTagStart: number; endTagEnd: number };
  /** Every element below the root, in document order, a signature's left out. */
  elements: XmlElement[];
  /** The root's <ds:Signature> child, with the whitespace before it; null for an unsigned file. */
  signature: { start: number; end: number } | null;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/;
const ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** "&amp;" and friends, "&#38;", "&#x26;"; any other entity is refused. */
export function decodeEntities(raw: string): string {
  return raw.replace(/&([^;\s&]{1,10});|&/g, (whole, ref: string | undefined) => {
    if (ref === undefined) throw new InvoiceFormatError('a "&" that starts no entity');
    if (ENTITIES[ref]) return ENTITIES[ref]!;
    const n = /^#x([0-9A-Fa-f]{1,6})$/.exec(ref) ?? /^#([0-9]{1,7})$/.exec(ref);
    if (!n) throw new InvoiceFormatError(`an unknown entity ${JSON.stringify(whole)}`);
    const code = Number.parseInt(n[1]!, ref.startsWith('#x') ? 16 : 10);
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new InvoiceFormatError('a character reference out of range');
    return String.fromCodePoint(code);
  });
}

/** Text for an element's content: &, < and > escaped (what machine writers do). */
export function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const localName = (name: string): string => name.slice(name.indexOf(':') + 1);

/** The file as text: UTF-8 (a byte-order mark kept), nothing else. */
export function decodeInvoiceBytes(bytes: Buffer): string {
  if (bytes.length > MAX_INVOICE_BYTES) throw new InvoiceFormatError(`larger than ${MAX_INVOICE_BYTES / 1024} KB`);
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new InvoiceFormatError('not UTF-8 text');
  }
}

/** Something that starts like an XML document (after a byte-order mark and whitespace). */
export function looksLikeXml(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 64).toString('utf8').replace(/^﻿/, '').trimStart();
  return head.startsWith('<?xml') || /^<[A-Za-z_]/.test(head);
}

class Reader {
  pos = 0;
  constructor(readonly s: string) {}

  fail(what: string): never {
    throw new InvoiceFormatError(`${what} (at character ${this.pos})`);
  }

  startsWith(t: string): boolean {
    return this.s.startsWith(t, this.pos);
  }

  skipSpace(): void {
    while (this.pos < this.s.length && /[\t\n\r ]/.test(this.s[this.pos]!)) this.pos++;
  }

  until(t: string, what: string): number {
    const at = this.s.indexOf(t, this.pos);
    if (at === -1) this.fail(`an unterminated ${what}`);
    return at;
  }

  name(): string {
    const m = NAME.exec(this.s.slice(this.pos, this.pos + 200));
    if (!m) this.fail('an element name expected');
    this.pos += m[0].length;
    return m[0];
  }

  /** Comments are skipped; DOCTYPEs and processing instructions refused. */
  skipMisc(): void {
    for (;;) {
      this.skipSpace();
      if (this.startsWith('<!--')) {
        this.pos = this.until('-->', 'comment') + 3;
      } else if (this.startsWith('<!')) {
        this.fail('a DOCTYPE or declaration (not allowed)');
      } else if (this.startsWith('<?')) {
        this.fail('a processing instruction (not allowed)');
      } else return;
    }
  }

  /** A start tag from "<": its name, attributes, end and whether it closes itself. */
  startTag(): { name: string; attributes: Record<string, string>; selfClosed: boolean } {
    this.pos++;
    const name = this.name();
    const attributes: Record<string, string> = {};
    for (;;) {
      const before = this.pos;
      this.skipSpace();
      if (this.startsWith('/>')) {
        this.pos += 2;
        return { name, attributes, selfClosed: true };
      }
      if (this.startsWith('>')) {
        this.pos++;
        return { name, attributes, selfClosed: false };
      }
      if (this.pos === before) this.fail('a space expected between attributes');
      const attr = this.name();
      this.skipSpace();
      if (!this.startsWith('=')) this.fail('"=" expected after an attribute name');
      this.pos++;
      this.skipSpace();
      const quote = this.s[this.pos];
      if (quote !== '"' && quote !== "'") this.fail('a quoted attribute value expected');
      this.pos++;
      const end = this.until(quote, 'attribute value');
      const raw = this.s.slice(this.pos, end);
      if (raw.includes('<')) this.fail('"<" in an attribute value');
      if (Object.hasOwn(attributes, attr)) this.fail(`the attribute ${attr} twice`);
      attributes[attr] = decodeEntities(raw);
      this.pos = end + 1;
    }
  }
}

/** Reads the structure of an XML file: see the header for what it takes. Throws InvoiceFormatError. */
export function readXml(source: string): XmlDoc {
  const r = new Reader(source);
  if (r.startsWith('﻿')) r.pos = 1;
  let declaration: XmlDoc['declaration'] = null;
  if (r.startsWith('<?xml') && /[\s?]/.test(source[r.pos + 5] ?? '')) {
    const start = r.pos;
    const end = r.until('?>', 'XML declaration') + 2;
    const decl = source.slice(start, end);
    const encoding = /\bencoding\s*=\s*["']([^"']+)["']/.exec(decl)?.[1];
    if (encoding && !/^utf-?8$/i.test(encoding)) r.fail(`the encoding ${encoding} (only UTF-8)`);
    declaration = { start, end };
    r.pos = end;
  }
  r.skipMisc();
  if (!r.startsWith('<')) r.fail('the root element expected');
  const rootStart = r.pos;
  const rootTag = r.startTag();
  if (rootTag.selfClosed) r.fail('an empty root element');
  const rootStartEnd = r.pos;

  const elements: XmlElement[] = [];
  const stack: { name: string; id: number | null; sawChild: boolean; sawText: boolean; contentStart: number; textParts: string[] }[] = [];
  let signature: XmlDoc['signature'] = null;
  /** Depth inside a root-level signature (its elements aren't kept); 0 outside one. */
  let inSignature = 0;
  let lastChildEnd = rootStartEnd;
  let nextId = 0;
  const top = () => stack[stack.length - 1];

  for (;;) {
    if (r.pos >= source.length) r.fail('the file ends inside an element');
    const textStart = r.pos;
    const lt = source.indexOf('<', r.pos);
    if (lt === -1) r.fail('the file ends inside an element');
    if (lt > textStart) {
      const raw = source.slice(textStart, lt);
      const t = top();
      if (raw.trim() !== '') {
        if (!t && !inSignature) r.fail('text directly in the root element');
        if (t) {
          t.sawText = true;
          t.textParts.push(decodeEntities(raw));
        }
      } else if (t) t.textParts.push(raw);
      r.pos = lt;
    }
    if (r.startsWith('<!--')) {
      r.pos = r.until('-->', 'comment') + 3;
      continue;
    }
    if (r.startsWith('<![CDATA[')) {
      const end = r.until(']]>', 'CDATA section');
      const t = top();
      if (!t && !inSignature) r.fail('text directly in the root element');
      if (t) {
        t.sawText = true;
        t.textParts.push(source.slice(r.pos + 9, end));
      }
      r.pos = end + 3;
      continue;
    }
    if (r.startsWith('<!') || r.startsWith('<?')) r.fail('a declaration or processing instruction inside the document');
    if (r.startsWith('</')) {
      const endStart = r.pos;
      r.pos += 2;
      const name = r.name();
      r.skipSpace();
      if (!r.startsWith('>')) r.fail('">" expected');
      r.pos++;
      const open = stack.pop();
      if (!open) {
        if (name !== rootTag.name) r.fail(`</${name}> closes the root ${rootTag.name}`);
        r.skipMisc();
        if (r.pos !== source.length) r.fail('content after the root element');
        return {
          source,
          declaration,
          root: { name: rootTag.name, attributes: rootTag.attributes, startTagStart: rootStart, startTagEnd: rootStartEnd, endTagStart: endStart, endTagEnd: r.pos },
          elements,
          signature,
        };
      }
      if (open.name !== name) r.fail(`</${name}> closes <${open.name}>`);
      if (open.sawChild && open.sawText) r.fail(`mixed content in ${open.name}`);
      if (open.id !== null) {
        const el = elements[open.id]!;
        el.contentEnd = endStart;
        el.text = open.sawChild ? null : open.textParts.join('');
      }
      if (inSignature) {
        inSignature--;
        if (inSignature === 0) signature!.end = r.pos;
      }
      if (stack.length === 0) lastChildEnd = r.pos;
      const parent = top();
      if (parent) parent.sawChild = true;
      continue;
    }
    // A start tag.
    const tagStart = r.pos;
    const tag = r.startTag();
    const parent = top();
    if (parent) parent.sawChild = true;
    if (!parent && !inSignature && localName(tag.name) === 'Signature' && tag.name.includes(':')) {
      if (signature) r.fail('two signatures');
      // The signature with the whitespace before it: withoutSignature() leaves what came before.
      let from = tagStart;
      while (from > lastChildEnd && /[\t\n\r ]/.test(source[from - 1]!)) from--;
      signature = { start: from, end: tag.selfClosed ? r.pos : -1 };
      if (!tag.selfClosed) {
        inSignature = 1;
        stack.push({ name: tag.name, id: null, sawChild: false, sawText: false, contentStart: r.pos, textParts: [] });
      }
      continue;
    }
    if (inSignature) {
      if (!tag.selfClosed) {
        inSignature++;
        stack.push({ name: tag.name, id: null, sawChild: false, sawText: false, contentStart: r.pos, textParts: [] });
      }
      continue;
    }
    if (signature && !parent) r.fail('an element after the signature');
    const id = nextId++;
    const path = [...stack.map((s) => localName(s.name)), localName(tag.name)].join('/');
    elements.push({ id, parent: parent?.id ?? null, path, text: tag.selfClosed ? '' : null, contentStart: r.pos, contentEnd: r.pos, selfClosed: tag.selfClosed });
    if (tag.selfClosed) {
      if (!parent) lastChildEnd = r.pos;
      continue;
    }
    stack.push({ name: tag.name, id, sawChild: false, sawText: false, contentStart: r.pos, textParts: [] });
  }
}

// ---------------------------------------------------------------------------------------------
// FatturaPA
// ---------------------------------------------------------------------------------------------

export const FATTURAPA_NAMESPACE = 'http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2';

export interface Party {
  /** IdFiscaleIVA: IdPaese and IdCodice; null when the party has none (a private person). */
  country: string | null;
  vat: string | null;
  fiscalCode: string | null;
  /** Denominazione, else Nome Cognome. */
  name: string;
}

export interface InvoiceLine {
  description: string;
  quantity: string | null;
  unitPrice: string;
  totalPrice: string;
}

export interface InvoicePayment {
  refDate: string | null;
  days: string | null;
  dueDate: string | null;
  amount: string;
}

/** What the reader takes from a FatturaPA file. */
export interface FatturaPA {
  /** The root's versione: FPR12 (private clients) or FPA12. */
  version: string;
  signed: boolean;
  progressivo: string;
  transmitter: { country: string; code: string };
  supplier: Party & { country: string; vat: string };
  client: Party;
  /** TipoDocumento: TD01 an invoice, TD04 a credit note… */
  documentType: string;
  currency: string;
  /** Data, YYYY-MM-DD. */
  date: string;
  /** Numero, as written ("11/2026"). */
  number: string;
  /** ImportoBollo, or null. */
  stampDuty: string | null;
  /** ImportoTotaleDocumento, or null when the file leaves it out. */
  total: string | null;
  lines: InvoiceLine[];
  summaries: { taxable: string; tax: string }[];
  payments: InvoicePayment[];
}

export interface ParsedInvoice {
  invoice: FatturaPA;
  doc: XmlDoc;
}

const AMOUNT = /^-?\d{1,12}\.\d{2,8}$/;
const PROGRESSIVO = /^[A-Za-z0-9]{1,10}$/;

/** An amount in cents when it is exact to the cent ("1000.00", "1000.0000"); null otherwise. */
export function toCents(amount: string | null | undefined): number | null {
  if (typeof amount !== 'string' || !AMOUNT.test(amount)) return null;
  const [whole, frac] = amount.replace('-', '').split('.') as [string, string];
  if (/[1-9]/.test(frac.slice(2))) return null;
  const cents = Number(whole) * 100 + Number(frac.slice(0, 2));
  if (!Number.isSafeInteger(cents)) return null;
  return amount.startsWith('-') ? -cents : cents;
}

/** Cents as FatturaPA writes an amount: "1000.00". */
export function formatAmount(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** The element(s) at `path`, or below `within`. */
function find(doc: XmlDoc, path: string, within?: XmlElement): XmlElement[] {
  return doc.elements.filter((e) => e.path === path && (!within || isBelow(doc, e, within)));
}

function isBelow(doc: XmlDoc, e: XmlElement, ancestor: XmlElement): boolean {
  for (let p = e.parent; p !== null; p = doc.elements[p]!.parent) if (p === ancestor.id) return true;
  return false;
}

/** The text of the one element at `path` (trimmed); null when there is none; refused when there are several. */
function text(doc: XmlDoc, path: string, within?: XmlElement): string | null {
  const found = find(doc, path, within);
  if (found.length > 1) throw new InvoiceFormatError(`${path} more than once`);
  const el = found[0];
  if (!el) return null;
  if (el.text === null) throw new InvoiceFormatError(`${path} has elements in it`);
  return el.text.trim();
}

function required(doc: XmlDoc, path: string, within?: XmlElement): string {
  const v = text(doc, path, within);
  if (!v) throw new InvoiceFormatError(`no ${path}`);
  return v;
}

function amount(doc: XmlDoc, path: string, within?: XmlElement): string {
  const v = required(doc, path, within);
  if (!AMOUNT.test(v)) throw new InvoiceFormatError(`${path} is not an amount`);
  return v;
}

function optionalAmount(doc: XmlDoc, path: string, within?: XmlElement): string | null {
  const v = text(doc, path, within);
  if (v === null || v === '') return null;
  if (!AMOUNT.test(v)) throw new InvoiceFormatError(`${path} is not an amount`);
  return v;
}

function optionalDate(doc: XmlDoc, path: string, within?: XmlElement): string | null {
  const v = text(doc, path, within);
  if (v === null || v === '') return null;
  if (!isRealDate(v)) throw new InvoiceFormatError(`${path} is not a date`);
  return v;
}

function party(doc: XmlDoc, base: string): Party {
  const country = text(doc, `${base}/DatiAnagrafici/IdFiscaleIVA/IdPaese`);
  const vat = text(doc, `${base}/DatiAnagrafici/IdFiscaleIVA/IdCodice`);
  const name =
    text(doc, `${base}/DatiAnagrafici/Anagrafica/Denominazione`) ||
    [text(doc, `${base}/DatiAnagrafici/Anagrafica/Nome`), text(doc, `${base}/DatiAnagrafici/Anagrafica/Cognome`)].filter(Boolean).join(' ');
  return { country: country || null, vat: vat || null, fiscalCode: text(doc, `${base}/DatiAnagrafici/CodiceFiscale`) || null, name };
}

const H = 'FatturaElettronicaHeader';
const B = 'FatturaElettronicaBody';

/** Reads a FatturaPA file. Throws InvoiceFormatError when it isn't one this reader takes. */
export function parseInvoice(input: Buffer | string): ParsedInvoice {
  const source = typeof input === 'string' ? input : decodeInvoiceBytes(input);
  const doc = readXml(source);
  if (localName(doc.root.name) !== 'FatturaElettronica') throw new InvoiceFormatError('not a FatturaPA file (its root is not FatturaElettronica)');
  const prefix = doc.root.name.includes(':') ? doc.root.name.slice(0, doc.root.name.indexOf(':')) : null;
  const ns = doc.root.attributes[prefix ? `xmlns:${prefix}` : 'xmlns'];
  if (ns !== FATTURAPA_NAMESPACE) throw new InvoiceFormatError('not a FatturaPA file (its namespace)');
  const version = doc.root.attributes.versione ?? '';
  if (!/^FP[AR]12$/.test(version)) throw new InvoiceFormatError(`the version ${JSON.stringify(version)} (FPR12 or FPA12 only)`);
  if (find(doc, B).length !== 1) throw new InvoiceFormatError('not exactly one invoice in the file');
  if (find(doc, H).length !== 1) throw new InvoiceFormatError('not exactly one header');

  const progressivo = required(doc, `${H}/DatiTrasmissione/ProgressivoInvio`);
  if (!PROGRESSIVO.test(progressivo)) throw new InvoiceFormatError('ProgressivoInvio is not 1 to 10 letters and digits');
  const supplier = party(doc, `${H}/CedentePrestatore`);
  if (!supplier.country || !supplier.vat) throw new InvoiceFormatError('no IdFiscaleIVA of the supplier');
  const client = party(doc, `${H}/CessionarioCommittente`);
  if (!client.vat && !client.fiscalCode) throw new InvoiceFormatError('no IdFiscaleIVA or CodiceFiscale of the client');

  const general = `${B}/DatiGenerali/DatiGeneraliDocumento`;
  const date = required(doc, `${general}/Data`);
  if (!isRealDate(date)) throw new InvoiceFormatError('Data is not a date');
  const number = required(doc, `${general}/Numero`);
  if (number.length > 20) throw new InvoiceFormatError('Numero is longer than 20 characters');

  const lines = find(doc, `${B}/DatiBeniServizi/DettaglioLinee`).map((line) => ({
    description: required(doc, `${B}/DatiBeniServizi/DettaglioLinee/Descrizione`, line),
    quantity: text(doc, `${B}/DatiBeniServizi/DettaglioLinee/Quantita`, line) || null,
    unitPrice: amount(doc, `${B}/DatiBeniServizi/DettaglioLinee/PrezzoUnitario`, line),
    totalPrice: amount(doc, `${B}/DatiBeniServizi/DettaglioLinee/PrezzoTotale`, line),
  }));
  if (!lines.length) throw new InvoiceFormatError('no DettaglioLinee');
  const summaries = find(doc, `${B}/DatiBeniServizi/DatiRiepilogo`).map((s) => ({
    taxable: amount(doc, `${B}/DatiBeniServizi/DatiRiepilogo/ImponibileImporto`, s),
    tax: amount(doc, `${B}/DatiBeniServizi/DatiRiepilogo/Imposta`, s),
  }));
  const payments = find(doc, `${B}/DatiPagamento/DettaglioPagamento`).map((p) => ({
    refDate: optionalDate(doc, `${B}/DatiPagamento/DettaglioPagamento/DataRiferimentoTerminiPagamento`, p),
    days: text(doc, `${B}/DatiPagamento/DettaglioPagamento/GiorniTerminiPagamento`, p) || null,
    dueDate: optionalDate(doc, `${B}/DatiPagamento/DettaglioPagamento/DataScadenzaPagamento`, p),
    amount: amount(doc, `${B}/DatiPagamento/DettaglioPagamento/ImportoPagamento`, p),
  }));

  return {
    doc,
    invoice: {
      version,
      signed: doc.signature !== null,
      progressivo,
      transmitter: { country: required(doc, `${H}/DatiTrasmissione/IdTrasmittente/IdPaese`), code: required(doc, `${H}/DatiTrasmissione/IdTrasmittente/IdCodice`) },
      supplier: { ...supplier, country: supplier.country, vat: supplier.vat },
      client,
      documentType: required(doc, `${general}/TipoDocumento`),
      currency: required(doc, `${general}/Divisa`),
      date,
      number,
      stampDuty: optionalAmount(doc, `${general}/DatiBollo/ImportoBollo`),
      total: optionalAmount(doc, `${general}/ImportoTotaleDocumento`),
      lines,
      summaries,
      payments,
    },
  };
}

/** Is it a FatturaPA file this reader takes? (Never throws.) */
export function isFatturaPA(bytes: Buffer): boolean {
  if (!looksLikeXml(bytes)) return false;
  try {
    parseInvoice(bytes);
    return true;
  } catch {
    return false;
  }
}

/** The total: ImportoTotaleDocumento, else the summaries' taxable and tax. */
export function invoiceTotal(invoice: FatturaPA): string {
  if (invoice.total) return invoice.total;
  const cents = invoice.summaries.reduce((n, s) => n + (toCents(s.taxable) ?? 0) + (toCents(s.tax) ?? 0), 0);
  return formatAmount(cents);
}

/**
 * The file without its signature (a signed copy back to its unsigned form), with
 * `declaration` instead of its own XML declaration and `rootStartTag` instead of its root's start
 * tag when they are given.
 */
export function withoutSignature(doc: XmlDoc, opts: { declaration?: string | null; rootStartTag?: string | null } = {}): string {
  const s = doc.source;
  const bom = s.startsWith('﻿') ? '﻿' : '';
  const declEnd = doc.declaration?.end ?? bom.length;
  const declaration = opts.declaration ?? (doc.declaration ? s.slice(doc.declaration.start, doc.declaration.end) : '');
  const rootStart = opts.rootStartTag ?? s.slice(doc.root.startTagStart, doc.root.startTagEnd);
  const sig = doc.signature;
  const body = sig ? s.slice(doc.root.startTagEnd, sig.start) + s.slice(sig.end, doc.root.endTagEnd) : s.slice(doc.root.startTagEnd, doc.root.endTagEnd);
  return `${bom}${declaration}${s.slice(declEnd, doc.root.startTagStart)}${rootStart}${body}${s.slice(doc.root.endTagEnd)}`;
}

/** Its XML declaration ("<?xml …?>"), or null. */
export function declarationOf(doc: XmlDoc): string | null {
  return doc.declaration ? doc.source.slice(doc.declaration.start, doc.declaration.end) : null;
}

/** Its root's start tag ("<ns2:FatturaElettronica versione=…>"). */
export function rootStartTagOf(doc: XmlDoc): string {
  return doc.source.slice(doc.root.startTagStart, doc.root.startTagEnd);
}

/** The element readers. */
export { find as findElements, text as elementText };
