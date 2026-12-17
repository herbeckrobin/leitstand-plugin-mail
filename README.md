# mail

Mail über IMAP als Plugin des Leitstands: lesen, suchen, Entwürfe anlegen, ändern und verschieben, dazu der Postfach-Wächter, der neue Mails als Ereignis `mail.neu` meldet. Versenden gibt es nicht, kein SMTP, kein Transport: Entwürfe landen im Entwürfe-Ordner, Robin schickt sie selbst ab. Eigenes Repo, importiert nichts aus dem Leitstand. Entscheidungen im Leitstand-Repo: ADR 0038 (Plugins), 0042 (Ereignis-Kanal), 0043 (Dauerprozess).

## Werkzeuge

Das Gateway stellt `mail_` voran, im Plugin heißen sie ohne Präfix.

- lesend (`stufe: frei`): `posteingang`, `suchen`, `lesen`, `entwuerfe_liste`, dazu die Kernwerkzeuge `neue_seit`, `nachhol_zaehle`, `entwurf_finde`, `gesendet_finde`, `konto_pruefe` (unten)
- schreibend, `stufe: frei`: `entwurf_neu`, `antwort_entwurf`, `entwurf_aendern`, `entwurf_loeschen`, `verschieben`, `markieren`, `triage_merke`
- `verschieben` markiert Mails vor dem MOVE als gelesen (`\Seen`), wenn der Zielordner laut Konto Special-Use `\Archive` oder `\All` trägt (mailcow "Archive", Gmail "Alle Nachrichten"). Das Feld `gelesen` (boolean) überstimmt: `false` lässt den Status unverändert, `true` markiert auch bei anderen Zielen. Ohne Archivziel bleibt der Lesestatus wie er war. Die Antwort nennt `gelesen`.
- `markieren` (`konto`, `ordner`, `uids`, `gelesen` true oder false) setzt oder entfernt nur `\Seen` je UID, verschiebt nichts. Antwort: `markiert` (Zahl), `gelesen`, `ordner`, `fehlend` (UIDs, die es im Ordner nicht gab). Gibt es keine der UIDs, ist das ein Fehler.
- schreibend, `stufe: karte`: `anhang_speichern` (schreibt eine Datei aus einer fremden Mail auf die Platte)
- schreibend, `stufe: frei` (Vorschlag): `als_pdf`, siehe "Mail als PDF"

## Entwurf ändern, Zitat und Signatur

**Zitat steuern (seit 1.6.0).** `antwort_entwurf` und `entwurf_aendern` nehmen `zitat`: `"voll"` (Vorgabe, das Zitat bleibt), `"ohne"` (Kopfzeile und Zitat fallen weg) oder eine Liste von Teiltexten. Bei einer Liste fällt jede Zeile des Zitats weg, die einen der Teiltexte enthält, Groß und Klein und Leerraum egal. Text und HTML werden getrennt gefiltert, das HTML-Zitat wird aus dem gefilterten Text neu gebaut (Formatierung des Zitats fällt dabei weg, Markup lässt sich nicht zeilenweise sicher schneiden). Bei `entwurf_aendern` gilt das auch für ein schon vorhandenes Zitat und auch ohne `text`. Trifft ein Teiltext keine Zeile, bricht das Werkzeug ab und legt nichts ab. Fehler und Antwort nennen nur die Nummer des Eintrags und die Trefferzahl (`zitat_treffer`), nie den entfernten Text. In-Reply-To und References bleiben bei allen drei Varianten. Die Antwort trägt `zitat` (`voll`, `ohne`, `kuerzen`).

`entwurf_aendern` mit `text` ersetzt nur den Text vor Signatur und Zitat. Das Zitat eines Antwortentwurfs bleibt immer, solange es zu finden ist (HTML: erster `blockquote` oder `moz-cite-prefix`/`gmail_quote` davor, Text: Kopfzeile "Am … schrieb" oder "On … wrote", sonst der erste `>`-Block). Die Signatur wird nur im Teil davor gesucht: im HTML am Marker `<!-- leitstand-signatur -->` oder am alten Trenner `-- `, im Text als Block der aktuellen Signatur (nbsp, Umbruch und Leerraum egal). Wird sie nicht erkannt, setzt das Werkzeug die aktuelle Signatur neu ein und ersetzt, was zwischen altem Text und Zitat stand. Weicht die gefundene Signatur von der eingestellten ab (zum Beispiel eine alte Textsignatur), tauscht das Werkzeug nur sie gegen die aktuelle aus, auch ohne `text`: Text davor, Zitat und Anhänge bleiben unverändert, `signatur_neu_gesetzt` ist true. Entspricht sie der Einstellung, bleibt der Entwurf, wie er ist. Antwort: `signatur_und_zitat_behalten`, `signatur_neu_gesetzt`, `zitat_behalten`.

`an`, `cc` und `anhaenge` nehmen eine einzelne Adresse oder einen Pfad als Text oder eine Liste.

## Mail als PDF

`als_pdf` (`konto`, `ordner`, `uid`, `ziel`) legt eine Mail als PDF unter `ziel` ab, gedacht für Rechnungen, die nur im Mailtext stehen. `ziel` ist ein neuer absoluter Pfad auf `.pdf` unter `haupt`, der Ordner muss es geben, vorhandene Dateien werden nie überschrieben, versteckte Teile sind gesperrt (dieselben Regeln wie `anhang_speichern`). Antwort: `gespeichert`, `bytes`, `fassung`.

- **Fassung `text`**: Kopf mit Von, Datum, Betreff, darunter der Text der Mail (HTML, sonst Plaintext) als Überschriften, Absätze, Listen und einfache Tabellen mit durchsuchbarer Textebene. Bilder und das Layout der Mail fallen weg. Das HTML wird nur zu Text gelesen: Skript, Style, Frames und Bilder werden verworfen, nichts wird nachgeladen, es gibt kein Netz.
- **Naht**: `pdf.ts` baut das Dokument (Kopf und Blöcke aus `html.ts`) und reicht es an einen `PdfRenderer`. Ein Browser-Renderer könnte später dieselbe Schnittstelle bedienen, ohne dass Werkzeug oder Tests sich ändern. Er bräuchte im Kern ein Recht, ein Programm zu starten, und ist darum nicht Teil dieser Version.
- **Schrift**: Liberation Sans Regular und Bold unter `fonts/`, SIL Open Font License 1.1 (`fonts/LICENSE.txt`), zusammen rund 0,8 MB.

Die Stufen sind der Vorschlag aus dem bisherigen Gateway-Modul (10 frei, 1 Karte), die fünf Kernwerkzeuge sind lesend und `frei`. Bei Aufnahme und Update zeigt die Karte sie, Robin bestätigt oder ändert sie.

## Rollenregel

`rules/mail.md` liegt im Plugin, `plugin.yml` führt sie unter `rules: [rules/mail.md]`. Sie ist die Mail-Regel für Rollen mit diesem Plugin (Kopie der bisherigen Modulregel aus dem Leitstand-Repo).

## Strukturiertes Ergebnis

`posteingang`, `suchen` und `entwuerfe_liste` liefern neben dem Text (unverändert, für Sessions) ein MCP-`structuredContent`: `{ konto, ordner, mails: [...] }`. Je Mail: `konto`, `ordner`, `uid`, `message_id`, `betreff`, `von`, `an`, `cc` (je Liste aus `{ name, adresse }`), `datum` (ISO), `flags` (IMAP-Flags wie `\Seen`, `\Draft`), `in_reply_to`, `references` (Liste von Message-IDs). Damit ordnet der Leitstand einen Entwurf seiner Karte zu. `references` kommt aus der Kopfzeile References, die die Liste dafür mit abruft. Gesendet-Ordner: `posteingang` oder `suchen` mit `ordner`. Alle anderen Werkzeuge liefern nur Text.

## Werkzeuge für den Kern

Der Leitstand-Kern ruft diese Werkzeuge auf und prüft die Antworten gegen seine Zod-Schemas (Vertrag: `server/mail-plugin.ts` im Leitstand-Repo). Jede Antwort trägt `structuredContent` in genau dieser Form, daneben steht ein kurzer Text nur aus Zahlen (nie Betreff, Absender oder Inhalt).

- `neue_seit` (`konto`, `uid_next?`, `uid_validity?`): neue INBOX-Mails seit dem Stand. Ohne vollständigen Stand oder bei geänderter `uid_validity` gilt der heutige Stand als Basis, `mails` bleibt leer. Höchstens 50 Mails (die neuesten, aufsteigend nach UID), der Rest zählt in `ausgelassen`. Antwort: `{ konto, stand: { uid_next, uid_validity }, mails: [{ uid, betreff, von }], ausgelassen }`.
- `nachhol_zaehle`: INBOX-Mails über alle Konten, älter als 24 h, ohne Triage-Entscheidung oder als `unklar` gemerkt (liest `daten/mail-triage.json`). Antwort: `{ anzahl }`, `null`, wenn ein Konto nicht lesbar ist.
- `entwurf_finde` (`konto`, `uuid` oder `uid`, `mit_inhalt?`): Entwurf im Entwürfe-Ordner (Special-Use `\Drafts`). `uuid` ist die Kopfzeile `X-Universally-Unique-Identifier`. Antwort: `{ konto, gefunden, entwurf: { Kopf, inhalt: { text, html, anhaenge } | null } | null }`.
- `gesendet_finde` (`konto`, genau eins von `in_reply_to`, `betreff` (ohne `Re:`/`Aw:`, Plugin entfernt sie auch selbst), `uuid`; `seit_ms?`): Gesendet-Ordner per Special-Use `\Sent`, neueste zuerst, höchstens 20. Antwort: `{ konto, ordner, mails: [Kopf] }`, `ordner` ist `null` ohne Gesendet-Ordner.
- `konto_pruefe` (`konto?`): meldet sich frisch an und liest die Ordnerliste, sonst nichts. Antwort: `{ konten: [{ konto, ok, fehler, ordner: { entwuerfe, gesendet, papierkorb } }] }`. `fehler` nennt die Art (Anmeldung abgelehnt, Verbindungscode) und, wenn der Server einen gibt, Code und Text (`[THROTTLED] …`), Adressen und Zugangswerte maskiert, höchstens 300 Zeichen. Gibt Gmail eine Drosselung zurück, steht dort `Konto gedrosselt`. Dasselbe gilt für Fehler anderer Werkzeuge: statt `Command failed` steht der Servergrund im Text, bei Drosselung `Gmail drosselt das Konto <name>: <Servertext>. Später erneut versuchen.`

Der Kopf: `uid`, `message_id`, `in_reply_to`, `betreff`, `an`, `cc` (je `{ name, adresse }`), `datum` (ISO), `flags`.

## Dauerprozess und Ereignis

`dauer: true`: das Gateway startet den Prozess beim Laden und hält ihn am Leben (Neustart mit Backoff, siehe `docs/plugin-vorlage.md` im Leitstand-Repo). Der Wächter hält je Konto eine IMAP-Verbindung mit IDLE auf INBOX und sieht den Gesendet-Ordner im Takt nach. Gezählt wird über UIDNEXT, eine Lücke nach einem Abbruch oder Neustart zählt genau einmal, ein Wechsel der UIDVALIDITY setzt eine neue Basis ohne Zählung. Ein EXISTS während eines laufenden Abgleichs verfällt nicht: der Wächter merkt es und gleicht danach noch einmal ab. `mail.neu` geht erst raus, wenn die neue UID über dieselbe Verbindung wie `neue_seit` lesbar ist (STATUS und FETCH der Werkzeug-Sitzung, bis zu 6 Versuche im Abstand von 1 s). Ist sie es nicht, bleibt der Stand stehen, das Log nennt `über die Lese-Werkzeuge noch nicht sichtbar, Meldung wartet`, und der nächste EXISTS oder der Takt (60 s) zählt sie. Jeder STATUS hat eine Frist von 20 s, bei Ablauf schließt der Wächter die Verbindung und verbindet mit Backoff neu. Im Log steht je Zählung eine Zeile `Wächter <konto>: zaehlung, INBOX: UIDNEXT von 5 auf 6, offen 1`, bei einem Hänger `Wächter <konto>: fehler, STATUS INBOX ohne Antwort nach 20 s, Verbindung wird neu aufgebaut`.

Die Werkzeuge teilen sich eine Verbindung je Konto (`teileKonten` in `konten.ts`): die Konten werden einmal gebaut und wiederverwendet, ein Aufruf öffnet keine neue Verbindung. Ändert sich eine Einstellung, die in die Konten eingeht (`konten`, `passwoerter`, Signatur, `absender_name`, `imap_zeitlimit_sek`), entstehen neue Konten und die alten schließen nach ihrer laufenden Operation. Ins Plugin-Log geht je Öffnen und Schließen einer gemeinsamen Verbindung eine Zeile mit Konto und Zahl der offenen Clients (`IMAP privat: Verbindung geöffnet, 1 offene Clients des Plugins`). Nicht mitgezählt: der Wächter und die eigene Verbindung von `nachhol_zaehle`.

Gemeldet wird die MCP-Notification `notifications/leitstand/ereignis` mit `art: mail.neu` im Rahmen `roh` (plugin.yml: `roh: [mail.neu]`): `text` ist der fertige Channel-Text (`<channel source="mailsignal" anzahl="2" gesendet="1">2 neue Mails, 1 gesendet</channel>`), `daten` bleibt leer. Das Plugin zählt, puffert (`mailsignal-puffer.json`) und hält den Nachhol-Stand (`mailsignal-nachhol.json`) im Datenordner, `signal.ts`. Bei zugeklappter Klappe (aus dem Takt-Kontext) bleibt der Text im Puffer und kommt als "gesammelt" nach. Nie Betreff, Adresse oder Inhalt. Den Hinweis für die Poststelle liefert `hinweise/mail-neu.md` (plugin.yml: `hinweise`).

## Takt und Aktionen

Das Werkzeug `takt` (plugin.yml: `nur_dienst: true`, keine Rolle ruft es) ruft der Kern alle 30 Sekunden mit `jetzt`, `klappe`, `karten`, `aufgaben` und `modell` aus dem Kontext (`takt.kontext`). Die Antwort ist ein JSON-Text `{ "aktionen": [...] }`, höchstens 20. Was das Plugin darin tut (`takt.ts`):

- **Nachholen:** stündlich die Zahl liegengebliebener Mails, nur über das Signal, keine Aktion.
- **Zustelltest** (`zustelltest.ts`, A-2888): der Server (mail-watch) schickt täglich eine Testmail an das Gmail-Konto. Das Plugin prüft höchstens einmal je Stunde (letzter Zeitpunkt in `zustelltest-stand.json` im Datenordner), nur lesend und nur bei offener Klappe: Konto `google`, Ordner `[Gmail]/Alle Nachrichten`, IMAP-Suche auf FROM `mail-watch@robinherbeck.com` und SINCE (3 Tage), gewertet wird das Eingangsdatum der jüngsten Mail, deren Betreff mit `mail-watch Zustelltest mw` plus 16 Hex-Zeichen beginnt (die Message-ID taugt nicht, der Versanddienst vergibt sie neu). Ist sie älter als 26 Stunden oder fehlt sie, geht die Aktion `stoerung` mit Stelle `mail.zustelltest` an den Kern, der Text nennt das Alter in Stunden oder "keine gefunden". Gleiche Störungen entprellt der Kern (Kennung aus Stelle, erneut nach `stoerungFristMin`). IMAP-Fehler (Anmeldung, Zeitlimit) sind keine Testmail-Störung: Logzeile, das Zeitlimit bucht `mail.imap`. Absender und Schwelle stehen je einmal in `zustelltest.ts`. Es gibt dafür kein Werkzeug und keine Einstellung.
- **Triage** (Einstellung `triage_an`, Abstand `triage_takt_min`): neue Mails je Konto über `neue_seit`. Die Regel aus den Aufgaben (Ball bei Robin, Frist bis morgen) entscheidet zuerst, den Rest bestellt das Plugin als Aktion `modell` (höchstens 3 Anfragen mit je 20 Mails je Takt). Das Ergebnis kommt im nächsten Takt in `kontext.modell`. Fehlt es oder schlägt es fehl, zählt die Mail als "braucht dich". Ergebnis ist eine Sammelkarte als `karte_neu` mit Schlüssel `mail-triage-<Beginn>`. Stand und Sammlung liegen wie im Kern in `mailtriage-stand.json` im Datenordner.
- **Entwurf-Prüfer:** für jede offene Review-Karte mit `entwurf` sucht das Plugin den Entwurf (`entwurf_finde`) und das Gesendete (`gesendet_finde`). Liegt es dort mit Message-ID, kommt `karte_erledige` mit der Message-ID als `beleg`. Ohne Message-ID bleibt die Karte offen.
- **Störungen:** `stoerung` mit Stelle `mail.entwurf`, `mail.triage` oder `mail.imap` (Zeitlimit einer IMAP-Operation, siehe `imap_zeitlimit_sek`), einmal je Ursache, nie mit Postfachinhalt.

Nicht gebaut: Vorschau auf der Review-Karte und die Tagesablauf-Einstellung (ADR 0051). Der Kern kennt `takt`, `aktionen`, `hinweise`, `roh` und `nur_dienst` in `leseYml` erst nach dem Merge von A-2344, bis dahin prüft `test/pluginyml.test.ts` diese Felder gegen den Vertrag.

## Einstellungen

- `konten` (Pflicht): JSON-Liste, je Eintrag `name`, `host`, `benutzer`, optional `port` (993), `adresse`, `anzeigename` (From-Name des Kontos, ohne ihn gilt `absender_name`, nie der Kontoname), `loeschen` (`expunge` oder `papierkorb`, Gmail braucht `papierkorb`), `nachholen` (Standard `true`): `false` nimmt das Konto aus `nachhol_zaehle`, dem stündlichen Nachhol-Hinweis und `mail.neu` (für das Konto läuft kein Wächter). Lesen, Suchen und Entwürfe bleiben voll nutzbar. Setzbar mit `plugin_wert_setzen`.
- `passwoerter` (Pflicht, geheim): JSON-Objekt Kontoname auf Passwort, Google mit App-Passwort. Nur das Fenster trägt es ein (Schlüsselbund). Ein Parsefehler nennt nie einen Teil des Werts.
- `triage_an` (Standard aus), `triage_takt_min` (Standard 10): Mail-Triage im Takt, siehe "Takt und Aktionen".
- `imap_zeitlimit_sek` (Standard 60, 5 bis 3600): Grenze je IMAP-Operation (Verbinden, Befehl, Abholen). Läuft sie ab, schließt das Plugin die Verbindung, der nächste Aufruf verbindet neu, der Fehler nennt Werkzeug, Operation und Grenze, und der Takt meldet die Störung `mail.imap`. Schlief der Mac in der Zeit (gemessen mit `sysctl`, nur bei einem Abbruch) und bleibt die Dauer ohne Schlaf unter der Grenze, steht nur eine Logzeile im Log. Der Wächter (IDLE) ist ausgenommen.
- `absender_name` (empfohlen, ohne Standard): From-Name für Konten ohne `anzeigename`. Fehlt auch er, trägt der From-Kopf nur die Adresse.
- `signatur_html`, `signatur_text` (`signatur_text` empfohlen): Signatur für Entwürfe. `signatur_text` allein genügt (HTML wird daraus gebaut), mit `signatur_html` dient `signatur_text` als Textteil. Die Signatur trägt keinen Gruß: Gruß und Vorname gehören ans Ende des Entwurfstexts, die Signatur kommt danach mit Name, Zeile und Kontakt. Beide leer: keine Signatur.

Beispiel `konten` (ohne Zugangsdaten):

```json
[
  { "name": "mailcow", "host": "mail.robinherbeck.com", "benutzer": "robin@example.test" },
  { "name": "google", "host": "imap.gmail.com", "benutzer": "robin@example.test", "loeschen": "papierkorb" }
]
```

## Rechte

- lesen und schreiben: `haupt` (Quelle für Anhänge eines Entwurfs, Ziel für `anhang_speichern` und `als_pdf`, nie versteckte Teile wie `.env` oder `.git`)
- Netz: `mail.robinherbeck.com`, `imap.gmail.com` (der Leitstand kennt nur Ja oder Nein, keine Host-Trennung je Konto)
- Daten: `daten/` im Plugin-Ordner (UIDNEXT-Stand je Konto, Triage-Merkliste), nicht im Repo. Bei einem Update bleibt der alte Stand als `<name>.alt`, der Wächter setzt dann eine Basis ohne Zählung.

Die Lesegrenze der Rolle (Sandbox je Rolle) gibt es im Plugin nicht: es gilt allein `haupt`.

## Bauen und testen

Der Leitstand startet `dist/server.js`, ein Git-Stand hat kein `node_modules`. Darum ist das Bundle eingecheckt und wird nach jeder Änderung neu gebaut:

```
bun install
bun run bau        # bun build --target bun server.ts --outfile dist/server.js
bun run typecheck
bun test
```

Das Bundle hält ein Test aktuell, kein Git-Hook. Das Repo setzt bewusst keinen Git-Config-Wert (`core.hooksPath` und Ähnliches): `git_push` des Leitstands lehnt ein Repo mit diesem Wert ab, und `bun install` führt kein Skript aus.

- `test/dist.test.ts` baut in einen Temp-Ordner und vergleicht mit `dist/server.js`. Rot heißt "dist ist veraltet, bun run bau". Der Bau ist deterministisch bis auf den absoluten Checkout-Pfad in zwei `__dirname`-Zeilen (pino, thread-stream), den der Test vor dem Vergleich ausblendet. Ein Commit aus einem anderen Ordner ändert diese zwei Zeilen im Bundle, das ist erwartet.

## Namenskollision

Der Name `mail` ist im Leitstand das feste Modul. Ein Plugin mit diesem Namen lässt sich erst aufnehmen, wenn das feste Modul entfernt ist.
