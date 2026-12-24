# Maintaining the desktop fork

The web client runs in DuckDB Server mode. The Safari web app opens
`http://localhost:4213/`. Port 5173 runs the separate WASM client.

## Sync upstream

Keep `origin` pointed at your fork and `upstream` at the original repository.
A fresh clone needs these two local settings once.

```sh
git remote add upstream https://github.com/hfmsio/dbxlite.git
git config remote.pushDefault origin
```

Start with a clean working tree. Merge into the branch that carries the
customizations, currently `dbxlite-postgres`. Once that branch lands in the
fork's main branch, start each sync on a new branch from the fork's main.

```sh
git fetch upstream
git log --oneline HEAD..upstream/main
git merge upstream/main
pnpm install --frozen-lockfile
pnpm lint
TZ=UTC pnpm test
pnpm build
pnpm e2e
```

Keep the upstream history when merging a sync branch. Squashing the upstream
commits loses the merge base for the next sync. Check the diff against
`upstream/main` and test the native workflow below before pushing to origin.

## Customize the native UI

Keep each feature in its own folder under `apps/web-client/src/extensions/`.
Compose toolbar controls in `ServerTools.tsx`. Register metadata readers in
`catalogs.ts` by DuckDB database type. Both are compiled with the web client.
Keep optional upstream features in the tree and hide their controls at the
render site when possible. This keeps upstream fixes easy to merge.

The integration points are the server toolbar in Header, the Explorer refresh
callback in App, and database discovery in useServerDatabases. The HTTP
connector also serializes requests per named connection. Check for an
upstream fix there before carrying that patch forward.

The Table / JSON switch lives in `extensions/results/`. PaginatedTable passes
it to TableFooter through `resultViewControls`, leaving the upstream export
buttons as the default when that prop is omitted. After a sync, run
`SELECT i FROM range(105) t(i)` with the default 100-row page size. Check
that JSON shows five records on page two and Table returns to the same page.
Switching views must reuse the loaded rows without executing the SQL again.

## Start locally

Install the pinned pnpm dependencies once. Run these commands from the project
root in separate terminals. Wait for the first build to finish before opening
the app. Refresh the page after a rebuild.

```sh
pnpm -C apps/web-client build --watch
python3 -m http.server 8080 --bind 127.0.0.1 --directory apps/web-client/dist
ui_remote_url=http://127.0.0.1:8080 duckdb -unsigned -init /dev/null -cmd "LOAD ui; CALL start_ui_server();"
```

Only use a trusted local build. DuckDB requires `-unsigned` for a custom UI
and gives the UI access to local files and attached databases. Stop DuckDB
before stopping the asset server. This setup uses an in-memory DuckDB.

## PostgreSQL

Install the official DuckDB `postgres` extension once. Use a PostgreSQL role
with SELECT privileges only. DuckDB attaches services read-only, but SQL
executed directly on PostgreSQL still depends on its own permissions.

Create a service in `~/.pg_service.conf` on the machine running DuckDB.
Use letters, numbers, underscores, periods or hyphens in service names,
starting with a letter, number or underscore. The service name becomes the
DuckDB catalog name. A tunnel configuration could look like this.

```ini
[reports]
host=database.example.org
hostaddr=127.0.0.1
port=5433
dbname=analytics
user=reports_reader
sslmode=verify-full
sslrootcert=/absolute/path/to/ca.pem
connect_timeout=5
```

Keep credentials in `~/.pgpass` with permissions 0600. Match the certificate
hostname and local port. Start the tunnel, open **PostgreSQL** in the toolbar
and choose **Connect**. Expand **Explorer → Attached Databases → reports**.
Only service names and attachment status are returned by the service picker.
Connections are shared by windows using the same server until disconnected
or DuckDB exits.

Verify the role and transport in the SQL editor.

```sql
SELECT * FROM postgres_query('reports',
  'SELECT current_user, ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()');
```

Check that Disconnect removes the catalog, reconnect restores it, and
reloading the page shows the schemas without any per-table counts.

If the tunnel drops, restart it and return to DBXLite. After a catalog error,
Explorer retries both session tables and attached databases when the app
regains focus. To retry manually, use the refresh button in **PostgreSQL**.
“Attached” means DuckDB still holds the service reference. Refreshing reads
metadata only. Run any failed SQL yourself when ready.
