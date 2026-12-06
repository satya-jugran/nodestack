import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../NodeStack';
import { resolveCliContext } from '../context';

export function registerSnapshotsCommand(program: Command): void {
  program
    .command('snapshots [action] [target]')
    .description('Manage application snapshots, multiple checkpoints, and restore')
    .option('-a, --app <slug>', 'Application slug (default: "default")')
    .option('-n, --name <name>', 'Custom label/name for the snapshot')
    .option('--evict-oldest', 'Automatically evict oldest snapshot if 10-limit is reached')
    .action(async (actionArg, targetArg, options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const action = actionArg || 'list';
      const app = new NodeStack({ dataDir: ctx.dataDir });
      const targetAppSlug = (options.app || ctx.app || 'default').trim() || 'default';
      try {
        await app.loadActiveDatabaseDriver();
        const scope = await app.apps.getAsync(targetAppSlug);
        const snapshotService = scope.snapshots;
        if (action === 'create' || action === 'take' || action === 'new') {
          const snap = await snapshotService.createSnapshot({
            name: options.name,
            evictOldest: Boolean(options.evictOldest),
          });
          console.log(chalk.green(`\n✓ Snapshot '${snap.name}' (${snap.id}) successfully created!\n`));
          console.log(chalk.cyan(`  • Records: ${snap.totalRecords}`));
          console.log(chalk.cyan(`  • Collections: ${snap.totalCollections}`));
          console.log(chalk.cyan(`  • Uploaded Files: ${snap.totalFiles} (${snap.storageSizeBytes} bytes)\n`));
        } else if (action === 'restore' || action === 'reset') {
          const res = await snapshotService.restoreSnapshot(targetArg);
          console.log(chalk.green(`\n✓ Successfully restored snapshot '${res.snapshot.name}' in ${res.durationMs}ms!\n`));
          console.log(chalk.cyan(`  • Restored: ${res.snapshot.totalCollections} collections, ${res.snapshot.totalRecords} records\n`));
        } else if (action === 'delete' || action === 'rm') {
          if (!targetArg) {
            console.error(chalk.red('\n✗ Please provide the snapshot ID to delete: npx nodestack snapshots delete <id>\n'));
            process.exit(1);
          }
          await snapshotService.deleteSnapshot(targetArg);
          console.log(chalk.yellow(`\n✓ Snapshot '${targetArg}' deleted.\n`));
        } else if (action === 'clear') {
          await snapshotService.clearAllSnapshots();
          console.log(chalk.yellow(`\n✓ All snapshots cleared.\n`));
        } else {
          const status = await snapshotService.getStatus();
          if (status.snapshots.length === 0) {
            console.log(chalk.yellow(`\nℹ No snapshots found.`));
            console.log(chalk.dim(`  Create snapshot with: npx nodestack snapshots create\n`));
          } else {
            console.log(chalk.bold.cyan(`\n  📸 Saved Checkpoints (${status.snapshots.length}/${status.maxLimit}):\n`));
            status.snapshots.forEach((s, idx) => {
              const isActive = status.activeSnapshot && s.id === status.activeSnapshot.id;
              const dateStr = new Date(s.createdAt).toLocaleString();
              console.log(
                `  ${idx + 1}. ${chalk.bold.white(s.name)} ${isActive ? chalk.green('[Active]') : ''}`
              );
              console.log(`     ID: ${chalk.gray(s.id)} | Date: ${chalk.gray(dateStr)}`);
              console.log(`     Data: ${chalk.yellow(s.totalRecords)} records, ${chalk.yellow(s.totalCollections)} tables, ${chalk.yellow(s.totalFiles)} files\n`);
            });
          }
        }
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Snapshots error: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
