import { describe, it, expect, vi, afterEach } from 'vitest';
import { Command } from 'commander';
import { registerStartCommand, resolveStartRole } from '../src/cli/commands/start';

describe('CLI start command — RuntimeRole resolution (--role vs NODESTACK_ROLE)', () => {
  const originalEnvRole = process.env.NODESTACK_ROLE;

  afterEach(() => {
    if (originalEnvRole === undefined) {
      delete process.env.NODESTACK_ROLE;
    } else {
      process.env.NODESTACK_ROLE = originalEnvRole;
    }
    vi.restoreAllMocks();
  });

  it('resolves precedence: explicit --role > NODESTACK_ROLE > all-in-one', () => {
    expect(resolveStartRole(undefined, undefined)).toBe('all-in-one');
    expect(resolveStartRole(undefined, 'worker')).toBe('worker');
    expect(resolveStartRole(undefined, 'SCHEDULER')).toBe('scheduler');
    expect(resolveStartRole('api-gateway', 'worker')).toBe('api-gateway');
    expect(resolveStartRole('control-plane', undefined)).toBe('control-plane');
    expect(() => resolveStartRole('invalid-role', undefined)).toThrow(/Invalid runtime role/i);
    expect(() => resolveStartRole(undefined, 'bad-env-role')).toThrow(/Invalid runtime role/i);
  });

  it('leaves options.role undefined in Commander when --role is omitted so NODESTACK_ROLE is honored', () => {
    const program = new Command();
    registerStartCommand(program);

    const startCmd = program.commands.find((c) => c.name() === 'start');
    expect(startCmd).toBeDefined();

    // Parse without --role -> options.role must remain undefined so NODESTACK_ROLE takes effect
    process.env.NODESTACK_ROLE = 'worker';
    startCmd!.parseOptions(['node', 'nodestack']);
    const omittedOpts = startCmd!.opts();
    expect(omittedOpts.role).toBeUndefined();
    expect(resolveStartRole(omittedOpts.role, process.env.NODESTACK_ROLE)).toBe('worker');

    // Parse with explicit --role and --enable-legacy-routes
    const program2 = new Command();
    registerStartCommand(program2);
    const startCmd2 = program2.commands.find((c) => c.name() === 'start');
    startCmd2!.parseOptions(['node', 'nodestack', '--role', 'control-plane', '--enable-legacy-routes']);
    const explicitOpts = startCmd2!.opts();
    expect(explicitOpts.role).toBe('control-plane');
    expect(explicitOpts.enableLegacyRoutes).toBe(true);
    expect(explicitOpts.disableLegacyRoutes).toBe(false);
    expect(resolveStartRole(explicitOpts.role, process.env.NODESTACK_ROLE)).toBe('control-plane');

    // Legacy --disable-legacy-routes remains accepted as an explicit override
    const program3 = new Command();
    registerStartCommand(program3);
    const startCmd3 = program3.commands.find((c) => c.name() === 'start');
    startCmd3!.parseOptions(['node', 'nodestack', '--disable-legacy-routes']);
    expect(startCmd3!.opts().disableLegacyRoutes).toBe(true);
    expect(startCmd3!.opts().enableLegacyRoutes).toBe(false);
  });
});
