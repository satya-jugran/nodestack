import { BaseAuthStore } from './auth/BaseAuthStore';
import { LocalAuthStore } from './auth/LocalAuthStore';
import { ClientResponseError } from './errors/ClientResponseError';
import { RecordService } from './services/RecordService';
import { FileService } from './services/FileService';
import { RealtimeService } from './services/RealtimeService';
import { AdminService } from './services/AdminService';
import { CollectionService } from './services/CollectionService';
import { BackupService } from './services/BackupService';
import { WebhookService } from './services/WebhookService';
import { AppService } from './services/AppService';
import { FunctionService } from './services/FunctionService';
import { FlowService } from './services/FlowService';
import { QueueService } from './services/QueueService';
import { CronService } from './services/CronService';
import { ApiKeyService } from './services/ApiKeyService';
import { AccessService } from './services/AccessService';
import { AuthService } from './services/AuthService';
import { IamUsersService } from './services/IamUsersService';
import { LogService } from './services/LogService';
import type {
  ClientOptions,
  SendOptions,
  RecordModel,
  ChaosOptions,
  PublicAppAuthConfig,
} from './types';

/**
 * Main NodeStack v3 Client SDK entry point targeting `/api/v1/*`.
 * Provides both modular cloud-plane namespaces (`controlPlane`, `iam`, `datastore`,
 * `storage`, `compute`, `workflows`, `messaging`, `scheduler`, `observability`)
 * and ergonomic top-level service accessors.
 */
export class NodeStackClient<TCollections extends Record<string, any> = Record<string, RecordModel>> {
  public readonly baseUrl: string;
  public readonly authStore: BaseAuthStore;
  public apiKey?: string;
  public readonly tenantId: string;
  public readonly appName?: string;

  // Top-level ergonomic service accessors
  public readonly files: FileService;
  public readonly realtime: RealtimeService;
  public readonly admins: AdminService;
  public readonly auth: AuthService;
  public readonly users: IamUsersService;
  public readonly apiKeys: ApiKeyService;
  public readonly access: AccessService;
  public readonly collections: CollectionService;
  public readonly backups: BackupService;
  public readonly webhooks: WebhookService;
  public readonly apps: AppService;
  public readonly functions: FunctionService;
  public readonly flows: FlowService;
  public readonly cron: CronService;
  public readonly logs: LogService;

  // Modular v3 cloud-service namespaces
  public readonly controlPlane: {
    readonly admins: AdminService;
    readonly tenants: AppService;
    readonly backups: BackupService;
    health: () => Promise<{ status: string; [key: string]: any }>;
    settings: () => Promise<any>;
  };
  public readonly iam: {
    readonly auth: AuthService;
    readonly users: IamUsersService;
    readonly access: AccessService;
    readonly apiKeys: ApiKeyService;
  };
  public readonly datastore: {
    readonly collections: CollectionService;
    readonly backups: BackupService;
    collection: NodeStackClient<TCollections>['collection'];
  };
  public readonly storage: FileService;
  public readonly compute: {
    readonly functions: FunctionService;
  };
  public readonly workflows: {
    readonly flows: FlowService;
  };
  public readonly messaging: {
    readonly realtime: RealtimeService;
    readonly webhooks: WebhookService;
    queue: (name: string) => QueueService;
  };
  public readonly scheduler: {
    readonly cron: CronService;
  };
  public readonly observability: {
    readonly logs: LogService;
    metrics: () => Promise<any>;
  };

  private customFetch?: typeof fetch;
  private defaultHeaders: Record<string, string>;
  private defaultTimeout: number;
  private chaosOptions: ChaosOptions | null = null;
  private recordServices: Map<string, RecordService<any>> = new Map();
  private queueServices: Map<string, QueueService> = new Map();

  constructor(baseUrl: string = '/', options: ClientOptions = {}) {
    this.baseUrl = (baseUrl || '/').replace(/\/+$/, '');
    this.authStore = options.authStore || new LocalAuthStore();
    this.apiKey = options.apiKey;
    this.customFetch = options.fetch;
    this.defaultHeaders = options.headers || {};
    this.defaultTimeout = options.timeout || 120000; // 2 minutes default
    this.chaosOptions = options.chaos ? { ...options.chaos } : null;
    const explicitTenant = options.tenant || options.app;
    this.appName = explicitTenant;
    this.tenantId = explicitTenant || 'default';

    this.files = new FileService(this);
    this.realtime = new RealtimeService(this, options.EventSource);
    this.admins = new AdminService(this);
    this.auth = new AuthService(this);
    this.users = new IamUsersService(this);
    this.apiKeys = new ApiKeyService(this);
    this.access = new AccessService(this);
    this.collections = new CollectionService(this);
    this.backups = new BackupService(this);
    this.webhooks = new WebhookService(this);
    this.apps = new AppService(this);
    this.functions = new FunctionService(this);
    this.flows = new FlowService(this);
    this.cron = new CronService(this);
    this.logs = new LogService(this, {
      EventSource: options.EventSource,
      ...(options.logs || {}),
    });

    // Modular cloud namespaces
    this.controlPlane = {
      admins: this.admins,
      tenants: this.apps,
      backups: this.backups,
      health: () => this.health(),
      settings: () => this.settings(),
    };
    this.iam = {
      auth: this.auth,
      users: this.users,
      access: this.access,
      apiKeys: this.apiKeys,
    };
    this.datastore = {
      collections: this.collections,
      backups: this.backups,
      collection: this.collection.bind(this) as NodeStackClient<TCollections>['collection'],
    };
    this.storage = this.files;
    this.compute = {
      functions: this.functions,
    };
    this.workflows = {
      flows: this.flows,
    };
    this.messaging = {
      realtime: this.realtime,
      webhooks: this.webhooks,
      queue: this.queue.bind(this),
    };
    this.scheduler = {
      cron: this.cron,
    };
    this.observability = {
      logs: this.logs,
      metrics: () => this.metrics(),
    };
  }

  /**
   * Builds a canonical `/api/v1/control/*` path.
   */
  public controlPath(subPath: string): string {
    const clean = subPath.startsWith('/') ? subPath : `/${subPath}`;
    return `/api/v1/control${clean}`;
  }

  /**
   * Builds a canonical `/api/v1/tenants/:tenantId/<service>/*` path.
   */
  public tenantPath(service: string, subPath = '', tenantOverride?: string): string {
    const tenant = encodeURIComponent(tenantOverride || this.tenantId || 'default');
    const cleanService = encodeURIComponent(service);
    const cleanSub = subPath ? (subPath.startsWith('/') ? subPath : `/${subPath}`) : '';
    return `/api/v1/tenants/${tenant}/${cleanService}${cleanSub}`;
  }

  /**
   * Dynamically configure latency & chaos simulation options for all future requests.
   * Pass null to disable client-side chaos injection.
   */
  public setChaos(options: ChaosOptions | null): void {
    this.chaosOptions = options ? { ...options } : null;
  }

  /**
   * Get active chaos simulation options.
   */
  public getChaos(): ChaosOptions | null {
    return this.chaosOptions ? { ...this.chaosOptions } : null;
  }

  /**
   * Returns a RecordService for interacting with a specific collection.
   */
  public collection<K extends keyof TCollections>(name: K): RecordService<TCollections[K]>;
  public collection<T = RecordModel>(name: string): RecordService<T>;
  public collection(name: string): RecordService<any> {
    const colName = String(name);
    let service = this.recordServices.get(colName);
    if (!service) {
      service = new RecordService(this, colName);
      this.recordServices.set(colName, service);
    }
    return service;
  }

  /**
   * Returns a QueueService for producing and consuming messages in a specific queue.
   */
  public queue(name: string): QueueService {
    const queueName = String(name);
    let service = this.queueServices.get(queueName);
    if (!service) {
      service = new QueueService(this, queueName);
      this.queueServices.set(queueName, service);
    }
    return service;
  }

  /**
   * Returns the active fetch implementation (customFetch or global fetch).
   */
  public getFetch(): typeof fetch | null {
    return this.customFetch || (typeof fetch !== 'undefined' ? fetch : null);
  }

  /**
   * Sends an HTTP request to NodeStack with automatic authentication,
   * `Idempotency-Key` support, header injection, query serialization, and
   * `CloudErrorResponse` error unpacking.
   */
  public async send<T = any>(path: string, options: SendOptions = {}): Promise<T> {
    const fetchFn = this.getFetch();
    if (!fetchFn) {
      throw new Error(
        '[NodeStackClient] fetch is not available in this environment. ' +
          'Please pass a custom fetch implementation to ClientOptions.'
      );
    }

    // 1. Build URL & Query parameters
    let url = path.startsWith('http://') || path.startsWith('https://')
      ? path
      : `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;

    if (options.query) {
      const searchParams = new URLSearchParams();
      for (const [key, val] of Object.entries(options.query)) {
        if (val === undefined || val === null) continue;
        searchParams.append(key, String(val));
      }
      const queryStr = searchParams.toString();
      if (queryStr) {
        url += (url.includes('?') ? '&' : '?') + queryStr;
      }
    }

    // 2. Prepare headers
    const headers: Record<string, string> = {
      ...this.defaultHeaders,
      ...(options.headers || {}),
    };

    if (!options.skipAuth) {
      if (this.apiKey && !headers['Authorization'] && !headers['authorization'] && !headers['x-api-key'] && !headers['X-API-Key']) {
        headers['Authorization'] = `Bearer ${this.apiKey}`;
      } else if (this.authStore.token && !headers['Authorization'] && !headers['authorization']) {
        headers['Authorization'] = `Bearer ${this.authStore.token}`;
      }
    }

    if (options.idempotencyKey && !headers['Idempotency-Key'] && !headers['idempotency-key']) {
      headers['Idempotency-Key'] = options.idempotencyKey;
    }

    if (this.appName && !headers['x-nodestack-app'] && !headers['X-NodeStack-App']) {
      headers['x-nodestack-app'] = this.appName;
    }

    // 2b. Inject Latency & Chaos simulation headers
    const effectiveChaos: ChaosOptions = {
      ...(this.chaosOptions || {}),
      ...(options.chaos || {}),
      ...(options.mockDelay !== undefined ? { delay: options.mockDelay } : {}),
      ...(options.mockError !== undefined ? { errorStatus: options.mockError } : {}),
      ...(options.mockFailRate !== undefined ? { failRate: options.mockFailRate } : {}),
      ...(options.mockJitter !== undefined ? { jitter: options.mockJitter } : {}),
    };

    if (effectiveChaos.delay !== undefined && !headers['x-mock-delay'] && !headers['mock-delay']) {
      headers['x-mock-delay'] = String(effectiveChaos.delay);
    }
    if (effectiveChaos.errorStatus !== undefined && !headers['x-mock-error'] && !headers['mock-error']) {
      headers['x-mock-error'] = String(effectiveChaos.errorStatus);
    }
    if (effectiveChaos.failRate !== undefined && !headers['x-mock-fail-rate'] && !headers['mock-fail-rate']) {
      headers['x-mock-fail-rate'] = String(effectiveChaos.failRate);
    }
    if (effectiveChaos.jitter !== undefined && !headers['x-mock-jitter'] && !headers['mock-jitter']) {
      headers['x-mock-jitter'] = String(effectiveChaos.jitter);
    }
    if (effectiveChaos.errorMessage && !headers['x-mock-error-message'] && !headers['mock-error-message']) {
      headers['x-mock-error-message'] = String(effectiveChaos.errorMessage);
    }

    // 3. Serialize body
    let body: any = options.body;
    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const isBlob = typeof Blob !== 'undefined' && body instanceof Blob;

    if (body !== undefined && body !== null) {
      if (isFormData) {
        delete headers['Content-Type'];
        delete headers['content-type'];
      } else if (isBlob || typeof body === 'string') {
        // Leave body as-is
      } else if (typeof body === 'object') {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(body);
      }
    }

    // 4. Handle abort signal & timeout
    let signal = options.signal;
    let timeoutId: any = null;

    if (!signal && this.defaultTimeout > 0 && typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      signal = controller.signal;
      timeoutId = setTimeout(() => controller.abort(), this.defaultTimeout);
    }

    try {
      const {
        query: _query,
        idempotencyKey: _idempotencyKey,
        skipAuth: _skipAuth,
        autoCancel: _autoCancel,
        chaos: _chaos,
        mockDelay: _mockDelay,
        mockError: _mockError,
        mockFailRate: _mockFailRate,
        mockJitter: _mockJitter,
        ...fetchInit
      } = options;

      const response = await fetchFn(url, {
        ...fetchInit,
        headers,
        body,
        signal,
      });

      if (timeoutId) {
        clearTimeout(timeoutId);
      }

      // Handle 204 No Content
      if (response.status === 204) {
        return null as any;
      }

      const contentType = response.headers.get('content-type') || '';
      let data: any;

      if (contentType.includes('application/json')) {
        data = await response.json().catch(() => ({}));
      } else {
        data = await response.text();
      }

      if (!response.ok) {
        throw new ClientResponseError({
          url,
          status: response.status,
          data,
        });
      }

      return data as T;
    } catch (err: any) {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }

      if (err instanceof ClientResponseError) {
        throw err;
      }

      const isAbort =
        err?.name === 'AbortError' ||
        (signal && signal.aborted) ||
        Boolean(options.signal && options.signal.aborted);

      throw new ClientResponseError({
        url,
        status: 0,
        isAbort,
        originalError: err,
        message: isAbort ? 'Request was aborted' : err?.message || 'Network request failed',
      });
    }
  }

  /**
   * Checks backend system health (`GET /api/v1/control/health`).
   */
  public async health(): Promise<{ status: string; [key: string]: any }> {
    return this.send(this.controlPath('/health'), { method: 'GET' });
  }

  /**
   * Retrieves server runtime settings (`GET /api/v1/control/settings`).
   */
  public async settings(): Promise<any> {
    return this.send(this.controlPath('/settings'), { method: 'GET' });
  }

  /**
   * Retrieves the public authentication configuration for the active tenant scope.
   */
  public async getAuthConfig(): Promise<PublicAppAuthConfig> {
    return this.apps.getAuthConfig();
  }

  /**
   * Fetches request logs (Admin only). Alias for `client.logs.query({ page, perPage })`.
   */
  public async getLogs(page = 1, perPage = 50): Promise<any> {
    return this.logs.query({ page, perPage });
  }

  /**
   * Fetches system metrics & analytics (Admin only, `GET /api/v1/tenants/:tenantId/observability/metrics`).
   */
  public async metrics(): Promise<any> {
    return this.send(this.tenantPath('observability', '/metrics'), { method: 'GET' });
  }

  /**
   * Returns a new NodeStackClient instance scoped to a specific tenant.
   */
  public tenant<TTenantCollections extends Record<string, any> = Record<string, RecordModel>>(
    name: string,
    options: Partial<ClientOptions> = {}
  ): NodeStackClient<TTenantCollections> {
    return new NodeStackClient<TTenantCollections>(this.baseUrl, {
      authStore: options.authStore || this.authStore,
      apiKey: options.apiKey !== undefined ? options.apiKey : this.apiKey,
      fetch: options.fetch || this.customFetch,
      headers: { ...this.defaultHeaders, ...(options.headers || {}) },
      timeout: options.timeout !== undefined ? options.timeout : this.defaultTimeout,
      chaos:
        options.chaos !== undefined
          ? options.chaos
            ? { ...options.chaos }
            : undefined
          : this.chaosOptions
            ? { ...this.chaosOptions }
            : undefined,
      tenant: name,
      EventSource: options.EventSource || (this.realtime as any).customEventSource,
      logs: options.logs,
    });
  }

  /**
   * Alias for `tenant(name, options)`.
   */
  public app<TAppCollections extends Record<string, any> = Record<string, RecordModel>>(
    name: string,
    options: Partial<ClientOptions> = {}
  ): NodeStackClient<TAppCollections> {
    return this.tenant<TAppCollections>(name, options);
  }
}
