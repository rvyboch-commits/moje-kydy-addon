# Changelog

## 1.4.0

- Backend 1.4.0: prílohy k poznámkam (viac súborov na poznámku, max 25 MB).
  Súbory sa ukladajú do `/data/attachments/`, metadáta v databáze.
- 4 nové MCP nástroje (spolu 37): `list_attachments`, `add_attachment`,
  `get_attachment`, `delete_attachment`.
- Záloha formát v2 vrátane príloh; obnova starých záloh v1 funguje ďalej.

## 1.3.1

- Oprava zostavenia image: základný image Node je priamo v Dockerfile (build.yaml supervisor odmietal a použil image bez npm).

## 1.3.0

- Prvé vydanie backendu Moje kydy ako Home Assistant add-on.
- Backend 1.3.0: všetkých 33 MCP nástrojov ako na Renderi, synchronizácia
  telefónu, pripomienky, záloha/obnova, nastavenia a príkazy telefónu.
- Dáta v perzistentnom `/data` (zálohované Supervisorom).
- Rate-limit na neúspešné pokusy o prihlásenie (429 po opakovaných
  zlyhaniach z jednej IP), logovanie pokusov bez tokenu.
- Korektné ukončenie pri zastavení/aktualizácii add-onu (SIGTERM).
- Token a časové pásmo v konfigurácii add-onu (token maskovaný).
