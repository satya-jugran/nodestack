import type { RuntimeRole } from '@nodestackapp/contracts';
import type { Container } from '../../kernel/di/Container';
import type { IServiceModule } from '../../kernel/di/IServiceModule';
import { TOKENS } from '../../kernel/di/Tokens';
import type { DatabaseService } from '../../modules/datastore/database/DatabaseService';
import type { SchemaService } from '../../modules/datastore/schema/SchemaService';
import type { FileStorageService } from '../../modules/storage/files/FileStorageService';
import type { EventBus } from '../../kernel/events/EventBus';
import type { RealtimeService } from '../../modules/messaging/realtime/RealtimeService';
import type { FunctionService } from '../../modules/compute/functions/FunctionService';
import type { FlowService } from '../../modules/workflows/flows/FlowService';
import type { AuthorizationService } from '../../modules/iam/authz/AuthorizationService';
import { TemplateService } from '../../control-plane/templates/TemplateService';

export class TemplatesModule implements IServiceModule {
  public readonly name = 'templates';
  public readonly namespace = 'templates';

  public registerTenant(tenant: Container, _role: RuntimeRole): void {
    tenant.bindFactory(TOKENS.TemplateService, (c) => {
      return new TemplateService(
        c.get<DatabaseService>(TOKENS.DatabaseService),
        c.get<SchemaService>(TOKENS.SchemaService),
        c.get<FileStorageService>(TOKENS.FileStorageService),
        c.get<EventBus>(TOKENS.EventBus),
        c.get<RealtimeService>(TOKENS.RealtimeService),
        c.get<FunctionService>(TOKENS.FunctionService),
        c.get<FlowService>(TOKENS.FlowService),
        c.get<AuthorizationService>(TOKENS.AuthorizationService)
      );
    });
  }
}
