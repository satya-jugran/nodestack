import { CollectionModel } from '../models/Collection';
import { SchemaField } from '../models/Field';
import {
  AnalyzedColumn,
  AnalyzedRelation,
  ScopeBinding,
} from './ViewQueryLineageTokens';

export type ResolvedColumnRef =
  | { kind: 'unique_local'; binding: ScopeBinding; col: AnalyzedColumn }
  | { kind: 'unique_outer'; binding: ScopeBinding; col: AnalyzedColumn }
  | { kind: 'ambiguous'; matches: Array<{ binding: ScopeBinding; col: AnalyzedColumn; isLocal: boolean }> }
  | { kind: 'none' };

export function buildAnalyzedRelation(
  columns: AnalyzedColumn[],
  hasUnexpandedWildcard = false
): AnalyzedRelation {
  const columnByLower = new Map<string, AnalyzedColumn>();
  for (const col of columns) {
    if (col.outputName) {
      const key = col.outputName.toLowerCase();
      if (!columnByLower.has(key)) {
        columnByLower.set(key, col);
      }
    }
  }
  return { columns, columnByLower, hasUnexpandedWildcard };
}

export function cloneSourceFieldWithoutAuthLinks(field: SchemaField | undefined): SchemaField | undefined {
  if (!field) return undefined;
  if (!field.options) return { ...field };
  const {
    authEmail: _ae,
    authCollection: _ac,
    authIdField: _aid,
    authEmailVisibilityField: _avis,
    ...restOpts
  } = field.options;
  return {
    ...field,
    ...(Object.keys(restOpts).length > 0 ? { options: restOpts } : { options: undefined }),
  };
}

function isHiddenField(f: SchemaField): boolean {
  return Boolean((f as any).hidden || (f as any).private || f.options?.hidden || f.options?.private);
}

export function buildBaseRelations(existingCollections: CollectionModel[]): Map<string, AnalyzedRelation> {
  const map = new Map<string, AnalyzedRelation>();
  for (const col of existingCollections) {
    const cols: AnalyzedColumn[] = [];
    const seenLower = new Set<string>();

    const pushCol = (c: AnalyzedColumn) => {
      const lower = c.outputName.toLowerCase();
      if (seenLower.has(lower)) return;
      seenLower.add(lower);
      cols.push(c);
    };

    if (col.type === 'view') {
      for (const f of col.schema || []) {
        const isAuthEmail = Boolean(f.options?.authEmail);
        pushCol({
          outputName: f.name,
          rawExpr: f.name,
          sourceField: f,
          ...(isHiddenField(f) ? { hidden: true } : {}),
          ...(isAuthEmail
            ? {
                authEmail: true,
                ...(f.options?.authCollection ? { authCollection: String(f.options.authCollection) } : {}),
                ...(f.options?.authIdField ? { authIdField: String(f.options.authIdField) } : {}),
                ...(f.options?.authEmailVisibilityField
                  ? { authEmailVisibilityField: String(f.options.authEmailVisibilityField) }
                  : {}),
              }
            : {}),
        });
      }
    } else {
      pushCol({
        outputName: 'id',
        rawExpr: 'id',
        sourceField: { id: 'id', name: 'id', type: 'text', required: true },
      });
      pushCol({
        outputName: 'created',
        rawExpr: 'created',
        sourceField: { id: 'created', name: 'created', type: 'date', required: true },
      });
      pushCol({
        outputName: 'updated',
        rawExpr: 'updated',
        sourceField: { id: 'updated', name: 'updated', type: 'date', required: true },
      });

      if (col.name.toLowerCase() === '_users') {
        pushCol({
          outputName: 'email',
          rawExpr: 'email',
          sourceField: {
            id: 'email',
            name: 'email',
            type: 'email',
            required: false,
            options: { authEmail: true, authCollection: '_users' },
          },
          authEmail: true,
          authCollection: '_users',
          authIdField: 'id',
        });
        pushCol({
          outputName: 'displayName',
          rawExpr: 'displayName',
          sourceField: { id: 'displayName', name: 'displayName', type: 'text', required: false },
        });
        pushCol({
          outputName: 'avatar',
          rawExpr: 'avatar',
          sourceField: { id: 'avatar', name: 'avatar', type: 'text', required: false },
        });
        pushCol({
          outputName: 'verified',
          rawExpr: 'verified',
          sourceField: { id: 'verified', name: 'verified', type: 'bool', required: true },
        });
        pushCol({
          outputName: 'disabled',
          rawExpr: 'disabled',
          sourceField: { id: 'disabled', name: 'disabled', type: 'bool', required: true },
        });
        pushCol({
          outputName: 'authSource',
          rawExpr: 'authSource',
          sourceField: { id: 'authSource', name: 'authSource', type: 'text', required: true },
        });
      }

      for (const f of col.schema || []) {
        pushCol({
          outputName: f.name,
          rawExpr: f.name,
          sourceField: f,
          ...(isHiddenField(f) ? { hidden: true } : {}),
        });
      }
    }

    map.set(col.name.toLowerCase(), buildAnalyzedRelation(cols));
  }

  if (!map.has('_users')) {
    map.set(
      '_users',
      buildAnalyzedRelation([
        { outputName: 'id', rawExpr: 'id', sourceField: { id: 'id', name: 'id', type: 'text', required: true } },
        {
          outputName: 'email',
          rawExpr: 'email',
          sourceField: {
            id: 'email',
            name: 'email',
            type: 'email',
            required: false,
            options: { authEmail: true, authCollection: '_users' },
          },
          authEmail: true,
          authCollection: '_users',
          authIdField: 'id',
        },
        { outputName: 'displayName', rawExpr: 'displayName', sourceField: { id: 'displayName', name: 'displayName', type: 'text', required: false } },
        { outputName: 'avatar', rawExpr: 'avatar', sourceField: { id: 'avatar', name: 'avatar', type: 'text', required: false } },
        { outputName: 'verified', rawExpr: 'verified', sourceField: { id: 'verified', name: 'verified', type: 'bool', required: true } },
        { outputName: 'disabled', rawExpr: 'disabled', sourceField: { id: 'disabled', name: 'disabled', type: 'bool', required: true } },
        { outputName: 'authSource', rawExpr: 'authSource', sourceField: { id: 'authSource', name: 'authSource', type: 'text', required: true } },
        { outputName: 'metadata', rawExpr: 'metadata', sourceField: { id: 'metadata', name: 'metadata', type: 'json', required: false } },
        { outputName: 'lastLoginAt', rawExpr: 'lastLoginAt', sourceField: { id: 'lastLoginAt', name: 'lastLoginAt', type: 'date', required: false } },
        { outputName: 'created', rawExpr: 'created', sourceField: { id: 'created', name: 'created', type: 'date', required: true } },
        { outputName: 'updated', rawExpr: 'updated', sourceField: { id: 'updated', name: 'updated', type: 'date', required: true } },
      ])
    );
  }
  return map;
}

export function applyColumnAliases(rel: AnalyzedRelation, aliases: string[]): AnalyzedRelation {
  if (aliases.length === 0) return rel;

  const oldIndexByLower = new Map<string, number>();
  rel.columns.forEach((c, idx) => {
    if (c.outputName) {
      const k = c.outputName.toLowerCase();
      if (!oldIndexByLower.has(k)) oldIndexByLower.set(k, idx);
    }
  });

  const newNameAt = (idx: number): string =>
    idx < aliases.length ? aliases[idx] : (rel.columns[idx]?.outputName || '');

  const remapRef = (refName: string | undefined): string | undefined => {
    if (!refName) return undefined;
    const oldIdx = oldIndexByLower.get(refName.toLowerCase());
    return oldIdx !== undefined ? newNameAt(oldIdx) : undefined;
  };

  const newCols: AnalyzedColumn[] = rel.columns.map((c, idx) => {
    const nextIdField = remapRef(c.authIdField);
    const nextVisField = remapRef(c.authEmailVisibilityField);
    return {
      ...c,
      outputName: newNameAt(idx),
      ...(nextIdField ? { authIdField: nextIdField } : { authIdField: undefined }),
      ...(nextVisField ? { authEmailVisibilityField: nextVisField } : { authEmailVisibilityField: undefined }),
    };
  });

  return buildAnalyzedRelation(newCols, rel.hasUnexpandedWildcard);
}

export function resolveColumnRef(
  ref: { qualifierLower?: string; columnLower: string },
  localBindings: ScopeBinding[],
  outerBindings: ScopeBinding[]
): ResolvedColumnRef {
  const searchScope = (bindings: ScopeBinding[]) => {
    const hits: Array<{ binding: ScopeBinding; col: AnalyzedColumn }> = [];
    for (const b of bindings) {
      if (ref.qualifierLower && b.bindingName !== ref.qualifierLower) continue;
      const found = b.relation?.columnByLower.get(ref.columnLower);
      if (found) hits.push({ binding: b, col: found });
    }
    return hits;
  };

  const localHits = searchScope(localBindings);
  if (localHits.length === 1) {
    return { kind: 'unique_local', binding: localHits[0].binding, col: localHits[0].col };
  }
  if (localHits.length > 1) {
    return { kind: 'ambiguous', matches: localHits.map((h) => ({ ...h, isLocal: true })) };
  }

  const outerHits = searchScope(outerBindings);
  if (outerHits.length === 1) {
    return { kind: 'unique_outer', binding: outerHits[0].binding, col: outerHits[0].col };
  }
  if (outerHits.length > 1) {
    return { kind: 'ambiguous', matches: outerHits.map((h) => ({ ...h, isLocal: false })) };
  }

  return { kind: 'none' };
}

export function getSingleAuthCollection(collections: Array<string | undefined>): string | undefined {
  const nonEmpty = collections.filter((c): c is string => Boolean(c));
  if (nonEmpty.length !== collections.length || nonEmpty.length === 0) {
    return undefined;
  }
  const first = nonEmpty[0];
  return nonEmpty.every((c) => c.toLowerCase() === first.toLowerCase()) ? first : undefined;
}

function findCommonBranchColumnName(
  authEmailBranches: AnalyzedRelation[],
  colIdx: number,
  outputNames: string[],
  getFieldName: (col: AnalyzedColumn) => string | undefined
): string | undefined {
  let commonIdx: number | undefined;
  for (const b of authEmailBranches) {
    const targetName = b.columns[colIdx] ? getFieldName(b.columns[colIdx]) : undefined;
    if (!targetName) return undefined;
    const idx = b.columns.findIndex(
      (c) => c.outputName && c.outputName.toLowerCase() === targetName.toLowerCase()
    );
    if (idx < 0 || !outputNames[idx]) return undefined;
    if (commonIdx === undefined) commonIdx = idx;
    else if (commonIdx !== idx) return undefined;
  }
  return commonIdx !== undefined ? outputNames[commonIdx] : undefined;
}

export function mergeCompoundBranches(branches: AnalyzedRelation[]): AnalyzedRelation {
  const maxCols = Math.max(0, ...branches.map((b) => b.columns.length));
  const hasUnexpandedWildcard = branches.some((b) => b.hasUnexpandedWildcard);
  if (maxCols === 0) {
    return buildAnalyzedRelation([], hasUnexpandedWildcard);
  }

  const outputNames: string[] = [];
  for (let i = 0; i < maxCols; i++) {
    const name =
      branches[0]?.columns[i]?.outputName ||
      branches.find((b) => Boolean(b.columns[i]?.outputName))?.columns[i]?.outputName ||
      '';
    outputNames.push(name);
  }

  const merged: AnalyzedColumn[] = [];
  for (let i = 0; i < maxCols; i++) {
    const b0Col = branches[0]?.columns[i];
    const fallbackRawExpr =
      b0Col?.rawExpr || branches.find((b) => b.columns[i]?.rawExpr)?.columns[i]?.rawExpr || '';
    const anyHidden = branches.some((b) => Boolean(b.columns[i]?.hidden));
    const authEmailBranches = branches.filter((b) => Boolean(b.columns[i]?.authEmail));

    const col: AnalyzedColumn = {
      outputName: outputNames[i],
      rawExpr: fallbackRawExpr,
      ...(b0Col?.sourceField ? { sourceField: cloneSourceFieldWithoutAuthLinks(b0Col.sourceField) } : {}),
      ...(anyHidden ? { hidden: true } : {}),
    };

    if (authEmailBranches.length > 0) {
      col.authEmail = true;
      const singleAuthCollection = getSingleAuthCollection(
        authEmailBranches.map((b) => b.columns[i]?.authCollection)
      );
      if (singleAuthCollection) {
        col.authCollection = singleAuthCollection;
        const commonId = findCommonBranchColumnName(
          authEmailBranches,
          i,
          outputNames,
          (c) => c.authIdField
        );
        if (commonId) col.authIdField = commonId;
      }

      const commonVis = findCommonBranchColumnName(
        authEmailBranches,
        i,
        outputNames,
        (c) => c.authEmailVisibilityField
      );
      if (commonVis) col.authEmailVisibilityField = commonVis;
    }

    merged.push(col);
  }

  return buildAnalyzedRelation(merged, hasUnexpandedWildcard);
}
