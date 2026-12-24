# Cline / Automated MCP Installation Guide — nordic-tender-radar

This is a hosted remote **Streamable HTTP** MCP server on Cloudflare Workers. No local install or API key is required.

1. Add the following entry to Cline's `cline_mcp_settings.json` under `mcpServers`:

```json
{
  "mcpServers": {
    "nordic-tender-radar": {
      "url": "https://nordic-tender-radar.levitinvlad.workers.dev/mcp",
      "type": "streamableHttp",
      "disabled": false
    }
  }
}
```

2. Available MCP tools (`$0.02–$0.05` Base Mainnet USDC via x402 v2; fair billing — never settles on 400/404/5xx errors):
   - `pro_tenders`: Search up to 25 live EU/Nordic TED v3 public procurement tenders (`$0.02`)
   - `pro_company`: Fetch official Norwegian Brreg entity + audited annual accounts (`$0.02`)
   - `pro_dossier`: Combined Nordic Tender + matched Norwegian Brreg buyer financial health dossier (`$0.05`)
