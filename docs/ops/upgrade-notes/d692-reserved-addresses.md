# The reserved addresses are those of IANA's registries

Script `httpFetch`, Test Connection, alert webhooks and the sign-in provider refuse a loopback or other reserved address. Which addresses are reserved now follows IANA's special-purpose address registries. If one of these is refused after the upgrade, its host has an address in a block that [D-692](../../progress/decisions/D-692.md) lists: use its public or private address. Deployed connectors are not limited by it.

Test Connection asks an HTTP or FHIR server as the destination does, so its result can differ:

- It fails for an address with a `${` without its `}`, as every send does.
- Without `scheme` HTTPS, `tls.rejectUnauthorized` counts, as for a send.
- A FHIR base URL that ends in `//` is asked for `//metadata`, where the sends go too. Take the second slash out if that fails.
- The reason of a failure is more exact, such as `ECONNREFUSED` where it said `fetch failed`. The text after an HTTP status is the standard one.
