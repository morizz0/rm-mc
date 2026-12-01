# rm/mc – Kurzfassung auf Deutsch

> ## ⚠️ Nur Testnetz. Nicht geprüft (kein Audit). Nicht mit echtem Geld benutzen.

> **Bekanntes Problem:** Der kostenlose öffentliche Test-Zahlungsdienst kann Demo-Zahlungen derzeit nicht ausführen.
> Regeln, Freigaben und MCP-Werkzeuge funktionieren trotzdem. [Details (Englisch) →](docs/KNOWN-ISSUES.md)

**rm/mc ist ein Türsteher für das Geld von KI-Agenten.** Eine KI (z. B. Claude oder ChatGPT) darf über den
MCP-Server von rm/mc kleine Beträge bezahlen – aber nur innerhalb der Regeln, die *du* festlegst:

- Kleinbeträge bis zu einem Limit gehen automatisch durch.
- Größere Beträge brauchen dein „Ja“ am Handy – immer bestätigt mit deinem **Passkey** (Fingerabdruck / Face ID).
- Zu teure Zahlungen werden immer abgelehnt; dazu kommen Tageslimits (auch pro KI), eine Liste erlaubter Empfänger,
  ein Not-Aus-Knopf, Warnungen aufs Handy und ein unveränderliches Protokoll.
- Die KI kann die Regeln nicht ändern – dafür gibt es schlicht kein Werkzeug.
- Betrag und Empfänger prüft rm/mc selbst beim Händler (Bezahlverfahren x402) und glaubt nie den Angaben der KI.

**Wichtig:** Das Projekt läuft ausschließlich im Base-Sepolia-Testnetz mit wertlosem Test-USDC und verweigert jeden
anderen Start. Es verwahrt den Test-Schlüssel selbst (verwahrend / „custodial“) – für echtes Geld bräuchte es ein
externes Sicherheits-Audit, eine nicht-verwahrende Architektur, eine rechtliche Prüfung (u. a. ZAG, MiCA) und einen
getrennten Server.

**Loslegen:** Die ausführliche Anleitung (Englisch) steht in der [README.md](README.md), die Anbindung an Claude und
ChatGPT in [docs/CONNECT.md](docs/CONNECT.md), der ehrliche Sicherheitsbericht in
[docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

**Lizenz:** [FSL-1.1-ALv2](LICENSE.md) – Nutzung, Änderung und Weitergabe erlaubt, nur kein konkurrierendes
kommerzielles Angebot; zwei Jahre nach jeder Version wird diese Version Apache-2.0.

**Kontakt / gehostete Version:** moritz.ksn@gmail.com · Sicherheitslücken bitte privat melden, siehe [SECURITY.md](SECURITY.md).
