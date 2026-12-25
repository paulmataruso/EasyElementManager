# Contributing

Thanks for helping. Bug reports, fixes and features are welcome; please read this first.

## Ground rules

- **Never test against equipment you are not authorised to use.** Changes that write to a node
  (commits, actions, restores, software activation) must be tried on a lab node.
- Do not commit secrets, node addresses, credentials, PM data, configuration snapshots, backups or
  model files from a real network. `.gitignore` excludes `.env`, `data/` and `backups/`; check
  `git status` before you commit, and review screenshots for identifying data.
- Do not add moshell or any other proprietary vendor software or documentation to the repository.

## Development setup

```bash
# backend (Python 3.12)
cd backend && python -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
DATA_DIR=./data uvicorn app.main:app --port 8090 --reload

# frontend (Node 22): Vite dev server on :5173, proxies /api and /ws to :8090
cd frontend && npm ci && npm run dev
```

`BBU_LIGHT=1` starts the backend without PM collection, notifications, the startup full read and
automatic snapshots: use it for a second instance next to a running one (give it another
`APP_PORT`, `SFTP_SERVER_PORT` and `DATA_DIR`).

## Checks

The same checks run in CI (`.github/workflows/ci.yml`):

```bash
cd frontend && npm ci && npx tsc --noEmit -p . && npx vite build
python -m compileall -q backend/app
docker build -t easyelementmanager:dev .
```

## Code style

- **Backend**: plain FastAPI endpoints; blocking node I/O runs in worker threads. Keep modules
  focused (see the layout in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)). Anything that writes
  to a node goes through the changeset/journal path so it can be previewed and undone.
- **Frontend**: React function components and TypeScript `strict`. Use the theme tokens in
  `frontend/src/styles.css` (no hard-coded colours); status colours always come with an icon and a
  label. Keep text contrast at 4.5:1 or better and every control keyboard-reachable.
- Prefer behaviour driven by the node's model (MOM) over per-class special cases.
- Grafana dashboards are generated: edit `deploy/grafana/gen_dashboards.py` and run it, do not
  edit the JSON. Keep dashboard UIDs stable.
- Do not rename environment variables, cookies, `localStorage` keys, API paths or metric names
  without a migration: existing installs depend on them.

## Tools

`tools/` holds maintenance scripts (Node 22; `cd tools && npm install`):

- `node brand/build.mjs`: regenerates the logo SVGs in `docs/brand/`, the favicons in
  `frontend/public/` and `docs/brand/social-preview.png`.
- `node screenshots/capture.mjs`: captures `docs/screenshots/*.png` from a running instance. It
  signs in through the UI and only navigates (read-only). Credentials come from the environment:

  ```bash
  EEM_BASE=http://127.0.0.1:8090 EEM_DEVICE=<device id> \
  EEM_USERNAME=<node account> EEM_PASSWORD=<password> node screenshots/capture.mjs
  ```

Both use a Playwright-compatible Chromium: set `CHROME_PATH`, or install one with
`npx playwright-core install chromium`.

## Pull requests

- One topic per pull request, with a short description of what and why, and how you tested it
  (lab node, release, which pages).
- Update `README.md`, `docs/` and `CHANGELOG.md` (section *Unreleased*) when behaviour or
  configuration changes.
- Screenshots for UI changes help review.
