import type { SchemaField, FieldType } from '../../schema/models/Field';

export interface GeneratedFilePayload {
  filename: string;
  originalName: string;
  buffer: Buffer;
  mimeType: string;
}

export interface FakerContext {
  index: number;
  total: number;
  collectionName: string;
  recordId: string;
  downloadFiles?: boolean;
  relationPool?: Map<string, string[]>; // collectionId/name -> record IDs
}

export interface FieldFakerResult {
  value: any;
  filePayload?: GeneratedFilePayload;
}

export interface FieldFakerHelpers {
  sample<T>(arr: readonly T[]): T;
  randomInt(min: number, max: number): number;
  randomFloat(min: number, max: number, decimals?: number): number;
  fullName(): string;
  firstName(): string;
  lastName(): string;
  email(nameHint?: string): string;
  price(min?: number, max?: number): number;
  fetchOrGenerateAvatar(
    name: string,
    seed: string,
    downloadFiles?: boolean,
    preferredFormat?: 'png' | 'svg'
  ): Promise<GeneratedFilePayload>;
  generatePlaceholderImage(
    title: string,
    seed: string,
    preferredFormat?: 'png' | 'svg'
  ): GeneratedFilePayload;
}

export interface IFieldFakerStrategy {
  generate(
    field: SchemaField,
    cleanName: string,
    context: FakerContext,
    recordAcc: Record<string, any>,
    helpers: FieldFakerHelpers
  ): Promise<FieldFakerResult> | FieldFakerResult;
}

const DOMAINS = ['example.com', 'techcorp.io', 'cloudstack.dev', 'acmemail.org', 'startup.co', 'venturelab.net'];
const COMPANIES = [
  'Acme Corporation', 'Nexus Digital', 'Apex Technologies', 'Starlight Systems',
  'Vanguard Media', 'Catalyst Innovations', 'Bluefin Dynamics', 'Pulse Creative',
  'Hyperion Labs', 'Crestview Analytics', 'AeroFlow Software', 'OmniPlatform Group',
];
const JOB_TITLES = [
  'Senior Product Designer', 'Fullstack Engineer', 'Head of Engineering',
  'Product Manager', 'DevOps Specialist', 'Marketing Director', 'Lead Data Scientist',
  'Frontend Architect', 'Security Engineer', 'Solutions Architect', 'Growth Lead',
];
const ARTICLE_TITLES = [
  'Top 10 Principles for Modern Interface Design',
  'Building Scalable Realtime Microservices with NodeStack',
  'The Future of Edge Computing and Embedded Databases',
  'Essential Product Strategies for Fast-Moving Startups',
  'Mastering Fullstack TypeScript in 2026',
  'Designing High-Conversion Developer Workflows',
  'A Deep Dive into SQLite and Single-Process Architectures',
  'Continuous Delivery & Zero-Downtime Deployment Best Practices',
  'How Modern Teams Balance Velocity and Reliability',
  'Creating Resilient Offline-First Web Applications',
];
const SENTENCES = [
  'Focused on building high-performance systems and intuitive user interfaces.',
  'Passionate about developer tooling, reactive state architecture, and API design.',
  'Dedicated to creating seamless digital experiences that scale effortlessly.',
  'Advocating for modern TypeScript standards, automated testing, and simplicity.',
  'Specializing in embedded database optimization, realtime sync, and clean UX.',
  'Leading engineering teams through hyper-growth while maintaining technical excellence.',
];
const CITIES = ['San Francisco', 'Austin', 'New York', 'Seattle', 'Berlin', 'London', 'Tokyo', 'Toronto', 'Amsterdam', 'Singapore', 'Stockholm', 'Dublin'];
const COUNTRIES = ['United States', 'Germany', 'United Kingdom', 'Japan', 'Canada', 'Netherlands', 'Australia', 'France', 'Sweden', 'Ireland'];
const STREETS = [
  '742 Evergreen Terrace', '221B Baker Street', '10 Downing Street',
  '350 Fifth Avenue', '456 Innovation Way', '128 Technology Drive',
  '88 Market Street', '101 Silicon Boulevard', '19 High Street',
];

const hasAny = (name: string, keywords: readonly string[]): boolean =>
  keywords.some((kw) => name.includes(kw));

interface SemanticRule<T> {
  readonly match: (cleanName: string) => boolean;
  readonly produce: (ctx: {
    field: SchemaField;
    cleanName: string;
    context: FakerContext;
    recordAcc: Record<string, any>;
    helpers: FieldFakerHelpers;
    min?: number;
    max?: number;
  }) => T;
}

const NUMBER_RULES: readonly SemanticRule<number>[] = [
  {
    match: (n) => hasAny(n, ['price', 'cost', 'amount', 'fee', 'salary', 'rate']),
    produce: ({ helpers, min, max }) => helpers.price(min ?? 9.99, max ?? 499.0),
  },
  {
    match: (n) => n === 'age',
    produce: ({ helpers, min, max }) => helpers.randomInt(min ?? 18, max ?? 70),
  },
  {
    match: (n) => hasAny(n, ['rating', 'score']),
    produce: ({ helpers, min, max }) => helpers.randomFloat(min ?? 3.5, max ?? 5.0, 1),
  },
  {
    match: (n) => hasAny(n, ['stock', 'qty', 'quantity', 'inventory']),
    produce: ({ helpers, min, max }) => helpers.randomInt(min ?? 0, max ?? 150),
  },
  {
    match: (n) => hasAny(n, ['views', 'likes', 'clicks', 'count']),
    produce: ({ helpers, min, max }) => helpers.randomInt(min ?? 10, max ?? 2500),
  },
  {
    match: (n) => n.includes('year'),
    produce: ({ helpers, min, max }) => helpers.randomInt(min ?? 2020, max ?? 2026),
  },
];

const FULL_NAME_KEYS = new Set([
  'name', 'fullname', 'author', 'authorname', 'customer', 'customername', 'user', 'username',
]);

const TEXT_RULES: readonly SemanticRule<string>[] = [
  {
    match: (n) => n === 'email' || n.includes('mail'),
    produce: ({ helpers, recordAcc }) =>
      helpers.email(recordAcc.name || recordAcc.full_name || recordAcc.title),
  },
  {
    match: (n) => hasAny(n, ['website', 'link']),
    produce: ({ helpers, cleanName, context }) =>
      `https://${helpers.sample(DOMAINS)}/${cleanName}/${context.index + 1}`,
  },
  { match: (n) => FULL_NAME_KEYS.has(n), produce: ({ helpers }) => helpers.fullName() },
  { match: (n) => n === 'firstname', produce: ({ helpers }) => helpers.firstName() },
  { match: (n) => n === 'lastname', produce: ({ helpers }) => helpers.lastName() },
  { match: (n) => hasAny(n, ['company', 'organization', 'org']), produce: ({ helpers }) => helpers.sample(COMPANIES) },
  { match: (n) => hasAny(n, ['role', 'job', 'position']), produce: ({ helpers }) => helpers.sample(JOB_TITLES) },
  { match: (n) => hasAny(n, ['title', 'headline', 'subject']), produce: ({ helpers }) => helpers.sample(ARTICLE_TITLES) },
  { match: (n) => hasAny(n, ['description', 'bio', 'about', 'summary', 'notes', 'content']), produce: ({ helpers }) => helpers.sample(SENTENCES) },
  { match: (n) => hasAny(n, ['street', 'address']), produce: ({ helpers }) => helpers.sample(STREETS) },
  { match: (n) => n.includes('city'), produce: ({ helpers }) => helpers.sample(CITIES) },
  { match: (n) => n.includes('country'), produce: ({ helpers }) => helpers.sample(COUNTRIES) },
  { match: (n) => hasAny(n, ['zip', 'postal']), produce: ({ helpers }) => `${helpers.randomInt(10000, 99999)}` },
  {
    match: (n) => hasAny(n, ['phone', 'mobile', 'tel']),
    produce: ({ helpers }) => `+1 (555) ${helpers.randomInt(100, 999)}-${helpers.randomInt(1000, 9999)}`,
  },
  {
    match: (n) => n.includes('slug'),
    produce: ({ helpers, context }) =>
      `${helpers.sample(ARTICLE_TITLES).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${context.index + 1}`,
  },
  {
    match: (n) => n.includes('status'),
    produce: ({ helpers }) => helpers.sample(['active', 'pending', 'completed', 'archived']),
  },
];

const JSON_RULES: readonly SemanticRule<any>[] = [
  {
    match: (n) => n.includes('tag'),
    produce: ({ helpers }) => ['nodestack', 'sqlite', 'backend', 'fastify'].slice(0, helpers.randomInt(1, 4)),
  },
  {
    match: (n) => hasAny(n, ['setting', 'pref', 'config']),
    produce: ({ helpers }) => ({
      theme: helpers.sample(['dark', 'light', 'system']),
      notifications: Math.random() > 0.3,
      emailDigest: helpers.sample(['daily', 'weekly', 'never']),
    }),
  },
  {
    match: (n) => n.includes('address'),
    produce: ({ helpers }) => ({
      street: helpers.sample(STREETS),
      city: helpers.sample(CITIES),
      country: helpers.sample(COUNTRIES),
      zip: `${helpers.randomInt(10000, 99999)}`,
    }),
  },
];

/**
 * Strategy registry mapping each `FieldType` to an extensible mock-data generator.
 */
export class FieldFakerRegistry {
  private readonly strategies = new Map<string, IFieldFakerStrategy>();
  private readonly fallbackStrategy: IFieldFakerStrategy;

  constructor() {
    this.fallbackStrategy = {
      generate: (field, cleanName, context, recordAcc, helpers) => {
        for (const rule of TEXT_RULES) {
          if (rule.match(cleanName)) {
            return { value: rule.produce({ field, cleanName, context, recordAcc, helpers }) };
          }
        }
        return { value: `${field.name.charAt(0).toUpperCase() + field.name.slice(1)} ${context.index + 1}` };
      },
    };
    this.registerDefaults();
  }

  public register(fieldType: FieldType | string, strategy: IFieldFakerStrategy): void {
    this.strategies.set(fieldType, strategy);
  }

  public async generate(
    field: SchemaField,
    context: FakerContext,
    recordAcc: Record<string, any>,
    helpers: FieldFakerHelpers
  ): Promise<FieldFakerResult> {
    const cleanName = field.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const strategy = this.strategies.get(field.type) || this.fallbackStrategy;
    return await strategy.generate(field, cleanName, context, recordAcc, helpers);
  }

  private registerDefaults(): void {
    this.register('select', {
      generate: (field, _cleanName, _ctx, _acc, helpers) => {
        const allowed = field.options?.values || ['draft', 'published', 'archived'];
        if (field.options?.maxSelect && field.options.maxSelect > 1) {
          const count = helpers.randomInt(1, Math.min(allowed.length, field.options.maxSelect));
          const shuffled = [...allowed].sort(() => 0.5 - Math.random());
          return { value: shuffled.slice(0, count).join(',') };
        }
        return { value: helpers.sample(allowed) };
      },
    });

    this.register('email', {
      generate: (_field, _cleanName, _ctx, recordAcc, helpers) => ({
        value: helpers.email(recordAcc.name || recordAcc.full_name || recordAcc.title),
      }),
    });

    this.register('file', {
      generate: async (field, cleanName, context, recordAcc, helpers) => {
        const isAvatar = hasAny(cleanName, ['avatar', 'photo', 'profile', 'userimage']);
        const nameHint = recordAcc.name || recordAcc.full_name || recordAcc.title || `user_${context.index}`;
        const seed = `rec_${context.recordId}_${cleanName}_${context.index}`;
        const allowedMimes = field.options?.mimeTypes || [];
        const preferredFormat: 'png' | 'svg' =
          allowedMimes.includes('image/svg+xml') &&
          !allowedMimes.includes('image/png') &&
          !allowedMimes.includes('image/jpeg')
            ? 'svg'
            : 'png';

        const filePayload = isAvatar
          ? await helpers.fetchOrGenerateAvatar(nameHint, seed, context.downloadFiles, preferredFormat)
          : helpers.generatePlaceholderImage(nameHint, seed, preferredFormat);
        return { value: filePayload.filename, filePayload };
      },
    });

    this.register('relation', {
      generate: (field, _cleanName, context, _acc, helpers) => {
        const targetColId = field.options?.collectionId;
        const candidateIds = targetColId ? context.relationPool?.get(targetColId) : undefined;
        return { value: candidateIds && candidateIds.length > 0 ? helpers.sample(candidateIds) : null };
      },
    });

    this.register('number', {
      generate: (field, cleanName, context, recordAcc, helpers) => {
        const min = field.options?.min !== undefined ? Number(field.options.min) : undefined;
        const max = field.options?.max !== undefined ? Number(field.options.max) : undefined;
        for (const rule of NUMBER_RULES) {
          if (rule.match(cleanName)) {
            return { value: rule.produce({ field, cleanName, context, recordAcc, helpers, min, max }) };
          }
        }
        return { value: helpers.randomInt(min ?? 1, max ?? 100) };
      },
    });

    this.register('bool', {
      generate: (_field, cleanName) => ({
        value: Math.random() < (hasAny(cleanName, ['active', 'published', 'verified', 'enabled']) ? 0.75 : 0.5),
      }),
    });

    this.register('date', {
      generate: (_field, cleanName, _ctx, _acc, helpers) => {
        const pastDays = helpers.randomInt(1, 180);
        const isFuture = hasAny(cleanName, ['due', 'expire', 'deadline']);
        const offsetMs = pastDays * 24 * 60 * 60 * 1000 * (isFuture ? 1 : -1);
        return { value: new Date(Date.now() + offsetMs).toISOString() };
      },
    });

    this.register('url', {
      generate: (_field, cleanName, context, _acc, helpers) => ({
        value: `https://${helpers.sample(DOMAINS)}/${cleanName}/${context.index + 1}`,
      }),
    });

    this.register('json', {
      generate: (field, cleanName, context, recordAcc, helpers) => {
        for (const rule of JSON_RULES) {
          if (rule.match(cleanName)) {
            return { value: rule.produce({ field, cleanName, context, recordAcc, helpers }) };
          }
        }
        return {
          value: {
            views: helpers.randomInt(50, 1500),
            featured: Math.random() < 0.3,
            category: helpers.sample(['technology', 'lifestyle', 'productivity', 'design']),
          },
        };
      },
    });

    this.register('text', this.fallbackStrategy);
  }
}
