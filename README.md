# Moje kydy – Home Assistant add-on repozitár

Backend aplikácie **Moje kydy** ako Home Assistant add-on. Nahrádza
cloudový backend na Renderi: telefón sa synchronizuje s domácim serverom
a AI agenti sa pripájajú cez MCP na ten istý backend.

## Inštalácia

1. V Home Assistante: **Nastavenia → Doplnky → Obchod s doplnkami →
   ⋮ (tri bodky vpravo hore) → Repozitáre**.
2. Pridaj URL tohto repozitára:
   `https://github.com/rvyboch-commits/moje-kydy-addon`
3. V obchode nájdi **Moje kydy Backend** a klikni **Inštalovať**.
4. V záložke **Konfigurácia** add-onu zadaj `mcp_token` – ten istý token,
   aký používa aplikácia Moje kydy (a predtým Render backend).
5. Spusti add-on a skontroluj záložku **Protokol** (log).

Podrobný návod vrátane sprístupnenia zvonku cez Nginx Proxy Manager
a prepnutia aplikácie je v [moje-kydy/DOCS.md](moje-kydy/DOCS.md).

## Bezpečnosť

- Backend počúva na porte 3000 v lokálnej sieti. **Nepresmerúvaj tento
  port priamo z routra.** Zvonku ho sprístupni len cez reverzné proxy
  s HTTPS (napr. Nginx Proxy Manager + Let's Encrypt).
- Všetky endpointy okrem `GET /health` vyžadujú
  `Authorization: Bearer <token>`. Po opakovaných neúspešných pokusoch
  o prihlásenie z jednej IP backend dočasne odmieta ďalšie pokusy (429).
- Token sa nikde neloguje a nie je súčasťou repozitára.

## Dáta a zálohy

Poznámky sa ukladajú do `/data/data.json` v add-one. Supervisor tento
adresár zálohuje spolu s add-onom, takže zálohy Home Assistantu
(vrátane Google Drive Backup) obsahujú aj poznámky.

## Vývoj / zdroj pravdy backendu

Zdroj pravdy backendu je priečinok `backend/` v hlavnom projekte
Moje kydy. Súbory `moje-kydy/server.js`, `moje-kydy/package.json`
a `moje-kydy/package-lock.json` v tomto repozitári sú jeho kópie,
aby si Home Assistant vedel image zostaviť sám.

Pred vydaním novej verzie add-onu:

1. Uprav backend v `backend/` a otestuj (`npm test`).
2. Spusti `./sync-backend.sh` – skopíruje backend súbory do `moje-kydy/`.
3. Zvýš verziu v `moje-kydy/config.yaml` a doplň `moje-kydy/CHANGELOG.md`.
4. Nahraj zmenené súbory na GitHub. Home Assistant potom ponúkne
   aktualizáciu add-onu v používateľskom rozhraní.
