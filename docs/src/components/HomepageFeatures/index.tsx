import type {ReactNode} from 'react';
import clsx from 'clsx';
import Link from '@docusaurus/Link';
import Heading from '@theme/Heading';
import styles from './styles.module.css';

type FeatureItem = {
  title: string;
  to: string;
  icon: ReactNode;
  description: string;
};

const iconProps = {
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.9,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

const FeatureList: FeatureItem[] = [
  {
    title: 'Database',
    to: '/core-concepts/database-sqlite',
    icon: (
      <svg {...iconProps}>
        <ellipse cx="12" cy="5" rx="9" ry="3" />
        <path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
        <path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3" />
      </svg>
    ),
    description:
      'Dynamic collections, SQL views, full-text search, realtime streams, and incremental backups with smart restore across SQLite, PostgreSQL, or SQL Server.',
  },
  {
    title: 'IAM',
    to: '/auth-and-security/authentication',
    icon: (
      <svg {...iconProps}>
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <path d="m9 12 2 2 4-4" />
      </svg>
    ),
    description:
      'Built-in user directory, least-privilege access policies, social OAuth2 login, external OIDC verification, and scoped API keys.',
  },
  {
    title: 'Compute',
    to: '/functions/overview',
    icon: (
      <svg {...iconProps}>
        <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
      </svg>
    ),
    description:
      'Sandboxed serverless functions, visual workflows, durable background queues, scheduled cron jobs, and signed outbound webhooks.',
  },
  {
    title: 'Multi-Tenancy',
    to: '/core-concepts/multi-application',
    icon: (
      <svg {...iconProps}>
        <polygon points="12 2 2 7 12 12 22 7 12 2" />
        <polyline points="2 17 12 22 22 17" />
        <polyline points="2 12 12 17 22 12" />
      </svg>
    ),
    description:
      'Isolated application tenants in one server, swappable storage or messaging adapters, encrypted secrets, and specialized runtime roles.',
  },
  {
    title: 'Observability',
    to: '/auth-and-security/observability-logs',
    icon: (
      <svg {...iconProps}>
        <polyline points="22 12 18 12 15 21 9 3 6 12 2 12" />
      </svg>
    ),
    description:
      'Searchable structured logs with live SSE tailing, trace propagation, configurable retention policies, and immutable field-level audit trails.',
  },
  {
    title: 'Developer Tools',
    to: '/client-sdk/overview',
    icon: (
      <svg {...iconProps}>
        <polyline points="4 17 10 11 4 5" />
        <line x1="12" y1="19" x2="20" y2="19" />
      </svg>
    ),
    description:
      'Embedded admin dashboard, type-safe client SDK, interactive API docs, isolated plugins, and a zero-config command-line interface.',
  },
];

function Feature({title, to, icon, description}: FeatureItem) {
  return (
    <div className={clsx('col col--4', styles.featureCol)}>
      <Link to={to} className={styles.featureCardLink}>
        <div className={styles.featureCard}>
          <div className={styles.cardHeader}>
            <span className={styles.cardIcon}>{icon}</span>
            <Heading as="h3" className={styles.cardTitle}>
              {title}
            </Heading>
          </div>
          <p className={styles.cardDescription}>{description}</p>
          <span className={styles.cardLinkHint}>Explore guide &rarr;</span>
        </div>
      </Link>
    </div>
  );
}

export default function HomepageFeatures(): ReactNode {
  return (
    <section className={styles.features}>
      <div className="container">
        <div className={styles.sectionHeader}>
          <Heading as="h2" className={styles.sectionTitle}>
            Everything You Need in One Modular TypeScript Stack
          </Heading>
          <p className={styles.sectionSubtitle}>
            Database, IAM, storage, serverless compute, workflows, and queues — starting from one Node.js process.
          </p>
        </div>
        <div className="row" style={{rowGap: '1.5rem'}}>
          {FeatureList.map((props) => (
            <Feature key={props.title} {...props} />
          ))}
        </div>
      </div>
    </section>
  );
}
