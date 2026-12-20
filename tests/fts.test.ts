import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { NodeStack } from '../src/bootstrap/NodeStack';
import { sanitizeFtsQuery } from '../src/modules/datastore/records/FtsService';
import { NodeStackClient } from '../packages/client/src';

describe('Full-Text Search Engine with SQLite FTS5', () => {
  let app: NodeStack;
  let testDataDir: string;
  const PORT = 8421;

  beforeEach(async () => {
    testDataDir = path.join(__dirname, `../.test_fts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true, force: true });
    }

    app = await NodeStack.create({
      dataDir: testDataDir,
      port: PORT,
    });
    const origCreate = app.schema.createCollection.bind(app.schema);
    (app.schema as any).createCollection = async (dto: any) => {
      const col = await origCreate(dto);
      if (col && col.rlsEnabled) {
        const now = new Date().toISOString();
        await app.db.run(
          `INSERT OR REPLACE INTO _resource_access (id, resourceType, resourceName, enabled, rules, system, created, updated) VALUES (?, 'collection', ?, 1, ?, 0, ?, ?)`,
          `ra_test_${col.name}`,
          col.name,
          JSON.stringify([{ subject: 'public', actions: ['list', 'view', 'create', 'update', 'delete', 'export'], rowScope: 'all' }]),
          now,
          now
        );
        app.defaultApp.authz.clearCache();
      }
      return col;
    };
  });

  afterEach(async () => {
    try {
      await app.stop();
    } catch {}
    try {
      if (fs.existsSync(testDataDir)) {
        fs.rmSync(testDataDir, { recursive: true, force: true, maxRetries: 5 });
      }
    } catch {}
  });

  describe('1. FTS5 Virtual Table & Trigger Lifecycle', () => {
    it('should automatically create FTS5 virtual table and sync triggers when creating collection with text fields', async () => {
      const col = await app.schema.createCollection({
        name: 'posts',
        schema: [
          { id: 'f1', name: 'title', type: 'text' },
          { id: 'f2', name: 'content', type: 'text' },
          { id: 'f3', name: 'views', type: 'number' },
        ],
      });

      // Verify FTS table exists
      expect(await app.fts.hasFtsIndex('posts')).toBe(true);
      expect(app.fts.getFtsTableName('posts')).toBe('_fts_posts');

      // Verify columns in FTS table (only text fields: title, content; views is omitted)
      const cols = await app.fts.getFtsIndexColumns('posts');
      expect(cols).toEqual(['title', 'content']);

      // Verify triggers exist in sqlite_master
      const triggers = await app.db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_fts_posts_%'"
      );
      const triggerNames = triggers.map((t) => t.name).sort();
      expect(triggerNames).toEqual(['_fts_posts_ad', '_fts_posts_ai', '_fts_posts_au']);
    });

    it('should automatically index records on insert via AFTER INSERT trigger', async () => {
      await app.schema.createCollection({
        name: 'articles',
        rlsEnabled: true,
        schema: [
          { id: 'f1', name: 'title', type: 'text' },
          { id: 'f2', name: 'body', type: 'text' },
        ],
      });

      const rec = await app.records.create('articles', {
        title: 'Building a Full-Text Search Engine',
        body: 'SQLite FTS5 delivers fast token stemming and BM25 relevance ranking in TypeScript backends.',
      });

      // Direct inspection of FTS5 table
      const indexed = await app.db.get<any>('SELECT * FROM _fts_articles WHERE id = ?', [rec.id]);
      expect(indexed).toBeDefined();
      expect(indexed.id).toBe(rec.id);
      expect(indexed.title).toBe('Building a Full-Text Search Engine');
      expect(indexed.body).toContain('SQLite FTS5 delivers fast token stemming');
    });

    it('should automatically update FTS index on update via AFTER UPDATE trigger', async () => {
      await app.schema.createCollection({
        name: 'notes',
        rlsEnabled: true,
        schema: [
          { id: 'f1', name: 'title', type: 'text' },
          { id: 'f2', name: 'content', type: 'text' },
        ],
      });

      const rec = await app.records.create('notes', {
        title: 'Initial Note Title',
        content: 'Original draft content',
      });

      await app.records.update('notes', rec.id, {
        title: 'Updated Note Title with TypeScript',
        content: 'Refined production backend content',
      });

      const indexed = await app.db.get<any>('SELECT * FROM _fts_notes WHERE id = ?', [rec.id]);
      expect(indexed.title).toBe('Updated Note Title with TypeScript');
      expect(indexed.content).toBe('Refined production backend content');

      // Verify old terms no longer match
      const oldMatches = await app.db.all('SELECT * FROM _fts_notes WHERE _fts_notes MATCH ?', ['"Initial"']);
      expect(oldMatches.length).toBe(0);

      // Verify new terms match
      const newMatches = await app.db.all('SELECT * FROM _fts_notes WHERE _fts_notes MATCH ?', ['"TypeScript"']);
      expect(newMatches.length).toBe(1);
    });

    it('should automatically delete FTS row on delete via AFTER DELETE trigger', async () => {
      await app.schema.createCollection({
        name: 'todos',
        rlsEnabled: true,
        schema: [{ id: 'f1', name: 'task', type: 'text' }],
      });

      const rec = await app.records.create('todos', {
        task: 'Implement SQLite full-text search',
      });

      expect((await app.db.all('SELECT * FROM _fts_todos WHERE id = ?', [rec.id])).length).toBe(1);

      await app.records.delete('todos', rec.id);

      expect((await app.db.all('SELECT * FROM _fts_todos WHERE id = ?', [rec.id])).length).toBe(0);
    });

    it('should respect fts: false to exclude specific text fields from FTS indexing', async () => {
      await app.schema.createCollection({
        name: 'users_profile',
        schema: [
          { id: 'f1', name: 'bio', type: 'text' },
          { id: 'f2', name: 'internalNote', type: 'text', fts: false },
        ],
      });

      const cols = await app.fts.getFtsIndexColumns('users_profile');
      expect(cols).toEqual(['bio']);
      expect(cols).not.toContain('internalNote');
    });

    it('should drop FTS table and triggers when collection is deleted', async () => {
      await app.schema.createCollection({
        name: 'temp_docs',
        schema: [{ id: 'f1', name: 'content', type: 'text' }],
      });

      expect(await app.fts.hasFtsIndex('temp_docs')).toBe(true);

      await app.schema.deleteCollection('temp_docs');

      expect(await app.fts.hasFtsIndex('temp_docs')).toBe(false);
      const remainingTriggers = await app.db.all(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_fts_temp_docs_%'"
      );
      expect(remainingTriggers.length).toBe(0);
    });

    it('should migrate FTS table and triggers when collection is renamed', async () => {
      const col = await app.schema.createCollection({
        name: 'draft_posts',
        rlsEnabled: true,
        schema: [{ id: 'f1', name: 'title', type: 'text' }],
      });

      await app.records.create('draft_posts', {
        title: 'Draft Post Title for FTS',
      });

      expect(await app.fts.hasFtsIndex('draft_posts')).toBe(true);

      await app.schema.updateCollection(col.id, {
        name: 'published_posts',
      });

      expect(await app.fts.hasFtsIndex('draft_posts')).toBe(false);
      expect(await app.fts.hasFtsIndex('published_posts')).toBe(true);

      // Verify records are accessible via the new FTS table
      const matches = await app.db.all('SELECT * FROM _fts_published_posts WHERE _fts_published_posts MATCH ?', ['"Draft"']);
      expect(matches.length).toBe(1);
    });

    it('should recreate FTS table and triggers when collection ftsLanguage or ftsTokenizer option changes', async () => {
      const col = await app.schema.createCollection({
        name: 'multilingual_posts',
        rlsEnabled: true,
        options: { ftsLanguage: 'english' },
        schema: [{ id: 'f1', name: 'title', type: 'text' }],
      });

      // Insert record to ensure existing rows survive recreation
      await app.records.create('multilingual_posts', {
        title: 'Internationalization and Tokenizers',
      });

      const tableSqlBefore = await app.db.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_fts_multilingual_posts'"
      );
      expect(tableSqlBefore?.sql).toContain("tokenize = 'porter unicode61'");

      // Update collection with new ftsLanguage (e.g. french -> unicode61 tokenizer)
      await app.schema.updateCollection(col.id, {
        options: { ftsLanguage: 'french' },
      });

      const tableSqlAfter = await app.db.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_fts_multilingual_posts'"
      );
      expect(tableSqlAfter?.sql).toContain("tokenize = 'unicode61'");
      expect(tableSqlAfter?.sql).not.toContain('porter');

      // Verify records are re-indexed and searchable after recreation
      const results1 = await app.records.getList('multilingual_posts', { search: 'Tokenizers' });
      expect(results1.items.length).toBe(1);

      // Now update explicit ftsTokenizer option (e.g. ascii)
      await app.schema.updateCollection(col.id, {
        options: { ftsTokenizer: 'ascii' },
      });

      const tableSqlAscii = await app.db.get<{ sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '_fts_multilingual_posts'"
      );
      expect(tableSqlAscii?.sql).toContain("tokenize = 'ascii'");

      const results2 = await app.records.getList('multilingual_posts', { search: 'Internationalization' });
      expect(results2.items.length).toBe(1);
    });

    it('should reject collection creation when schema uses reserved search metadata names', async () => {
      // 1. _score
      await expect(app.schema.createCollection({
          name: 'invalid_score_col',
          schema: [{ id: 'f1', name: '_score', type: 'number' }],
        })).rejects.toThrow(/reserved for search metadata/i);

      // 2. _snippet
      await expect(app.schema.createCollection({
          name: 'invalid_snippet_col',
          schema: [{ id: 'f2', name: '_snippet', type: 'text' }],
        })).rejects.toThrow(/reserved for search metadata/i);

      // 3. _snippets
      await expect(app.schema.createCollection({
          name: 'invalid_snippets_col',
          schema: [{ id: 'f3', name: '_snippets', type: 'json' }],
        })).rejects.toThrow(/reserved for search metadata/i);

      // 4. _snippet_<field> prefix
      await expect(app.schema.createCollection({
          name: 'invalid_snippet_prefix_col',
          schema: [{ id: 'f4', name: '_snippet_title', type: 'text' }],
        })).rejects.toThrow(/reserved for search metadata/i);

      // 5. Internal __fts_ prefix
      await expect(app.schema.createCollection({
          name: 'invalid_fts_prefix_col',
          schema: [{ id: 'f5', name: '__fts_rank', type: 'number' }],
        })).rejects.toThrow(/reserved for search metadata/i);

      // 6. SQLite FTS5 reserved column names 'rank' and 'rowid' with explicit fts: true
      await expect(app.schema.createCollection({
          name: 'invalid_rank_col',
          schema: [{ id: 'f6', name: 'rank', type: 'text', fts: true }],
        })).rejects.toThrow(/reserved SQLite FTS5 column name/i);

      // Verify that invalid_rank_col was NOT created in SQLite or _collections
      expect(await app.schema.getCollection('invalid_rank_col')).toBeUndefined();
      const rankTable = await app.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'invalid_rank_col'");
      expect(rankTable).toBeUndefined();

      await expect(app.schema.createCollection({
          name: 'invalid_rowid_col',
          schema: [{ id: 'f7', name: 'rowid', type: 'text', fts: true }],
        })).rejects.toThrow(/reserved SQLite FTS5 column name/i);
      expect(await app.schema.getCollection('invalid_rowid_col')).toBeUndefined();
    });

    it('should rollback collection creation transaction if FTS setup fails', async () => {
      // Spy on syncCollection and force it to throw
      const originalSync = app.fts.syncCollection.bind(app.fts);
      const syncSpy = vi.spyOn(app.fts, 'syncCollection').mockImplementationOnce(() => {
        throw new Error('Simulated SQLite FTS5 virtual table provisioning failure');
      });

      await expect(app.schema.createCollection({
          name: 'atomic_rollback_test',
          schema: [{ id: 'f1', name: 'headline', type: 'text' }],
        })).rejects.toThrow(/Simulated SQLite FTS5 virtual table provisioning failure/);

      // Verify base table was rolled back and does NOT exist
      const tableCheck = await app.db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'atomic_rollback_test'"
      );
      expect(tableCheck).toBeUndefined();

      // Verify _collections row was rolled back and does NOT exist
      expect(await app.schema.getCollection('atomic_rollback_test')).toBeUndefined();

      syncSpy.mockRestore();
    });

    it('should propagate synchronous driver exceptions from getFtsDriver().syncCollection and rollback transaction', async () => {
      const driver = app.fts.getFtsDriver();
      const driverSpy = vi.spyOn(driver, 'syncCollection').mockImplementationOnce(() => {
        throw new Error('Simulated synchronous driver FTS table creation failure');
      });

      await expect(app.schema.createCollection({
          name: 'driver_sync_failure_test',
          schema: [{ id: 'f1', name: 'content', type: 'text' }],
        })).rejects.toThrow(/Simulated synchronous driver FTS table creation failure/);

      // Verify base table was rolled back and does NOT exist
      const tableCheck = await app.db.get(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'driver_sync_failure_test'"
      );
      expect(tableCheck).toBeUndefined();

      // Verify _collections row was rolled back and does NOT exist
      expect(await app.schema.getCollection('driver_sync_failure_test')).toBeUndefined();

      driverSpy.mockRestore();
    });

    it('should reject schema updates that add reserved search metadata names', async () => {
      const col = await app.schema.createCollection({
        name: 'valid_articles',
        schema: [{ id: 'f1', name: 'title', type: 'text' }],
      });

      await expect(app.schema.updateCollection(col.id, {
          schema: [
            { id: 'f1', name: 'title', type: 'text' },
            { id: 'f2', name: '_snippet_body', type: 'text' },
          ],
        })).rejects.toThrow(/reserved for search metadata/i);

      await expect(app.schema.updateCollection(col.id, {
          schema: [
            { id: 'f1', name: 'title', type: 'text' },
            { id: 'f3', name: 'rank', type: 'text', fts: true },
          ],
        })).rejects.toThrow(/reserved SQLite FTS5 column name/i);
    });

    it('should reject schema inference overrides that collide with reserved search metadata', async () => {
      const payload = [{ title: 'Doc 1', score_val: 10 }];

      await expect(
        app.schemaInference.importJson({
          name: 'inference_override_collision',
          data: payload,
          schemaOverrides: [{ oldName: 'score_val', name: '_score' }],
        })
      ).rejects.toThrow(/reserved for search metadata/i);
    });
  });

  describe('2. Query Sanitization & Robustness', () => {
    it('should safely normalize and sanitize tricky user inputs without throwing syntax errors', () => {
      expect(sanitizeFtsQuery('typescript backend')).toBe('"typescript" "backend"');
      expect(sanitizeFtsQuery('typescript+backend')).toBe('"typescript" "backend"');
      expect(sanitizeFtsQuery('  spaces   around   ')).toBe('"spaces" "around"');
      expect(sanitizeFtsQuery('c++')).toBe('"c"');
      expect(sanitizeFtsQuery('hello: world')).toBe('"hello" "world"');
      expect(sanitizeFtsQuery('"exact phrase" test')).toBe('"exact phrase" "test"');
      expect(sanitizeFtsQuery('prefix*')).toBe('"prefix"*');
      expect(sanitizeFtsQuery('unbalanced"quotes')).toBe('"unbalancedquotes"');
      expect(sanitizeFtsQuery('brackets [test] (yes)')).toBe('"brackets" "test" "yes"');
      expect(sanitizeFtsQuery('')).toBe('');
      expect(sanitizeFtsQuery('   ')).toBe('');
      expect(sanitizeFtsQuery('+++')).toBe('');
    });
  });

  describe('3. Full-Text Search via RecordService & HTTP API', () => {
    beforeEach(async () => {
      await app.schema.createCollection({
        name: 'posts',
        rlsEnabled: true,
        schema: [
          { id: 'f1', name: 'title', type: 'text' },
          { id: 'f2', name: 'content', type: 'text' },
          { id: 'f3', name: 'status', type: 'text' },
          { id: 'f4', name: 'viewCount', type: 'number' },
        ],
      });

      // Seed diverse posts for testing search, BM25 ranking, stemming, and snippets
      await app.records.create('posts', {
        id: 'post_high_relevance',
        title: 'TypeScript Backend Engineering with SQLite FTS5',
        content: 'Building a modern typescript backend stack using SQLite and full-text search. TypeScript backend developers love fast search engines.',
        status: 'published',
        viewCount: 1500,
      });

      await app.records.create('posts', {
        id: 'post_single_mention',
        title: 'Frontend Frameworks Comparison',
        content: 'We briefly discuss how the frontend connects to a typescript API service.',
        status: 'published',
        viewCount: 800,
      });

      await app.records.create('posts', {
        id: 'post_draft_backend',
        title: 'Draft Architecture Notes',
        content: 'Internal ideas for typescript backend microservices.',
        status: 'draft',
        viewCount: 100,
      });

      await app.records.create('posts', {
        id: 'post_stemming_doc',
        title: 'High-Performance Database Engine',
        content: 'The database optimization engine processes queries and develops efficient plans for developers.',
        status: 'published',
        viewCount: 2200,
      });

      await app.start();
    });

    it('should search records with search query param and return BM25 relevance score ordering', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'typescript backend',
      });

      expect(res.totalItems).toBe(2); // post_high_relevance and post_draft_backend
      expect(res.items.length).toBe(2);

      // Post with higher term density across title and content should rank first
      expect(res.items[0].id).toBe('post_high_relevance');
      expect(res.items[0]._score).toBeDefined();
      expect(typeof res.items[0]._score).toBe('number');
      // In SQLite FTS5, BM25 returns negative values where lower/more negative = higher relevance
      expect(res.items[0]._score).toBeLessThanOrEqual(res.items[1]._score);
    });

    it('should generate highlighted snippets across fields and provide best snippet', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'typescript backend',
      });

      const topResult = res.items[0];
      expect(topResult._snippet).toBeDefined();
      expect(topResult._snippet).toContain('<mark>');
      expect(topResult._snippet).toContain('</mark>');

      expect(topResult._snippets).toBeDefined();
      expect(topResult._snippets.title).toContain('<mark>TypeScript</mark>');
      expect(topResult._snippets.title).toContain('<mark>Backend</mark>');
      expect(topResult._snippets.content).toContain('<mark>typescript</mark>');
      expect(topResult._snippets.content).toContain('<mark>backend</mark>');
    });

    it('should support token stemming with Porter stemmer (e.g. engines -> engine, developing -> develops)', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // Search for plural "engines", which should stem and match singular "engine"
      const resStem1 = await client.collection('posts').getList(1, 10, {
        search: 'engines',
      });
      expect(resStem1.totalItems).toBeGreaterThanOrEqual(1);
      const foundStem1 = resStem1.items.some((item) => item.id === 'post_stemming_doc');
      expect(foundStem1).toBe(true);

      // Search for "developing", which should stem and match "develops" / "developers"
      const resStem2 = await client.collection('posts').getList(1, 10, {
        search: 'developing',
      });
      const foundStem2 = resStem2.items.some((item) => item.id === 'post_stemming_doc');
      expect(foundStem2).toBe(true);
    });

    it('should support prefix matching via asterisk (*)', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'type*',
      });

      expect(res.totalItems).toBeGreaterThanOrEqual(2);
      expect(res.items.some((i) => i.id === 'post_high_relevance')).toBe(true);
      expect(res.items.some((i) => i.id === 'post_single_mention')).toBe(true);
    });

    it('should support quoted phrase search for exact adjacent phrase matching', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: '"Database Engine"',
      });

      expect(res.totalItems).toBe(1);
      expect(res.items[0].id).toBe('post_stemming_doc');
    });

    it('should combine search with filter expression without column ambiguity errors', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // Search for "typescript backend", but restrict to status = 'published'
      const res = await client.collection('posts').getList(1, 10, {
        search: 'typescript backend',
        filter: 'status = "published"',
      });

      expect(res.totalItems).toBe(1);
      expect(res.items[0].id).toBe('post_high_relevance');
      expect(res.items[0].status).toBe('published');
    });

    it('should support custom sorting while retaining BM25 score and snippets', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'typescript',
        sort: '-viewCount',
      });

      expect(res.totalItems).toBeGreaterThanOrEqual(2);
      expect(res.items[0].viewCount).toBeGreaterThanOrEqual(res.items[1].viewCount);
      // Snippets and score are still generated
      expect(res.items[0]._score).toBeDefined();
      expect(res.items[0]._snippet).toBeDefined();
    });

    it('should support custom snippet highlight tags via snippetTag option', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'typescript',
        snippetTag: 'b',
      });

      expect(res.items.length).toBeGreaterThan(0);
      expect(res.items[0]._snippet).toContain('<b>');
      expect(res.items[0]._snippet).toContain('</b>');
    });

    it('should support custom snippetEllipsis and safely escape single quotes and SQL injection attempts', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // 1. Custom ellipsis
      const resCustom = await client.collection('posts').getList(1, 10, {
        search: 'typescript',
        snippetEllipsis: ' ~~~ ',
      });
      expect(resCustom.items.length).toBeGreaterThan(0);
      expect(resCustom.items[0]._snippet).toBeDefined();

      // 2. Ellipsis with apostrophe (e.g. "it's...")
      const resApostrophe = await client.collection('posts').getList(1, 10, {
        search: 'typescript',
        snippetEllipsis: "it's...",
      });
      expect(resApostrophe.items.length).toBeGreaterThan(0);
      expect(resApostrophe.items[0]._snippet).toBeDefined();

      // 3. Ellipsis with SQL injection attempt
      const resInjection = await client.collection('posts').getList(1, 10, {
        search: 'typescript',
        snippetEllipsis: "'); DROP TABLE posts; --",
      });
      expect(resInjection.items.length).toBeGreaterThan(0);
      expect(resInjection.items[0]._snippet).toBeDefined();
      // Ensure posts table still exists and is intact
      expect(app.db.get('SELECT COUNT(*) as count FROM posts')).toBeDefined();
    });

    it('should handle queries with zero matches gracefully', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const res = await client.collection('posts').getList(1, 10, {
        search: 'nonexistenttermxyz999',
      });

      expect(res.totalItems).toBe(0);
      expect(res.totalPages).toBe(0);
      expect(res.items).toEqual([]);
    });

    it('should handle special and punctuation characters safely without crashing', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const trickySearches = [
        'c++',
        'status:published',
        'brackets [test]',
        'unbalanced"quote',
        'AND OR NOT',
        '+++',
      ];

      for (const term of trickySearches) {
        const res = await client.collection('posts').getList(1, 10, {
          search: term,
        });
        expect(res).toBeDefined();
        expect(Array.isArray(res.items)).toBe(true);
      }
    });

    it('should support pagination with search query parameter', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      const page1 = await client.collection('posts').getList(1, 1, {
        search: 'typescript',
      });

      expect(page1.page).toBe(1);
      expect(page1.perPage).toBe(1);
      expect(page1.totalItems).toBeGreaterThanOrEqual(2);
      expect(page1.totalPages).toBeGreaterThanOrEqual(2);
      expect(page1.items.length).toBe(1);

      const page2 = await client.collection('posts').getList(2, 1, {
        search: 'typescript',
      });

      expect(page2.page).toBe(2);
      expect(page2.items.length).toBe(1);
      expect(page2.items[0].id).not.toBe(page1.items[0].id);
    });

    it('should support search in exportRecords', async () => {
      const exportRes = await app.records.exportRecords('posts', 'json', {
        search: 'typescript backend',
      });

      expect(exportRes.data).toBeDefined();
      const parsed = JSON.parse(exportRes.data);
      expect(parsed.length).toBe(2);
      expect(parsed.some((r: any) => r.id === 'post_high_relevance')).toBe(true);
    });

    it('should safely preserve user fields such as score and snippetLength without column collisions or corruption', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // Create a collection with user fields named 'score' and 'snippetLength'
      await app.schema.createCollection({
        name: 'scored_articles',
        rlsEnabled: true,
        schema: [
          { id: 'fa1', name: 'title', type: 'text' },
          { id: 'fa2', name: 'content', type: 'text' },
          { id: 'fa3', name: 'score', type: 'number' },
          { id: 'fa4', name: 'snippetLength', type: 'number' },
          { id: 'fa5', name: 'metadata_info', type: 'text' },
        ],
      });

      await app.records.create('scored_articles', {
        title: 'Full-text Search and Scoring Deep Dive',
        content: 'Analyzing SQLite FTS5 relevance scoring mechanisms and BM25 ranking algorithms.',
        score: 95.5,
        snippetLength: 42,
        metadata_info: 'safe-user-data',
      });

      const res = await client.collection('scored_articles').getList(1, 10, {
        search: 'scoring',
      });

      expect(res.items.length).toBe(1);
      const item = res.items[0];

      // 1. Verify user's own fields are intact and NOT corrupted or overwritten
      expect(item.score).toBe(95.5);
      expect(item.snippetLength).toBe(42);
      expect(item.metadata_info).toBe('safe-user-data');

      // 2. Verify search metadata fields are properly populated
      expect(item._score).toBeDefined();
      expect(typeof item._score).toBe('number');
      expect(item._snippet).toBeDefined();
      expect(item._snippet.toLowerCase()).toContain('<mark>scoring</mark>');
      expect(item._snippets).toBeDefined();
      expect(item._snippets.content.toLowerCase()).toContain('<mark>scoring</mark>');

      // 3. Verify internal namespaced columns are cleaned up and do not leak
      expect((item as any).__fts_score).toBeUndefined();
      expect((item as any).__fts_snippet).toBeUndefined();
      expect((item as any).__fts_snippet_title).toBeUndefined();
      expect((item as any).__fts_snippet_content).toBeUndefined();
    });

    it('should support search and custom sorting on collections with user-defined rank field without ambiguous column errors', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // Create a collection with a user-defined 'rank' field
      await app.schema.createCollection({
        name: 'ranked_players',
        rlsEnabled: true,
        schema: [
          { id: 'fp1', name: 'name', type: 'text' },
          { id: 'fp2', name: 'bio', type: 'text' },
          { id: 'fp3', name: 'rank', type: 'number' },
        ],
      });

      await app.records.create('ranked_players', {
        id: 'player_1',
        name: 'Alice Developer',
        bio: 'Senior backend architect specializing in search and distributed systems.',
        rank: 10,
      });

      await app.records.create('ranked_players', {
        id: 'player_2',
        name: 'Bob Searcher',
        bio: 'Search engineer building high-performance search clusters.',
        rank: 1,
      });

      // 1. Default search (emits ORDER BY fts.rank ASC): must not fail with "ambiguous column name: rank"
      const resDefault = await client.collection('ranked_players').getList(1, 10, {
        search: 'search',
      });
      expect(resDefault.items.length).toBe(2);
      expect(resDefault.items[0]._score).toBeDefined();
      expect(resDefault.items[0].rank).toBeDefined();

      // 2. User sorts by their own 'rank' field ascending: must order player_2 (rank 1) before player_1 (rank 10)
      const resUserSortAsc = await client.collection('ranked_players').getList(1, 10, {
        search: 'search',
        sort: 'rank',
      });
      expect(resUserSortAsc.items.length).toBe(2);
      expect(resUserSortAsc.items[0].id).toBe('player_2');
      expect(resUserSortAsc.items[0].rank).toBe(1);
      expect(resUserSortAsc.items[1].id).toBe('player_1');
      expect(resUserSortAsc.items[1].rank).toBe(10);

      // 3. User sorts by their own 'rank' field descending: must order player_1 (rank 10) before player_2 (rank 1)
      const resUserSortDesc = await client.collection('ranked_players').getList(1, 10, {
        search: 'search',
        sort: '-rank',
      });
      expect(resUserSortDesc.items.length).toBe(2);
      expect(resUserSortDesc.items[0].id).toBe('player_1');
      expect(resUserSortDesc.items[0].rank).toBe(10);
      expect(resUserSortDesc.items[1].id).toBe('player_2');
      expect(resUserSortDesc.items[1].rank).toBe(1);

      // 4. User explicitly sorts by relevance score using _score
      const resScoreSort = await client.collection('ranked_players').getList(1, 10, {
        search: 'search',
        sort: '-_score',
      });
      expect(resScoreSort.items.length).toBe(2);
      expect(resScoreSort.items[0]._score).toBeDefined();

      // 5. exportRecords with search on collection with user rank field
      const exportRes = await app.records.exportRecords('ranked_players', 'json', {
        search: 'search',
      });
      expect(exportRes.data).toBeDefined();
      const parsedExport = JSON.parse(exportRes.data);
      expect(parsedExport.length).toBe(2);
    });

    it('should return 0 matches when searching a collection with no FTS index and no searchable fields', async () => {
      const client = new NodeStackClient(`http://127.0.0.1:${PORT}`);

      // Collection with only number and boolean fields (no text, email, or url fields)
      await app.schema.createCollection({
        name: 'sensor_metrics',
        rlsEnabled: true,
        schema: [
          { id: 'f1', name: 'sensor_id', type: 'number' },
          { id: 'f2', name: 'reading', type: 'number' },
          { id: 'f3', name: 'is_active', type: 'bool' },
        ],
      });

      // Confirm no FTS index was created
      expect(await app.fts.hasFtsIndex('sensor_metrics')).toBe(false);

      await app.records.create('sensor_metrics', {
        sensor_id: 101,
        reading: 42.5,
        is_active: true,
      });

      await app.records.create('sensor_metrics', {
        sensor_id: 102,
        reading: 99.1,
        is_active: false,
      });

      // 1. Without search: all records are returned normally
      const resAll = await client.collection('sensor_metrics').getList(1, 10);
      expect(resAll.totalItems).toBe(2);
      expect(resAll.items.length).toBe(2);

      // 2. With search: getList via client should return 0 results instead of all records
      const resSearch = await client.collection('sensor_metrics').getList(1, 10, {
        search: 'anything',
      });
      expect(resSearch.totalItems).toBe(0);
      expect(resSearch.totalPages).toBe(0);
      expect(resSearch.items).toEqual([]);

      // 3. getList directly via RecordService
      const directList = await app.records.getList('sensor_metrics', {
        search: 'temperature',
      });
      expect(directList.totalItems).toBe(0);
      expect(directList.totalPages).toBe(0);
      expect(directList.items).toEqual([]);

      // 4. exportRecords JSON with search: returns empty array
      const exportJson = await app.records.exportRecords('sensor_metrics', 'json', {
        search: 'temperature',
      });
      expect(JSON.parse(exportJson.data)).toEqual([]);

      // 5. exportRecords CSV with search: returns header row only
      const exportCsv = await app.records.exportRecords('sensor_metrics', 'csv', {
        search: 'temperature',
      });
      const lines = exportCsv.data.trim().split(/\r?\n/);
      expect(lines.length).toBe(1); // Header row only
      expect(lines[0]).toContain('sensor_id');

      // 6. exportRecords without search: returns records normally
      const exportAll = await app.records.exportRecords('sensor_metrics', 'json');
      expect(JSON.parse(exportAll.data).length).toBe(2);
    });
  });

  describe('FTS Index Rebuild Concurrency & Drift Reconciliation (Issues 26 & 27)', () => {
    it('should serialize concurrent rebuildIndex calls via in-memory lock without collisions', async () => {
      // Create collection with text fields
      await app.schema.createCollection({
        name: 'articles',
        schema: [
          { id: 'f_title', name: 'title', type: 'text', required: true },
          { id: 'f_body', name: 'body', type: 'text' },
        ],
        rlsEnabled: true,
      });

      await app.records.create('articles', {
        title: 'Concurrent Rebuild Article',
        body: 'Testing locking mechanism under concurrent calls',
      });

      // Fire 5 concurrent rebuild requests
      const rebuildPromises = [
        app.fts.rebuildIndex('articles'),
        app.fts.rebuildIndex('articles'),
        app.fts.rebuildIndex('articles'),
        app.fts.rebuildIndex('articles'),
        app.fts.rebuildIndex('articles'),
      ];

      // All should resolve cleanly
      const results = await Promise.all(rebuildPromises);
      expect(results).toHaveLength(5);

      // Verify search still functions correctly
      const searchRes = await app.records.getList('articles', { search: 'concurrent' });
      expect(searchRes.totalItems).toBe(1);
      expect(searchRes.items[0].title).toBe('Concurrent Rebuild Article');
    });

    it('should detect drift and reconcile FTS index when records are out of sync', async () => {
      await app.schema.createCollection({
        name: 'notes',
        schema: [
          { id: 'f_title', name: 'title', type: 'text', required: true },
          { id: 'f_content', name: 'content', type: 'text' },
        ],
        rlsEnabled: true,
      });

      await app.records.create('notes', {
        id: 'note_1',
        title: 'Desynchronized Note',
        content: 'Content that is about to drift',
      });

      // Simulate drift: delete row directly from FTS table
      app.db.exec(`DELETE FROM "_fts_notes" WHERE id = 'note_1'`);

      // Verify drift exists: note is missing from FTS
      const preReconcile = await app.records.getList('notes', { search: 'drift' });
      expect(preReconcile.totalItems).toBe(0);

      // Trigger reconciliation
      const reconcileResult = await app.fts.reconcile('notes');
      expect(reconcileResult.drifted).toBe(true);
      expect(reconcileResult.repaired).toBe(true);

      // Verify newly reconciled note is now found in search
      const postReconcile = await app.records.getList('notes', { search: 'drift' });
      expect(postReconcile.totalItems).toBe(1);
      expect(postReconcile.items[0].id).toBe('note_1');

      // Now both tables are synchronized: subsequent reconcile should report NO drift
      const cleanReconcile = await app.fts.reconcile('notes');
      expect(cleanReconcile.drifted).toBe(false);
      expect(cleanReconcile.repaired).toBe(false);
    });

    it('should detect equal-cardinality drift when indexed text values or IDs mismatch', async () => {
      await app.schema.createCollection({
        name: 'docs',
        schema: [
          { id: 'f_title', name: 'title', type: 'text', required: true },
          { id: 'f_body', name: 'body', type: 'text' },
        ],
        rlsEnabled: true,
      });

      await app.records.create('docs', {
        id: 'doc_1',
        title: 'Fresh Title',
        body: 'Synchronized Body',
      });

      // Simulate equal-cardinality value drift:
      // Replace FTS row with stale text (counts remain 1 and 1)
      app.db.exec("DELETE FROM \"_fts_docs\" WHERE id = 'doc_1'");
      app.db.exec("INSERT INTO \"_fts_docs\" (id, title, body) VALUES ('doc_1', 'Stale Mismatched Title', 'Synchronized Body')");

      // Verify counts are equal before reconcile
      const baseCount = (await app.db.get<{ count: number }>('SELECT COUNT(*) as count FROM "docs"'))?.count;
      const ftsCount = (await app.db.get<{ count: number }>('SELECT COUNT(*) as count FROM "_fts_docs"'))?.count;
      expect(baseCount).toBe(1);
      expect(ftsCount).toBe(1);

      // Search for fresh title before reconcile fails because FTS has stale title
      const preReconcile = await app.records.getList('docs', { search: 'Fresh' });
      expect(preReconcile.totalItems).toBe(0);

      // Reconcile must detect the equal-cardinality value drift and repair it
      const result = await app.fts.reconcile('docs');
      expect(result.drifted).toBe(true);
      expect(result.repaired).toBe(true);

      // Search now succeeds
      const postReconcile = await app.records.getList('docs', { search: 'Fresh' });
      expect(postReconcile.totalItems).toBe(1);
      expect(postReconcile.items[0].id).toBe('doc_1');

      // Simulate equal-cardinality ID drift:
      // FTS has a ghost row with id 'doc_ghost', while base table has 'doc_1' (counts are 1 and 1)
      app.db.exec("DELETE FROM \"_fts_docs\" WHERE id = 'doc_1'");
      app.db.exec("INSERT INTO \"_fts_docs\" (id, title, body) VALUES ('doc_ghost', 'Ghost Title', 'Ghost Body')");

      const ghostResult = await app.fts.reconcile('docs');
      expect(ghostResult.drifted).toBe(true);
      expect(ghostResult.repaired).toBe(true);

      const postGhostSearch = await app.records.getList('docs', { search: 'Fresh' });
      expect(postGhostSearch.totalItems).toBe(1);
      expect(postGhostSearch.items[0].id).toBe('doc_1');
    });

    it('should serialize overlapping async syncCollection calls and not start second driver call until first completes', async () => {
      await app.defaultApp.ensureInitialized();
      const col: any = { id: 'c1', name: 'articles', schema: [{ name: 'title', type: 'text' }] };
      const driver = app.fts.getFtsDriver();
      let callCount = 0;
      let firstRunning = false;
      let overlapped = false;

      const spy = vi.spyOn(driver, 'syncCollection').mockImplementation(async () => {
        callCount++;
        const currentCall = callCount;
        if (currentCall === 1) {
          firstRunning = true;
          await new Promise((resolve) => setTimeout(resolve, 50));
          firstRunning = false;
        } else if (currentCall === 2) {
          if (firstRunning) {
            overlapped = true;
          }
        }
      });

      try {
        const p1 = await app.fts.syncCollection(col);
        const p2 = await app.fts.syncCollection(col);
        await Promise.all([p1, p2]);
        expect(callCount).toBe(2);
        expect(overlapped).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
