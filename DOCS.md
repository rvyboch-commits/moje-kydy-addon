# Moje kydy Backend – dokumentácia

Backend aplikácie Moje kydy ako Home Assistant add-on. Telefón sa cez
neho synchronizuje a AI agenti (Muse, Claude, Gemini a ďalší) sa
pripájajú cez MCP. Nahrádza cloudový backend na Renderi – dáta zostávajú
doma a backend nikdy nespí.

## Inštalácia

1. **Nastavenia → Doplnky → Obchod s doplnkami → ⋮ → Repozitáre** –
   pridaj `https://github.com/rvyboch-commits/moje-kydy-addon`.
2. V obchode otvor **Moje kydy Backend** a klikni **Inštalovať**.
   Prvá inštalácia stiahne a zostaví image, môže to trvať niekoľko minút.
3. Záložka **Konfigurácia**:
   - `mcp_token` – ten istý token, aký má aplikácia Moje kydy
     (minimálne 16 znakov). V rozhraní sa zobrazuje maskovaný.
   - `time_zone` – predvolene `Europe/Bratislava`.
   Ulož tlačidlom **Uložiť**.
4. Záložka **Informácie** → **Spustiť**. V záložke **Protokol** musí
   byť riadok `Moje kydy backend 1.3.0 listening on port 3000`.
5. Kontrola v lokálnej sieti: v prehliadači otvor
   `http://IP-ADRESA-HA:3000/health` – musí vrátiť `{"ok":true}`.

Odporúčané prepínače na záložke Informácie: **Spustiť pri štarte**
a **Watchdog** zapnuté.

## Sprístupnenie zvonku (HTTPS)

Telefón mimo domu a cloudoví agenti potrebujú verejné HTTPS.
Port 3000 **nepresmerúvaj priamo z routra** – použi reverzné proxy:

1. V DNS pridaj záznam `kydy` (A na verejnú IP, alebo CNAME na
   existujúci záznam pre HA) – rovnako, ako je riešené `ha.petereon.net`.
2. V Nginx Proxy Manageri: **Hosts → Proxy Hosts → Add Proxy Host**
   - Domain Names: `kydy.petereon.net`
   - Scheme: `http`, Forward Hostname/IP: IP adresa HA, Forward Port: `3000`
   - záložka **SSL**: vyber *Request a new SSL Certificate*,
     zapni *Force SSL* a *HTTP/2 Support*, zadaj e-mail, súhlas
     s podmienkami Let's Encrypt a ulož.
3. Kontrola: `https://kydy.petereon.net/health` musí vrátiť `{"ok":true}`.

## Prepnutie aplikácie a agentov

1. Urob zálohu poznámok (denná záloha na Google Disk alebo záloha
   vyžiadaná cez MCP).
2. V aplikácii Moje kydy zmeň v nastaveniach adresu backendu na
   `https://kydy.petereon.net` (token sa nemení). Telefón je zdroj
   pravdy – pri synchronizácii nahrá všetky poznámky na nový backend.
3. Agentov prepoj na `https://kydy.petereon.net/mcp` s tým istým tokenom.
4. Starý cloudový backend nechaj ešte asi týždeň bežať ako zálohu,
   potom ho zruš. Návrat je kedykoľvek možný prepnutím adresy späť.

## Prevádzka

- Aktualizácia iného doplnku ani HA Core backend nepreruší.
  Aktualizácia tohto add-onu ho reštartuje na pár sekúnd; telefón
  synchronizáciu zopakuje. Pri reštarte celého zariadenia add-on
  nabehne sám.
- Dáta: `/data/data.json`, zálohované Supervisorom spolu s add-onom.
- Bezpečnosť: všetky endpointy okrem `/health` vyžadujú Bearer token;
  opakované neúspešné pokusy z jednej IP sa dočasne blokujú (429)
  a logujú bez tokenu.

## Riešenie problémov

- **Add-on nenabehne / v protokole je chyba o tokene** – v Konfigurácii
  chýba `mcp_token` alebo je kratší ako 16 znakov. Doplň a spusti znova.
- **502 Bad Gateway v prehliadači** – proxy smeruje na nesprávnu IP/port
  alebo add-on nebeží. Skontroluj `http://IP-HA:3000/health` v lokálnej
  sieti a nastavenie proxy hosta.
- **Certifikát sa nevydá** – DNS záznam ešte neplatí alebo porty 80/443
  nesmerujú na Nginx Proxy Manager. Počkaj na DNS a skontroluj
  presmerovanie portov.
- **401 unauthorized** – token v add-one, aplikácii a u agentov sa
  nezhoduje. Musí byť všade ten istý.
- **429** – priveľa neúspešných pokusov z jednej IP; počkaj do
  10 minút a skontroluj token.
