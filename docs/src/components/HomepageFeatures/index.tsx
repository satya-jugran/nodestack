import type {ReactNode} from 'react';
import clsx from 'clsx';
import Heading from '@theme/Heading';
import styles from './styles.module.css';

type FeatureItem = {
  title: string;
  badge?: string;
  description: ReactNode;
};

const FeatureList: FeatureItem[] = [
  {
    title: 'Multi-Database & Multi-Tenant',
    description: (
      <>
        Host multiple isolated application tenants with native support for SQLite, PostgreSQL, and Microsoft SQL Server, seamless live migrations, and dedicated schemas.
      </>
    ),
  },
  {
    title: 'External OIDC, RBAC & API Keys',
    badge: 'v2.11.0',
    description: (
      <>
        Per-app Local, External OIDC (JWKS, DPoP &amp; Post-Quantum ML-DSA), or Hybrid auth with auto-provisioned <code>_identities</code>, unified RBAC, and scoped M2M API keys.
      </>
    ),
  },
  {
    title: 'Scheduler & Cron Engine',
    description: (
      <>
        Recurring task automation with 5-field cron syntax, macros, priority wake-up queueing, missed-run catchup policies, and direct binding to Functions, Flows, and Snapshots.
      </>
    ),
  },
  {
    title: 'Serverless Functions & Flows',
    description: (
      <>
        Sandboxed QuickJS-Wasm serverless execution with Anti-SSRF firewalls, structured observability logging, and visual state machine workflow orchestration.
      </>
    ),
  },
  {
    title: 'Transactional Background Queues',
    description: (
      <>
        Durable multi-database message queues with atomic claiming, worker leases, heartbeats, strict partition FIFO ordering, exponential retries, and dead-letter queues.
      </>
    ),
  },
  {
    title: 'Outbound Webhooks Engine',
    description: (
      <>
        Event-driven HTTP dispatch engine with HMAC-SHA256 signature verification, delivery logs, automated retry backoff, and Anti-SSRF network firewalls.
      </>
    ),
  },
  {
    title: 'SQL Views, CRUD & Realtime SSE',
    description: (
      <>
        Read-only SQL view collections with AST security &amp; dependency resolution, automatic REST endpoints, visual designers, and live SSE change streams with row-level security.
      </>
    ),
  },
  {
    title: 'Snapshots & Time-Travel',
    description: (
      <>
        Atomic SQLite state checkpoints with non-destructive rollbacks, file storage preservation, live schema drift tracking, and FIFO capacity limits.
      </>
    ),
  },
  {
    title: 'Logs, Audit Trail & FTS5 Search',
    description: (
      <>
        Structured observability logs with live SSE tailing, hot/archive retention &amp; trace IDs, immutable audit diffs, and embedded FTS5 BM25 search.
      </>
    ),
  },
  {
    title: 'Extensible Plugin Architecture',
    description: (
      <>
        Principle of Least Privilege (PoLP) container isolation, sealed DI tokens, safe service capability allowlists, and fault-tolerant event boundaries.
      </>
    ),
  },
  {
    title: 'Type-Safe Client SDK & CLI',
    description: (
      <>
        Lightweight isomorphic TypeScript SDK with automatic JWT management, live typegen code generation, and an interactive developer CLI.
      </>
    ),
  },
  {
    title: 'Themed Web Admin Dashboard',
    description: (
      <>
        Sleek, reactive dashboard served directly from <code>/_/</code> with System, Light, and Dark modes, data grid, and visual rule builder.
      </>
    ),
  },
];

function Feature({title, badge, description}: FeatureItem) {
  return (
    <div className={clsx('col col--4', styles.featureCol)}>
      <div className="card" style={{
        height: '100%',
        padding: '1.75rem',
        borderRadius: '8px',
        border: '1px solid var(--ifm-color-emphasis-200)',
        display: 'flex',
        flexDirection: 'column',
      }}>
        <div style={{display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '0.75rem'}}>
          <Heading as="h3" style={{fontSize: '1.15rem', fontWeight: 600, margin: 0}}>
            {title}
          </Heading>
          {badge && (
            <span className="badge badge--primary" style={{fontSize: '0.75rem', padding: '0.2rem 0.5rem', borderRadius: '4px'}}>
              {badge}
            </span>
          )}
        </div>
        <p style={{color: 'var(--ifm-color-emphasis-700)', lineHeight: '1.6', fontSize: '0.92rem', margin: 0}}>
          {description}
        </p>
      </div>
    </div>
  );
}

export default function HomepageFeatures(): ReactNode {
  return (
    <section className={styles.features} style={{padding: '3.5rem 0'}}>
      <div className="container">
        <div className="row" style={{rowGap: '1.5rem'}}>
          {FeatureList.map((props, idx) => (
            <Feature key={idx} {...props} />
          ))}
        </div>
      </div>
    </section>
  );
}
