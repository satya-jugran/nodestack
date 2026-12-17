---
sidebar_position: 5
id: access-rules
title: Visual Access Rules & Security
description: Row-level security rules and the visual clause builder
---

️ Access Rules & Security

NodeStack enforces granular Row-Level Security (RLS) on every collection action.

---

## The 5 Collection Actions

Each collection defines independent access rules for:
1. **List / Search**: Can the client query or search records?
2. **View**: Can the client fetch a single record by ID?
3. **Create**: Can the client insert a new record?
4. **Update**: Can the client modify an existing record?
5. **Delete**: Can the client remove a record?

---

## Rule States

Each action can have one of three rule states:

* **Locked (`null`)**: Only superusers and internal server-side code can execute this action. Blocked for regular users and public requests.
* **Public (`""` empty string)**: Anyone can execute this action, even without an authentication token.
* **Conditional Expression**: The action is only permitted if the rule expression evaluates to `true`.

---

## Rule Expression Syntax

Access rules can reference both the authenticated user (`@request.auth.*`) and the record data (`@request.data.*` or record fields):

| Preset / Rule | Description |
| :--- | :--- |
| `@request.auth.id != ""` | Must be logged in as any authenticated user. |
| `@request.auth.id = author` | Only the user who created the record can view/edit it. |
| `owner = @request.auth.id` | Match a `relation` field pointing to the unified `_users` IAM principal across Local, OAuth2, and External OIDC logins. |
| `@request.auth.role = 'admin'` | Only users with `role == 'admin'` in their token. |
| `@request.auth.roles ?= "editor"` | Exact element match on an array or whitespace-delimited token list (v2.11.0). |
| `@request.auth.scopes ?= "orders:write"` | Require a specific OAuth2/OIDC or API key scope using exact membership (v2.11.0). |
| `@request.auth.roles ?! "banned"` | Negated exact membership match (v2.11.0). |
| `@request.auth.actor.sub != ""` | Nested path access for delegated actor claims (v2.11.0). |
| `status = 'published'` | Only records where `status` is 'published' can be read. |
| `@request.auth.id = user` | Users can only access records linked to their own IAM user ID (`usr_...`). |

### Exact Membership Operators (`?=` / `?!`) & Nested Paths (v2.11.0)

In addition to `=`, `!=`, `>`, `>=`, `<`, `<=`, and substring match `~` / `!~`, NodeStack supports:
* **`?=` (Contains exact element)**: Matches when the left-hand array (such as `@request.auth.roles` or `@request.auth.scopes`) or whitespace-delimited string contains the exact right-hand value.
* **`?!` (Does not contain exact element)**: Negated exact membership check (evaluates to `false` when the left-hand `@request.*` operand is unresolved).
* **Nested Paths**: `@request.auth.*`, `@request.data.*`, and `@request.query.*` safely resolve dot-separated paths (e.g., `@request.auth.actor.sub`) while blocking prototype pollution keys.

---

## Visual Access Rule Builder

The Web Admin UI includes an interactive Visual Rule Builder:
* **Prebuilt Security Presets**: One-click configuration for "Public Read", "Authenticated Users Only", "Owner Only", or "Locked".
* **Live Syntax Validation**: Automatically checks your expression for syntax errors before saving.
* **Field Autocompletion**: Suggests collection fields and auth context variables.
