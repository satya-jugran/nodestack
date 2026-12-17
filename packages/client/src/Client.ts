import { BaseAuthStore } from './auth/BaseAuthStore';
import { LocalAuthStore } from './auth/LocalAuthStore';
import { ClientResponseError } from './errors/ClientResponseError';
import { RecordService } from './services/RecordService';
import { FileService } from './services/FileService';
import { RealtimeService } from './services/RealtimeService';
import { AdminService } from './services/AdminService';
import { CollectionService } from './services/CollectionService';
import { SnapshotService } from './services/SnapshotService';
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
import { LogService, LogEntryModel } from './services/LogService';
import type {
  ClientOptions,
  SendOptions,
  RecordModel,
  ChaosOptions,
  ListResult,
  PublicAppAuthConfig,
} from './types';

export type CallableLogService = LogService &
  ((page?: number, perPage?: number) => Promise<ListResult<LogEntryModel>>);

/**
 * Main NodeStack Client SDK entry point.
 */
export class NodeStackClient<TCollections extends Record<string, any> = Record<string, RecordModel>> {
  public readonly baseUrl: string;
  public readonly authStore: BaseAuthStore;
  public apiKey?: string;
  public readonly files: FileService;
  public readonly realtime: RealtimeService;
  public readonly admins: AdminService;
  public readonly auth: AuthService;
  public readonly apiKeys: ApiKeyService;
  public readonly access: AccessService;
  public readonly iam: {
    readonly users: IamUsersService;
    readonly access: AccessService;
  };
  public readonly collections: CollectionService;
  public readonly snapshots: SnapshotService;
  public readonly webhooks: WebhookService;
  public readonly apps: AppService;
  public readonly functions: FunctionService;
  public readonly flows: FlowService;
  public readonly cron: CronService;
  public readonly logs: CallableLogService;
  public readonly appName?: string;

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
    this.appName = options.app;

    this.files = new FileService(this);
    this.realtime = new RealtimeService(this, options.EventSource);
    this.admins = new AdminService(this);
    this.auth = new AuthService(this);
    this.apiKeys = new ApiKeyService(this);
    this.access = new AccessService(this);
    this.iam = {
      users: new IamUsersService(this),
      access: this.access,
    };
    this.collections = new CollectionService(this);
    this.snapshots = new SnapshotService(this);
    this.webhooks = new WebhookService(this);
    this.apps = new AppService(this);
    this.functions = new FunctionService(this);
    this.flows = new FlowService(this);
    this.cron = new CronService(this);
    const logService = new LogService(this, {
      EventSource: options.EventSource,
      ...(options.logs || {}),
    });
    const callableLogs = (page = 1, perPage = 50) => logService.query({ page, perPage });
    this.logs = new Proxy(callableLogs, {
      get(target, prop) {
        if (prop in logService) {
          const value = Reflect.get(logService, prop, logService);
          return typeof value === 'function' ? value.bind(logService) : value;
        }
        const fallback = Reflect.get(target, prop, target);
        return typeof fallback === 'function' ? fallback.bind(target) : fallback;
      },
      set(_target, prop, value) {
        return Reflect.set(logService, prop, value, logService);
      },
      has(_target, prop) {
        return Reflect.has(logService, prop);
      },
      getPrototypeOf() {
        return Object.getPrototypeOf(logService);
      },
    }) as CallableLogService;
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
   * If a schema map type is provided to NodeStackClient, collection names
   * and record response types are automatically inferred and type-safe.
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
   * header injection, query serialization, and standardized error handling.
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

    if (this.apiKey && !headers['Authorization'] && !headers['authorization'] && !headers['x-api-key'] && !headers['X-API-Key']) {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    } else if (this.authStore.token && !headers['Authorization'] && !headers['authorization']) {
      headers['Authorization'] = `Bearer ${this.authStore.token}`;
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
        // Let the environment compute multipart boundary headers automatically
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
      const response = await fetchFn(url, {
        ...options,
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
          message: typeof data === 'object' && data?.message ? data.message : undefined,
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
        status: isAbort ? 0 : 0,
        isAbort,
        originalError: err,
        message: isAbort ? 'Request was aborted' : err?.message || 'Network request failed',
      });
    }
  }

  /**
   * Checks backend system health.
   */
  public async health(): Promise<{ status: string; [key: string]: any }> {
    return this.send('/api/health', { method: 'GET' });
  }

  /**
   * Retrieves server runtime settings.
   */
  public async settings(): Promise<any> {
    return this.send('/api/settings', { method: 'GET' });
  }

  /**
   * Retrieves the public authentication configuration (`authMode` and safe OIDC metadata)
   * for the active application scope (or the default app).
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
   * Fetches system metrics & analytics (Admin only).
   */
  public async metrics(): Promise<any> {
    return this.send('/api/metrics', { method: 'GET' });
  }

  /**
   * Returns a new NodeStackClient instance scoped to a specific application/MVP.
   * Inherits baseUrl, authStore, customFetch, defaultHeaders, and defaultTimeout.
   */
  public app<TAppCollections extends Record<string, any> = Record<string, RecordModel>>(
    name: string,
    options: Partial<ClientOptions> = {}
  ): NodeStackClient<TAppCollections> {
    return new NodeStackClient<TAppCollections>(this.baseUrl, {
      authStore: options.authStore || this.authStore,
      fetch: options.fetch || this.customFetch,
      headers: { ...this.defaultHeaders, ...(options.headers || {}) },
      timeout: options.timeout !== undefined ? options.timeout : this.defaultTimeout,
      chaos: options.chaos !== undefined ? (options.chaos ? { ...options.chaos } : undefined) : (this.chaosOptions ? { ...this.chaosOptions } : undefined),
      app: name,
      EventSource: options.EventSource || (this.realtime as any).customEventSource,
      logs: options.logs,
    });
  }
}
