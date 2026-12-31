# Contributing to NodeStack

Thank you for your interest in contributing to **NodeStack**! Contributions of all kinds—bug reports, documentation improvements, tests, plugins, and feature pull requests—are welcome.

---

## Contributor License Agreement (CLA)

Before any external pull request can be merged, contributors must agree to our [Contributor License Agreement (CLA)](./CLA.md).

- **How it works:** When you open your first pull request, our automated CLA Assistant bot will comment on the PR with a link to [CLA.md](./CLA.md).
- **How to sign:** Read the agreement and reply to the PR with:
  ```text
  I have read the CLA Document and I hereby sign the CLA
  ```
- **Sign once:** Once signed, your GitHub account is recorded and automatically verified on future PRs across open-source repositories maintained by Satya Jugran that use this CLA.

---

## Ways to Contribute

- **Report a Bug:** Open an issue with clear reproduction steps, expected vs. actual behavior, Node.js version, OS, and relevant logs.
- **Propose a Feature or RFC:** For non-trivial features or architectural changes, please open an issue to discuss the design before investing significant implementation time.
- **Improve Documentation:** Documentation lives in [`docs/`](./docs/) and can be previewed locally with `npm run docs`.
- **Submit a Pull Request:** Fix bugs, add tests, improve performance, or build features following the workflow below.

---

## Local Development Setup

### Prerequisites

- **Node.js** `>= 24.0.0` (see `engines` in [`package.json`](./package.json))
- **npm** `11+`

### Install & Build

```bash
# 1. Fork and clone the repository
git clone https://github.com/<your-username>/nodestack.git
cd nodestack

# 2. Install workspace dependencies
npm install

# 3. Run the full monorepo build (contracts, server, client, plugins, docs)
npm run build
```

### Useful Scripts

| Command | Description |
| :--- | :--- |
| `npm run dev` | Start the NodeStack dev server (`tsx`) with data in `./.nodestack/data` |
| `npm run build:fast` | Build the TypeScript server and bundle the embedded Admin UI |
| `npm run build` | Build all workspaces (`contracts`, `server`, `client`, `plugins`, `docs`) via Turborepo |
| `npm test` | Run the Vitest test suite |
| `npm run docs` | Start the local documentation dev server |
| `npm run demo:backend` | Run NodeStack with the e-commerce example template |

### Repository Layout

- `src/` — Core NodeStack runtime, control/data planes, database drivers, IAM, compute, and Admin UI
- `packages/contracts/` — Shared TypeScript contracts (`@nodestackapp/contracts`)
- `packages/client/` — First-party client SDK (`nodestack-client`)
- `packages/plugins/` — Official NodeStack plugins
- `tests/` — Vitest unit and integration test suites
- `docs/` — Documentation portal source
- `examples/` — Example applications (e.g., `examples/ecommerce-react`)

---

## Pull Request Guidelines

1. **Create a focused branch** from `master` (e.g., `fix/sqlite-fts-escaping` or `feat/webhook-retry-jitter`).
2. **Keep changes scoped:** Avoid mixing unrelated refactors or formatting churn into feature/bugfix PRs.
3. **Write or update tests:** New behavior and bug fixes should include tests in `tests/`.
4. **Verify locally before opening a PR:**
   ```bash
   npm test
   npm run build
   ```
5. **Update documentation:** If your change affects REST APIs, CLI commands, SDK types, or configuration, update the relevant files in `docs/` and `README.md`.
6. **Never commit secrets or local state:** Do not commit `.env` files, API keys, credentials, or local `./.nodestack/` database files.
7. **Complete the PR template** and sign the CLA via the bot comment on your PR.

---

## Security Vulnerabilities

Please **do not** report security vulnerabilities through public GitHub issues or pull requests. Instead, report them privately via GitHub's **Security Advisories** ("Report a vulnerability") on the repository's **Security** tab.

---

## License & Notice

NodeStack is licensed under the [MIT License](./LICENSE). Please also review [NOTICE.md](./NOTICE.md) and [CLA.md](./CLA.md) before contributing.
