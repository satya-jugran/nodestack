---
sidebar_position: 2
id: oauth2
title: OAuth2 & Social Logins (PKCE)
description: Native OAuth2 flows for Google, GitHub, Apple, Discord, and Microsoft using PKCE code exchange
---

# OAuth2 & Social Logins (PKCE)

NodeStack supports native OAuth2 authentication with PKCE (Proof Key for Code Exchange, RFC 7636) for public web SPAs, mobile apps, and server environments.

---

## Supported Providers

* **Google** (`google`): OpenID Connect, verified email matching, name & avatar syncing.
* **GitHub** (`github`): Public/private email resolution, username & avatar syncing.
* **Apple** (`apple`): Sign in with Apple, secure ID token parsing, relay email support.
* **Discord** (`discord`): User identify & email scopes, CDN avatar syncing.
* **Microsoft** (`microsoft`): Azure AD / Microsoft Identity, profile & email resolution.

---

## Configuring Providers

Set provider credentials in your `.env` or system environment variables:

```bash
# Google
OAUTH_GOOGLE_CLIENT_ID="your_google_client_id.apps.googleusercontent.com"
OAUTH_GOOGLE_CLIENT_SECRET="your_google_client_secret"

# GitHub
OAUTH_GITHUB_CLIENT_ID="your_github_client_id"
OAUTH_GITHUB_CLIENT_SECRET="your_github_client_secret"

# Discord
OAUTH_DISCORD_CLIENT_ID="your_discord_client_id"
OAUTH_DISCORD_CLIENT_SECRET="your_discord_client_secret"

# Microsoft
OAUTH_MICROSOFT_CLIENT_ID="your_microsoft_app_id"
OAUTH_MICROSOFT_CLIENT_SECRET="your_microsoft_client_secret"

# Apple
OAUTH_APPLE_CLIENT_ID="your_apple_service_id"
OAUTH_APPLE_CLIENT_SECRET="your_apple_client_secret"
```

---

## How to Use with `nodestack-client`

The TypeScript SDK provides zero-dependency PKCE code challenge generation and authentication methods.

### 1. Discover Auth Providers & Generate PKCE
Fetch configured providers along with precomputed cryptographic state and code challenges:

```typescript
import { NodeStackClient } from 'nodestack-client';

const client = new NodeStackClient('http://localhost:8090');

// List active authentication methods and OAuth2 providers
const { authProviders } = await client.auth.listMethods('http://localhost:3000/callback');

console.log('Available providers:', authProviders.map(p => p.name));
// e.g. ['google', 'github', 'discord']

const google = authProviders.find(p => p.name === 'google');
```

Each provider object contains:
* `name`: Provider identifier (`google`, `github`, etc.)
* `displayName`: Human-readable name
* `authUrl`: Full authorization URL containing `client_id`, `state`, `code_challenge`, and `code_challenge_method=S256`
* `codeVerifier`: The random secret verifier needed for token exchange

### 2. Redirect User to Provider
Redirect the user or open a popup with `google.authUrl`. Once the user grants consent, the provider redirects back to your redirect URI with `?code=...&state=...`.

### 3. Complete Token Exchange

#### Option A: Direct Redirect Flow
Exchange the authorization code and PKCE code verifier on your callback page:

```typescript
// On your OAuth callback page (/callback):
const urlParams = new URLSearchParams(window.location.search);
const code = urlParams.get('code');

const authData = await client.auth.authWithOAuth2({
  provider: 'google',
  code: code!,
  codeVerifier: google.codeVerifier, // Retrieved from step 1
  state: google.state, // Or urlParams.get('state')
  redirectUrl: 'http://localhost:3000/callback',
});

console.log('Logged in user:', authData.user);
console.log('Is new registration:', authData.meta.isNew);
console.log('Session valid:', client.authStore.isValid);
```

#### Option B: Popup Flow (Recommended for Single-Page Apps)
You can let `nodestack-client` handle the exchange seamlessly in a popup window:

```typescript
// In your SPA component:
const authData = await client.auth.authWithOAuth2({
  provider: 'google', // or 'apple', 'github', 'discord', etc.
  urlCallback: (url) => window.open(url, '_blank', 'width=500,height=650'),
  redirectUrl: 'http://localhost:8090/api/oauth2-redirect', // Built-in NodeStack callback endpoint
});
```

#### Callback Handling

**Option 1: Built-in NodeStack Callback (Zero-Config — Recommended)**
NodeStack provides built-in endpoints (`/api/oauth2-redirect` or `/api/oauth2/callback`) that automatically accept both standard GET query parameters (Google, GitHub, Discord) and Apple's HTTP POST `form_post` submissions. The server renders the popup postMessage handshake and closes the window automatically.

**Option 2: Custom Callback Page (`/callback`)**
If you host your own callback page or server route:
* Standard OAuth providers (Google, GitHub, Discord, Microsoft) submit credentials via **HTTP GET query parameters** (`?code=...&state=...`).
* Apple strictly requires **`response_mode=form_post`** when requesting scopes (`name`, `email`), submitting credentials via **HTTP POST body** (`application/x-www-form-urlencoded`).

For custom frontend/server callback routes, notify `window.opener`:
```html
<script>
  // Read parameters from URL query string (GET) or server-rendered POST payload (Apple form_post)
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code') || /* server-injected POST body */ undefined;
  const state = params.get('state') || /* server-injected POST body */ undefined;
  const error = params.get('error') || params.get('error_description');
  const user = /* server-injected POST body for Apple form_post */ undefined;

  if (window.opener) {
    window.opener.postMessage({
      type: 'nodestack_oauth_callback',
      code: code,
      state: state,
      error: error,
      user: user, // Apple sends user payload ({ name: { firstName, lastName } }) in form_post
    }, window.location.origin);
  }
</script>
```

> [!TIP] Security Guardrails in Popup Flow
> `nodestack-client` strictly validates incoming `postMessage` events against the expected origin, the specific popup window source, and the session's cryptographic `state` before exchanging tokens, failing closed against spoofed frames or hijacked messages.

On success, `nodestack-client` automatically persists the token and user record in `authStore`.

---

## User Provisioning & Account Linking

* **New Users**: NodeStack automatically provisions a unified IAM user in `_users` (`authSource: 'oauth2'`, `verified: true` when provider confirms email) with a linked row in `_identities`.
* **Existing Accounts**: If an account with the same email already exists, NodeStack automatically links the external identity **only if `autoLinkVerifiedEmail` is enabled and the provider asserts `email_verified: true`** (preventing account takeover; unverified matches return `409 ACCOUNT_LINK_REQUIRED`).
* **Listing Linked Identities**:
  ```typescript
  const linked = await client.auth.listMyIdentities();
  ```
* **Unlinking an Identity**:
  ```typescript
  await client.auth.unlinkMyIdentity(linked[0].id);
  ```

---

## Distributed PKCE Session Caching (v3.1.0)

In multi-node or split-role deployments where the OAuth2 redirect callback may land on a different `api-gateway` instance than the one that initiated the flow, `OAuthProviderRegistry` automatically backs PKCE state sessions with the tenant/host `ICacheStore` (10-minute TTL under `oauth:pkce:<appId>:<state>`). Provide a shared `ICacheStore` implementation (e.g., Redis) via `configureHost` / `TOKENS.CacheStore` to share PKCE state seamlessly across gateway replicas.

---

## REST API Reference

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/auth/methods` | List enabled auth methods and active OAuth2 providers with PKCE challenge and authorization URLs. |
| `POST` | `/api/auth/oauth2` | Exchange authorization code and PKCE `codeVerifier` for a unified IAM session JWT. |
| `GET` | `/api/auth/me/identities` | List linked external identities for the authenticated user. |
| `DELETE` | `/api/auth/me/identities/:identityId` | Unlink an external identity (guarded against self-lockout). |
