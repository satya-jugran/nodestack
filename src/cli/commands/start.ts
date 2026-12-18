import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../NodeStack';
import { resolveCliContext } from '../context';

export function registerStartCommand(program: Command): void {
  program
    .command('start', { isDefault: true })
    .alias('serve')
    .description('Starts the NodeStack web server and Admin UI')
    .option('-h, --http <address>', 'Server bind address (host:port) (default: "0.0.0.0:8090")')
    .option('--dev', 'Run in development mode with verbose error traces')
    .option('--mock-delay <ms>', 'Simulate network latency in milliseconds across API requests (e.g. 1500)')
    .option('--mock-fail-rate <rate>', 'Simulate random network drop rate between 0.0 and 1.0 (e.g. 0.2 for 20%)')
    .option('--mock-error <code>', 'Simulate HTTP error status code for network drops (e.g. 500 or 503)')
    .option('--mock-jitter <ms>', 'Simulate latency variance / jitter in milliseconds')
    .option('-t, --template <name>', 'Pre-seed database with a starter template (ecommerce, blog, crm)')
    .option('--overwrite', 'Overwrite existing collections if they exist when applying template', false)
    .action(async (options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      let host = process.env.NODESTACK_HOST || process.env.HOST || '0.0.0.0';
      const envPort = process.env.NODESTACK_PORT || process.env.PORT;
      let port = envPort ? parseInt(envPort, 10) : 8090;

      const effectiveHttp = options.http ?? ctx.http;
      if (effectiveHttp && effectiveHttp !== '0.0.0.0:8090') {
        if (effectiveHttp.includes(':')) {
          const parts = effectiveHttp.split(':');
          host = parts[0] || host;
          port = parseInt(parts[1], 10) || port;
        } else if (!isNaN(Number(effectiveHttp))) {
          port = Number(effectiveHttp);
        }
      }

      const app = await NodeStack.create({
        dataDir: ctx.dataDir,
        host,
        port,
        dev: ctx.dev,
        mockDelay: options.mockDelay,
        mockFailRate: options.mockFailRate !== undefined ? parseFloat(options.mockFailRate) : undefined,
        mockError: options.mockError !== undefined ? (!isNaN(Number(options.mockError)) ? Number(options.mockError) : options.mockError) : undefined,
        mockJitter: options.mockJitter !== undefined ? parseFloat(options.mockJitter) : undefined,
      });

      if (options.template) {
        try {
          const res = await app.templates.apply(options.template, {
            overwrite: Boolean(options.overwrite),
          });
          if (res.skipped) {
            console.log(
              chalk.yellow(
                `\n  ℹ Starter template '${res.templateName}' is already applied. (Use --overwrite to re-create)`
              )
            );
          } else {
            console.log(
              chalk.green(
                `\n  ✓ Starter template '${res.templateName}' applied successfully!`
              )
            );
            console.log(
              chalk.cyan(
                `    • Collections: ${res.collections.join(', ')}\n` +
                `    • Records: ${res.totalRecords} pre-seeded (${res.totalImages} images created)\n` +
                `    • Duration: ${res.durationMs}ms`
              )
            );
          }
        } catch (err: any) {
          console.error(
            chalk.red(`\n  ✗ Failed to apply starter template '${options.template}': ${err.message}`)
          );
        }

        if (options.template === 'ecommerce') {
          try {
            await app.apps.ensureDemoAppInitialized(true, { overwrite: Boolean(options.overwrite) });
          } catch (err: any) {
            console.warn(chalk.yellow(`  ℹ Demo application restoration note: ${err.message}`));
          }
        }
      }

      if (options.mockDelay || options.mockFailRate || options.mockError) {
        console.log(
          chalk.magenta(
            `  • Latency & Chaos Simulation active: delay=${options.mockDelay ?? 0}ms, failRate=${options.mockFailRate ?? 0}, error=${options.mockError ?? 500}`
          )
        );
      }

      if (!(await app.auth.hasAdmins())) {
        console.log(
          chalk.yellow(
            '\n  ℹ No superuser found. You can create one via CLI using:\n    npx nodestack superuser create\n    or visit the Web Admin UI on first launch to configure it.'
          )
        );
      }

      await app.start(port, host);

      if (ctx.dataDirSource === 'global-default') {
        console.log(
          chalk.cyan(
            `\n  ℹ Running with global default data directory (${ctx.dataDir})\n` +
            `    Tip: Run ${chalk.bold('npx @nodestackapp/server init')} inside a project folder to:\n` +
            `         • Isolate project data in ./.nodestack/data (or any custom --data-dir)\n` +
            `         • Save default host/port, app slug, and dev mode in .nodestack/config.json\n` +
            `         • Share project config with your team (auto-gitignores data/)`
          )
        );
      }
    });
}
