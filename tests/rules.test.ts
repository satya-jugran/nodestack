import { describe, it, expect, afterAll } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { RuleEngine } from '../src/rules/RuleEngine';
import { NodeStack } from '../src/NodeStack';
import { ForbiddenError } from '../src/core/errors/AppError';

describe('RuleEngine', () => {
  const engine = new RuleEngine();

  it('should allow everything for admin', () => {
    expect(engine.evaluate(null, { auth: { id: 'adm_1', isAdmin: true } })).toBe(true);
    expect(engine.evaluate('false', { auth: { id: 'adm_1', isAdmin: true } })).toBe(true);
  });

  it('should deny non-admin if rule is null', () => {
    expect(engine.evaluate(null, { auth: { id: 'usr_1', isAdmin: false } })).toBe(false);
    expect(engine.evaluate(null, {})).toBe(false);
  });

  it('should allow anyone if rule is empty string', () => {
    expect(engine.evaluate('', {})).toBe(true);
    expect(engine.evaluate('   ', {})).toBe(true);
  });

  it('should evaluate comparisons with record fields', () => {
    const ctx = {
      record: { status: 'published', views: 50 },
    };

    expect(engine.evaluate('status = "published"', ctx)).toBe(true);
    expect(engine.evaluate('status = "draft"', ctx)).toBe(false);
    expect(engine.evaluate('views > 10', ctx)).toBe(true);
    expect(engine.evaluate('views <= 50', ctx)).toBe(true);
    expect(engine.evaluate('views > 100', ctx)).toBe(false);
  });

  it('should evaluate auth context expressions', () => {
    const ctx = {
      auth: { id: 'usr_123', role: 'editor', isAdmin: false },
      record: { authorId: 'usr_123' },
    };

    expect(engine.evaluate('@request.auth.id != ""', ctx)).toBe(true);
    expect(engine.evaluate('@request.auth.id = authorId', ctx)).toBe(true);
    expect(engine.evaluate('@request.auth.role = "editor"', ctx)).toBe(true);
    expect(engine.evaluate('@request.auth.role = "admin"', ctx)).toBe(false);
  });

  it('should evaluate compound boolean expressions with AND and OR', () => {
    const ctx = {
      auth: { id: 'usr_123', isAdmin: false },
      record: { status: 'published', isArchived: false },
    };

    expect(engine.evaluate('status = "published" && @request.auth.id != ""', ctx)).toBe(true);
    expect(engine.evaluate('status = "draft" || status = "published"', ctx)).toBe(true);
    expect(engine.evaluate('status = "draft" && @request.auth.id != ""', ctx)).toBe(false);
  });

  it('should evaluate contains (~) operator for strings', () => {
    const ctx = {
      auth: { email: 'alice@company.org', isAdmin: false },
      record: { title: 'NodeStack Architecture Guide' },
    };

    expect(engine.evaluate('@request.auth.email ~ "@company.org"', ctx)).toBe(true);
    expect(engine.evaluate('@request.auth.email ~ "@other.com"', ctx)).toBe(false);
    expect(engine.evaluate('title ~ "architecture"', ctx)).toBe(true);
  });

  it('should evaluate not-contains (!~) operator for strings', () => {
    const ctx = {
      auth: { email: 'alice@company.org', isAdmin: false },
      record: { title: 'NodeStack Architecture Guide' },
    };

    expect(engine.evaluate('@request.auth.email !~ "@other.com"', ctx)).toBe(true);
    expect(engine.evaluate('@request.auth.email !~ "@company.org"', ctx)).toBe(false);
    expect(engine.evaluate('title !~ "confidential"', ctx)).toBe(true);
    expect(engine.evaluate('title !~ "architecture"', ctx)).toBe(false);
    expect(engine.evaluate('title !~ "GUIDE"', ctx)).toBe(false);
  });

      it('should evaluate bare field identifiers against data payload when record is absent (create)', () => {
      const ctxValid = {
        auth: { id: 'usr_owner_1' },
        data: { user: 'usr_owner_1', product: 'prod_1' },
      };
      expect(engine.evaluate('@request.auth.id != "" && user = @request.auth.id', ctxValid)).toBe(true);

      const ctxSpoofed = {
        auth: { id: 'usr_owner_1' },
        data: { user: 'usr_victim_2', product: 'prod_1' },
      };
      expect(engine.evaluate('@request.auth.id != "" && user = @request.auth.id', ctxSpoofed)).toBe(false);

      const ctxUnauth = {
        data: { user: 'usr_owner_1' },
      };
      expect(engine.evaluate('@request.auth.id != "" && user = @request.auth.id', ctxUnauth)).toBe(false);
    });

    it('should correctly evaluate SQLite integer booleans (0 and 1) against true and false literals', () => {
      expect(engine.evaluate('verified = true', { record: { verified: 1 } })).toBe(true);
      expect(engine.evaluate('verified = false', { record: { verified: 0 } })).toBe(true);
      expect(engine.evaluate('verified = true', { record: { verified: 0 } })).toBe(false);
      expect(engine.evaluate('verified = false', { record: { verified: 1 } })).toBe(false);
      expect(engine.evaluate('verified != false', { record: { verified: 1 } })).toBe(true);
      expect(engine.evaluate('verified != true', { record: { verified: 0 } })).toBe(true);
    });

    it('should correctly evaluate null checks against auth context', () => {
      expect(engine.evaluate('@request.auth.id != null', { auth: { id: 'usr_1' } })).toBe(true);
      expect(engine.evaluate('@request.auth.id != null', {})).toBe(false);
      expect(engine.evaluate('@request.auth.id = null', {})).toBe(true);
      expect(engine.evaluate('@request.auth.id = null', { auth: { id: 'usr_1' } })).toBe(false);
    });

    it('should handle escaped backslashes in quotes without corrupting operator parsing', () => {
      expect(engine.evaluate("folder = 'C:\\\\test\\\\' && status = 'active'", {
        record: { folder: 'C:\\test\\', status: 'active' }
      })).toBe(true);
    });

    it('should reject unauthenticated or missing auth attribute comparisons against record/data fields', () => {
      // Empty string, null, or missing record field must never match unauthenticated @request.auth.id
      expect(engine.evaluate('user = @request.auth.id', { record: { user: '' } })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id', { record: { user: null } })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id', { record: {} })).toBe(false);
      expect(engine.evaluate('@request.auth.id = user', { record: { user: '' } })).toBe(false);
      expect(engine.evaluate('user != @request.auth.id', { record: { user: 'usr_1' } })).toBe(false);
      expect(engine.evaluate('title ~ @request.auth.id', { record: { title: 'secret' } })).toBe(false);

      // Empty auth.id or null auth must also be rejected
      expect(engine.evaluate('user = @request.auth.id', { auth: null, record: { user: '' } })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id', { auth: { id: '' }, record: { user: '' } })).toBe(false);

      // Create payload without auth must not match empty/missing user field
      expect(engine.evaluate('user = @request.auth.id', { data: { user: '' } })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id', { data: { user: null } })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id', { data: {} })).toBe(false);

      // Authenticated user missing optional claim (e.g. email) must not match empty/null field
      expect(engine.evaluate('customerEmail = @request.auth.email', {
        auth: { id: 'usr_1' },
        record: { customerEmail: '' },
      })).toBe(false);

      // OR fallback to public condition still works when auth branch fails
      expect(engine.evaluate('user = @request.auth.id || status = "published"', {
        record: { user: '', status: 'draft' },
      })).toBe(false);
      expect(engine.evaluate('user = @request.auth.id || status = "published"', {
        record: { user: '', status: 'published' },
      })).toBe(true);
    });


  describe('buildListFilter() - Row-Level Rule Scoping', () => {
    const fields = new Set(['id', 'user', 'customerEmail', 'status', 'created', 'updated']);

    it('should allow admin without applying any row filters', () => {
      const res = engine.buildListFilter('@request.auth.id != "" && user = @request.auth.id', {
        auth: { id: 'adm_1', isAdmin: true },
      }, fields);
      expect(res.allowed).toBe(true);
      expect(res.filter).toBeUndefined();
    });

    it('should deny non-admin if rule is null', () => {
      const res = engine.buildListFilter(null, { auth: { id: 'usr_1' } }, fields);
      expect(res.allowed).toBe(false);
    });

    it('should allow public access with no filter when rule is empty string', () => {
      const res = engine.buildListFilter('', {}, fields);
      expect(res.allowed).toBe(true);
      expect(res.filter).toBeUndefined();
    });

    it('should evaluate pure request-level auth rule without row filters', () => {
      const resAuth = engine.buildListFilter('@request.auth.id != ""', {
        auth: { id: 'usr_123' },
      }, fields);
      expect(resAuth.allowed).toBe(true);
      expect(resAuth.filter).toBeUndefined();

      const resGuest = engine.buildListFilter('@request.auth.id != ""', {}, fields);
      expect(resGuest.allowed).toBe(false);
    });

    it('should extract owner-scoped row filter for authenticated user and deny unauthenticated guest', () => {
      const rule = '@request.auth.id != "" && user = @request.auth.id';

      // Authenticated customer
      const resAuth = engine.buildListFilter(rule, {
        auth: { id: 'usr_cust_99' },
      }, fields);
      expect(resAuth.allowed).toBe(true);
      expect(resAuth.filter).toBe("user = 'usr_cust_99'");

      // Unauthenticated guest must be blocked at request gate
      const resGuest = engine.buildListFilter(rule, {}, fields);
      expect(resGuest.allowed).toBe(false);
    });

    it('should support email substitution for @request.auth.email', () => {
      const res = engine.buildListFilter('customerEmail = @request.auth.email', {
        auth: { id: 'usr_1', email: 'customer@brand.com' },
      }, fields);
      expect(res.allowed).toBe(true);
      expect(res.filter).toBe("customerEmail = 'customer@brand.com'");
    });

    it('should handle compound OR rules with record fields', () => {
      const res = engine.buildListFilter('user = @request.auth.id || status = "published"', {
        auth: { id: 'usr_123' },
      }, fields);
      expect(res.allowed).toBe(true);
      expect(res.filter).toBe('(user = \'usr_123\' || status = "published")');
    });

    it('should bypass row filter if an unconditional OR branch passes for caller', () => {
      const rule = '@request.auth.role = "manager" || user = @request.auth.id';

      // Manager bypasses row filter
      const resManager = engine.buildListFilter(rule, {
        auth: { id: 'usr_m', role: 'manager' },
      }, fields);
      expect(resManager.allowed).toBe(true);
      expect(resManager.filter).toBeUndefined();

      // Regular customer is constrained to their own records
      const resCustomer = engine.buildListFilter(rule, {
        auth: { id: 'usr_c', role: 'customer' },
      }, fields);
      expect(resCustomer.allowed).toBe(true);
      expect(resCustomer.filter).toBe("user = 'usr_c'");
    });

    it('should reject unauthenticated row-level rules referencing @request.auth.* instead of substituting empty string', () => {
      expect(engine.buildListFilter('user = @request.auth.id', {}, fields)).toEqual({ allowed: false });
      expect(engine.buildListFilter('user = @request.auth.id', { auth: null }, fields)).toEqual({ allowed: false });
      expect(engine.buildListFilter('user = @request.auth.id', { auth: { id: '' } }, fields)).toEqual({ allowed: false });
      expect(engine.buildListFilter('@request.auth.id = user', {}, fields)).toEqual({ allowed: false });
      expect(engine.buildListFilter('user != @request.auth.id', {}, fields)).toEqual({ allowed: false });
      expect(engine.buildListFilter('status = "published" && user = @request.auth.id', {}, fields)).toEqual({ allowed: false });

      // Authenticated user without email must not compile customerEmail = ''
      expect(engine.buildListFilter('customerEmail = @request.auth.email', {
        auth: { id: 'usr_1' },
      }, fields)).toEqual({ allowed: false });

      // Missing query param must not compile user = ''
      expect(engine.buildListFilter('user = @request.query.owner', { query: {} }, fields)).toEqual({ allowed: false });
    });

    it('should drop unauthenticated auth OR branch and keep public branch in buildListFilter()', () => {
      const resGuest = engine.buildListFilter('user = @request.auth.id || status = "published"', {}, fields);
      expect(resGuest.allowed).toBe(true);
      expect(resGuest.filter).toBe('status = "published"');
    });

    it('should fail closed when comparison references unknown or unlisted field identifiers', () => {
      expect(
        engine.buildListFilter('unknownField != "banned@example.com"', { auth: { id: 'usr_1' } }, fields)
      ).toEqual({ allowed: false });
      expect(
        engine.buildListFilter('unknownField !~ "secret"', { auth: { id: 'usr_1' } }, fields)
      ).toEqual({ allowed: false });
      expect(
        engine.buildListFilter('"banned@example.com" != unknownField', { auth: { id: 'usr_1' } }, fields)
      ).toEqual({ allowed: false });
      expect(
        engine.buildListFilter('unknownObj.tier != "vip"', { auth: { id: 'usr_1' } }, fields)
      ).toEqual({ allowed: false });
    });

    it('should compile row-level filter for dotted JSON field when base field is in schemaFields', () => {
      const fieldsWithJson = new Set([...fields, 'metadata']);
      const res = engine.buildListFilter('metadata.tier = "vip"', { auth: { id: 'usr_1' } }, fieldsWithJson);
      expect(res.allowed).toBe(true);
      expect(res.filter).toBe('metadata.tier = "vip"');
    });
  });

  describe('Owner-Scoped Access Rules & Privacy Boundaries End-to-End', () => {
    const testDir = path.resolve(__dirname, '../.test_rules_e2e_data');
    let app: NodeStack;

    afterAll(async () => {
      if (app) await app.stop();
      if (fs.existsSync(testDir)) {
        try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
      }
    });

    it('should enforce owner scoping on orders template collection', async () => {
      if (fs.existsSync(testDir)) {
        try { fs.rmSync(testDir, { recursive: true, force: true }); } catch {}
      }
      app = new NodeStack({ dataDir: testDir, port: 8149 });
      await app.templates.apply('ecommerce');

      const ordersCol = app.schema.getCollectionOrThrow('orders');
      expect(ordersCol.listRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(ordersCol.viewRule).toBe('@request.auth.id != "" && user = @request.auth.id');

      // 1. Unauthenticated guest querying orders must be denied with 403 Forbidden
      await expect(app.records.getList('orders')).rejects.toThrow(ForbiddenError);

      // 2. Seed orders for customer 1 and customer 2
      const ord1 = await app.records.create('orders', {
        orderNumber: 'ORD-USER1-001',
        user: 'cust_alpha',
        customerName: 'Customer Alpha',
        customerEmail: 'alpha@domain.com',
        status: 'delivered',
        total: 120.5,
        items: JSON.stringify([{ productId: 'prod_01', quantity: 1, price: 120.5 }]),
        shippingAddress: '100 Alpha St',
        paymentStatus: 'paid',
      }, { id: 'cust_alpha', email: 'alpha@domain.com' });

      const ord2 = await app.records.create('orders', {
        orderNumber: 'ORD-USER2-002',
        user: 'cust_beta',
        customerName: 'Customer Beta',
        customerEmail: 'beta@domain.com',
        status: 'processing',
        total: 250.0,
        items: JSON.stringify([{ productId: 'prod_02', quantity: 2, price: 125.0 }]),
        shippingAddress: '200 Beta Ave',
        paymentStatus: 'paid',
      }, { id: 'cust_beta', email: 'beta@domain.com' });

      // 3. Customer Alpha lists orders without filter -> receives ONLY their own orders
      const alphaAuth = { id: 'cust_alpha', email: 'alpha@domain.com' };
      const alphaList = await app.records.getList('orders', {}, alphaAuth);
      expect(alphaList.items.length).toBe(1);
      expect(alphaList.items[0].orderNumber).toBe('ORD-USER1-001');
      expect(alphaList.items[0].user).toBe('cust_alpha');

      // 4. Customer Beta lists orders without filter -> receives ONLY their own orders
      const betaAuth = { id: 'cust_beta', email: 'beta@domain.com' };
      const betaList = await app.records.getList('orders', {}, betaAuth);
      expect(betaList.items.length).toBe(1);
      expect(betaList.items[0].orderNumber).toBe('ORD-USER2-002');
      expect(betaList.items[0].user).toBe('cust_beta');

      // 5. Customer Alpha tries to query Customer Beta's orders via client filter -> receives 0 records
      const maliciousQuery = await app.records.getList('orders', { filter: 'user = "cust_beta"' }, alphaAuth);
      expect(maliciousQuery.items.length).toBe(0);
      expect(maliciousQuery.totalItems).toBe(0);

      // 6. Customer Alpha tries to view Customer Beta's order via getOne -> 403 Forbidden
      await expect(app.records.getOne('orders', ord2.id, {}, alphaAuth)).rejects.toThrow(ForbiddenError);

      // 7. Customer Alpha views their own order via getOne -> succeeds
      const viewSelf = await app.records.getOne('orders', ord1.id, {}, alphaAuth);
      expect(viewSelf.id).toBe(ord1.id);
      expect(viewSelf.orderNumber).toBe('ORD-USER1-001');

      // 8. Super Admin lists orders -> receives all customer orders
      const adminAuth = { id: 'admin_root', isAdmin: true };
      const adminList = await app.records.getList('orders', {}, adminAuth);
      expect(adminList.items.some((o: any) => o.orderNumber === 'ORD-USER1-001')).toBe(true);
      expect(adminList.items.some((o: any) => o.orderNumber === 'ORD-USER2-002')).toBe(true);

      // 9. Customer Alpha cannot delete orders (deleteRule is null / admin-only)
      await expect(app.records.delete('orders', ord1.id, alphaAuth)).rejects.toThrow(ForbiddenError);

      // 10. Super Admin can delete orders
      await app.records.delete('orders', ord1.id, adminAuth);
      await expect(app.records.getOne('orders', ord1.id, {}, adminAuth)).rejects.toThrow();
    });
    it('should enforce authentication and requester relation binding on reviews collection', async () => {
      const reviewsCol = app.schema.getCollectionOrThrow('reviews');
      expect(reviewsCol.createRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(reviewsCol.updateRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(reviewsCol.deleteRule).toBe('@request.auth.id != "" && user = @request.auth.id');

      const alphaAuth = { id: 'cust_alpha', email: 'alpha@domain.com' };
      const betaAuth = { id: 'cust_beta', email: 'beta@domain.com' };

      // 1. Guest review creation rejected with 403 Forbidden
      await expect(
        app.records.create('reviews', {
          product: 'prod_01',
          user: 'cust_alpha',
          author: 'Guest Spoofer',
          rating: 1,
          content: 'Malicious review',
        })
      ).rejects.toThrow(ForbiddenError);

      // 2. Caller attempting to submit a review with someone else user relation rejected
      await expect(
        app.records.create(
          'reviews',
          {
            product: 'prod_01',
            user: 'cust_beta',
            author: 'Alpha Impersonating Beta',
            rating: 1,
            content: 'Fake review by someone else',
          },
          alphaAuth
        )
      ).rejects.toThrow(ForbiddenError);

      // 3. Caller submitting review without user field rejected
      await expect(
        app.records.create(
          'reviews',
          {
            product: 'prod_01',
            author: 'Alpha without user',
            rating: 5,
            content: 'Review without user relation',
          },
          alphaAuth
        )
      ).rejects.toThrow();

      // 4. Authenticated caller submitting review bound to their own auth id succeeds
      const rev = await app.records.create(
        'reviews',
        {
          product: 'prod_01',
          user: 'cust_alpha',
          author: 'Customer Alpha',
          rating: 5,
          content: 'Legitimate five star review',
        },
        alphaAuth
      );
      expect(rev.id).toBeDefined();
      expect(rev.user).toBe('cust_alpha');

      // 5. Customer Beta cannot edit or delete Customer Alpha's review
      await expect(
        app.records.update('reviews', rev.id, { rating: 2 }, betaAuth)
      ).rejects.toThrow(ForbiddenError);
      await expect(
        app.records.delete('reviews', rev.id, betaAuth)
      ).rejects.toThrow(ForbiddenError);

      // 6. Customer Alpha can update and delete their own review
      const updatedRev = await app.records.update('reviews', rev.id, { title: 'Updated Title' }, alphaAuth);
      expect(updatedRev.title).toBe('Updated Title');
      await app.records.delete('reviews', rev.id, alphaAuth);
    });

    it('should bind all 5 operations to user = @request.auth.id on favorites collection', async () => {
      const favCol = app.schema.getCollectionOrThrow('favorites');
      expect(favCol.listRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(favCol.viewRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(favCol.createRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(favCol.updateRule).toBe('@request.auth.id != "" && user = @request.auth.id');
      expect(favCol.deleteRule).toBe('@request.auth.id != "" && user = @request.auth.id');

      const alphaAuth = { id: 'cust_alpha', email: 'alpha@domain.com' };
      const betaAuth = { id: 'cust_beta', email: 'beta@domain.com' };
      const adminAuth = { id: 'admin_root', isAdmin: true };

      // 1. Unauthenticated guest cannot perform any of the 5 operations
      await expect(app.records.getList('favorites')).rejects.toThrow(ForbiddenError);
      await expect(app.records.create('favorites', { user: 'cust_alpha', product: 'prod_01' })).rejects.toThrow(ForbiddenError);

      // 2. Alpha cannot create a favorite with Beta's user relation
      await expect(
        app.records.create('favorites', { user: 'cust_beta', product: 'prod_01' }, alphaAuth)
      ).rejects.toThrow(ForbiddenError);

      // 3. Alpha creates their own favorite
      const favAlpha = await app.records.create('favorites', { user: 'cust_alpha', product: 'prod_01' }, alphaAuth);
      expect(favAlpha.id).toBeDefined();
      expect(favAlpha.user).toBe('cust_alpha');

      // 4. Beta creates their own favorite
      const favBeta = await app.records.create('favorites', { user: 'cust_beta', product: 'prod_02' }, betaAuth);
      expect(favBeta.id).toBeDefined();
      expect(favBeta.user).toBe('cust_beta');

      // 5. Alpha lists favorites -> sees only favAlpha
      const alphaList = await app.records.getList('favorites', {}, alphaAuth);
      expect(alphaList.items.length).toBe(1);
      expect(alphaList.items[0].id).toBe(favAlpha.id);

      // 6. Beta lists favorites -> sees only favBeta
      const betaList = await app.records.getList('favorites', {}, betaAuth);
      expect(betaList.items.length).toBe(1);
      expect(betaList.items[0].id).toBe(favBeta.id);

      // 7. Alpha cannot view Beta's favorite via getOne
      await expect(app.records.getOne('favorites', favBeta.id, {}, alphaAuth)).rejects.toThrow(ForbiddenError);

      // 8. Alpha cannot update or delete Beta's favorite
      await expect(app.records.update('favorites', favBeta.id, { product: 'prod_03' }, alphaAuth)).rejects.toThrow(ForbiddenError);
      await expect(app.records.delete('favorites', favBeta.id, alphaAuth)).rejects.toThrow(ForbiddenError);

      // 9. Alpha can view and delete their own favorite
      const viewSelf = await app.records.getOne('favorites', favAlpha.id, {}, alphaAuth);
      expect(viewSelf.id).toBe(favAlpha.id);
      await app.records.delete('favorites', favAlpha.id, alphaAuth);

      // 10. Admin can list, view, and delete across users
      const adminList = await app.records.getList('favorites', {}, adminAuth);
      expect(adminList.items.some((f: any) => f.id === favBeta.id)).toBe(true);
      await app.records.delete('favorites', favBeta.id, adminAuth);
    });

    it('should not leak records with empty or null owner fields to anonymous users under user = @request.auth.id', async () => {
      await app.schema.createCollection({
        name: 'private_notes',
        type: 'base',
        listRule: 'user = @request.auth.id',
        viewRule: 'user = @request.auth.id',
        createRule: 'user = @request.auth.id',
        updateRule: 'user = @request.auth.id',
        deleteRule: 'user = @request.auth.id',
        schema: [
          { name: 'user', type: 'text', required: false },
          { name: 'status', type: 'text', required: false },
          { name: 'body', type: 'text', required: false },
        ],
      });

      const adminAuth = { id: 'admin_root', isAdmin: true };
      const emptyUserNote = await app.records.create('private_notes', { user: '', status: 'draft', body: 'empty owner draft' }, adminAuth);
      const nullUserNote = await app.records.create('private_notes', { user: null, status: 'draft', body: 'null owner draft' }, adminAuth);
      const publicNote = await app.records.create('private_notes', { user: '', status: 'published', body: 'published note' }, adminAuth);

      // Anonymous guest must be denied on all operations even when rows have user='' or user=null
      await expect(app.records.getList('private_notes')).rejects.toThrow(ForbiddenError);
      await expect(app.records.getOne('private_notes', emptyUserNote.id)).rejects.toThrow(ForbiddenError);
      await expect(app.records.getOne('private_notes', nullUserNote.id)).rejects.toThrow(ForbiddenError);
      await expect(app.records.create('private_notes', { user: '', body: 'anon' })).rejects.toThrow(ForbiddenError);
      await expect(app.records.create('private_notes', { body: 'anon missing user' })).rejects.toThrow(ForbiddenError);
      await expect(app.records.update('private_notes', emptyUserNote.id, { body: 'tampered' })).rejects.toThrow(ForbiddenError);
      await expect(app.records.delete('private_notes', emptyUserNote.id)).rejects.toThrow(ForbiddenError);

      // With an OR public fallback, anonymous users only see published rows, never empty/null-owner drafts
      await app.schema.updateCollection('private_notes', {
        listRule: 'user = @request.auth.id || status = "published"',
        viewRule: 'user = @request.auth.id || status = "published"',
      });

      const guestList = await app.records.getList('private_notes');
      expect(guestList.items.map((r: any) => r.id)).toEqual([publicNote.id]);
      await expect(app.records.getOne('private_notes', emptyUserNote.id)).rejects.toThrow(ForbiddenError);
      await expect(app.records.getOne('private_notes', nullUserNote.id)).rejects.toThrow(ForbiddenError);
      const viewedPublic = await app.records.getOne('private_notes', publicNote.id);
      expect(viewedPublic.id).toBe(publicNote.id);
    });
  });

  describe('Exact Array / Token Membership Operators (?= and ?!) & Nested Paths', () => {
    it('evaluates ?= and ?! accurately without substring privilege escalation', () => {
      const adminViewerAuth = {
        id: 'usr_av',
        roles: ['admin_viewer', 'member'],
        scopes: ['orders:read', 'orders:write_draft'],
        actor: { sub: 'agent_42' },
        isAdmin: false,
      };
      const managerAuth = {
        id: 'usr_mgr',
        roles: ['manager', 'member'],
        scopes: 'orders:read orders:write',
        actor: { sub: 'admin_99' },
        isAdmin: false,
      };

      // Substring trap must NOT match
      expect(engine.evaluate('@request.auth.roles ?= "admin"', { auth: adminViewerAuth })).toBe(false);
      expect(engine.evaluate('@request.auth.scopes ?= "orders:write"', { auth: adminViewerAuth })).toBe(false);
      expect(engine.evaluate('@request.auth.roles ?! "admin"', { auth: adminViewerAuth })).toBe(true);

      // Exact array and whitespace-delimited string matches
      expect(engine.evaluate('@request.auth.roles ?= "member"', { auth: adminViewerAuth })).toBe(true);
      expect(engine.evaluate('@request.auth.roles ?= "manager"', { auth: managerAuth })).toBe(true);
      expect(engine.evaluate('@request.auth.scopes ?= "orders:write"', { auth: managerAuth })).toBe(true);
      expect(engine.evaluate('@request.auth.scopes ?! "orders:delete"', { auth: managerAuth })).toBe(true);

      // Nested path traversal (@request.auth.actor.sub)
      expect(engine.evaluate('@request.auth.actor.sub = "agent_42"', { auth: adminViewerAuth })).toBe(true);
      expect(engine.evaluate('@request.auth.actor.sub = "other"', { auth: adminViewerAuth })).toBe(false);
    });

    it('fails closed on anonymous requests for both ?= and ?!', () => {
      expect(engine.evaluate('@request.auth.roles ?= "member"', { auth: null })).toBe(false);
      expect(engine.evaluate('@request.auth.roles ?! "banned"', { auth: null })).toBe(false);
      expect(engine.evaluate('@request.auth.scopes ?! "admin"', {})).toBe(false);
    });

    it('supports ?= and ?! in buildListFilter() including OR short-circuiting for managers', () => {
      const schemaFields = new Set(['id', 'owner_id', 'title', 'status']);
      const rule = 'owner_id = @request.auth.id || @request.auth.roles ?= "manager"';

      const managerCtx = {
        auth: { id: 'sub_mgr', roles: ['manager'], isAdmin: false },
      };
      const memberCtx = {
        auth: { id: 'sub_mem', roles: ['member'], isAdmin: false },
      };

      // Manager short-circuits the OR branch -> allowed with no row filter
      expect(engine.buildListFilter(rule, managerCtx, schemaFields)).toEqual({ allowed: true });

      // Regular member gets row-level owner_id filter
      expect(engine.buildListFilter(rule, memberCtx, schemaFields)).toEqual({
        allowed: true,
        filter: "owner_id = 'sub_mem'",
      });

      // Anonymous user is denied
      expect(engine.buildListFilter(rule, { auth: null }, schemaFields)).toEqual({ allowed: false });
    });
  });
});

