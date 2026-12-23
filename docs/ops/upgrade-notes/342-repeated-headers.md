# A repeated header or query parameter of an HTTP request is a list

In the source map of a message from an HTTP source, a header or a query parameter that came more than once is now a list of its values, in the order they came (D-584). Before, `queryString` had the last value of a parameter, and `headers` had the values of a header joined with commas, or the first alone for some, such as `Referer`. One that came once is text, as before.

A script that reads one that can come more than once writes `[sourceMap.queryString.code].flat()`, which is a list either way.
