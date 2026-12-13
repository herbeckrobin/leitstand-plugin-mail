import { describe, expect, test } from 'bun:test';
import type { ImapLike } from '../imap.ts';
import { sichtPruefung } from '../server.ts';
import { Waechter, type ImapClient } from '../waechter.ts';
import type { Konto } from '../werkzeuge.ts';

// A-3055: mail.neu geht erst raus, wenn der Lesepfad der Werkzeuge die Mail liefert. IMAP nur als Attrappe.

class Doppel implements ImapClient {
  usable = true;
  uidNext = 5;
  private h: Record<string, (() => void)[]> = {};
  async connect() {}
  async list() {
    return [{ path: 'INBOX' }];
  }
  async mailboxOpen() {}
  async status() {
    return { uidNext: this.uidNext, uidValidity: 1 };
  }
  on(e: 'exists' | 'close' | 'error', f: (...a: unknown[]) => void) {
    (this.h[e] ??= []).push(f);
  }
  ausloesen(e: string) {
    for (const f of this.h[e] ?? []) f();
  }
  async logout() {
    this.usable = false;
  }
}

const warte = async (bis: () => boolean, ms = 2000): Promise<void> => {
  const t = Date.now();
  while (!bis() && Date.now() - t < ms) await Bun.sleep(5);
  if (!bis()) throw new Error('Zeitüberschreitung im Test');
};

const baue = (d: Doppel, sichtbar: (pfad: string, ab: number, bis: number) => Promise<boolean>, ereignisse: string[]) => {
  const w = new Waechter({
    neuerClient: () => d,
    melde: (n) => ereignisse.push(`melde ${n.anzahl}`),
    zustand: (z) => z.art === 'verbunden' && ereignisse.push('verbunden'),
    sentMs: 3600_000,
    backoffMinMs: 5,
    sichtMs: 5,
    sichtVersuche: 3,
    sichtbar: async (p, a, b) => {
      ereignisse.push(`sicht ${a}-${b}`);
      return sichtbar(p, a, b);
    },
  });
  w.start();
  return w;
};

describe('mail.neu erst bei lesbarer Mail (A-3055)', () => {
  test('meldet erst, wenn der Lesepfad die UID liefert, davor kein Signal', async () => {
    const d = new Doppel();
    const ev: string[] = [];
    let sichtbar = false;
    const w = baue(d, async () => sichtbar, ev);
    await warte(() => ev.includes('verbunden'));
    d.uidNext = 6;
    d.ausloesen('exists');
    await warte(() => ev.filter((e) => e.startsWith('sicht')).length >= 3);
    expect(ev.some((e) => e.startsWith('melde'))).toBe(false);
    // Nächster Abgleich (neues EXISTS), jetzt ist die Mail lesbar: gezählt wird genau einmal.
    sichtbar = true;
    d.ausloesen('exists');
    await warte(() => ev.some((e) => e.startsWith('melde')));
    expect(ev.filter((e) => e.startsWith('melde'))).toEqual(['melde 1']);
    expect(ev.lastIndexOf('sicht 5-6')).toBeLessThan(ev.indexOf('melde 1'));
    await w.stop();
  });

  test('wird die Mail innerhalb der Versuche lesbar, geht die Meldung im selben Abgleich raus', async () => {
    const d = new Doppel();
    const ev: string[] = [];
    let n = 0;
    const w = baue(d, async () => ++n >= 2, ev);
    await warte(() => ev.includes('verbunden'));
    d.uidNext = 7;
    d.ausloesen('exists');
    await warte(() => ev.includes('melde 2'));
    expect(ev.indexOf('sicht 5-7')).toBeLessThan(ev.indexOf('melde 2'));
    await w.stop();
  });

  test('wirft der Lesepfad, zählt das als nicht sichtbar und nichts geht raus', async () => {
    const d = new Doppel();
    const ev: string[] = [];
    const w = baue(d, async () => Promise.reject(new Error('weg')), ev);
    await warte(() => ev.includes('verbunden'));
    d.uidNext = 6;
    d.ausloesen('exists');
    await warte(() => ev.filter((e) => e.startsWith('sicht')).length >= 3);
    await Bun.sleep(30);
    expect(ev.some((e) => e.startsWith('melde'))).toBe(false);
    await w.stop();
  });
});

describe('sichtPruefung über die Verbindung der Werkzeuge', () => {
  const konto = (uidNext: number, uids: number[]): Konto => {
    const c = {
      usable: true,
      status: async () => ({ uidNext, uidValidity: 1 }),
      getMailboxLock: async () => ({ release() {} }),
      fetch: async function* () {
        for (const uid of uids) yield { uid };
      },
    } as unknown as ImapLike;
    return { name: 'privat', verbindung: { mit: <T>(f: (c: ImapLike) => Promise<T>) => f(c) } } as unknown as Konto;
  };

  test('sichtbar nur mit UIDNEXT und UID im Bereich, die letzte ältere Mail zählt nicht', async () => {
    expect(await sichtPruefung(() => [konto(6, [5])])('privat', 'INBOX', 5, 6)).toBe(true);
    // n:* liefert immer die letzte Mail, auch wenn ihre UID unter n liegt
    expect(await sichtPruefung(() => [konto(6, [4])])('privat', 'INBOX', 5, 6)).toBe(false);
    // Lesesitzung kennt UIDNEXT noch nicht
    expect(await sichtPruefung(() => [konto(5, [5])])('privat', 'INBOX', 5, 6)).toBe(false);
    expect(await sichtPruefung(() => [])('privat', 'INBOX', 5, 6)).toBe(false);
  });
});
