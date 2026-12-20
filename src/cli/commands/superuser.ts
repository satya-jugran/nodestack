import { Command } from 'commander';
import chalk from 'chalk';
import { NodeStack } from '../../bootstrap/NodeStack';
import { promptLine, resolveCliContext } from '../context';

export function registerSuperuserCommands(program: Command): void {
  const superuserCmd = program
    .command('superuser')
    .alias('admin')
    .description('Superuser management');

  superuserCmd
    .command('create [email] [password]')
    .description('Create a new superuser/admin account')
    .action(async (emailArg, passArg, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      let email = emailArg;
      let password = passArg;

      if (!email) {
        email = await promptLine('Admin Email: ');
      }
      if (!password) {
        password = await promptLine('Admin Password (min 8 chars): ');
      }

      try {
        const admin = await app.auth.createAdmin(email, password);
        console.log(chalk.green(`\n✓ Superuser '${admin.email}' successfully created!\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to create superuser: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  superuserCmd
    .command('reset-password [email] [newPassword]')
    .alias('passwd')
    .description('Reset password for an existing superuser/admin account')
    .action(async (emailArg, passArg, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      let email = emailArg;
      let password = passArg;

      if (!email) {
        email = await promptLine('Admin Email: ');
      }
      if (!password) {
        password = await promptLine('New Password (min 8 chars): ');
      }

      try {
        await app.auth.updateAdminPassword(email, password);
        console.log(chalk.green(`\n✓ Password for superuser '${email}' successfully updated!\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to update superuser password: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
