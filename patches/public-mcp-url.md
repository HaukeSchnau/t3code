# Public MCP URL without T3 Connect

Hauke's srv-2 is reachable from the internet, so ChatGPT and other hosted MCP clients reach its T3
through a public name in front of it (`t3-mcp.schnau.dev`, which `services/t3/public-mcp.nix` in
`schnau/fleet` serves). Upstream knows only two such addresses: the T3 Connect tunnel and the route
a client is connected over. Without the fork's build carrying T3 Connect, the "Use T3 Code in
another app (MCP)" wizard says T3 Connect is not available, and Copy MCP URL offers the Tailnet
address, which a hosted agent can't reach. The server's OAuth already works on any https name,
since it takes its issuer from the request.

`T3CODE_PUBLIC_MCP_URL` names that address: an https URL of `/mcp` on a plain DNS name, since the
wizard puts it into shell commands, else the server ignores it with a warning. Clients check it
again with the same `safePublicMcpUrl`. The server publishes it as `publicMcpUrl` in its environment descriptor
(`packages/contracts/src/environment.ts`). Copy MCP URL (`environmentMcpUrl` in
`packages/client-runtime`), Sharing & access's MCP URL row, and the wizard prefer it over T3
Connect. The wizard then opens without T3 Connect and offers the access levels with a sign-in code,
since approval happens on the environment's own page there, not on the hosted app. Mobile has no MCP
URL surface.

Remove this when upstream lets an environment name a public MCP address of its own.
