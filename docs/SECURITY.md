# Security policy

EasyElementManager can change the configuration of live base stations. Treat any install as
privileged infrastructure.

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private vulnerability
reporting (the repository's **Security** tab → **Report a vulnerability**), or contact the
maintainers privately. Include the version or commit, the steps to reproduce, and the impact you
see. You should get an acknowledgement within a week.

Do not test against base stations or networks you are not authorised to use.

## Supported versions

Only the latest release receives fixes.

## Security model

- **No manager accounts.** Users sign in to each device with an account of that node; the node
  checks the password and its role decides what the user may do. Sessions are per device, kept in
  a signed cookie, and expire after 12 hours. Failed sign-ins are rate-limited per client address.
- **Anyone who can reach the web port sees the device list** (names, addresses, product facts),
  but cannot manage a device without a valid node account.
- **Service accounts** for background monitoring are stored encrypted in `data/devices.json`; the
  key is `data/.devkey`. Anyone with both can recover those passwords.
- **Embedded SFTP server**: one generated account (`data/.sftp`), jailed to `data/transfer/`.
- **Prometheus** listens on loopback only; `/metrics` requires a bearer token.
- **Grafana** requires an admin password; anonymous access and sign-up are disabled.
- Passwords are masked in changeset previews and in the journal.

## Hardening checklist

- Run the manager on a management network that only operators can reach. Firewall port 8090,
  3000 and 2222 to the addresses that need them (operators; nodes for 2222).
- The web server speaks plain HTTP. Put a TLS reverse proxy in front of it (the app trusts
  `X-Forwarded-*` headers, `--proxy-headers`), and of Grafana, when it is reachable beyond a lab.
- Give operators node accounts with the least role they need. Use a read-only role for the
  monitoring service account where possible.
- Protect `./data` (registry, keys, session secret, PM data, configuration snapshots, backup vault)
  and every manager backup archive: they contain the key that decrypts the service passwords.
- Keep `.env` private (`chmod 600 .env`); it holds the Grafana admin password and possibly a seed
  node password and `METRICS_TOKEN`.
- Rebuild regularly (`docker compose up -d --build`) to pick up base-image security updates.
- moshell is third-party software you provide; keep it from a trusted source.
