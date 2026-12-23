# What a PostgreSQL statement leaves behind (#900, D-662)

For Database sources and destinations on PostgreSQL, and for `dbQuery`.

- **An open transaction is an error.** A statement that begins a transaction and does not end it (`BEGIN; UPDATE ...`) now fails and says so. Before, it was reported as done, and what it wrote was undone later, together with the writes after it. Add a `COMMIT`. A text with parameters (`${...}`, or the `params` of `dbQuery`) holds only one statement, so for those use `useTransaction` or a function.
- **Session settings do not last.** What a statement sets for its session (`SET`, `SET ROLE`, `pg_advisory_lock`, a temporary table) is gone for the next one. Statements that need one another belong in one text, which PostgreSQL takes only without parameters, or in a function of the database. A `search_path` for every statement is set for the database user: `ALTER ROLE ... SET search_path = ...`.
