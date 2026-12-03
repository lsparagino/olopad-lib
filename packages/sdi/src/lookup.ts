// Before sending an invoice again, look for an earlier send of it: an answer can be lost after the
// intermediary took the invoice (a timeout, a dropped connection, a 5xx), and SdI then refuses the
// second one as a duplicate (00404), or worse, the client gets it twice. These helpers pick the
// candidates out of the intermediary's list (SdiProvider.find); the caller then compares each
// candidate's transmitted file with its own (./compare.ts: transmittedInvoice, sameInvoiceContent)
// and adopts a match instead of sending.

import type { SdiInvoice } from './provider.js';

/** SdI's states, as SdiInvoice.sdiStatus gives them. */
export const SDI_STATUSES = ['BOOKED', 'SENT', 'DELIVERED', 'NOT_DELIVERED', 'RECEIVED', 'ACCEPTED', 'REJECTED', 'TERMS_EXPIRED', 'ERROR'] as const;
export type SdiStatus = (typeof SDI_STATUSES)[number];

export function isSdiStatus(value: unknown): value is SdiStatus {
  return typeof value === 'string' && (SDI_STATUSES as readonly string[]).includes(value);
}

/** SdI's scarto 00404: a duplicate of an invoice it already has (by its words). */
export function isDuplicateRejection(sdiMessage: string | null | undefined): boolean {
  return typeof sdiMessage === 'string' && (/(?:^|\D)00404(?:\D|$)/.test(sdiMessage) || /duplicat/i.test(sdiMessage));
}

/** A fiscal id as digits: "IT01234567890" and "01234567890" are the same sender. */
export function fiscalDigits(id: string): string {
  return id.replace(/^IT(?=\d{11}$)/i, '');
}

/** An earlier transmission SdI refused (its scarto) or the intermediary couldn't make: the one a redo replaces. */
export function isRefusedTransmission(inv: Pick<SdiInvoice, 'sdiStatus' | 'failed'>): boolean {
  return inv.sdiStatus?.toUpperCase() === 'ERROR' || inv.failed;
}

/**
 * The lookup's candidates: the intermediary's transmissions that may be an earlier send of this one.
 * The same number and date exactly, outgoing, the sender's fiscal id (11 digits): a field it leaves
 * out (the number, the date, the sender, the direction) counts as a match, since one left out could
 * be sent again. Never send past a candidate: its transmitted XML decides (./compare.ts), and one
 * whose file can't be read back may be adopted only when the intermediary gives its number and date
 * (`isIdentified`); otherwise stop and have a person check. Refused transmissions are left out,
 * unless `keepRefused` (when recovering a send of your own, whatever became of it). One invoice per
 * id: an intermediary that lists one twice (a row per update, a page that slid) still has one.
 */
export function earlierSends(list: readonly SdiInvoice[], q: { fiscalId: string; number: string; date: string }, opts: { keepRefused?: boolean } = {}): SdiInvoice[] {
  const seen = new Set<string>();
  return list
    .filter(
      (inv) =>
        (inv.documentNumber === null || inv.documentNumber === q.number) &&
        (inv.issueDate === null || inv.issueDate === q.date) &&
        (inv.direction === null || inv.direction.toLowerCase() === 'outgoing') &&
        (inv.fiscalId === null || fiscalDigits(inv.fiscalId) === q.fiscalId) &&
        (opts.keepRefused === true || !isRefusedTransmission(inv)),
    )
    .filter((inv) => !seen.has(inv.id) && Boolean(seen.add(inv.id)));
}

/** Listed with its number and date, as the intermediary gives them: an invoice it identifies as one of this number and date. */
export function isIdentified(inv: Pick<SdiInvoice, 'documentNumber' | 'issueDate'>): boolean {
  return inv.documentNumber !== null && inv.issueDate !== null;
}
