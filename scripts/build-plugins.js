const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');

const PLUGINS = [
  { name: 'stripe', pkgDir: 'packages/plugins/stripe', dtsSource: 'dist/control-plane/plugins/official/stripe.d.ts' },
  { name: 's3', pkgDir: 'packages/plugins/s3', dtsSource: 'dist/control-plane/plugins/official/s3.d.ts' },
  { name: 'resend', pkgDir: 'packages/plugins/resend', dtsSource: 'dist/control-plane/plugins/official/resend.d.ts' },
  {
    name: 'chat-notifications',
    pkgDir: 'packages/plugins/chat-notifications',
    dtsSource: 'dist/control-plane/plugins/official/chat-notifications.d.ts',
  },
  {
    name: 'webhooks',
    pkgDir: 'packages/plugins/webhooks',
    dtsSource: 'dist/control-plane/plugins/official/chat-notifications.d.ts',
  },
  { name: 'algolia', pkgDir: 'packages/plugins/algolia', dtsSource: 'dist/control-plane/plugins/official/algolia.d.ts' },
];

/**
 * Normalizes a compiler-emitted `.d.ts` file from `dist/control-plane/plugins/official/*.d.ts` so it is
 * self-contained for standalone npm publication (rewriting internal relative imports
 * to `@nodestackapp/server` and stripping local sourcemap comments).
 */
function normalizePluginDeclaration(dtsFilePath) {
  const raw = fs.readFileSync(dtsFilePath, 'utf8');
  return (
    raw
      .replace(/from\s+['"]\.\.\/types(?:\.js)?['"]/g, "from '@nodestackapp/server'")
      .replace(/from\s+['"]\.\.\/[^'"]+['"]/g, "from '@nodestackapp/server'")
      .replace(/^\/\/# sourceMappingURL=.*$/gm, '')
      .trim() + '\n'
  );
}

console.log('====================================================');
console.log(' Building Official @nodestackapp Plugin Packages   ');
console.log('====================================================');

// 1. Emit authoritative TypeScript declarations via tsc only if not already emitted by build:server
const missingDts = PLUGINS.some((p) => !fs.existsSync(path.resolve(rootDir, p.dtsSource)));
if (missingDts || process.argv.includes('--fresh')) {
  console.log('\n📝 Generating compiler-verified .d.ts declarations via tsc...');
  execSync('npm run build:contracts && npx tsc --emitDeclarationOnly', {
    stdio: 'inherit',
    cwd: rootDir,
  });
} else {
  console.log('\n📝 Reusing compiler-verified .d.ts declarations from dist/...');
}

for (const plugin of PLUGINS) {
  const pkgPath = path.resolve(rootDir, plugin.pkgDir);
  const distDir = path.resolve(pkgPath, 'dist');
  const entryPath = path.resolve(pkgPath, 'src', 'index.ts');
  const dtsSourcePath = path.resolve(rootDir, plugin.dtsSource);

  if (!fs.existsSync(entryPath)) {
    throw new Error(`Plugin workspace entrypoint not found: ${entryPath}`);
  }
  if (!fs.existsSync(dtsSourcePath)) {
    throw new Error(`Compiler-generated declaration not found: ${dtsSourcePath}`);
  }

  fs.mkdirSync(distDir, { recursive: true });

  const pkgJsonPath = path.resolve(pkgPath, 'package.json');
  const pkgName = fs.existsSync(pkgJsonPath)
    ? JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).name
    : plugin.name;

  console.log(`\n📦 [${pkgName}]`);

  // 2. Build ESM bundle
  const esmOut = path.resolve(distDir, 'index.mjs');
  execSync(
    `npx esbuild "${entryPath}" --bundle --format=esm --target=es2022 --platform=node --outfile="${esmOut}" --sourcemap`,
    { stdio: 'inherit', cwd: rootDir }
  );

  // 3. Build CJS bundle
  const cjsOut = path.resolve(distDir, 'index.cjs');
  execSync(
    `npx esbuild "${entryPath}" --bundle --format=cjs --target=es2022 --platform=node --outfile="${cjsOut}" --sourcemap`,
    { stdio: 'inherit', cwd: rootDir }
  );

  // 4. Emit compiler-verified index.d.ts
  const dtsOut = path.resolve(distDir, 'index.d.ts');
  fs.writeFileSync(dtsOut, normalizePluginDeclaration(dtsSourcePath), 'utf8');

  const esmSize = (fs.statSync(esmOut).size / 1024).toFixed(2);
  const cjsSize = (fs.statSync(cjsOut).size / 1024).toFixed(2);
  const dtsSize = (fs.statSync(dtsOut).size / 1024).toFixed(2);

  console.log(`  ✓ ESM:   ${esmSize} KB -> ${plugin.pkgDir}/dist/index.mjs`);
  console.log(`  ✓ CJS:   ${cjsSize} KB -> ${plugin.pkgDir}/dist/index.cjs`);
  console.log(`  ✓ Types: ${dtsSize} KB -> ${plugin.pkgDir}/dist/index.d.ts`);
}

console.log('\n✅ All @nodestackapp plugin packages built successfully!\n');
