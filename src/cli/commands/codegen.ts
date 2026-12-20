import { Command } from 'commander';
import chalk from 'chalk';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../../bootstrap/NodeStack';
import { resolveCliContext } from '../context';

export function registerCodegenCommands(program: Command): void {
  // Command: typegen
  program
    .command('typegen')
    .alias('types')
    .description('Generate TypeScript type definitions from SQLite schema')
    .option('-o, --out <path>', 'Output file path (default: stdout)')
    .action(async (options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });
      try {
        const types = await app.generateTypes();
        if (options.out) {
          const outPath = path.resolve(process.cwd(), options.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, types, 'utf-8');
          console.error(chalk.green(`✓ TypeScript definitions generated at ${options.out}`));
        } else {
          process.stdout.write(types);
        }
      } catch (err: any) {
        console.error(chalk.red(`✗ Failed to generate types: ${err.message}`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  // Command: openapi / docs
  program
    .command('openapi')
    .alias('docs')
    .alias('swagger')
    .description('Generate OpenAPI 3.0 specification from SQLite collection schema')
    .option('-o, --out <path>', 'Output file path (default: stdout)')
    .option('--compact', 'Output compact/minified JSON without indentation', false)
    .action(async (options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });
      try {
        const specJson = await app.generateOpenApiJson(!options.compact);
        if (options.out) {
          const outPath = path.resolve(process.cwd(), options.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, specJson, 'utf-8');
          console.error(chalk.green(`✓ OpenAPI 3.0 specification generated at ${options.out}`));
        } else {
          process.stdout.write(specJson + '\n');
        }
      } catch (err: any) {
        console.error(chalk.red(`✗ Failed to generate OpenAPI specification: ${err.message}`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
