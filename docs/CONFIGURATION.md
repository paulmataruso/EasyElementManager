# Configuration reference

EasyElementManager is configured with environment variables in `.env` (copy `.env.example`).
Docker Compose passes the whole file to the manager container (`env_file: .env`) and uses some
values in `docker-compose.yml` itself (ports, Grafana, Prometheus, volume names). Variables are
read when a container starts: after editing `.env`, run `docker compose up -d` to apply them.

**Settings page overrides.** Values marked *UI* can also be changed on the manager's
**Settings** page. Saved values go to `data/settings.json` and take precedence over `.env`.
To return to the `.env` value, change it back on the Settings page (or remove the key from
`data/settings.json` and restart).

## Image

| Variable | Default | Description |
|---|---|---|
| `EEM_IMAGE` | empty (= `easyelementmanager:latest`, built from source) | Image of the manager. Set it to a published release, e.g. `ghcr.io/paulmataruso/easyelementmanager:2.16.0` (linux/amd64 and linux/arm64), then `docker compose pull && docker compose up -d`. Empty: `docker compose up -d --build` builds it from the source tree. |

## Web UI

| Variable | Default | Description |
|---|---|---|
| `APP_PORT` | `8090` | Port of the web UI and API. The manager uses host networking, so this is a port on the host. Prometheus scrapes `127.0.0.1:APP_PORT`. |
| `LOG_LEVEL` | `INFO` | Python log level of the manager: `DEBUG`, `INFO`, `WARNING`, `ERROR`. |

There is no application password: users sign in to each device with an account of that node.
Sessions last 12 hours; 8 failed sign-ins within 5 minutes from one address are refused for a
while (both fixed in code).

## First device (seed)

Used only when the device registry (`data/devices.json`) is empty on start: the manager adds this
node as the first device and moves data from the single-node version under it. After that,
devices are added, edited and removed on the landing page and these values are ignored. Leave
`NODE_HOST` empty to start with an empty registry.

| Variable | Default (in `.env.example`) | Description |
|---|---|---|
| `NODE_NAME` | empty | Display name; defaults to the address. |
| `NODE_HOST` | empty | IP address or host name of the node. Empty = no seed device. |
| `NODE_USERNAME` | empty | Service account for background monitoring of this node. |
| `NODE_PASSWORD` | empty | Its password. Copied into the registry encrypted (`data/devices.json`, key `data/.devkey`). |
| `NODE_NETCONF_PORT` | `830` | NETCONF over SSH. |
| `NODE_CLI_PORT` | `2023` | ECLI (COM CLI over SSH). |
| `NODE_COLI_PORT` | `4192` | COLI (node shell over SSH). |
| `NODE_SFTP_PORT` | `2024` | SFTP (node file system, PM ROP files). |
| `NODE_HTTPS_PORT` | `443` | HTTPS (download of the node's model files). |

> If a `NODE_*` variable is missing from `.env` altogether (rather than present and empty), the
> manager falls back to a built-in default. Keep the lines from `.env.example`.

## moshell

| Variable | Default | Description |
|---|---|---|
| `MOSHELL_DIR` | empty (= `./moshell`) | Host directory of your own moshell installation (the folder that contains the `moshell` script), mounted at `/opt/moshell`. Step-by-step install: [INSTALL.md, section 4](INSTALL.md#4-moshell-optional). moshell is proprietary and not bundled. Empty: an empty `./moshell` is mounted and only the moshell terminal and batch moshell are unavailable. |

The path of the moshell script inside the container is `/opt/moshell/moshell` (`MOSHELL_PATH`,
set in the image; *UI*).

## Embedded SFTP server and callbacks

The nodes push log exports, backups and ESI bundles to the manager's own SFTP server and pull
upgrade packages and backups from it. It accepts only its own generated account (password in
`data/.sftp`) and is jailed to `data/transfer/`.

| Variable | Default | Description |
|---|---|---|
| `SFTP_SERVER_PORT` | `2222` | Port of the embedded SFTP server. The nodes must reach it. *UI* |
| `CALLBACK_HOST` | empty | Address the nodes use to reach this host. Empty = detected per node from the route to it. Set it behind NAT or when the detected address is wrong. *UI* |

## Data collection

| Variable | Default | Description |
|---|---|---|
| `AUTO_SNAPSHOT_MINUTES` | `60` | Interval of automatic full-configuration snapshots per device. *UI* |
| `SNAPSHOT_KEEP` | `60` | Snapshots kept per device; older ones are deleted. *UI* |
| `PM_POLL_MINUTES` | `15` | How often each node is checked for new PM ROP files. *UI* |
| `PM_KEEP_DAYS` | `30` | Days of PM ROP files and counters kept per device. *UI* |
| `NETCONF_POOL_SIZE` | `2` | NETCONF sessions per device (the notification subscription uses its own). *UI* |

## Grafana

| Variable | Default | Description |
|---|---|---|
| `GRAFANA_ADMIN_USER` | `admin` | Grafana admin user name. |
| `GRAFANA_ADMIN_PASSWORD` | **required** | Grafana admin password. Compose refuses to start any service while it is empty. Applied only when Grafana creates its database; later changes: `docker exec eem-grafana grafana cli admin reset-admin-password '<new>'`. Generate: `openssl rand -base64 24`. |
| `GRAFANA_PORT` | `3000` | Grafana HTTP port. Also used by the manager to build "Open in Grafana" links when `GRAFANA_URL` is empty. |
| `GRAFANA_BIND` | empty | Address Grafana listens on; empty = all interfaces. |
| `GRAFANA_URL` | empty | Public Grafana URL, e.g. `https://grafana.example.net`. Used by Grafana for its own links and by the manager's "Open in Grafana" button. Empty = `http://<host the UI is opened on>:GRAFANA_PORT`. |

Grafana runs with anonymous access, sign-up, Gravatar, analytics, update checks, the news feed
and plugin preinstallation disabled (see `docker-compose.yml`).

## Prometheus and metrics

| Variable | Default | Description |
|---|---|---|
| `PROMETHEUS_BIND` | `127.0.0.1` | Address Prometheus listens on. Keep loopback unless you secure it. |
| `PROMETHEUS_PORT` | `9090` | Prometheus port. Grafana's data source points at `127.0.0.1:PROMETHEUS_PORT`. |
| `PROMETHEUS_RETENTION` | `90d` | TSDB retention (`--storage.tsdb.retention.time`). |
| `METRICS_TOKEN` | empty | Bearer token required on the manager's `/metrics`. Empty = generated once; the current token is always written to `data/prometheus/token`, which the Prometheus container reads. Set it to pin a known value: `openssl rand -hex 32`. |
| `METRICS_REPLAY_HOURS` | `6` | ROPs younger than this are sent live, one ROP per scrape, after an outage; older or missed ROPs are exported to `data/prometheus/backfill` and bulk-imported. Range 1 to 11; must stay below Prometheus' 12 h out-of-order window. |
| `METRICS_REFRESH_SECONDS` | `30` | How often the live-state metrics (`bbu_*`) are rebuilt. Range 10 to 300. |
| `METRICS_BACKFILL_KEEP_DAYS` | `3` | Days imported backfill files are kept. Range 1 to 90. |

## Docker volumes

| Variable | Default | Description |
|---|---|---|
| `EEM_VOLUME_PREFIX` | `easyelementmanager` | Prefix of the named volumes `<prefix>_prometheus-data` and `<prefix>_grafana-data`. Installs made before the EasyElementManager rename set the old Compose project name here (e.g. `myproject` for `myproject_prometheus-data`) to keep their Prometheus and Grafana data. List volumes with `docker volume ls`. |

## Set by the image or Compose (normally not changed)

| Variable | Where | Value | Description |
|---|---|---|---|
| `DATA_DIR` | image | `/data` | Data directory inside the container (bind mount of `./data`). |
| `STATIC_DIR` | image | `/app/static` | Built web UI served by the backend. |
| `MOSHELL_PATH` | image | `/opt/moshell/moshell` | moshell script (*UI*). |
| `PYTHONUNBUFFERED` | image | `1` | Unbuffered logs. |
| `BBU_LIGHT` | not set | `1` to enable | Development: start without PM collection, notifications, the startup full read and automatic snapshots (one NETCONF session, index from the latest snapshot). For a second instance next to a running one. |
| `BBU_TARGET` | compose → prometheus | `127.0.0.1:${APP_PORT}` | Scrape target written by the Prometheus wrapper (`deploy/prometheus/entrypoint.sh`). |
| `BBU_JOB`, `BBU_INSTANCE` | prometheus wrapper | `bbu-manager` | Job and instance labels of the manager's series; must match `prometheus.yml`. Kept unchanged across the rename so existing series continue. |
| `BBU_SHARED`, `BBU_TSDB_PATH`, `BBU_IMPORT_INTERVAL` | prometheus wrapper | `/bbu`, `/prometheus`, `30` | Mount of `data/prometheus`, TSDB path, and seconds between backfill import passes. |
| `BBU_PROMETHEUS_URL` | compose → grafana | `http://127.0.0.1:${PROMETHEUS_PORT}` | URL of the provisioned Prometheus data source. |

## Files in `data/`

| Path | Content |
|---|---|
| `devices.json` | device registry; service passwords encrypted (mode 600) |
| `.devkey` | key that decrypts those passwords |
| `.secret` | session-cookie signing key |
| `.sftp`, `sftp_host_rsa` | embedded SFTP server password and host key |
| `settings.json` | values saved on the Settings page |
| `devices/<id>/` | per device: `app.db` (journal, events, PM counters, log index), `snapshots/`, `pm/` |
| `transfer/<id>/` | SFTP transfer area per device (logs, backups and the vault, esi, upgrade, uploads, misc) |
| `mom/` | each node's model files, cached per software version |
| `prometheus/` | scrape token and PM history backfill files |
