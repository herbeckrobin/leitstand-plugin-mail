import { describe, expect, test } from 'bun:test';
import { ImapVerbindung, type ImapLike } from '../imap.ts';
import { baueKonten } from '../konten.ts';
import { ImapZeit, leseSysctl, leseZeitlimitMs, schlafImFenster, stoerungen, StoerungsPuffer, werkzeugKontext, type Schlafzeiten, type StoerungsMeldung, type ZeitOrt } from '../imapzeit.ts';
import { lokaleWerkzeuge } from '../server.ts';
import { MailTakt } from '../takt.ts';
import { mailWerkzeuge } from '../werkzeuge.ts';

/** IMAP-Attrappe, die nicht antwortet: connect, list und search hängen, wenn der Schalter gesetzt ist. */
class Stumm {
  usable = true;
  verbunden = 0;
  zu = 0;
  hängt = { connect: false, list: false, search: false, fetch: false };
  async connect() {
    this.verbunden++;
    if (this.hängt.connect) await new Promise(() => {});
  }
  async logout() {
    this.usable = false;
  }
  close() {
    this.zu++;
    this.usable = false;
  }
  async list() {
    if (this.hängt.list) await new Promise(() => {});
    return [{ path: 'INBOX' }];
  }
  async search() {
    if (this.hängt.search) await new Promise(() => {});
    return [1];
  }
  async *fetch() {
    if (this.hängt.fetch) await new Promise(() => {});
    yield { uid: 1 };
  }
}

function ort(extra: Partial<ZeitOrt> = {}, limitMs = 40) {
  const buchungen: StoerungsMeldung[] = [];
  const logs: string[] = [];
  const o: ZeitOrt = { limitMs: () => limitMs, jetzt: () => Date.now(), schlaf: () => null, melde: (m) => buchungen.push(m), log: (z) => logs.push(z), ...extra };
  return { o, buchungen, logs };
}

describe('Einstellung imap_zeitlimit_sek', () => {
  test('Vorgabe 60 s, Wert aus der Umgebung, Unsinn fällt auf die Vorgabe zurück', () => {
    expect(leseZeitlimitMs({})).toBe(60_000);
    expect(leseZeitlimitMs({ PLUGIN_IMAP_ZEITLIMIT_SEK: '15' })).toBe(15_000);
    expect(leseZeitlimitMs({ PLUGIN_IMAP_ZEITLIMIT_SEK: 'abc' })).toBe(60_000);
    expect(leseZeitlimitMs({ PLUGIN_IMAP_ZEITLIMIT_SEK: '0' })).toBe(60_000);
    expect(leseZeitlimitMs({ PLUGIN_IMAP_ZEITLIMIT_SEK: '1' })).toBe(5_000);
    expect(leseZeitlimitMs({ PLUGIN_IMAP_ZEITLIMIT_SEK: '99999' })).toBe(3_600_000);
  });

  test('wirkt: ohne eigenen Ort liest baueKonten die Grenze aus der Umgebung (5 s, das Minimum)', async () => {
    const d = new Stumm();
    d.hängt.search = true;
    const t = Date.now();
    const env = { PLUGIN_KONTEN: JSON.stringify([{ name: 'privat', host: 'h', benutzer: 'a' }]), PLUGIN_PASSWOERTER: JSON.stringify({ privat: 'x' }), PLUGIN_IMAP_ZEITLIMIT_SEK: '5' };
    const k = baueKonten(env, () => d as unknown as ImapLike)[0]!;
    await expect(k.verbindung.mit((c) => c.search({ all: true }, { uid: true }))).rejects.toThrow('nach 5 s');
    const dauer = Date.now() - t;
    expect(dauer).toBeGreaterThanOrEqual(4900);
    expect(dauer).toBeLessThan(8000);
    expect(d.zu).toBe(1);
    stoerungen.nimm();
  }, 15_000);
});

describe('Zeitlimit', () => {
  test('Befehl ohne Antwort: Abbruch nach der Grenze, Verbindung zu, Störung gebucht, Fehler nennt Werkzeug, Operation, Grenze', async () => {
    const doppel: Stumm[] = [];
    const { o, buchungen } = ort();
    doppel.push(new Stumm());
    doppel[0]!.hängt.search = true;
    const vv = new ImapVerbindung(() => doppel[0] as unknown as ImapLike, undefined, new ImapZeit(o, 'privat'));
    const t = Date.now();
    const f = await werkzeugKontext
      .run('mail_verschieben', () => vv.mit((c) => c.search({ all: true }, { uid: true })))
      .then(() => null, (e: Error) => e);
    expect(f?.message).toContain('mail_verschieben');
    expect(f?.message).toContain('Befehl search');
    expect(f?.message).toContain('imap_zeitlimit_sek');
    expect(Date.now() - t).toBeLessThan(1000);
    expect(doppel[0]!.zu).toBe(1);
    expect(buchungen).toHaveLength(1);
    expect(buchungen[0]!.stelle).toBe('mail.imap');
    expect(buchungen[0]!.text).toContain('mail_verschieben');
  });

  test('der nächste Aufruf verbindet neu und läuft', async () => {
    const doppel: Stumm[] = [];
    const { o } = ort();
    const v = new ImapVerbindung(() => (doppel.push(new Stumm()), doppel.at(-1) as unknown as ImapLike), undefined, new ImapZeit(o, 'privat'));
    await v.mit(async () => {});
    doppel[0]!.hängt.list = true;
    await expect(v.mit((c) => c.list())).rejects.toThrow('Befehl list');
    expect(doppel).toHaveLength(1);
    const r = await v.mit((c) => c.list());
    expect(doppel).toHaveLength(2);
    expect(r).toEqual([{ path: 'INBOX' }]);
  });

  test('Verbinden ohne Antwort bricht ab', async () => {
    const doppel: Stumm[] = [];
    const { o, buchungen } = ort();
    const v = new ImapVerbindung(() => {
      const s = new Stumm();
      s.hängt.connect = true;
      doppel.push(s);
      return s as unknown as ImapLike;
    }, undefined, new ImapZeit(o, 'privat'));
    await expect(v.mit(async () => 1)).rejects.toThrow('Verbinden');
    expect(doppel[0]!.zu).toBe(1);
    expect(buchungen).toHaveLength(1);
  });

  test('Abholen ohne Antwort bricht ab', async () => {
    const doppel: Stumm[] = [];
    const { o } = ort();
    const v = new ImapVerbindung(() => (doppel.push(new Stumm()), doppel.at(-1) as unknown as ImapLike), undefined, new ImapZeit(o, 'privat'));
    await v.mit(async () => {});
    doppel[0]!.hängt.fetch = true;
    await expect(
      v.mit(async (c) => {
        for await (const _ of c.fetch([1], { uid: true }, { uid: true })) void _;
      }),
    ).rejects.toThrow('Abholen');
  });

  test('schnelle Operationen laufen unverändert durch, ohne Störung', async () => {
    const doppel: Stumm[] = [];
    const { o, buchungen } = ort();
    const v = new ImapVerbindung(() => (doppel.push(new Stumm()), doppel.at(-1) as unknown as ImapLike), undefined, new ImapZeit(o, 'privat'));
    const n: unknown[] = [];
    await v.mit(async (c) => {
      expect(c.usable).toBe(true);
      expect(await c.search({ all: true }, { uid: true })).toEqual([1]);
      for await (const m of c.fetch([1], { uid: true }, { uid: true })) n.push(m);
    });
    expect(n).toEqual([{ uid: 1 }]);
    expect(buchungen).toEqual([]);
  });

  test('Werkzeug: Fehler nennt den Werkzeugnamen über mailWerkzeuge', async () => {
    const d = new Stumm();
    d.hängt.list = true;
    const { o } = ort();
    const konten = baueKonten({ PLUGIN_KONTEN: JSON.stringify([{ name: 'privat', host: 'h', benutzer: 'a' }]), PLUGIN_PASSWOERTER: JSON.stringify({ privat: 'x' }) }, () => d as unknown as ImapLike, o);
    const defs = lokaleWerkzeuge(mailWerkzeuge({ konten: () => konten }));
    const w = defs.find((x) => x.name === 'posteingang')!;
    await expect(w.aufruf({}, { session: 't' })).rejects.toThrow('mail_posteingang');
  });
});

describe('Schlaf', () => {
  const MIN = 60_000;
  test('sysctl-Ausgabe: sec und usec, sec 0 heißt nie', () => {
    const z = leseSysctl('{ sec = 1796112000, usec = 123456 } Tue Dec  1 09:00:00 2026\n{ sec = 1796112600, usec = 500000 } Tue Dec  1 09:10:00 2026\n');
    expect(z).toEqual({ schlaf: 1796112000123, wach: 1796112600500 });
    expect(leseSysctl('{ sec = 0, usec = 0 } Thu Jan  1 01:00:00 1970\n{ sec = 0, usec = 0 } x')).toEqual({ schlaf: null, wach: null });
    expect(leseSysctl('Müll')).toEqual({ schlaf: null, wach: null });
  });

  test('Rechnung wie im Kern', () => {
    const von = 1_000_000;
    const bis = von + 20 * MIN;
    const z = (schlaf: number | null, wach: number | null): Schlafzeiten => ({ schlaf, wach });
    expect(schlafImFenster(z(von + MIN, von + 11 * MIN), von, bis)).toBe(10 * MIN);
    expect(schlafImFenster(z(von - 5 * MIN, von + 3 * MIN), von, bis)).toBe(3 * MIN);
    expect(schlafImFenster(z(von + 5 * MIN, von + 5 * MIN + 4000), von, bis)).toBe(0);
    expect(schlafImFenster(z(von, von - 1), von, bis)).toBe(0);
    expect(schlafImFenster(z(von, bis + 1), von, bis)).toBe(0);
    expect(schlafImFenster(z(null, von + 10 * MIN), von, bis)).toBe(10 * MIN);
    expect(schlafImFenster(z(von + 15 * MIN, von + 10 * MIN), von, bis)).toBe(10 * MIN);
    expect(schlafImFenster(z(null, null), von, bis)).toBe(0);
  });

  test('Abbruch während der Mac schlief: keine Störung, eine Logzeile, der Aufrufer sieht den Fehler', async () => {
    // Grenze 30 ms, die eingespeiste Uhr springt von 0 auf 720 s, der Mac wachte bei 719,99 s: ohne Schlaf bleiben 10 ms, unter der Grenze.
    const w = [0, 720_000];
    const { o, buchungen, logs } = ort({ limitMs: () => 30, jetzt: () => w.shift() ?? 720_000, schlaf: () => ({ schlaf: null, wach: 719_990 }) });
    const e = await new ImapZeit(o, 'privat').lauf('Befehl list', () => new Promise<never>(() => {}), () => {}).catch((x: Error) => x);
    expect(e.message).toContain('Mac schlief');
    expect(buchungen).toEqual([]);
    expect(logs.some((l) => l.includes('schlief der Mac'))).toBe(true);
  });

  test('Schlaf, aber auch ohne Schlaf über der Grenze: Störung', async () => {
    const w = [0, 720_000];
    const { o, buchungen } = ort({ limitMs: () => 30, jetzt: () => w.shift() ?? 720_000, schlaf: () => ({ schlaf: 1000, wach: 60_000 }) });
    await new ImapZeit(o, 'privat').lauf('Befehl list', () => new Promise<never>(() => {}), () => {}).catch(() => {});
    expect(buchungen).toHaveLength(1);
  });

  test('sysctl nicht lesbar: gebucht wie ohne Schlaf', async () => {
    const { o, buchungen } = ort({ schlaf: () => null });
    await new ImapZeit(o, 'privat').lauf('Befehl list', () => new Promise<never>(() => {}), () => {}).catch(() => {});
    expect(buchungen).toHaveLength(1);
  });

  test('sysctl wird nur bei einem Abbruch gefragt', async () => {
    let n = 0;
    const { o } = ort({ schlaf: () => (n++, null) });
    await new ImapZeit(o, 'privat').lauf('Befehl list', async () => 1, () => {});
    expect(n).toBe(0);
  });
});

describe('Störung kommt über den Takt', () => {
  test('der Puffer gibt jede Meldung einmal ab, doppelte Texte zählen einmal', () => {
    const p = new StoerungsPuffer();
    p.buche({ stelle: 'mail.imap', text: 'a' });
    p.buche({ stelle: 'mail.imap', text: 'a' });
    p.buche({ stelle: 'mail.imap', text: 'b' });
    expect(p.nimm()).toHaveLength(2);
    expect(p.nimm()).toEqual([]);
  });

  test('MailTakt macht aus der Meldung die Aktion stoerung', async () => {
    const p = new StoerungsPuffer();
    p.buche({ stelle: 'mail.imap', text: 'mail_verschieben: Befehl messageMove nach 60 s abgebrochen' });
    const takt = new MailTakt({
      daten: '/nonexistent-takt-daten',
      signal: { melde: () => {}, meldeAlt: () => {} } as never,
      klappe: { zu: false },
      rufe: async () => ({}),
      konten: () => [],
      triage: () => ({ an: false, taktMin: 10 }),
      log: () => {},
      stoerungen: () => p.nimm(),
    });
    const r = await takt.lauf({ jetzt: new Date().toISOString() });
    expect(r.aktionen).toEqual([{ art: 'stoerung', stelle: 'mail.imap', text: 'mail_verschieben: Befehl messageMove nach 60 s abgebrochen' }]);
    expect((await takt.lauf({ jetzt: new Date().toISOString() })).aktionen).toEqual([]);
  });
});
