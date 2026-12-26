---
sidebar_position: 3
id: configuration
title: Configuration & Environment
description: Environment variables, startup flags, and database configuration for NodeStack
---

# ⚙️ Configuration & Environment

NodeStack can be configured via environment variables, CLI flags, or programmatic options.

---

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODESTACK_DATA_DIR` | `~/.nodestack/data` | Directory where SQLite database and uploaded files are stored (`./.nodestack/data` when initialized per-project). |
| `NODESTACK_PORT` | `8090` | HTTP port for the API server and Web Admin UI. |
| `NODESTACK_HOST` | `127.0.0.1` | Network interface to bind to (`0.0.0.0` for all interfaces/containers). |
| `NODESTACK_JWT_SECRET` | Auto-generated | Secret key used to sign and verify authentication tokens. |
| `NODESTACK_APP_NAME` | `NodeStack` | Application name displayed in the Web Admin UI and OpenAPI docs. |
| `NODESTACK_MAX_UPLOAD_SIZE` | `52428800` (50MB) | Maximum file size in bytes for multipart uploads. |
| `NODESTACK_CORS_ORIGIN` | `*` | Allowed CORS origins for browser clients. |
| `NODESTACK_LOG_LEVEL` | `info` | Logging verbosity (`fatal`, `error`, `warn`, `info`, `debug`, `trace`). |
| `NODESTACK_ROLE` | `all-in-one` | Runtime deployment role: `all-in-one`, `control-plane`, `api-gateway`, `worker`, or `scheduler` *(v3.0.0)*. |
| `NODESTACK_OIDC_ALLOWED_INTERNAL_HOSTS` | *(empty)* | Comma-separated allowlist of private/internal hostnames permitted for External OIDC discovery, JWKS, and introspection requests (cloud metadata and link-local IPs remain blocked). |
| `NODESTACK_TRUST_PROXY` | `false` | Trust reverse-proxy `X-Forwarded-*` headers in Fastify (recommended when enforcing DPoP behind a load balancer or reverse proxy). |
| `NODESTACK_BACKUP_DIR` | `<dataDir>/backups` | Tier 1 (`.env`-only) directory for local incremental backup archives and deduplicated blob pools *(v3.1.0)*. |
| `NODESTACK_BACKUP_PREFER_REPLICA` | `false` | Tier 1 (`.env`-only) flag preferring read replicas for backup reads when available *(v3.1.0)*. |
| `NODESTACK_BACKUP_TARGETS` | `local` | Tier 2 comma-separated backup targets (`local`, `s3`, or `local,s3`). Locks Admin UI target settings when set in `.env` *(v3.1.0)*. |
| `NODESTACK_BACKUP_S3_*` | *(unset)* | Tier 2 S3 backup credentials (`BUCKET`, `REGION`, `ENDPOINT`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `FORCE_PATH_STYLE`, `PREFIX`, falling back to `NODESTACK_S3_*`) *(v3.1.0)*. |
| `NODESTACK_S3_ALLOWED_INTERNAL_HOSTS` | *(empty)* | Tier 1 comma-separated allowlist of private/internal S3 hostnames (e.g., self-hosted MinIO or VPC endpoints) permitted past `SsrfGuard` *(v3.1.0)*. |

---

## Project Configuration (`.nodestack/`)

NodeStack resolves `dataDir` in strict order:
1. `-d, --dir <path>` CLI flag
2. `NODESTACK_DATA_DIR` environment variable
3. Project-local `.nodestack/config.json` (walking up from the current directory)
4. Global default: `~/.nodestack/data`

When you want isolated project-local storage and saved CLI defaults (`dataDir`, `http`, `app`, `dev`), initialize `.nodestack/` once in your workspace root:

```bash
npx @nodestackapp/server init
```

This creates `.nodestack/config.json` (defaulting `dataDir` to `./.nodestack/data`) and `.nodestack/.gitignore` (ignoring `data/`) so all CLI commands work without repeating `-d, --dir`:

```bash
# View current configuration
nodestack config show

# Update dataDir or default HTTP bind address
nodestack config set dataDir ./my_data
nodestack config set http 127.0.0.1:3000

# Read or unset a specific key
nodestack config get dataDir
nodestack config unset http
```

---

## CLI Flags

You can pass configuration flags directly when launching NodeStack:

```bash
# Launch on custom port and host
npx @nodestackapp/server start --http 0.0.0.0:3000

# Override data directory for a one-off command or Docker/CI
npx @nodestackapp/server -d /var/data/nodestack start

# Run a dedicated Data Plane gateway (mounts /api/v1/tenants/* and /api/v1/health only)
npx @nodestackapp/server start --role api-gateway

# Opt in to deprecated v2 unversioned /api/* compatibility routes (disabled by default in v3)
npx @nodestackapp/server start --enable-legacy-routes
```

---

## Database Management CLI (`nodestack db`)

NodeStack includes built-in commands for managing database engines, performing connection diagnostics, and running live data migrations across SQLite, PostgreSQL, and MSSQL:

```bash
# Display active engine status, connection health, and latency
nodestack db status [--app <app-slug>]

# Test connection to a PostgreSQL or MSSQL target
nodestack db test postgres "postgres://user:pass@localhost:5432/nodestack?ssl=true"
nodestack db test mssql --host localhost --port 1433 --user sa --password secret --database myapp

# Save configuration without migrating immediately
nodestack db configure postgres "postgres://user:pass@localhost:5432/nodestack"

# Live migration and engine cutover
nodestack db switch postgres "postgres://user:pass@localhost:5432/nodestack" --migrate --confirm migrate
```

---

## Programmatic Configuration

When using NodeStack as a library in TypeScript:

```typescript
import { NodeStack } from '@nodestackapp/server';

const app = await NodeStack.create({
  dataDir: './my_app_data',
  port: 8090,
  host: '0.0.0.0',
  role: 'all-in-one', // 'all-in-one' | 'control-plane' | 'api-gateway' | 'worker' | 'scheduler'
  enableTransitionalLegacyRoutes: false, // default: false (set true to opt into deprecated /api/* aliases)
  jwtSecret: process.env.JWT_SECRET || 'super-secret-key-32-chars-min',
  appName: 'My Custom App',
  cors: {
    origin: ['https://myapp.com', 'http://localhost:3000'],
    credentials: true,
  },
  oidcAllowedInternalHosts: ['keycloak.internal'],
  trustProxy: true,
  // Optional v3 extensibility hooks:
  // secretVault: myCustomSecretVault,
  // modules: [myCustomModule],
  // configureHost: (rootContainer) => { ... },
  // configureTenant: (tenantContainer, tenantApp) => { ... },
});

await app.start();
```
