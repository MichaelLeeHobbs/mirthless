# What a MySQL or MariaDB statement leaves behind (#846, D-660)

A data source of `dbQuery` can be a MySQL or MariaDB. The changes below come with it and hold for Database sources and destinations on MySQL too. A migration adds the setting `serverPublicKey` to data sources, which is empty for those you have.

- **An open transaction is an error.** A destination without `useTransaction` whose statement or procedure begins a transaction and does not end it now fails and says so. Before, it was reported as sent, and what it wrote could be undone later together with the messages after it. Add a `COMMIT` to the procedure.
- **Session settings do not last.** What a statement sets for its session (`SET`, `USE`, `LOCK TABLES`, `GET_LOCK`, a temporary table) is gone for the next one.
- **The `sql_mode` is the server's own.** The driver added `IGNORE_SPACE`, which allows a space before the parenthesis of a function, as in `COUNT (*)`. Without it the server refuses that text: write `COUNT(*)`. A Mirth channel that connected with MariaDB's own driver (`jdbc:mariadb:`) may have such a query, because that driver asks for the mode too.
- **`autocommit` is on** for every connection, whatever the server's own setting.
- **A statement of a Database source** may take 30 seconds, where it was 25. A destination's still has 25.
- **When all connections are in use,** a statement waits for one for 10 seconds and then fails without having run.
