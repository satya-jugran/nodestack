import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const PACKAGES_DIR = path.join(ROOT, 'packages');

function walkFiles(dir: string, exts: string[]): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  return results;
}

function toPosixRel(filePath: string): string {
  return path.relative(ROOT, filePath).split(path.sep).join('/');
}

/**
 * Extracts static relative import/export specifiers from a TypeScript file
 * (stripping block and line comments so comment text never produces false edges).
 */
function extractRelativeImports(source: string, options?: { runtimeOnly?: boolean }): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  const specifiers: string[] = [];
  const regex = /(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutComments)) !== null) {
    const isTypeOnly = Boolean(match[1]);
    if (options?.runtimeOnly && isTypeOnly) continue;
    specifiers.push(match[2]);
  }
  return specifiers;
}

function resolveTsTarget(fromFile: string, specifier: string): string | null {
  const baseDir = path.dirname(fromFile);
  const raw = path.resolve(baseDir, specifier.replace(/\.js$/, ''));
  const candidates = [
    raw,
    `${raw}.ts`,
    `${raw}.tsx`,
    path.join(raw, 'index.ts'),
    path.join(raw, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile() && !candidate.endsWith('.d.ts')) {
      return toPosixRel(candidate);
    }
  }
  return null;
}

describe('Phase 7: Architectural Fitness Guardrails (CI)', () => {
  const srcTsFiles = walkFiles(SRC_DIR, ['.ts']).filter((f) => !f.endsWith('.d.ts'));

  it('enforces a strict DAG (zero circular imports) across all src/**/*.ts modules', () => {
    const graph = new Map<string, string[]>();
    for (const file of srcTsFiles) {
      const rel = toPosixRel(file);
      const source = fs.readFileSync(file, 'utf8');
      const deps: string[] = [];
      for (const spec of extractRelativeImports(source)) {
        const resolved = resolveTsTarget(file, spec);
        if (resolved) deps.push(resolved);
      }
      graph.set(rel, deps);
    }

    const state = new Map<string, number>(); // 0 = unvisited, 1 = visiting, 2 = visited
    const stack: string[] = [];
    const cycles: string[][] = [];

    const dfs = (node: string) => {
      state.set(node, 1);
      stack.push(node);

      for (const neighbor of graph.get(node) || []) {
        const neighborState = state.get(neighbor) || 0;
        if (neighborState === 1) {
          const cycleStart = stack.indexOf(neighbor);
          if (cycleStart >= 0) {
            cycles.push([...stack.slice(cycleStart), neighbor]);
          }
        } else if (neighborState === 0) {
          dfs(neighbor);
        }
      }

      stack.pop();
      state.set(node, 2);
    };

    for (const node of graph.keys()) {
      if ((state.get(node) || 0) === 0) {
        dfs(node);
      }
    }

    expect(cycles).toEqual([]);
  });

  it('enforces zero synchronous database persistence APIs (*Sync / hasSyncDriver) in src/', () => {
    const forbiddenSyncPattern =
      /\b(prepareSync|transactionSync|initSync|getSync|allSync|runSync|getAllAppsSync|getAppSync|getAuthSnapshotSync|hasSyncDriver)\s*\(/;
    const violations: string[] = [];

    for (const file of srcTsFiles) {
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (forbiddenSyncPattern.test(line)) {
          violations.push(`${toPosixRel(file)}:${idx + 1}: ${line.trim()}`);
        }
        // Only allow child_process.execSync in CLI sea-entry pause; forbid DB execSync everywhere
        if (/\bexecSync\s*\(/.test(line) && !line.includes('child_process')) {
          violations.push(`${toPosixRel(file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });

  it('enforces the 7 canonical top-level src/ architecture roots (no flat folder sprawl)', () => {
    const entries = fs
      .readdirSync(SRC_DIR, { withFileTypes: true })
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort();
    expect(entries).toEqual([
      'bootstrap/',
      'cli/',
      'contracts/',
      'control-plane/',
      'gateway/',
      'index.ts',
      'kernel/',
      'modules/',
    ]);
  });

  it('enforces strict kernel and contracts layering (zero upward imports)', () => {
    const forbiddenUpward = [
      'src/modules/',
      'src/gateway/',
      'src/control-plane/',
      'src/bootstrap/',
      'src/cli/',
    ];
    const violations: string[] = [];

    for (const file of srcTsFiles) {
      const rel = toPosixRel(file);
      const isKernel = rel.startsWith('src/kernel/');
      const isContracts = rel.startsWith('src/contracts/');
      if (!isKernel && !isContracts) {
        continue;
      }
      const source = fs.readFileSync(file, 'utf8');
      // Kernel forbids ALL upward imports (runtime + type).
      // Contracts forbids all runtime upward imports (type-only DTO references are allowed).
      for (const spec of extractRelativeImports(source, { runtimeOnly: isContracts })) {
        const resolved = resolveTsTarget(file, spec);
        if (resolved && forbiddenUpward.some((prefix) => resolved.startsWith(prefix))) {
          violations.push(`${rel} -> ${resolved}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('enforces bounded-context isolation between independent src/modules/* domains', () => {
    const forbiddenCrossModuleEdges: Array<{ from: string; forbiddenTarget: string }> = [
      { from: 'src/modules/compute/', forbiddenTarget: 'src/modules/workflows/' },
      { from: 'src/modules/compute/', forbiddenTarget: 'src/modules/scheduler/' },
      { from: 'src/modules/workflows/', forbiddenTarget: 'src/modules/compute/' },
      { from: 'src/modules/workflows/', forbiddenTarget: 'src/modules/scheduler/' },
      { from: 'src/modules/storage/', forbiddenTarget: 'src/modules/iam/' },
      { from: 'src/modules/storage/', forbiddenTarget: 'src/modules/compute/' },
      { from: 'src/modules/storage/', forbiddenTarget: 'src/modules/workflows/' },
      { from: 'src/modules/storage/', forbiddenTarget: 'src/modules/scheduler/' },
      { from: 'src/modules/iam/', forbiddenTarget: 'src/modules/compute/' },
      { from: 'src/modules/iam/', forbiddenTarget: 'src/modules/workflows/' },
      { from: 'src/modules/iam/', forbiddenTarget: 'src/modules/scheduler/' },
      { from: 'src/modules/iam/', forbiddenTarget: 'src/modules/storage/' },
    ];

    const violations: string[] = [];
    for (const file of srcTsFiles) {
      const rel = toPosixRel(file);
      const applicable = forbiddenCrossModuleEdges.filter((rule) => rel.startsWith(rule.from));
      if (applicable.length === 0) continue;

      const source = fs.readFileSync(file, 'utf8');
      for (const spec of extractRelativeImports(source)) {
        const resolved = resolveTsTarget(file, spec);
        if (!resolved) continue;
        for (const rule of applicable) {
          if (resolved.startsWith(rule.forbiddenTarget)) {
            violations.push(`${rel} -> ${resolved}`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('enforces zero direct .appScope fallbacks in HTTP controllers and keeps HttpGateway thin (< 350 LOC)', () => {
    const controllerFiles = srcTsFiles.filter((f) => {
      const rel = toPosixRel(f);
      return (
        rel.startsWith('src/gateway/http/controllers/') &&
        rel !== 'src/gateway/http/controllers/BaseController.ts'
      );
    });
    const violations: string[] = [];

    for (const file of controllerFiles) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\bappScope\b/.test(content)) {
        violations.push(toPosixRel(file));
      }
    }
    expect(violations).toEqual([]);

    const gatewayLines = fs
      .readFileSync(path.join(SRC_DIR, 'gateway/HttpGateway.ts'), 'utf8')
      .split(/\r?\n/).length;
    expect(gatewayLines).toBeLessThan(350);
  });

  it('enforces public OSS and vendor-neutral terminology hygiene across src/ and packages/', () => {
    const forbiddenTerm =
      /\b(EventBridge|ResourceArn|AWS-style|awsS3Plugin|nodestack-pro|Pro adapter|MIT adapter|BillingQuotaEnforcer)\b/i;
    const filesToScan = [
      ...walkFiles(SRC_DIR, ['.ts', '.js']),
      ...walkFiles(PACKAGES_DIR, ['.ts', '.js']),
    ];
    const violations: string[] = [];

    for (const file of filesToScan) {
      const rel = toPosixRel(file);
      if (rel.endsWith('.test.ts')) continue;
      const content = fs.readFileSync(file, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (forbiddenTerm.test(line)) {
          violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
