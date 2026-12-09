import { describe, expect, test } from 'bun:test';
import { ImapVerbindung, type ImapLike } from '../imap.ts';
import { teileKonten, VerbindungsZaehler } from '../konten.ts';

// A-3006: eine IMAP-Verbindung je Konto, nicht je Werkzeugaufruf. Keine echten IMAP-Aufrufe, die Fabrik liefert Attrappen.

class Attrappe {
  usable = true;
  logouts = 0;
  closes = 0;
  async connect() {}
  async logout() {
    this.logouts++;
    this.usable = false;
  }
  close() {
    this.closes++;
    this.usable = false;
  }
  async list() {
    return [{ path: 'INBOX' }];
  }
}

function aufbau() {
  const clients: Attrappe[] = [];
  const fabrik = () => {
    const c = new Attrappe();
    clients.push(c);
    return c as unknown as ImapLike;
  };
  const env = (pass = 'x', extra: Record<string, string> = {}) => ({ PLUGIN_KONTEN: JSON.stringify([{ name: 'privat', host: 'h', benutzer: 'a' }]), PLUGIN_PASSWOERTER: JSON.stringify({ privat: pass }), ...extra });
  return { clients, fabrik, env };
}

describe('Konten teilen', () => {
  test('10 Aufrufe hintereinander auf einem Konto öffnen genau eine Verbindung', async () => {
    const { clients, fabrik, env } = aufbau();
    const konten = teileKonten(env(), fabrik);
    for (let i = 0; i < 10; i++) {
      const k = konten().find((x) => x.name === 'privat')!;
      await k.verbindung.mit((c) => c.list());
    }
    expect(clients.length).toBe(1);
    expect(konten()).toBe(konten());
  });

  test('geänderte Einstellung baut neu und schließt die alten Verbindungen', async () => {
    const { clients, fabrik } = aufbau();
    const umgebung: Record<string, string | undefined> = aufbau().env('alt');
    const konten = teileKonten(umgebung, fabrik);
    await konten()[0]!.verbindung.mit((c) => c.list());
    expect(clients.length).toBe(1);

    umgebung.PLUGIN_PASSWOERTER = JSON.stringify({ privat: 'neu' });
    const neu = konten();
    await neu[0]!.verbindung.mit((c) => c.list());
    expect(clients.length).toBe(2);
    expect(clients[0]!.usable).toBe(false);
    expect(clients[0]!.logouts).toBe(1);
    expect(clients[1]!.usable).toBe(true);
  });

  test('auch eine geänderte Signatur oder ein anderes Zeitlimit baut neu, eine fremde Variable nicht', () => {
    const { fabrik, env } = aufbau();
    const umgebung: Record<string, string | undefined> = env();
    const konten = teileKonten(umgebung, fabrik);
    const a = konten();
    umgebung.PLUGIN_DATEN = '/irgendwo';
    expect(konten()).toBe(a);
    umgebung.PLUGIN_SIGNATUR_TEXT = 'Gruß';
    const b = konten();
    expect(b).not.toBe(a);
    umgebung.PLUGIN_IMAP_ZEITLIMIT_SEK = '10';
    expect(konten()).not.toBe(b);
  });

  test('der Neubau wartet auf die laufende Operation, bevor er die alte Verbindung schließt', async () => {
    const { clients, fabrik } = aufbau();
    const umgebung: Record<string, string | undefined> = aufbau().env('alt');
    const konten = teileKonten(umgebung, fabrik);
    let frei!: () => void;
    const haelt = new Promise<void>((r) => (frei = r));
    const lauf = konten()[0]!.verbindung.mit(async (c) => {
      await haelt;
      return c.list();
    });
    await Promise.resolve();
    umgebung.PLUGIN_PASSWOERTER = JSON.stringify({ privat: 'neu' });
    konten();
    await new Promise((r) => setTimeout(r, 5));
    expect(clients[0]!.logouts).toBe(0);
    frei();
    await lauf;
    await new Promise((r) => setTimeout(r, 5));
    expect(clients[0]!.logouts).toBe(1);
  });
});

describe('Nicht nutzbare Clients werden geschlossen', () => {
  test('schliesse() ruft bei einem nicht mehr nutzbaren Client close()', async () => {
    const c = new Attrappe();
    const v = new ImapVerbindung(() => c as unknown as ImapLike);
    await v.mit(async () => {});
    c.usable = false;
    await v.schliesse();
    expect(c.closes).toBe(1);
    expect(c.logouts).toBe(0);
  });

  test('verbunden() schließt den toten Client, bevor es einen neuen holt', async () => {
    const alle: Attrappe[] = [];
    const v = new ImapVerbindung(() => {
      const c = new Attrappe();
      alle.push(c);
      return c as unknown as ImapLike;
    });
    await v.mit(async () => {});
    alle[0]!.usable = false;
    await v.mit(async () => {});
    expect(alle.length).toBe(2);
    expect(alle[0]!.closes).toBe(1);
    expect(alle[1]!.closes).toBe(0);
  });

  test('ein nutzbarer Client geht weiter per logout zu, ohne close()', async () => {
    const c = new Attrappe();
    const v = new ImapVerbindung(() => c as unknown as ImapLike);
    await v.mit(async () => {});
    await v.schliesse();
    expect(c.logouts).toBe(1);
    expect(c.closes).toBe(0);
  });
});

describe('Diagnose im Log', () => {
  test('Öffnen und Schließen nennen Konto und Zahl der offenen Clients, nie Zugangsdaten', async () => {
    const { fabrik, env } = aufbau();
    const zeilen: string[] = [];
    const konten = teileKonten(env('geheim123'), fabrik, new VerbindungsZaehler((z) => zeilen.push(z)));
    const k = konten()[0]!;
    await k.verbindung.mit((c) => c.list());
    await k.verbindung.mit((c) => c.list());
    expect(zeilen).toEqual(['IMAP privat: Verbindung geöffnet, 1 offene Clients des Plugins']);
    await k.verbindung.schliesse();
    expect(zeilen[1]).toBe('IMAP privat: Verbindung geschlossen, 0 offene Clients des Plugins');
    expect(zeilen.join('\n')).not.toContain('geheim123');
  });

  test('ein toter Client wird nicht doppelt gezählt', async () => {
    const alle: Attrappe[] = [];
    const zeilen: string[] = [];
    const z = new VerbindungsZaehler((s) => zeilen.push(s));
    const v = new ImapVerbindung(
      () => {
        const c = new Attrappe();
        alle.push(c);
        return c as unknown as ImapLike;
      },
      undefined,
      null,
      z.fuer('privat'),
    );
    await v.mit(async () => {});
    alle[0]!.usable = false;
    await v.mit(async () => {});
    await v.schliesse();
    expect(z.offen).toBe(0);
    expect(zeilen.filter((s) => s.includes('geöffnet')).length).toBe(2);
    expect(zeilen.filter((s) => s.includes('geschlossen')).length).toBe(2);
  });
});
