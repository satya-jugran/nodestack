import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../bootstrap/NodeStack';
import { promptYesNo, resolveCliContext } from '../context';

export function registerCollectionCommand(program: Command): void {
  program
    .command('collection [action] [name] [target]')
    .alias('collections')
    .description('Manage database collections (list, rename, delete)')
    .option('-f, --force', 'Override SQL view dependency checks', false)
    .option('-c, --cascade', 'Requires --force. Cascade-delete or rewrite dependent SQL views', false)
    .action(async (actionArg, nameArg, targetArg, options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        const action = actionArg;
        const name = nameArg;
        const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

        if (options.cascade && !options.force) {
          throw new Error("Option '--cascade' requires '--force'.");
        }

        if (action === 'delete' || action === 'rm' || action === 'drop') {
          if (!name) {
            console.error(chalk.red('\n✗ Collection name is required: npx nodestack collection delete <name>\n'));
            process.exit(1);
          }
          let effectiveForce = Boolean(options.force);
          let effectiveCascade = Boolean(options.cascade);
          let deletedDependents: string[] = [];

          const deleteStorage = async (col: any, deps: any[]) => {
            deletedDependents = deps.map((d) => d.name);
            try {
              await app.files.deleteCollectionFiles(col.id);
            } catch (fileErr: any) {
              throw new Error(
                `Failed to delete storage directory for collection '${name}': ${fileErr.message}. Aborting deletion to prevent orphaned data.`
              );
            }
          };

          try {
            await app.schema.deleteCollection(name, {
              force: effectiveForce,
              cascade: effectiveCascade,
              beforeDrop: deleteStorage,
            });
          } catch (err: any) {
            if (err?.statusCode === 409 && err?.data?.code === 'VIEW_DEPENDENCY_CONFLICT') {
              const depNames: string[] = err.data.dependentViews || [];
              const depList = depNames.join(', ');
              if (!isInteractive) {
                console.error(
                  chalk.red(
                    `\n✗ Cannot delete '${name}': ${depNames.length} SQL view(s) depend on it (${depList}). Re-run with --force (and optionally --cascade) to proceed.\n`
                  )
                );
                process.exit(1);
              }
              console.log(
                chalk.yellow(
                  `\n⚠ Warning: ${depNames.length} SQL view(s) depend on '${name}': ${depList}\n`
                )
              );
              const confirmed = await promptYesNo(`Proceed with deleting '${name}'? (y/N): `);
              if (!confirmed) {
                console.log(chalk.yellow('\nAborted. No changes were made.\n'));
                return;
              }
              effectiveForce = true;
              effectiveCascade = await promptYesNo(
                `Also cascade-delete dependent views (${depList})? (y/N): `
              );
              await app.schema.deleteCollection(name, {
                force: true,
                cascade: effectiveCascade,
                beforeDrop: deleteStorage,
              });
            } else {
              throw err;
            }
          }

          if (deletedDependents.length > 0 && effectiveForce && effectiveCascade) {
            console.log(
              chalk.green(
                `\n✓ Collection '${name}' and ${deletedDependents.length} dependent view(s) (${deletedDependents.join(', ')}) were successfully deleted!\n`
              )
            );
          } else {
            console.log(chalk.green(`\n✓ Collection '${name}' and its SQLite table were successfully deleted!\n`));
          }
        } else if (action === 'rename' || action === 'mv') {
          const newName = targetArg;
          if (!name || !newName) {
            console.error(chalk.red('\n✗ Usage: npx nodestack collection rename <oldName> <newName>\n'));
            process.exit(1);
          }
          let effectiveForce = Boolean(options.force);
          let effectiveCascade = Boolean(options.cascade);
          let updated: any;

          try {
            updated = await app.schema.runSerialized(() =>
              app.schema.updateCollection(
                name,
                { name: newName },
                { force: effectiveForce, cascade: effectiveCascade }
              )
            );
          } catch (err: any) {
            if (err?.statusCode === 409 && err?.data?.code === 'VIEW_DEPENDENCY_CONFLICT') {
              const depNames: string[] = err.data.dependentViews || [];
              const depList = depNames.join(', ');
              if (!isInteractive) {
                console.error(
                  chalk.red(
                    `\n✗ Cannot rename '${name}': ${depNames.length} SQL view(s) depend on it (${depList}). Re-run with --force (and optionally --cascade) to proceed.\n`
                  )
                );
                process.exit(1);
              }
              console.log(
                chalk.yellow(
                  `\n⚠ Warning: ${depNames.length} SQL view(s) depend on '${name}': ${depList}\n`
                )
              );
              const confirmed = await promptYesNo(`Proceed with renaming '${name}' -> '${newName}'? (y/N): `);
              if (!confirmed) {
                console.log(chalk.yellow('\nAborted. No changes were made.\n'));
                return;
              }
              effectiveForce = true;
              effectiveCascade = await promptYesNo(
                `Also rewrite SQL references in dependent views (${depList})? (y/N): `
              );
              updated = await app.schema.runSerialized(() =>
                app.schema.updateCollection(
                  name,
                  { name: newName },
                  { force: true, cascade: effectiveCascade }
                )
              );
            } else {
              throw err;
            }
          }
          console.log(chalk.green(`\n✓ Collection '${name}' renamed to '${updated.name}'!\n`));
        } else {
          const collections = await app.schema.getAllCollections();
          console.log(chalk.bold.cyan('\n  Database Collections:\n'));
          for (const c of collections) {
            let recordCount = 0;
            try {
              const countRow = await app.db.get<{ count: number }>(`SELECT COUNT(*) as count FROM "${c.name}"`);
              recordCount = countRow ? countRow.count : 0;
            } catch {}
            console.log(
              `  • ${chalk.bold.white(c.name)} ${chalk.dim(`(${c.type})`)} — ${chalk.cyan(`${c.schema.length} fields`)}, ${chalk.yellow(`${recordCount} records`)}`
            );
          }
          console.log(
            chalk.dim('\n  Delete: npx nodestack collection delete <name> [--force] [--cascade]')
          );
          console.log(
            chalk.dim('  Rename: npx nodestack collection rename <oldName> <newName> [--force] [--cascade]\n')
          );
        }
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Error: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
