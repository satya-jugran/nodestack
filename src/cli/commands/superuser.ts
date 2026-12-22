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
    .command('list')
    .alias('ls')
    .description('List all control-plane superuser/admin accounts')
    .action(async (_options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        const admins = await app.auth.listAdmins();
        if (admins.length === 0) {
          console.log(chalk.yellow('\n  No superuser accounts found.\n'));
          return;
        }
        console.log(chalk.bold(`\nSuperusers (${admins.length}):\n`));
        for (const a of admins) {
          const status = a.disabled ? chalk.red('disabled') : chalk.green('active');
          const name = a.displayName ? ` (${a.displayName})` : '';
          const lastLogin = a.lastLoginAt ? `  lastLogin=${a.lastLoginAt}` : '';
          console.log(`  ${chalk.cyan(a.id)}  ${a.email}${name}  [${status}]${lastLogin}`);
        }
        console.log('');
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to list superusers: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  superuserCmd
    .command('create [email] [password]')
    .option('-n, --name <displayName>', 'Optional display name')
    .description('Create a new superuser/admin account')
    .action(async (emailArg, passArg, options, cmd: Command) => {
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
        const admin = await app.auth.createAdmin(email, password, undefined, options?.name);
        console.log(chalk.green(`\n✓ Superuser '${admin.email}' (${admin.id}) successfully created!\n`));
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
        email = await promptLine('Admin Email or ID: ');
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

  superuserCmd
    .command('disable <emailOrId>')
    .description('Disable a superuser/admin account and revoke its active sessions')
    .action(async (emailOrId: string, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        const updated = await app.auth.updateAdmin(emailOrId, { disabled: true });
        console.log(chalk.green(`\n✓ Superuser '${updated.email}' (${updated.id}) disabled.\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to disable superuser: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  superuserCmd
    .command('enable <emailOrId>')
    .description('Re-enable a disabled superuser/admin account')
    .action(async (emailOrId: string, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        const updated = await app.auth.updateAdmin(emailOrId, { disabled: false });
        console.log(chalk.green(`\n✓ Superuser '${updated.email}' (${updated.id}) enabled.\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to enable superuser: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  superuserCmd
    .command('revoke-sessions <emailOrId>')
    .description('Revoke all active sessions for a superuser/admin account')
    .action(async (emailOrId: string, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        await app.auth.revokeAdminSessions(emailOrId);
        console.log(chalk.green(`\n✓ Active sessions for superuser '${emailOrId}' revoked.\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to revoke sessions: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });

  superuserCmd
    .command('delete <emailOrId>')
    .alias('rm')
    .description('Delete a superuser/admin account')
    .action(async (emailOrId: string, _options, cmd: Command) => {
      const ctx = resolveCliContext(cmd);
      const app = await NodeStack.create({ dataDir: ctx.dataDir });

      try {
        await app.auth.deleteAdmin(emailOrId);
        console.log(chalk.green(`\n✓ Superuser '${emailOrId}' deleted.\n`));
      } catch (err: any) {
        console.error(chalk.red(`\n✗ Failed to delete superuser: ${err.message}\n`));
        process.exit(1);
      } finally {
        await app.close();
      }
    });
}
