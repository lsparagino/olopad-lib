// The invoice the intermediary transmitted, against the one you sent. An
// intermediary may rewrite DatiTrasmissione (its own transmitter and progressivo) and may sign the
// file: its transmittedXml (../provider.ts) gives it back as raw XML (with a ds:Signature, or none)
// or as a p7m (base64 is decoded first; a JSON wrapper's `data` string is read too). A
// p7m's XML is its CMS eContent (ContentInfo → SignedData → encapContentInfo → eContent, an OCTET
// STRING that BER may split in chunks, definite or indefinite length: they are joined), else (an
// envelope this reader can't walk) the bytes between its XML declaration and the root's end tag. One it
// still can't read is never taken for another invoice's, nor for this one: a person checks it.
//
//  - sameInvoiceContent: is it the same invoice? TipoDocumento, Numero, Data, ImportoTotaleDocumento;
//    the CedentePrestatore's and CessionarioCommittente's IdFiscaleIVA and CodiceFiscale; every
//    line's Descrizione and PrezzoTotale. Amounts compare to the cent, text cleaned. Adopt an earlier
//    send only when it is (never send twice); a send with other content is another invoice.
//  - datiTrasmissioneDiff, outsideDiff, addedIssuerElements: what the intermediary changed, by element names
//    only: check them on the test endpoint before the first production send. Never a value.

import { cleanText } from './text.js';
import { InvoiceFormatError, parseInvoice, readXml, toCents, withoutSignature, type FatturaPA, type ParsedInvoice, type XmlDoc, type XmlElement } from './fatturapa.js';

/** How the transmitted file was signed: a CAdES envelope (p7m), an enveloped XAdES signature, or not at all. */
export type TransmittedSignature = 'p7m' | 'ds' | null;

export interface TransmittedContent {
  /** The invoice's XML, without its ds:Signature. */
  xml: string;
  signature: TransmittedSignature;
}

const ROOT_END = /<\/(?:[A-Za-z_][\w.-]*:)?FatturaElettronica\s*>/g;
const MAX_TRANSMITTED_BYTES = 5 * 1024 * 1024;

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Something that starts like XML (after a byte-order mark and whitespace). */
function startsLikeXml(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 64).toString('utf8').replace(/^﻿/, '').trimStart();
  return head.startsWith('<?xml') || /^<[A-Za-z_]/.test(head);
}

// ---------------------------------------------------------------------------------------------
// A p7m's content (CMS, RFC 5652), read with as little BER as it takes
// ---------------------------------------------------------------------------------------------

/** One BER element: its tag byte, where its content starts and ends, and where the element ends. */
interface Tlv {
  tag: number;
  start: number;
  end: number;
  next: number;
}

const BER_MAX_DEPTH = 32;
/** id-signedData, 1.2.840.113549.1.7.2. */
const SIGNED_DATA_OID = Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x07, 0x02]);

/** An indefinite-length element's content from `at`: its elements, read up to the end-of-contents 00 00 (where it is). */
function contentsEnd(bytes: Buffer, at: number, limit: number, depth: number): number | null {
  for (let child = at; child + 2 <= limit; ) {
    if (bytes[child] === 0 && bytes[child + 1] === 0) return child;
    const inner = tlvAt(bytes, child, limit, depth + 1);
    if (!inner) return null;
    child = inner.next;
  }
  return null;
}

/** A definite length at `at` (short form, or long form of up to 4 bytes): the length and where the content starts. */
function definiteLength(bytes: Buffer, at: number, limit: number): { length: number; start: number } | null {
  const first = bytes[at]!;
  if (!(first & 0x80)) return { length: first, start: at + 1 };
  const n = first & 0x7f;
  if (n === 0 || n > 4 || at + 1 + n > limit) return null;
  let length = 0;
  for (let i = 1; i <= n; i++) length = length * 256 + bytes[at + i]!;
  return { length, start: at + 1 + n };
}

/** The BER element at `pos` (single-byte tags only, which is all CMS uses here); null when it doesn't read. */
function tlvAt(bytes: Buffer, pos: number, limit: number, depth = 0): Tlv | null {
  if (depth > BER_MAX_DEPTH || pos + 2 > limit) return null;
  const tag = bytes[pos]!;
  if ((tag & 0x1f) === 0x1f) return null;
  if (bytes[pos + 1] === 0x80) {
    // Indefinite length: constructed elements only.
    const end = tag & 0x20 ? contentsEnd(bytes, pos + 2, limit, depth) : null;
    return end === null ? null : { tag, start: pos + 2, end, next: end + 2 };
  }
  const len = definiteLength(bytes, pos + 1, limit);
  if (!len || len.start + len.length > limit) return null;
  const end = len.start + len.length;
  return { tag, start: len.start, end, next: end };
}

/** The elements inside a constructed one. */
function childrenOf(bytes: Buffer, parent: Tlv, depth: number): Tlv[] | null {
  const out: Tlv[] = [];
  for (let pos = parent.start; pos < parent.end; ) {
    const child = tlvAt(bytes, pos, parent.end, depth);
    if (!child) return null;
    out.push(child);
    pos = child.next;
  }
  return out;
}

/** An OCTET STRING's bytes: primitive, or constructed of chunks (each read the same way), joined. */
function octets(bytes: Buffer, el: Tlv, depth: number, out: Buffer[]): boolean {
  if (depth > BER_MAX_DEPTH) return false;
  if (el.tag === 0x04) {
    out.push(bytes.subarray(el.start, el.end));
    return true;
  }
  if (el.tag !== 0x24) return false;
  const chunks = childrenOf(bytes, el, depth + 1);
  return chunks !== null && chunks.every((c) => octets(bytes, c, depth + 1, out));
}

/**
 * A p7m's signed content: ContentInfo (SEQUENCE { id-signedData, [0] SignedData }) → SignedData's
 * encapContentInfo (its first SEQUENCE after the version and the digest algorithms) → eContent ([0]
 * EXPLICIT OCTET STRING). Null when the envelope isn't one, or carries no content.
 */
export function cmsContent(bytes: Buffer): Buffer | null {
  try {
    const info = tlvAt(bytes, 0, bytes.length);
    if (info?.tag !== 0x30) return null;
    const [type, explicit] = childrenOf(bytes, info, 1) ?? [];
    if (type?.tag !== 0x06 || !bytes.subarray(type.start, type.end).equals(SIGNED_DATA_OID) || explicit?.tag !== 0xa0) return null;
    const [signed] = childrenOf(bytes, explicit, 2) ?? [];
    if (signed?.tag !== 0x30) return null;
    const parts = childrenOf(bytes, signed, 3) ?? [];
    // version INTEGER, digestAlgorithms SET, then encapContentInfo.
    const encap = parts[0]?.tag === 0x02 && parts[1]?.tag === 0x31 ? parts[2] : undefined;
    if (encap?.tag !== 0x30) return null;
    const [, content] = childrenOf(bytes, encap, 4) ?? [];
    if (content?.tag !== 0xa0) return null;
    const [string] = childrenOf(bytes, content, 5) ?? [];
    const out: Buffer[] = [];
    if (!string || !octets(bytes, string, 6, out)) return null;
    const joined = Buffer.concat(out);
    return joined.length ? joined : null;
  } catch {
    return null;
  }
}

/** The XML a p7m envelope carries as it is: from its XML declaration to the root's (last) end tag (the fallback). */
function cutEmbeddedXml(bytes: Buffer): string | null {
  const start = bytes.indexOf('<?xml');
  if (start === -1) return null;
  const tail = bytes.subarray(start).toString('latin1');
  let end = -1;
  for (const m of tail.matchAll(ROOT_END)) end = m.index + m[0].length;
  if (end === -1) return null;
  return decodeUtf8(bytes.subarray(start, start + end));
}

/** The file without its enveloped signature: what was signed. */
function unsigned(xml: string): TransmittedContent | null {
  try {
    const doc = readXml(xml);
    return doc.signature ? { xml: withoutSignature(doc), signature: 'ds' } : { xml, signature: null };
  } catch {
    return null;
  }
}

/** The transmitted XML out of the intermediary's answer (see the header); null when it can't be found or read. */
export function transmittedContent(bytes: Buffer, depth = 0): TransmittedContent | null {
  if (!bytes.length || bytes.length > MAX_TRANSMITTED_BYTES || depth > 2) return null;
  if (startsLikeXml(bytes)) {
    const text = decodeUtf8(bytes);
    return text === null ? null : unsigned(text);
  }
  const head = bytes.subarray(0, 16).toString('latin1').trimStart();
  if (head.startsWith('{')) {
    // A JSON wrapper: its `data` string is the file (XML, or base64).
    try {
      const data = (JSON.parse(bytes.toString('utf8')) as { data?: unknown })?.data;
      return typeof data === 'string' ? transmittedContent(Buffer.from(data, 'utf8'), depth + 1) : null;
    } catch {
      return null;
    }
  }
  const text = bytes.toString('latin1').trim();
  // A p7m in base64, bare or between PEM lines.
  const pem = /^-----BEGIN [A-Z0-9 ]{1,40}-----([A-Za-z0-9+/=\s]+)-----END [A-Z0-9 ]{1,40}-----$/.exec(text);
  if (pem) return transmittedContent(Buffer.from(pem[1]!.replace(/\s+/g, ''), 'base64'), depth + 1);
  if (/^[A-Za-z0-9+/=\s]+$/.test(text) && text.length >= 16) return transmittedContent(Buffer.from(text.replace(/\s+/g, ''), 'base64'), depth + 1);
  // A p7m: its CMS content (chunks joined), else the XML as it sits in the envelope.
  const content = cmsContent(bytes);
  const fromCms = content ? decodeUtf8(content)?.replace(/^﻿/, '') : null;
  for (const xml of [fromCms, cutEmbeddedXml(bytes)]) {
    const inner = xml ? unsigned(xml) : null;
    if (inner) return { xml: inner.xml, signature: 'p7m' };
  }
  return null;
}

/** The transmitted invoice, read; null when it isn't one this reader takes (never adopt it then). */
export function transmittedInvoice(bytes: Buffer): (TransmittedContent & { parsed: ParsedInvoice }) | null {
  const content = transmittedContent(bytes);
  if (!content) return null;
  try {
    return { ...content, parsed: parseInvoice(content.xml) };
  } catch (err) {
    if (err instanceof InvoiceFormatError) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// The same invoice?
// ---------------------------------------------------------------------------------------------

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean => cleanText(a ?? '') === cleanText(b ?? '');
const sameCode = (a: string | null | undefined, b: string | null | undefined): boolean => cleanText(a ?? '').toUpperCase() === cleanText(b ?? '').toUpperCase();

/** Two amounts: to the cent when both read ("1000.00" is "1000.0000"), else as written. */
function sameAmount(a: string | null, b: string | null): boolean {
  const ca = toCents(a);
  const cb = toCents(b);
  return ca !== null && cb !== null ? ca === cb : sameText(a, b);
}

/** The fields of sameInvoiceContent that differ between two invoices, by name ([] when it is the same invoice). */
export function contentDifferences(a: FatturaPA, b: FatturaPA): string[] {
  const out: string[] = [];
  if (!sameCode(a.documentType, b.documentType)) out.push('TipoDocumento');
  if (!sameText(a.number, b.number)) out.push('Numero');
  if (a.date !== b.date) out.push('Data');
  if (!sameAmount(a.total, b.total)) out.push('ImportoTotaleDocumento');
  if (!sameCode(a.supplier.country, b.supplier.country) || !sameCode(a.supplier.vat, b.supplier.vat)) out.push('CedentePrestatore IdFiscaleIVA');
  if (!sameCode(a.supplier.fiscalCode, b.supplier.fiscalCode)) out.push('CedentePrestatore CodiceFiscale');
  if (!sameCode(a.client.country, b.client.country) || !sameCode(a.client.vat, b.client.vat)) out.push('CessionarioCommittente IdFiscaleIVA');
  if (!sameCode(a.client.fiscalCode, b.client.fiscalCode)) out.push('CessionarioCommittente CodiceFiscale');
  if (a.lines.length !== b.lines.length) out.push('DettaglioLinee');
  else {
    if (a.lines.some((l, i) => !sameText(l.description, b.lines[i]!.description))) out.push('Descrizione');
    if (a.lines.some((l, i) => !sameAmount(l.totalPrice, b.lines[i]!.totalPrice))) out.push('PrezzoTotale');
  }
  return out;
}

/** The same invoice: an earlier send of it, whatever the intermediary did to its transmission data. */
export function sameInvoiceContent(a: FatturaPA, b: FatturaPA): boolean {
  return contentDifferences(a, b).length === 0;
}

// ---------------------------------------------------------------------------------------------
// What the intermediary changed (element names only)
// ---------------------------------------------------------------------------------------------

const DATI_TRASMISSIONE = 'FatturaElettronicaHeader/DatiTrasmissione';

/** The DatiTrasmissione elements datiTrasmissioneDiff reports, in order. */
export const DATI_TRASMISSIONE_ELEMENTS = ['IdTrasmittente', 'ProgressivoInvio', 'FormatoTrasmissione', 'CodiceDestinatario', 'PECDestinatario', 'ContattiTrasmittente'] as const;
export type DatiTrasmissioneElement = (typeof DATI_TRASMISSIONE_ELEMENTS)[number];

/** Elements the intermediary must not add (the issuer: a third party issuing on his behalf). */
export const ISSUER_ELEMENTS = ['SoggettoEmittente', 'TerzoIntermediarioOSoggettoEmittente'] as const;

/** unchanged (the same, or absent from both), changed, added or removed. */
export type ElementChange = 'unchanged' | 'changed' | 'added' | 'removed';

const docOf = (x: XmlDoc | ParsedInvoice): XmlDoc => ('doc' in x ? x.doc : x);

/** Each text element at or below `prefix` as "relative path=text", in document order. */
function textsBelow(doc: XmlDoc, prefix: string): string[] {
  return doc.elements
    .filter((e) => e.text !== null && (e.path === prefix || e.path.startsWith(`${prefix}/`)))
    .map((e) => `${e.path.slice(prefix.length)}=${cleanText(e.text ?? '')}`);
}

function present(doc: XmlDoc, path: string): boolean {
  return doc.elements.some((e) => e.path === path);
}

function change(sent: XmlDoc, transmitted: XmlDoc, path: string): ElementChange {
  const was = present(sent, path);
  const is = present(transmitted, path);
  if (!was && !is) return 'unchanged';
  if (!was) return 'added';
  if (!is) return 'removed';
  return textsBelow(sent, path).join('\n') === textsBelow(transmitted, path).join('\n') ? 'unchanged' : 'changed';
}

/** Each DatiTrasmissione element of DATI_TRASMISSIONE_ELEMENTS: what the intermediary did to it. */
export function datiTrasmissioneDiff(sent: XmlDoc | ParsedInvoice, transmitted: XmlDoc | ParsedInvoice): Record<DatiTrasmissioneElement, ElementChange> {
  const a = docOf(sent);
  const b = docOf(transmitted);
  return Object.fromEntries(DATI_TRASMISSIONE_ELEMENTS.map((name) => [name, change(a, b, `${DATI_TRASMISSIONE}/${name}`)])) as Record<DatiTrasmissioneElement, ElementChange>;
}

/** Each element's texts by path, outside DatiTrasmissione (the signature is never among the elements). */
function outsideTexts(doc: XmlDoc): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of doc.elements) {
    if (e.path === DATI_TRASMISSIONE || e.path.startsWith(`${DATI_TRASMISSIONE}/`)) continue;
    const list = out.get(e.path) ?? [];
    list.push(e.text === null ? '' : cleanText(e.text));
    out.set(e.path, list);
  }
  return out;
}

/** The root's attributes but its namespace declarations (a signature brings its own). */
function rootAttributes(doc: XmlDoc): Map<string, string> {
  return new Map(Object.entries(doc.root.attributes).filter(([k]) => k !== 'xmlns' && !k.startsWith('xmlns:')));
}

/**
 * The elements outside DatiTrasmissione whose value, presence or count differs (their names: the last
 * path segment, and "FatturaElettronica@<attribute>" for the root's attributes), in document order of
 * the sent file, then the added ones; [] when nothing changed there.
 */
export function outsideDiff(sent: XmlDoc | ParsedInvoice, transmitted: XmlDoc | ParsedInvoice): string[] {
  const a = docOf(sent);
  const b = docOf(transmitted);
  const ta = outsideTexts(a);
  const tb = outsideTexts(b);
  const changed: string[] = [];
  const add = (path: string): void => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!changed.includes(name)) changed.push(name);
  };
  for (const [path, values] of ta) if (JSON.stringify(values) !== JSON.stringify(tb.get(path) ?? [])) add(path);
  for (const path of tb.keys()) if (!ta.has(path)) add(path);
  if (a.root.name.slice(a.root.name.indexOf(':') + 1) !== b.root.name.slice(b.root.name.indexOf(':') + 1)) changed.push('FatturaElettronica');
  const ra = rootAttributes(a);
  const rb = rootAttributes(b);
  for (const key of new Set([...ra.keys(), ...rb.keys()])) if (ra.get(key) !== rb.get(key)) changed.push(`FatturaElettronica@${key}`);
  return changed;
}

/** SoggettoEmittente or TerzoIntermediarioOSoggettoEmittente in the transmitted header but not in the sent one. */
export function addedIssuerElements(sent: XmlDoc | ParsedInvoice, transmitted: XmlDoc | ParsedInvoice): string[] {
  const a = docOf(sent);
  const b = docOf(transmitted);
  return ISSUER_ELEMENTS.filter((name) => {
    const path = `FatturaElettronicaHeader/${name}`;
    return present(b, path) && !present(a, path);
  });
}

/** An element's whole span in its file: from its start tag's "<" to its end tag's ">". */
export function elementSpan(doc: XmlDoc, el: XmlElement): { start: number; end: number } {
  const start = doc.source.lastIndexOf('<', el.contentStart - 1);
  const end = el.selfClosed ? el.contentStart : doc.source.indexOf('>', el.contentEnd) + 1;
  return { start, end };
}
