# Requests through a proxy, and connection tests, check the address of a name, and Node.js 24.19 is needed

**Node.js 24.19.0 or later of the 24 line, or 26.5.0 or later, is needed.** The server does not start on an older one, and says which one it has. An install fails there too.

- **Docker:** the image is built on `node:24-alpine`, and Docker may still have an old copy of it. Get the current one first: `docker compose -f docker/docker-compose.prod.yml build --pull`. With an old copy the build fails and nothing is replaced.
- **Without Docker:** update Node before `pnpm install`.

**If the server runs with `NODE_USE_ENV_PROXY`:** script `httpFetch`, alert webhooks, the sign-in provider and Test Connection of HTTP and FHIR now look a name up before the request goes to the proxy. They refuse one that leads to an address they may not reach, and one that the server cannot look up. If only your proxy can look names up, set `PROXY_ALLOW_UNRESOLVED_NAMES=true` and restart (every name whose lookup fails, whatever the cause, then goes to the proxy unchecked); otherwise those requests fail, sign-in at the provider too. Check that the proxy's own rules keep it from loopback, link-local, cloud metadata and, for scripts, private addresses: see [the proxy settings](../deployment.md#behind-an-outbound-proxy). Deployed connectors are not affected.

**The connection test of a data source** refuses a loopback or other reserved address, as Test Connection does. `dbQuery` still reaches such a database. Use the LAN address of the machine to test one.

**Three more addresses are reserved** for scripts, connection tests, webhooks and the sign-in provider: `168.63.129.16` (Azure), `fd20:ce::254` (Google Cloud) and `fd00:c1::a9fe:a9fe` (Oracle Cloud). The cloud itself answers there ([D-701](../../progress/decisions/D-701.md)).
