import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../../bootstrap/NodeStack';
import { STARTER_TEMPLATES } from '../../control-plane/templates/definitions';
import { resolveCliContext } from '../context';

export function registerDataCommands(program: Command): void {
  // Command: mock / seed
  program
    .command('mock <collection> [count]')
    .alias('seed')
    .description('Generate realistic mock data using the built-in Faker engine')
    .option('--no-files', 'Skip downloading external avatar / placeholder images', false)
    .option('--no-relations', 'Skip auto-seeding empty referenced collections', false)
    .action(async (collection, countArg, options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const count = parseInt(countArg, 10) || 25;
      const app = await NodeStack.create({ dataDir: ctx.dataDir });
      try {
        const res = await app.mockData.generate(collection, {
          count,
          downloadFiles: options.files !== false,
          autoSeedRelations: options.relations !== false,
        });
        console.log(chalk.green(`✓ Successfully generated ${res.count} mock records for '${collection}'!`));
      } catch (err: any) {
        console.error(chalk.red(`✗ Failed to generate mock data: ${err.message}`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  // Command: import-json ("Paste JSON → Instant API")
  program
    .command('import-json <collection> <source>')
    .alias('import')
    .description('Import raw JSON object or array to auto-infer schema, create table, and populate records')
    .action(async (collection, source, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });
      try {
        const resolvedPath = path.resolve(process.cwd(), source);
        const payload = fs.existsSync(resolvedPath)
          ? fs.readFileSync(resolvedPath, 'utf-8')
          : source;

        const res = await app.schemaInference.importJson({
          name: collection,
          data: payload,
        });

        console.log(
          chalk.green(
            `\n✓ Collection '${res.collection.name}' created with ${res.inferredFields.length} inferred fields!\n` +
            `✓ Successfully populated ${res.recordCount} records in ${res.durationMs}ms.\n`
          )
        );
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to import JSON: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  // Command: template / recipe
  program
    .command('template [name]')
    .alias('recipe')
    .description('Inspect or apply starter templates (ecommerce, blog, crm)')
    .option('-l, --list', 'List all available starter templates', false)
    .option('--overwrite', 'Overwrite existing collections if they already exist', false)
    .action(async (name, options, cmd: Command) => {
      if (options.list || !name) {
        console.log(chalk.bold.cyan('\n  Available NodeStack Starter Templates:\n'));
        for (const t of STARTER_TEMPLATES) {
          const collectionNames = t.collections.map((c) => c.name);
          console.log(
            `  ${t.icon}  ${chalk.bold.white(t.name)} ${chalk.dim(`(${t.id})`)} — ${chalk.yellow(t.badge)}`
          );
          console.log(`      ${chalk.gray(t.description)}`);
          console.log(
            `      ${chalk.cyan('Collections:')} ${collectionNames.join(', ')}  |  ${chalk.cyan('Records:')} ~${t.stats.records} (${t.stats.images} images)\n`
          );
        }
        console.log(
          chalk.dim('  Launch instantly: npx nodestack start --template <name>\n' +
                    '  Or apply offline: npx nodestack template <name>\n')
        );
        return;
      }

      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });
      try {
        const res = await app.templates.apply(name, {
          overwrite: Boolean(options.overwrite),
        });

        if (res.skipped) {
          console.log(
            chalk.yellow(
              `\nℹ Template '${res.templateName}' is already applied. Use --overwrite to re-create.\n`
            )
          );
        } else {
          console.log(
            chalk.green(`\n✓ Template '${res.templateName}' applied successfully!\n`) +
            chalk.cyan(
              `  • Collections: ${res.collections.join(', ')}\n` +
              `  • Seeded: ${res.totalRecords} records (${res.totalImages} images) in ${res.durationMs}ms\n`
            )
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
