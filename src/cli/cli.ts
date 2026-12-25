import { Command } from 'commander';
import { registerConfigCommands } from './commands/config';
import { registerStartCommand } from './commands/start';
import { registerSuperuserCommands } from './commands/superuser';
import { registerApiKeysCommands } from './commands/apiKeys';
import { registerCodegenCommands } from './commands/codegen';
import { registerDataCommands } from './commands/data';
import { registerCollectionCommand } from './commands/collection';
import { registerSnapshotsCommand } from './commands/snapshots';
import { BackupsCliCommand } from './commands/backups';
import { registerDbCommand } from './commands/db';

export async function runCli(argv = process.argv): Promise<Command | undefined> {
  const program = new Command();

  program
    .name('nodestack')
    .description('NodeStack — The Self-Hosted Cloud Platform for TypeScript')
    .version('3.0.1')
    .option('--config <path>', 'Path to .nodestack/config.json')
    .option('-d, --dir <path>', 'Override data directory path (bypasses .nodestack/config.json)');

  registerConfigCommands(program);
  registerStartCommand(program);
  registerSuperuserCommands(program);
  registerApiKeysCommands(program);
  registerCodegenCommands(program);
  registerDataCommands(program);
  registerCollectionCommand(program);
  registerSnapshotsCommand(program);
  BackupsCliCommand.register(program);
  registerDbCommand(program);

  return await program.parseAsync(argv);
}

if (require.main === module) {
  runCli();
}
