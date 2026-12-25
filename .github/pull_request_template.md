## What and why

<!-- What does this change, and why? Link the issue if there is one. -->

## How it was tested

<!-- Lab node product and release, pages exercised, commands run. Never test writes on
     equipment you are not authorised to use. -->

## Checklist

- [ ] `cd frontend && npx tsc --noEmit -p . && npx vite build` passes
- [ ] `python -m compileall -q backend/app` passes
- [ ] Changes that write to a node go through the changeset/journal path (preview, undo)
- [ ] No secrets, node addresses, credentials, PM data, snapshots or vendor software in the diff
- [ ] Screenshots reviewed for identifying data (if any)
- [ ] `README.md` / `docs/` / `CHANGELOG.md` updated if behaviour or configuration changed
- [ ] No renamed environment variables, cookies, `localStorage` keys, API paths or metric names
      (or a migration is included)
