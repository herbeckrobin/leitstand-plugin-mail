import { spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { WerkzeugFehler } from './typen.ts';

// Zeitlimit für IMAP-Operationen (A-2652). Eine hängende Verbindung hielt Werkzeuge bis zu 17 min fest, weil imapflow ohne
// eigenes Limit wartet. Jede Operation (Verbinden, Befehl, Abholen) hat eine Grenze aus der Einstellung imap_zeitlimit_sek.
// Läuft sie ab, schließt der Aufrufer die Verbindung, der nächste Aufruf verbindet neu, und der Abbruch wird als Störung
// gebucht, es sei denn, der Mac hat in der Zeit geschlafen (dann nur eine Logzeile).

export const ZEITLIMIT_STANDARD_SEK = 60;
const ZEITLIMIT_MIN_SEK = 5;
const ZEITLIMIT_MAX_SEK = 3600;
/** Kürzere Schlafphasen zählen nicht (wie server/schlaf.ts im Kern). */
const SCHLAF_MIN_MS = 5000;
const MAX_STOERUNGEN = 10;

/** Grenze in Millisekunden aus der Einstellung. Fehlt sie oder ist sie Unsinn, gilt die Vorgabe. */
export function leseZeitlimitMs(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.PLUGIN_IMAP_ZEITLIMIT_SEK);
  const sek = Number.isFinite(n) && n > 0 ? Math.min(ZEITLIMIT_MAX_SEK, Math.max(ZEITLIMIT_MIN_SEK, n)) : ZEITLIMIT_STANDARD_SEK;
  return Math.round(sek * 1000);
}

// ------------------------------------------------------------------ Schlaf ----

export interface Schlafzeiten {
  /** Letzter Beginn des Schlafs in ms, null wenn nie. */
  schlaf: number | null;
  /** Letzte Weckzeit in ms, null wenn nie. */
  wach: number | null;
}

/** Ausgabe von `sysctl -n kern.sleeptime kern.waketime`: je Zeile `{ sec = N, usec = M } Datum`, sec 0 heißt nie. */
export function leseSysctl(ausgabe: string): Schlafzeiten {
  const zeiten = ausgabe
    .split('\n')
    .map((z) => /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(z))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => (Number(m[1]) === 0 ? null : Number(m[1]) * 1000 + Math.floor(Number(m[2]) / 1000)));
  return { schlaf: zeiten[0] ?? null, wach: zeiten[1] ?? null };
}

/** Millisekunden Schlaf im Fenster von bis, 0 ohne Weckzeit im Fenster oder unter 5 s. Rechnung wie server/schlaf.ts im Kern. */
export function schlafImFenster(z: Schlafzeiten, von: number, bis: number): number {
  const wach = z.wach;
  if (wach === null || wach <= von || wach > bis) return 0;
  const ab = z.schlaf === null || z.schlaf > wach ? von : Math.max(z.schlaf, von);
  const ms = wach - ab;
  return ms < SCHLAF_MIN_MS ? 0 : ms;
}

/** Liest die Schlafzeiten des Macs. null, wenn sysctl nicht lesbar ist (dann wird gebucht wie ohne Schlaf). */
export function sysctlSchlaf(): Schlafzeiten | null {
  try {
    const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.sleeptime', 'kern.waketime'], { encoding: 'utf8', timeout: 2000 });
    if (r.status !== 0 || typeof r.stdout !== 'string') return null;
    const z = leseSysctl(r.stdout);
    return z.wach === null && z.schlaf === null ? null : z;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ Störungen ----

export interface StoerungsMeldung {
  stelle: string;
  text: string;
}

/** Sammelt Störungen aus IMAP-Aufrufen. Der Takt holt sie ab und gibt sie als Aktion stoerung an den Kern weiter. */
export class StoerungsPuffer {
  private liste: StoerungsMeldung[] = [];
  buche(m: StoerungsMeldung): void {
    if (this.liste.some((x) => x.text === m.text)) return;
    if (this.liste.length >= MAX_STOERUNGEN) this.liste.shift();
    this.liste.push(m);
  }
  nimm(): StoerungsMeldung[] {
    const aus = this.liste;
    this.liste = [];
    return aus;
  }
}

/** Der Puffer des Prozesses: ImapVerbindung bucht hinein, MailTakt holt ab. */
export const stoerungen = new StoerungsPuffer();

// ------------------------------------------------------------------ Zeitlimit ----

/** Welches Werkzeug gerade läuft, damit der Fehler es nennt. Gesetzt in mailWerkzeuge, ohne Werkzeug steht "intern". */
export const werkzeugKontext = new AsyncLocalStorage<string>();

export interface ZeitOrt {
  limitMs: () => number;
  jetzt: () => number;
  /** Schlafzeiten des Macs, nur bei einem Abbruch gefragt. */
  schlaf: () => Schlafzeiten | null;
  melde: (m: StoerungsMeldung) => void;
  log: (zeile: string) => void;
}

export const standardZeit = (env: Record<string, string | undefined> = process.env): ZeitOrt => ({
  limitMs: () => leseZeitlimitMs(env),
  jetzt: () => Date.now(),
  schlaf: sysctlSchlaf,
  melde: (m) => stoerungen.buche(m),
  log: (z) => void process.stderr.write(`${new Date().toISOString()} ${z}\n`),
});

const istThenable = (v: unknown): v is PromiseLike<unknown> => typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

/** Abbruch einer IMAP-Operation. Der Text geht an die Session: Werkzeug, Operation, Grenze. */
export class ZeitlimitFehler extends WerkzeugFehler {}

export class ImapZeit {
  constructor(
    private ort: ZeitOrt,
    private konto: string,
  ) {}

  /** Führt f mit dem Limit aus. Läuft es ab, wirft das einen ZeitlimitFehler, nachdem `abbruch` die Verbindung geschlossen hat. */
  async lauf<T>(operation: string, f: () => Promise<T>, abbruch: () => void): Promise<T> {
    const limit = this.ort.limitMs();
    const von = this.ort.jetzt();
    let uhr: ReturnType<typeof setTimeout> | undefined;
    const zeit = new Promise<never>((_, nein) => {
      uhr = setTimeout(() => nein(new ZeitlimitFehler('')), limit);
    });
    try {
      return await Promise.race([f(), zeit]);
    } catch (e) {
      if (!(e instanceof ZeitlimitFehler) || e.message !== '') throw e;
      abbruch();
      throw this.abgebrochen(operation, von, limit);
    } finally {
      clearTimeout(uhr);
    }
  }

  private abgebrochen(operation: string, von: number, limitMs: number): ZeitlimitFehler {
    const bis = this.ort.jetzt();
    const werkzeug = werkzeugKontext.getStore() ?? 'intern';
    const sek = Math.round(limitMs / 1000);
    const z = this.ort.schlaf();
    const schlaf = z ? schlafImFenster(z, von, bis) : 0;
    const ohneSchlaf = bis - von - schlaf;
    const text = `${werkzeug}: ${operation} nach ${sek} s Zeitlimit abgebrochen (Einstellung imap_zeitlimit_sek), Verbindung geschlossen, der nächste Aufruf verbindet neu`;
    if (schlaf > 0 && ohneSchlaf < limitMs) {
      this.ort.log(`IMAP ${this.konto}: ${werkzeug} ${operation} abgebrochen, ${Math.round(schlaf / 1000)} s davon schlief der Mac, keine Störung`);
      return new ZeitlimitFehler(`${text}. Der Mac schlief ${Math.round(schlaf / 1000)} s in dieser Zeit.`);
    }
    this.ort.log(`IMAP ${this.konto}: ${werkzeug} ${operation} abgebrochen nach ${sek} s`);
    this.ort.melde({ stelle: 'mail.imap', text: `Konto ${this.konto}: ${text}`.slice(0, 300) });
    return new ZeitlimitFehler(text);
  }

  /**
   * Umhüllt eine Verbindung: jeder Befehl läuft mit Limit, die Abholung (fetch) je Nachricht. `abbruch` schließt die Verbindung.
   * Nicht umhüllt: Eigenschaften und Funktionen, die kein Promise liefern (on, usable).
   */
  umhuelle<C extends object>(c: C, abbruch: () => void): C {
    return new Proxy(c, {
      get: (ziel, name) => {
        const v = Reflect.get(ziel, name, ziel) as unknown;
        if (typeof v !== 'function' || typeof name !== 'string') return v;
        if (name === 'fetch') return (...a: unknown[]) => this.abholen(v.apply(ziel, a) as AsyncIterable<unknown>, abbruch);
        return (...a: unknown[]) => {
          const r: unknown = v.apply(ziel, a);
          return istThenable(r) ? this.lauf(`Befehl ${name}`, () => Promise.resolve(r), abbruch) : r;
        };
      },
    });
  }

  private abholen(quelle: AsyncIterable<unknown>, abbruch: () => void): AsyncIterable<unknown> {
    const z = this;
    return {
      [Symbol.asyncIterator]() {
        const it = quelle[Symbol.asyncIterator]();
        return {
          next: () => z.lauf('Abholen', () => it.next(), abbruch),
          return: (w?: unknown) => it.return?.(w) ?? Promise.resolve({ done: true as const, value: undefined }),
        };
      },
    };
  }
}
