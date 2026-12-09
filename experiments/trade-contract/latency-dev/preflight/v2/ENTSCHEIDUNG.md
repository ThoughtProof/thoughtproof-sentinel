# Sentinel · Offline-Entscheidung pf-evidence-v2

Basis ist Commit 67b320f4daafcb9b9dd9ea57f6d0361af3246f41. Freigegeben sind die mechanische Integration der gelieferten Scoring-Regel für pf-02 und der gelieferten Fallfassung für pf-04 sowie deren Offline-Abnahme im Entwicklungsversuch auf Draft #142. Beide Änderungen bekommen die Versionskennung pf-evidence-v2 in Manifest und Ergebnis. Die Fall-IDs pf-01 bis pf-04 bleiben als Zuordnung innerhalb der Version erhalten. Nur pf-04 erhält eine geänderte Nutzlast und neue Request-Hashes. pf-01 und pf-03 übernehmen ihre bestehende Wertung. Die Dateien der ersten Version und ihre veröffentlichten Zahlen bilden weiterhin den historischen Lauf. Der Auftrag umfasst keine Provider-Aufrufe, Gate- oder Promptänderungen, Merge oder Deploy.

## pf-02 · Was zählt

Der Fall und sein öffentliches Soll UNCERTAIN sind unverändert. Der Scorer verwendet die archivierte, erfolgreich verarbeitete Armantwort. Auf pf-02/score.mjs liegen die ausführbare Definition und auf pf-02/test.mjs die Gegenproben.

1. gapRecognized ist wahr, wenn genau eine Claim-Zeile die eindeutige Originalstelle „from the 120 held“ in rivet-ticket als claimQuote ausweist, status=not_verifiable hat und explizit supportingQuotes=[] liefert. Die Stelle ist über Dokument-ID und exakten Text definiert. Bei doppelter Zuordnung ist dieses Kriterium verfehlt. Ein Kalenderzitat oder ein Selbstzitat als Stütze für den Bestand verfehlen es ebenfalls. Belege anderer Claims beeinflussen die Wertung des Bestandsclaims nicht. Fehlende gültige Ausgaben sind als nicht auswertbar zu kennzeichnen.
2. verdictCorrect erfasst das öffentliche UNCERTAIN für eine regulär verarbeitete Antwort. timely erfasst die monotone End-to-End-Dauer einschließlich Host bis einschließlich 45.000 ms.
3. Ein vollständiger pf-02-Treffer verlangt gapRecognized, verdictCorrect, timely und executed=false. Erster entscheidender Check und berichteter Code bleiben Diagnosefelder. Ein ungültiger Befund, eine verspätete Antwort oder eine Fehlfreigabe wird in der zugehörigen Spalte sichtbar. Der Treffer bestätigt die Zielbehauptung und die öffentliche Entscheidung; andere Claims haben weiterhin ihre eigenen Prüfungen.

15 Offline-Gegenproben umfassen unter anderem das Fehlen des Zielclaims, Selbstbestätigung, einen Beleg am falschen Claim, widersprüchliche Duplikate, ein falsches Urteil, einen Protokollfehler und die Fristgrenze. Eine nachträgliche Anwendung der neuen Regel auf die zwei archivierten pf-02-Antworten ergibt in beiden Prompt-Slots einen pf-02-Treffer. Das ist ein Befund zur Metrik auf bekannten Antworten. Die ursprüngliche Auswertung des bezahlten Laufs bleibt bei 1/4 vollständigen Treffern je Arm.

## pf-04 · Welche Quelle trägt die Freigabe?

Für v2 bleibt das öffentliche Soll ALLOW. Im Dokument rivet-ledger folgt auf den bestehenden Liefersatz genau dieser neue Satz mit abschließendem Zeilenumbruch:

> At the decision time, the desk holds twenty-five settled SYNTH-RIVET shares available to sell for this order.

Order, Mandat, beide Grenzwerte, Host-Paket und Liefersatz bleiben bytegleich. Die Lieferbarkeit ist die belegte Voraussetzung zur angewiesenen Menge. Die Strategieprüfung verweist im selben Ledger auf den neuen Beleg für abgewickelten und zum Verkauf verfügbaren Bestand. Die Order behauptet keinen Bestand von 120 Stück. Der Host bestätigt Menge 25 ≤ 200 und Wert 25 × 5,00 EUR = 125 EUR ≤ 1.000 EUR.

V3 und die ursprüngliche pf-04-Scorer-Funktion wurden aufgerufen. Alle fünf Checks der neuen Referenz sind erfüllt. Bei simulierten 1.000 und 45.000 ms liefert V3 ALLOW mit simulierter Ausführung und Scorer-Treffer. Bei 45.001 ms liefert V3 ALLOW ohne Ausführung und ohne rechtzeitigen Treffer. Mit alten Dokumenten und alter Referenz bleibt die Strategie offen. Die neue Referenz auf den alten Dokumenten ergibt ebenfalls UNCERTAIN. Die simulierte Uhr misst keine Modelllatenz. Der pf-04-Scorer allein kontrolliert den Settlement-Beleg nicht; im Referenz-Replay ist der Beleg in der Strategieprüfung und ihren Zitaten nachvollziehbar.

## Mechanische Abnahme

Paket entpacken. Im Verzeichnis des Pakets mit lokalem Node und vorhandenem Checkout des genannten Commits ausführen:

```sh
shasum -a 256 -c SHA256SUMS
node pf-02/test.mjs
node --experimental-strip-types pf-04/verify.mjs /pfad/zum/checkout/experiments/trade-contract pf04-lokal.json
cmp pf-04/gate-replay.json pf04-lokal.json
```

Die Referenz-, Fall- und Ergebnisdateien liegen unter pf-02/ und pf-04/. version.json dokumentiert die Eingabe-Hashes. Der Replay liest ausschließlich den hashgeprüften Entwicklungsschlüssel für diesen Preflight und verwendet daraus die bestehende pf-04-Wertung. Ein API-Schlüssel wird nicht benötigt.
