# A repeated header in the answer to `httpFetch` is a list

In what `httpFetch` gives a script, a header that came more than once is now a list of its values, in the order they came (D-654). Before, `headers` had them joined with commas, or the first alone for some, such as `ETag`. `set-cookie` is a list only when there is more than one. A header that came once is text, as before.

A script that reads one that can come more than once writes `[res.headers['set-cookie'] ?? []].flat()`, which is a list either way. A TypeScript script that uses a header as text no longer deploys until it says so: `String(res.headers['content-type'] ?? '')`, where the `?? ''` is for an answer without the header.
