import * as fs from 'fs';
import * as path from 'path';

export class AdminUIBundler {
  /**
   * Bundles the modular admin UI assets (HTML shell, CSS files, and JS modules)
   * into a single, self-contained HTML document.
   */
  public static bundle(uiDir: string): string {
    const htmlPath = path.join(uiDir, 'index.html');
    if (!fs.existsSync(htmlPath)) {
      return '';
    }

    let html = fs.readFileSync(htmlPath, 'utf-8');

    // 1. Inline CSS files if css directory exists
    const cssDir = path.join(uiDir, 'css');
    if (fs.existsSync(cssDir)) {
      const cssFiles = ['codemirror.css', 'main.css', 'rules.css', 'analytics.css', 'webhooks.css', 'flows.css', 'logs.css'];
      let combinedCss = '';
      for (const file of cssFiles) {
        const filePath = path.join(cssDir, file);
        if (fs.existsSync(filePath)) {
          combinedCss += `\n/* === ${file} === */\n` + fs.readFileSync(filePath, 'utf-8') + '\n';
        }
      }

      // Remove external stylesheet link tags
      html = html.replace(/<link\s+rel=["']stylesheet["']\s+href=["'][^"']*css\/[^"']*["']\s*\/?>/gi, '');

      // Inject combined style block before </head> (using replacer fn to avoid $& / $' interpolation)
      html = html.replace('</head>', () => `  <style>${combinedCss}  </style>\n</head>`);
    }

    // 2. Inline JS modules if js directory exists
    const jsDir = path.join(uiDir, 'js');
    if (fs.existsSync(jsDir)) {
      const jsFiles = [
        'codemirror.js',
        'state.js',
        'theme.js',
        'api.js',
        'apps.js',
        'rules.js',
        'schema.js',
        'records.js',
        'view-designer.js',
        'modals.js',
        'snapshots.js',
        'analytics.js',
        'logs.js',
        'views.js',
        'collections.js',
        'plugins.js',
        'plugin-tester.js',
        'command-palette.js',
        'webhooks.js',
        'functions.js',
        'functions-tester.js',
        'functions-workbench.js',
        'flows.js',
        'flows-designer.js',
        'flows-designer-forms.js',
        'flows-designer-modal.js',
        'flows-designer-diagram.js',
        'queues.js',
        'cron.js',
        'auth.js',
        'policies.js',
        'iam-users.js',
        'api-keys.js',
        'database.js',
        'admins.js',
        'app.js',
      ];

      let combinedJs = '';
      for (const file of jsFiles) {
        const filePath = path.join(jsDir, file);
        if (fs.existsSync(filePath)) {
          combinedJs += `\n// === ${file} ===\n` + fs.readFileSync(filePath, 'utf-8') + '\n';
        }
      }

      // Remove script tags with src="./js/..." or "/_/js/..."
      html = html.replace(/<script\s+src=["'][^"']*js\/[^"']*["']><\/script>/gi, '');

      // Inject combined script block before </body> (using replacer fn to avoid $& / $' interpolation)
      html = html.replace('</body>', () => `  <script>${combinedJs}  </script>\n</body>`);
    }

    return html;
  }
}
