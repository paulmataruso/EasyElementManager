# Installing EasyElementManager

This guide takes a fresh Linux host to a running manager with Prometheus and Grafana. Every
`.env` variable is described in [CONFIGURATION.md](CONFIGURATION.md).

> **Warning:** EasyElementManager has full write access to the nodes you add: it can change configuration,
> lock cells, restart units and restore backups on live base stations. Install it on a host only
> trusted operators can reach, and read [SECURITY.md](SECURITY.md).

## Contents

1. [Prerequisites](#1-prerequisites)
2. [Get the code](#2-get-the-code)
3. [Configure `.env`](#3-configure-env)
4. [moshell (optional)](#4-moshell-optional)
5. [Start](#5-start)
6. [First login](#6-first-login)
7. [Adding devices](#7-adding-devices)
8. [Grafana](#8-grafana)
9. [Upgrades](#9-upgrades)
10. [Backing up the manager](#10-backing-up-the-manager)
11. [Uninstall](#11-uninstall)
12. [Troubleshooting](#12-troubleshooting)

## 1. Prerequisites

### Host

| | |
|---|---|
| OS | Linux (x86_64). Host networking is required, so Docker Desktop on macOS/Windows is not supported. |
| Docker | Docker Engine 24 or newer with the Compose plugin v2 (`docker compose version`) |
| CPU / RAM | 2 cores and 2 GB RAM are enough for a handful of nodes; the image build (Node + Python) briefly needs more |
| Disk | about 2 GB for images, plus data: each node's MOM cache (tens of MB), PM files and history (`PM_KEEP_DAYS`), configuration snapshots, backups in the vault, and the Prometheus TSDB (`PROMETHEUS_RETENTION`) |
| Tools | `git`, `openssl` (to generate secrets) |

The image build downloads npm and PyPI packages and the Debian packages for Java 17, Perl and
expect, so the host needs internet access during `docker compose build` (or a registry mirror).

### Network

The manager container runs with **host networking**: it uses the host's addresses and ports
directly.

| From | To | Port (default) | Purpose |
|---|---|---|---|
| operators' browsers | manager host | TCP 8090 (`APP_PORT`) | web UI and API |
| operators' browsers | manager host | TCP 3000 (`GRAFANA_PORT`) | Grafana |
| manager | each node | TCP 830 | NETCONF over SSH (reads, edits, actions, notifications) |
| manager | each node | TCP 2023 | ECLI (COM CLI over SSH) |
| manager | each node | TCP 4192 | COLI (node shell over SSH) |
| manager | each node | TCP 2024 | SFTP (node file system, PM ROP files) |
| manager | each node | TCP 443 | HTTPS (download of the node's model files, MOM) |
| each node | manager host | TCP 2222 (`SFTP_SERVER_PORT`) | node pushes log exports, backups and ESI bundles; pulls upgrade packages and backups |

Prometheus listens on `127.0.0.1:9090` only; nothing outside the host needs it.

### Node side

- NETCONF, ECLI, COLI and SFTP enabled on their usual ports (or note the ports you use: they are
  set per device).
- A node account for each operator. EasyElementManager signs you in to a device with that node's
  own accounts; the node checks the password and its role decides what you may do.
- A service account per device for background monitoring (PM collection, alarms, notifications,
  snapshots). A read-capable role is enough for monitoring; it is the account you enter in
  **Add device**.
- The node must be able to open TCP connections to the manager host on port 2222 for log, backup
  and ESI exports. If the node reaches the manager through NAT, set `CALLBACK_HOST`.

## 2. Get the code

```bash
git clone <repository-url> easyelementmanager
cd easyelementmanager
```

The directory name becomes the Docker Compose project name (container labels and the default
network). Volume names do not depend on it: see `EEM_VOLUME_PREFIX`.

## 3. Configure `.env`

```bash
cp .env.example .env
chmod 600 .env
```

Then edit `.env`. Only one value is required:

**`GRAFANA_ADMIN_PASSWORD`**: Compose refuses to start any service while it is empty. Generate one:

```bash
sed -i "s|^GRAFANA_ADMIN_PASSWORD=.*|GRAFANA_ADMIN_PASSWORD=$(openssl rand -base64 24 | tr -d '/+=')|" .env
grep ^GRAFANA_ADMIN_PASSWORD= .env     # note it for the Grafana login
```

Optional values worth setting now:

- **`METRICS_TOKEN`**: the bearer token Prometheus uses to scrape `/metrics`. Empty is fine (one is
  generated into `data/prometheus/token`); pin a value if something else also scrapes the manager:

  ```bash
  sed -i "s|^METRICS_TOKEN=.*|METRICS_TOKEN=$(openssl rand -hex 32)|" .env
  ```

- **`NODE_NAME`, `NODE_HOST`, `NODE_USERNAME`, `NODE_PASSWORD`**: a first device, added on the first
  start if the registry is empty. Leave `NODE_HOST` empty to add devices in the UI instead.
- **`MOSHELL_DIR`**: see the next section.
- **`CALLBACK_HOST`**: only if the nodes must reach this host on an address other than the one the
  manager detects (NAT, several interfaces).
- **`APP_PORT`, `SFTP_SERVER_PORT`, `GRAFANA_PORT`**: if the defaults are taken on this host.

## 4. moshell (optional)

moshell is proprietary software. It is **not part of EasyElementManager and is never bundled**
with it. If you have a licensed installation, the manager can run it in the browser (the
**moshell** terminal and **moshell batch**):

```bash
# .env
MOSHELL_DIR=/opt/moshell        # the directory that contains the moshell script
```

The directory is mounted at `/opt/moshell` in the container. The image already contains Java 17, Perl, expect and the OpenSSH client tools
that moshell needs. With `MOSHELL_DIR` empty, Compose mounts an empty `./moshell` directory and
only the moshell features are unavailable; everything else works.

## 5. Start

```bash
docker compose up -d --build
docker compose ps                         # all three services "running", later "healthy"
docker logs -f easyelementmanager         # Ctrl-C to stop following
curl -fsS http://127.0.0.1:8090/healthz   # {"ok":true}
```

The first build takes a few minutes. On its first start the manager creates `./data` (device
registry, keys, databases) and, for each device, downloads the node's model files over HTTPS
and reads the full configuration once. The first configuration read of a large node takes a
minute or two.

## 6. First login

Open `http://<this-host>:8090`. The landing page lists the devices in a folder tree. Select one
and click **Connect**, then sign in with **an account of that node** (the same one you use for
moshell or the Element Manager). The node checks the password; the manager has no accounts of
its own.

- A session is per device and lasts 12 hours. Signing in to another device does not sign you out
  of the first.
- After 8 failed sign-ins within 5 minutes from one address, further attempts are refused for a
  few minutes.

## 7. Adding devices

On the landing page, click **Add device** and enter:

| Field | Notes |
|---|---|
| IP address or host name | the node's management address |
| Display name | defaults to the address |
| Folder | groups devices in the tree; `/` makes sub-folders, e.g. `Lab/Rack 1` |
| Node username / password | the **service account** used for background monitoring; stored encrypted in `data/devices.json` with the key in `data/.devkey` |
| Ports (advanced) | NETCONF 830, ECLI 2023, COLI 4192, SFTP 2024, HTTPS 443 |

**Connect & add** signs in to the node with that account (so it must be valid), then opens the
device. Edit or remove a device from its details card on the landing page; removing a device also
deletes its stored history (journal, PM, snapshots).

## 8. Grafana

Open `http://<this-host>:3000` and sign in as `GRAFANA_ADMIN_USER` (default `admin`) with
`GRAFANA_ADMIN_PASSWORD`. The **EasyElementManager** folder has five dashboards: Overview,
LTE cell KPIs, NR cell KPIs, Hardware & power, and PM counter explorer. The **Open in Grafana**
button on the Statistics page links to them (set `GRAFANA_URL` if Grafana is published under
another address, for example behind a reverse proxy).

PM history already stored by the manager is exported to Prometheus once and bulk-imported, so the
dashboards show the full history shortly after the first start. New ROPs arrive every 15 minutes,
5 to 35 minutes after the end of their period.

> The admin password is only applied when Grafana creates its database. To change it later:
> `docker exec eem-grafana grafana cli admin reset-admin-password '<new password>'`.

## 9. Upgrades

```bash
cd easyelementmanager
git pull
docker compose up -d --build
docker image prune -f        # optional: remove the previous image
```

`./data` and the Prometheus/Grafana volumes are kept. Database and data-layout changes are migrated
on start; read [CHANGELOG.md](../CHANGELOG.md) for anything that needs a manual step. Take a
manager backup first (next section).

### Upgrading from BBU Manager (before the rename)

EasyElementManager was called BBU Manager before version 2.0. The rename changed container,
service and volume names:

| | before | now |
|---|---|---|
| compose service / container | `bbu-manager` | `easyelementmanager` |
| containers | `bbu-prometheus`, `bbu-grafana` | `eem-prometheus`, `eem-grafana` |
| image | `bbu-manager:latest` | `easyelementmanager:latest` |
| volumes | `<project>_prometheus-data`, `<project>_grafana-data` | `${EEM_VOLUME_PREFIX}_prometheus-data`, `${EEM_VOLUME_PREFIX}_grafana-data` |

1. Find the existing volumes and set their prefix in `.env`, so Prometheus and Grafana keep their
   data:

   ```bash
   docker volume ls -q | grep -E '_(prometheus|grafana)-data$'
   # e.g. myproject_prometheus-data  ->  EEM_VOLUME_PREFIX=myproject
   echo 'EEM_VOLUME_PREFIX=myproject' >> .env
   ```

2. Recreate the stack. `--remove-orphans` removes the old `bbu-manager` container; it must go,
   because with host networking it holds ports 8090 and 2222:

   ```bash
   docker compose up -d --build --remove-orphans
   docker rm -f bbu-manager 2>/dev/null || true   # only if it was started outside this project
   ```

Environment variables, `./data`, cookies, API paths and metric names did not change.

## 10. Backing up the manager

**From the UI**: Backups → **Manager backup** downloads a `.tar.gz` with the device registry,
keys, settings, per-device databases (consistent SQLite copies), snapshots and the vault index,
optionally with vault files. Restore steps are inside the archive (`README.txt`) and on the same
page.

> **Caution:** the archive contains `data/.devkey` and the encrypted node passwords: whoever has it can
> recover the service-account credentials. Keep it offline or encrypted.

**From the shell** (complete, including MOM cache and raw PM files):

```bash
docker compose stop easyelementmanager
sudo tar -czf eem-data-$(date +%Y%m%d).tar.gz data
docker compose start easyelementmanager
```

The Prometheus and Grafana volumes can be rebuilt (PM history is re-exported from `./data` into an
empty Prometheus), but Grafana keeps users and any dashboards you created there. To keep them:

```bash
. ./.env
for v in prometheus-data grafana-data; do
  docker run --rm -v "${EEM_VOLUME_PREFIX:-easyelementmanager}_$v:/v:ro" -v "$PWD:/b" busybox \
    tar -czf "/b/eem-$v-$(date +%Y%m%d).tar.gz" -C /v .
done
```

Backups of the **nodes** themselves are made on the Backups page (node backups, off-node vault,
schedules); they are separate from the manager backup.

## 11. Uninstall

```bash
docker compose down              # stop and remove the containers and network
docker compose down -v           # ... and also delete the Prometheus and Grafana volumes
docker image rm easyelementmanager:latest
sudo rm -rf data                 # deletes the device registry, keys, history and the vault
```

Check that nothing in `data/transfer/*/backups/vault` is still needed before deleting `data`.

## 12. Troubleshooting

| Symptom | What to check |
|---|---|
| `set GRAFANA_ADMIN_PASSWORD in .env` and nothing starts | set `GRAFANA_ADMIN_PASSWORD` ([step 3](#3-configure-env)) |
| `address already in use` / container restarting | another process uses 8090, 2222, 3000 or 9090 (`sudo ss -ltnp`); change `APP_PORT`, `SFTP_SERVER_PORT`, `GRAFANA_PORT` or `PROMETHEUS_PORT`. After the rename, an old `bbu-manager` container may still be running ([upgrades](#upgrading-from-bbu-manager-before-the-rename)) |
| device stays *connecting* or *unreachable* | from the host: `nc -vz <node> 830`; check the service account on the device card (Edit) and the ports |
| sign-in refused with *too many failed logins* | wait 5 minutes; the limit is per client address |
| log export, backup export or ESI never completes | the node cannot reach `<manager>:2222`: firewall, routing, or the detected callback address is wrong; set `CALLBACK_HOST` (or on the Settings page) |
| moshell terminal fails to start | `MOSHELL_DIR` points at the directory that contains the `moshell` script; `docker exec easyelementmanager ls /opt/moshell` |
| Grafana dashboards empty | `curl -s 127.0.0.1:9090/api/v1/targets \| grep -o '"health":"[a-z]*"'` should show `up`; `docker logs eem-prometheus`; PM data appears after the first ROP collection (up to 35 min) |
| Grafana rejects the password from `.env` | it was changed after the first start; reset it ([section 8](#8-grafana)) |
| UI loads but a page shows an error box | `docker logs easyelementmanager --since 10m`; set `LOG_LEVEL=DEBUG` and restart for more detail |

Logs: `docker logs easyelementmanager`, `docker logs eem-prometheus`, `docker logs eem-grafana`.
The API documentation of the running manager is at `http://<this-host>:8090/api/docs`.
