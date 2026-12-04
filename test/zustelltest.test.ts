import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImapLike, ImapNachricht, ImapSuche, Umschlag } from '../imap.ts';
import { MailSignal } from '../signal.ts';
import { MailTakt, type Aktion } from '../takt.ts';
import type { Konto } from '../werkzeuge.ts';
import { sucheZustelltest, ZUSTELLTEST_ABSENDER, ZUSTELLTEST_ORDNER, ZUSTELLTEST_SCHWELLE_H, ZUSTELLTEST_STELLE } from '../zustelltest.ts';

const T0 = Date.parse('2026-12-04T12:00:00+01:00');
const H = 3600_000;
const jetzt = (ms: number): string => new Date(ms).toISOString();

let ordner: string;
beforeEach(() => {
  ordner = mkdtempSync(join(tmpdir(), 'zustelltest-'));
});
afterEach(() => rmSync(ordner, { recursive: true, force: true }));

const BETREFF = 'mail-watch Zustelltest mw0123456789abcdef';
const nachricht = (uid: number, alterH: number, o: { von?: string; betreff?: string } = {}): ImapNachricht => ({
  uid,
  internalDate: new Date(T0 - alterH * H),
  envelope: { from: [{ address: o.von ?? ZUSTELLTEST_ABSENDER }], subject: o.betreff ?? BETREFF } as Umschlag,
});

/** Gmail-Konto mit Fake-IMAP: protokolliert Suchen und Ordnerwahl, gibt die vorgegebenen Nachrichten zurück. */
function fakeKonto(mails: ImapNachricht[], opt: { fehler?: boolean } = {}) {
  const suchen: ImapSuche[] = [];
  const ordnerGewaehlt: string[] = [];
  const client = {
    getMailboxLock: async (pfad: string) => (ordnerGewaehlt.push(pfad), { release: () => {} }),
    search: async (q: ImapSuche) => (suchen.push(q), mails.map((m) => m.uid)),
    fetch: async function* () {
      for (const m of mails) yield m;
    },
  } as unknown as ImapLike;
  const konto = {
    name: 'google',
    nichtBereit: () => null,
    verbindung: {
      mit: async <T>(f: (c: ImapLike) => Promise<T>): Promise<T> => {
        if (opt.fehler) throw new Error('Anmeldung abgelehnt');
        return f(client);
      },
    },
  } as unknown as Konto;
  return { konto, suchen, ordnerGewaehlt };
}

function bau(mails: ImapNachricht[], opt: { fehler?: boolean } = {}) {
  const k = fakeKonto(mails, opt);
  const log: string[] = [];
  const aufrufe: string[] = [];
  const klappe = { zu: false };
  const signal = new MailSignal({ pufferDatei: join(ordner, 'p.json'), nachholStand: join(ordner, 'n.json'), zugeklappt: () => false, zustellen: () => true });
  const takt = new MailTakt({
    daten: ordner,
    signal,
    klappe,
    rufe: async (name) => {
      aufrufe.push(name);
      return { anzahl: 0 };
    },
    konten: () => [],
    triage: () => ({ an: false, taktMin: 10 }),
    log: (z) => log.push(z),
    zustelltest: (j) => sucheZustelltest([k.konto], j),
  });
  return { takt, log, ...k };
}

const stoerungen = (a: Aktion[]) => a.filter((x): x is Extract<Aktion, { art: 'stoerung' }> => x.art === 'stoerung');

describe('Zustelltest', () => {
  test('Testmail 2 h alt: keine Störung, gesucht per FROM und SINCE im Ordner Alle Nachrichten', async () => {
    const { takt, suchen, ordnerGewaehlt } = bau([nachricht(1, 2)]);
    expect(stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen)).toEqual([]);
    expect(ordnerGewaehlt).toEqual([ZUSTELLTEST_ORDNER]);
    expect(suchen.length).toBe(1);
    expect(suchen[0]?.from).toBe(ZUSTELLTEST_ABSENDER);
    expect(suchen[0]?.since).toBeInstanceOf(Date);
    expect(suchen[0]?.all).toBeUndefined();
  });

  test('Testmail 27 h alt: Störung mit Alter in Stunden', async () => {
    const { takt } = bau([nachricht(1, ZUSTELLTEST_SCHWELLE_H + 1)]);
    const s = stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen);
    expect(s.length).toBe(1);
    expect(s[0]?.stelle).toBe(ZUSTELLTEST_STELLE);
    expect(s[0]?.text).toContain('27 Stunden');
  });

  test('jüngste passende Mail zählt, nicht die älteste', async () => {
    const { takt } = bau([nachricht(1, 40), nachricht(2, 2), nachricht(3, 60)]);
    expect(stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen)).toEqual([]);
  });

  test('keine Mail: Störung "keine gefunden"', async () => {
    const { takt } = bau([]);
    const s = stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen);
    expect(s.length).toBe(1);
    expect(s[0]?.text).toContain('keine Testmail');
  });

  test('fremder Absender mit passendem Betreff zählt nicht', async () => {
    const { takt } = bau([nachricht(1, 2, { von: 'jemand@fremd.de' })]);
    expect(stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen).length).toBe(1);
  });

  test('passender Absender mit anderem Betreff zählt nicht', async () => {
    const { takt } = bau([nachricht(1, 2, { betreff: 'Hallo von mail-watch' }), nachricht(2, 2, { betreff: 'mail-watch Zustelltest mwXYZ' }), nachricht(3, 2, { betreff: 'mail-watch Zustelltest mw0123' })]);
    expect(stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen).length).toBe(1);
  });

  test('zweiter Takt innerhalb einer Stunde: keine zweite IMAP-Suche, nach einer Stunde wieder', async () => {
    const { takt, suchen } = bau([nachricht(1, 2)]);
    await takt.lauf({ jetzt: jetzt(T0) });
    await takt.lauf({ jetzt: jetzt(T0 + 30_000) });
    await takt.lauf({ jetzt: jetzt(T0 + 59 * 60_000) });
    expect(suchen.length).toBe(1);
    await takt.lauf({ jetzt: jetzt(T0 + 61 * 60_000) });
    expect(suchen.length).toBe(2);
  });

  test('Stand überlebt einen Neustart: neuer Takt am selben Ordner sucht nicht sofort wieder', async () => {
    const erster = bau([nachricht(1, 2)]);
    await erster.takt.lauf({ jetzt: jetzt(T0) });
    const zweiter = bau([nachricht(1, 2)]);
    await zweiter.takt.lauf({ jetzt: jetzt(T0 + 60_000) });
    expect(zweiter.suchen.length).toBe(0);
  });

  test('IMAP-Fehler: keine Testmail-Störung, nur eine Logzeile ohne Fehlertext', async () => {
    const { takt, log } = bau([], { fehler: true });
    expect(stoerungen((await takt.lauf({ jetzt: jetzt(T0) })).aktionen)).toEqual([]);
    expect(log.join('\n')).toContain('Zustelltest: Error');
    expect(log.join('\n')).not.toContain('abgelehnt');
  });

  test('Klappe zu: keine Prüfung', async () => {
    const { takt, suchen } = bau([]);
    expect((await takt.lauf({ jetzt: jetzt(T0), klappe: { zu: true } })).aktionen).toEqual([]);
    expect(suchen.length).toBe(0);
  });
});
