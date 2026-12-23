# An export says how much of what matched it holds (#842)

A file of exported messages holds at most the newest 10,000, and one of events too unless the API caller asks for more (`maxRows`, up to 50,000). Neither said so. The header of the file now does:

- **CSV:** one more `# ` line above the column names, `# complete: all 312 that matched` or `# INCOMPLETE: the newest 10000 of 23456 that matched`. A script that skips a fixed number of lines must skip one more, or better, every line that starts with `# `.
- **JSON:** `matched` and `exported` in the `export` object.

The answers to `GET /api/v1/channels/:id/messages/export` and `GET /api/v1/events/export` have the same in `X-Export-Matched`, `X-Export-Count` and `X-Export-Truncated`. An event export had none of these headers before.
