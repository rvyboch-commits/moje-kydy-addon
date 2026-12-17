# Moje kydy Backend

Backend aplikácie Moje kydy: synchronizácia poznámok pre telefón
a MCP server (33 nástrojov) pre AI agentov, bežiaci doma v Home
Assistante namiesto cloudu.

- Port: 3000 (HTTP, len lokálna sieť; zvonku cez reverzné proxy + HTTPS)
- Konfigurácia: `mcp_token` (povinný, min. 16 znakov), `time_zone`
- Dáta: `/data/data.json`, zálohované spolu s add-onom
- Health check: `GET /health`

Dokumentácia: [DOCS.md](DOCS.md)
