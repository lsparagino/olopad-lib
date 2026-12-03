// The lookup's candidates: which of the intermediary's transmissions may be an earlier send of an invoice.

import { describe, expect, it } from 'vitest';
import { earlierSends, isDuplicateRejection, isIdentified, isRefusedTransmission } from './lookup.js';
import type { SdiInvoice } from './provider.js';

const inv = (over: Partial<SdiInvoice> = {}): SdiInvoice => ({
  id: 'inv-1',
  direction: 'outgoing',
  fiscalId: '01234567890',
  documentNumber: '12/2026',
  issueDate: '2026-10-31',
  sdiStatus: 'SENT',
  failed: false,
  sdiId: null,
  sdiFileName: null,
  sdiMessage: null,
  sdiAt: null,
  remoteMessage: null,
  ...over,
});

describe("the lookup's candidates", () => {
  it('the same number and date exactly, outgoing, the sender (with or without "IT"); refused transmissions left out', () => {
    const q = { fiscalId: '01234567890', number: '12/2026', date: '2026-10-31' };
    const list = [
      inv({ id: 'a' }),
      inv({ id: 'b', fiscalId: 'IT01234567890' }),
      inv({ id: 'c', fiscalId: null, direction: null }),
      inv({ id: 'd', documentNumber: '12/2026 ' }),
      inv({ id: 'e', issueDate: '2026-10-30' }),
      inv({ id: 'f', direction: 'incoming' }),
      inv({ id: 'g', fiscalId: '09876543210' }),
      inv({ id: 'h', sdiStatus: 'ERROR' }),
      inv({ id: 'i', failed: true, sdiStatus: 'BOOKED' }),
      inv({ id: 'j', issueDate: '2026-10-31T00:00:00' }),
    ];
    expect(earlierSends(list, q).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    // Recovering a send of your own adopts it whatever became of it: the refused ones stay.
    expect(earlierSends(list, q, { keepRefused: true }).map((x) => x.id)).toEqual(['a', 'b', 'c', 'h', 'i']);
    expect([isRefusedTransmission(inv({ sdiStatus: 'error' })), isRefusedTransmission(inv({ failed: true })), isRefusedTransmission(inv())]).toEqual([true, true, false]);
  });

  it("a number or a date the intermediary doesn't give counts as a match: a candidate more is a comparison more, one left out could be sent again", () => {
    const q = { fiscalId: '01234567890', number: '12/2026', date: '2026-10-31' };
    const list = [
      inv({ id: 'a', documentNumber: null }),
      inv({ id: 'b', issueDate: null }),
      inv({ id: 'c', documentNumber: null, issueDate: null, fiscalId: null, direction: null }),
      inv({ id: 'd', documentNumber: null, issueDate: '2026-10-30' }),
      inv({ id: 'e', documentNumber: '13/2026', issueDate: null }),
    ];
    expect(earlierSends(list, q).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    // Candidates all the same, but not identified: never adopt one whose file can't be read back.
    expect(list.map((x) => isIdentified(x))).toEqual([false, false, false, false, false]);
    expect(isIdentified(inv({ id: 'f' }))).toBe(true);
  });

  it('one invoice per id: a row listed twice, a page that slid, is one candidate; the first row that matches stands', () => {
    const q = { fiscalId: '01234567890', number: '12/2026', date: '2026-10-31' };
    const list = [
      inv({ id: 'a', documentNumber: '13/2026' }),
      inv({ id: 'b' }),
      inv({ id: 'a', documentNumber: null, sdiStatus: 'SENT' }),
      inv({ id: 'b', sdiStatus: 'DELIVERED' }),
      inv({ id: 'c' }),
      inv({ id: 'a', sdiStatus: 'DELIVERED' }),
    ];
    const found = earlierSends(list, q);
    expect(found.map((x) => x.id)).toEqual(['b', 'a', 'c']);
    // A row of an id that doesn't match is no reason to drop a later one that does.
    expect(found[1]).toMatchObject({ id: 'a', documentNumber: null, sdiStatus: 'SENT' });
  });
});


describe('a duplicate scarto', () => {
  it('00404 or "duplicat…" in its words; a 00404 inside a longer number is not', () => {
    expect(isDuplicateRejection('00404 Fattura duplicata')).toBe(true);
    expect(isDuplicateRejection('File duplicato')).toBe(true);
    expect(isDuplicateRejection('Errore 1004041')).toBe(false);
    expect(isDuplicateRejection(null)).toBe(false);
  });
});
