# Security Policy

Security is a core priority for **NodeStack**. We appreciate responsible disclosure of security vulnerabilities and will work with reporters to verify and resolve valid issues promptly.

---

## Supported Versions

Security fixes are released for the latest `3.x` version of NodeStack and its official workspace packages (`@nodestackapp/server`, `@nodestackapp/contracts`, `nodestack-client`, and official `@nodestackapp/*` plugins).

| Version | Supported |
| :--- | :---: |
| `3.x` (latest) | :white_check_mark: |
| `< 3.0` | :x: |

We recommend keeping your NodeStack installation and Node.js runtime (`>= 24.0.0`) up to date.

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, submit a private report via **GitHub Security Advisories**:

- **[Report a vulnerability privately](https://github.com/satya-jugran/nodestack/security/advisories/new)**

### What to Include

To help us reproduce and assess the issue quickly, please include:

- **Affected package / component** (e.g., `@nodestackapp/server`, `nodestack-client`, Admin UI, IAM/Auth, SQL Views, Functions sandbox, storage/backup drivers, or a specific plugin)
- **Version & environment** (NodeStack version, Node.js version, OS, and database driver such as SQLite, PostgreSQL, or MSSQL)
- **Reproduction steps** or a minimal proof of concept (PoC)
- **Security impact** (e.g., authentication bypass, cross-tenant data access, SSRF, SQL injection, sandbox escape, or secret exposure)
- **Suggested fix or mitigation**, if you have one

---

## Response & Disclosure Process

We follow coordinated vulnerability disclosure on a best-effort basis:

1. **Acknowledgement:** We aim to acknowledge receipt of your report within **3 business days**.
2. **Triage & Investigation:** We aim to confirm reproducibility and severity within **7 business days** and keep you updated on progress.
3. **Fix & Release:** Valid vulnerabilities are patched privately (via GitHub's temporary private fork when needed) and released as a new version.
4. **Public Disclosure:** Once a fix is published—or on a mutually agreed timeline—we will publish a GitHub Security Advisory (and request a CVE where appropriate) and credit you if desired.

Please refrain from publicly disclosing details of a reported vulnerability until a fix has been released and users have had reasonable time to upgrade.

---

## Scope

### In Scope

- Authentication, session management, OAuth2/OIDC, M2M API keys, and super-admin controls
- Multi-tenant isolation and row-level access rule enforcement
- SQL Views AST validation and query injection protections
- Serverless Functions QuickJS-Wasm sandboxing and Anti-SSRF firewall
- AES-GCM Secret Vault handling and backup/restore data handling
- Official packages (`@nodestackapp/server`, `@nodestackapp/contracts`, `nodestack-client`, and official plugins in `packages/plugins/`)
- Embedded Admin UI (`/_/`) XSS, CSRF, or privilege escalation issues

### Out of Scope

- Security issues resulting solely from operator misconfiguration in self-hosted environments (e.g., weak passwords, leaked API keys/env vars, or running without TLS behind an insecure proxy)
- Vulnerabilities in third-party upstream services or external accounts (see [NOTICE.md](./NOTICE.md))
- Example/demo applications under `examples/` when used outside demonstration contexts
- Automated scanner output without a concrete, reproducible exploit path
- Social engineering, phishing, or denial-of-service testing against external demo deployments

---

## Third-Party Integrations & Disclaimer

Please also review [NOTICE.md](./NOTICE.md) and [LICENSE](./LICENSE) regarding operator responsibilities for third-party credentials, API keys, and upstream services.
