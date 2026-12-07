import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { resolveRelativeModule } from '../inventory/resolve.js';
import type { Finding } from '../rules/types.js';
import { loadCoverageCatalog, type CoverageCatalog } from './catalog.js';
import { normalizeRoute } from './normalize.js';

/** Relative import hops followed from a spec. The spec itself is hop 0. */
export const MAX_IMPORT_HOPS = 32;

/** Files opened for one coverage scan, including the specs. */
export const MAX_COVERAGE_FILES = 64;

export const COVERAGE_RULE_ID = 'QCV-C001';

export type CoverageKind = 'route' | 'page' | 'feature';

export interface CoverageTally {
  seen: number;
  tested: number;
  gaps: number;
}

export interface CoverageSurface {
  kind: CoverageKind;
  name: string;
  tested: boolean;
  file: string;
  line: number;
  column: number;
}

export interface CoverageGap {
  ruleId: typeof COVERAGE_RULE_ID;
  severity: 'warn';
  kind: CoverageKind;
  name: string;
  file: string;
  line: number;
  column: number;
  message: string;
  evidence: string;
  fixHint: string;
}

export interface CoverageReport {
  routes: CoverageTally;
  pages: CoverageTally;
  features: CoverageTally;
  dynamicRoutes: number;
  importWalkStopped: boolean;
  surfaces: CoverageSurface[];
  gaps: CoverageGap[];
}

interface FnRec {
  key: string;
  exported: boolean;
}

interface ClassRec {
  name: string;
  file: string;
  exported: boolean;
  line: number;
  column: number;
  methods: Map<string, string>;
  fields: Map<string, string>;
}

interface ImportRec {
  specifier: string;
  exportName: string;
  kind: 'named' | 'default' | 'namespace';
}

interface FileMod {
  file: string;
  sourceFile: ts.SourceFile;
  functions: Map<string, FnRec>;
  classes: Map<string, ClassRec>;
  imports: Map<string, ImportRec>;
  namespaces: Map<string, string>;
  reexports: Map<string, { specifier: string; exportName: string }>;
  localExports: Map<string, string>;
  exportStars: string[];
  constInits: Map<string, ts.Expression>;
}

interface Scope {
  parent?: Scope;
  consts: Map<string, string>;
  instances: Map<string, string>;
  functions: Map<string, string>;
}

interface WalkCtx {
  mod: FileMod;
  container: string;
  suiteSkipped: boolean;
  titles: string[];
  scope: Scope;
  className?: string;
}

interface RouteSite {
  name: string;
  container: string;
  file: string;
  line: number;
  column: number;
}

interface ConstructSite {
  className: string;
  container: string;
}

interface StepSite {
  name: string;
  container: string;
}

/**
 * Routes, pages, and features the suite can see, and which running tests reach them.
 * The scan parses files. It does not execute them and it does not open a browser.
 */
export function collectCoverage(
  projectDir: string,
  specFiles: readonly string[],
  configFile: string | undefined,
): CoverageReport {
  const catalog = loadCoverageCatalog(projectDir);
  const baseURL = readBaseUrl(configFile);
  const scan = new Scan(baseURL, catalog);
  scan.openFiles(specFiles);
  scan.walkAll();
  return scan.finish();
}

/** Warn findings for gaps. They are not attached to a test row. */
export function coverageGapFindings(coverage: CoverageReport): Finding[] {
  return coverage.gaps.map((gap) => ({
    ruleId: gap.ruleId,
    check: 'coverage',
    severity: gap.severity,
    file: gap.file,
    line: gap.line,
    column: gap.column,
    testTitle: '',
    message: gap.message,
    evidence: gap.evidence,
    fixHint: gap.fixHint,
    ownerId: `coverage\0${gap.kind}\0${gap.name}`,
  }));
}

export function readBaseUrl(configFile: string | undefined): string | undefined {
  if (!configFile || !fs.existsSync(configFile) || !fs.statSync(configFile).isFile()) return undefined;
  const text = fs.readFileSync(configFile, 'utf8');
  const sourceFile = ts.createSourceFile(configFile, text, ts.ScriptTarget.ES2022, true, scriptKindFor(configFile));
  const object = findConfigObject(sourceFile);
  if (!object) return undefined;
  const use = objectProperty(object, 'use');
  if (!use || !ts.isObjectLiteralExpression(use)) return undefined;
  const base = objectProperty(use, 'baseURL');
  if (!base || !ts.isStringLiteral(base) && !ts.isNoSubstitutionTemplateLiteral(base)) return undefined;
  return base.text;
}

class Scan {
  private readonly modules = new Map<string, FileMod>();
  private readonly order: string[] = [];
  private importWalkStopped = false;
  private dynamicRoutes = 0;
  private readonly edges = new Map<string, Set<string>>();
  private readonly seeds = new Set<string>();
  private readonly routeSites: RouteSite[] = [];
  private readonly constructs: ConstructSite[] = [];
  private readonly steps: StepSite[] = [];
  private readonly featureTitles = new Set<string>();

  constructor(
    private readonly baseURL: string | undefined,
    private readonly catalog: CoverageCatalog | undefined,
  ) {}

  openFiles(specFiles: readonly string[]): void {
    const queue: Array<{ file: string; depth: number }> = [];
    for (const file of specFiles) queue.push({ file: path.resolve(file), depth: 0 });
    const skipped = new Set<string>();
    while (queue.length > 0) {
      const item = queue.shift();
      if (!item) break;
      if (this.modules.has(item.file) || skipped.has(item.file)) continue;
      if (item.depth > MAX_IMPORT_HOPS || this.modules.size >= MAX_COVERAGE_FILES) {
        this.importWalkStopped = true;
        skipped.add(item.file);
        continue;
      }
      if (isHiddenPath(item.file) || !fs.existsSync(item.file) || !fs.statSync(item.file).isFile()) {
        skipped.add(item.file);
        continue;
      }
      const mod = indexFile(item.file);
      if (!mod) {
        skipped.add(item.file);
        continue;
      }
      this.modules.set(item.file, mod);
      this.order.push(item.file);
      for (const dep of dependencies(mod)) {
        if (!this.modules.has(dep) && !skipped.has(dep)) queue.push({ file: dep, depth: item.depth + 1 });
      }
    }
  }

  walkAll(): void {
    for (const file of this.order) {
      const mod = this.modules.get(file);
      if (!mod) continue;
      const ctx: WalkCtx = {
        mod,
        container: `file:${file}`,
        suiteSkipped: false,
        titles: [],
        scope: { consts: new Map(), instances: new Map(), functions: new Map() },
      };
      for (const statement of mod.sourceFile.statements) this.walk(statement, ctx);
    }
  }

  finish(): CoverageReport {
    const reached = this.reached();
    const surfaces = [
      ...this.routeSurfaces(reached),
      ...this.pageSurfaces(reached),
      ...this.featureSurfaces(reached),
    ];
    const gaps = surfaces.filter((surface) => !surface.tested).map((surface) => this.gapFor(surface));
    return {
      routes: tally(surfaces, 'route'),
      pages: tally(surfaces, 'page'),
      features: tally(surfaces, 'feature'),
      dynamicRoutes: this.dynamicRoutes,
      importWalkStopped: this.importWalkStopped,
      surfaces,
      gaps,
    };
  }

  private reached(): Set<string> {
    const reached = new Set<string>(this.seeds);
    const queue = [...this.seeds];
    while (queue.length > 0) {
      const key = queue.shift();
      if (!key) break;
      for (const next of this.edges.get(key) ?? []) {
        if (reached.has(next)) continue;
        reached.add(next);
        queue.push(next);
      }
    }
    return reached;
  }

  private routeSurfaces(reached: Set<string>): CoverageSurface[] {
    const groups = new Map<string, RouteSite[]>();
    for (const site of this.routeSites) {
      const list = groups.get(site.name) ?? [];
      list.push(site);
      groups.set(site.name, list);
    }
    if (this.catalog) {
      for (const entry of this.catalog.routes) {
        const name = normalizeRoute(entry.name, this.baseURL) ?? entry.name;
        const list = groups.get(name) ?? [];
        list.push({
          name,
          container: '',
          file: this.catalog.file,
          line: entry.line,
          column: entry.column,
        });
        groups.set(name, list);
      }
    }
    return [...groups.entries()]
      .map(([name, sites]) => surface('route', name, sites.some((site) => site.container !== '' && reached.has(site.container)), firstSite(sites)))
      .sort(byName);
  }

  private pageSurfaces(reached: Set<string>): CoverageSurface[] {
    const groups = new Map<string, { file: string; line: number; column: number; constructed: boolean }>();
    for (const mod of this.modules.values()) {
      for (const cls of mod.classes.values()) {
        if (!cls.exported) continue;
        const constructed = this.constructs.some((site) => site.className === cls.name && reached.has(site.container));
        const existing = groups.get(cls.name);
        if (!existing) {
          groups.set(cls.name, { file: cls.file, line: cls.line, column: cls.column, constructed });
          continue;
        }
        existing.constructed = existing.constructed || constructed;
        if (compareLoc(cls, existing) < 0) {
          existing.file = cls.file;
          existing.line = cls.line;
          existing.column = cls.column;
        }
      }
    }
    if (this.catalog) {
      for (const entry of this.catalog.pages) {
        const constructed = this.constructs.some((site) => site.className === entry.name && reached.has(site.container));
        const existing = groups.get(entry.name);
        if (!existing) {
          groups.set(entry.name, { file: this.catalog.file, line: entry.line, column: entry.column, constructed });
          continue;
        }
        existing.constructed = existing.constructed || constructed;
      }
    }
    return [...groups.entries()]
      .map(([name, site]) => surface('page', name, site.constructed, site))
      .sort(byName);
  }

  private featureSurfaces(reached: Set<string>): CoverageSurface[] {
    const catalog = this.catalog;
    if (!catalog) return [];
    return catalog.features
      .map((entry) => {
        const byTitle = this.featureTitles.has(entry.name);
        const byStep = this.steps.some((step) => step.name === entry.name && reached.has(step.container));
        return surface('feature', entry.name, byTitle || byStep, {
          file: catalog.file,
          line: entry.line,
          column: entry.column,
        });
      })
      .sort(byName);
  }

  private gapFor(item: CoverageSurface): CoverageGap {
    return {
      ruleId: COVERAGE_RULE_ID,
      severity: 'warn',
      kind: item.kind,
      name: item.name,
      file: item.file,
      line: item.line,
      column: item.column,
      message: gapMessage(item.kind, item.name),
      evidence: gapEvidence(item.kind, item.name),
      fixHint: gapFix(item.kind, item.name, item.file),
    };
  }

  private walk(node: ts.Node, ctx: WalkCtx): void {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const atTop = ctx.container.startsWith('file:');
      const key = atTop ? fnKey(ctx.mod.file, node.name.text) : localKey(ctx.mod.file, node, ctx.mod.sourceFile);
      this.walkFunctionBody(node.body, ctx, key, node.name.text);
      return;
    }
    if (ts.isClassDeclaration(node) && node.name) {
      this.walkClass(node, ctx);
      return;
    }
    if (ts.isVariableStatement(node)) {
      this.walkVariables(node, ctx);
      return;
    }
    if (ts.isExportDeclaration(node) || ts.isImportDeclaration(node)) return;
    if (ts.isBlock(node)) {
      const scope = childScope(ctx.scope);
      for (const statement of node.statements) this.walk(statement, { ...ctx, scope });
      return;
    }
    if (ts.isCallExpression(node)) {
      this.walkCall(node, ctx);
      return;
    }
    if (ts.isNewExpression(node)) {
      this.walkNew(node, ctx, undefined);
      return;
    }
    ts.forEachChild(node, (child) => this.walk(child, ctx));
  }

  private walkClass(node: ts.ClassDeclaration, ctx: WalkCtx): void {
    if (!node.name) return;
    const className = node.name.text;
    for (const member of node.members) {
      if (ts.isConstructorDeclaration(member) && member.body) {
        this.walkFunctionBody(member.body, { ...ctx, className }, ctorKey(ctx.mod.file, className), undefined);
      }
      if (ts.isMethodDeclaration(member) && member.body && ts.isIdentifier(member.name)) {
        const key = methodKey(ctx.mod.file, className, member.name.text);
        this.walkFunctionBody(member.body, { ...ctx, className }, key, undefined);
      }
      if (ts.isGetAccessor(member) && member.body && ts.isIdentifier(member.name)) {
        const key = methodKey(ctx.mod.file, className, member.name.text);
        this.walkFunctionBody(member.body, { ...ctx, className }, key, undefined);
      }
    }
  }

  private walkVariables(node: ts.VariableStatement, ctx: WalkCtx): void {
    const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0;
    for (const declaration of node.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const initializer = unwrap(declaration.initializer);
      if (isFunctionLike(initializer) && initializer.body) {
        const atTop = ctx.container.startsWith('file:');
        const indexed = atTop ? ctx.mod.functions.get(declaration.name.text) : undefined;
        const key = indexed?.key ?? localKey(ctx.mod.file, initializer, ctx.mod.sourceFile);
        ctx.scope.functions.set(declaration.name.text, key);
        this.walkFunctionBody(initializer.body, ctx, key, declaration.name.text);
        continue;
      }
      if (isConst) {
        const value = this.evalConst(ctx.mod, initializer, []);
        if (value !== undefined) ctx.scope.consts.set(declaration.name.text, value);
      }
      if (ts.isNewExpression(initializer)) this.walkNew(initializer, ctx, declaration.name.text);
      else this.walk(initializer, ctx);
    }
  }

  private walkFunctionBody(body: ts.ConciseBody, ctx: WalkCtx, key: string, name: string | undefined): void {
    if (name) ctx.scope.functions.set(name, key);
    const next: WalkCtx = {
      ...ctx,
      container: key,
      scope: childScope(ctx.scope),
    };
    if (ts.isBlock(body)) {
      for (const statement of body.statements) this.walk(statement, next);
      return;
    }
    this.walk(body, next);
  }

  private walkCall(node: ts.CallExpression, ctx: WalkCtx): void {
    const suite = suiteCall(node);
    if (suite?.kind === 'describe') {
      const callback = callbackOf(node);
      const title = readTitle(node);
      const skipped = ctx.suiteSkipped || suite.modifiers.includes('skip') || suite.modifiers.includes('fixme');
      if (callback?.body) {
        this.walk(callback.body, {
          ...ctx,
          suiteSkipped: skipped,
          titles: title ? [...ctx.titles, title] : ctx.titles,
          scope: childScope(ctx.scope),
        });
      }
      return;
    }
    if (suite?.kind === 'test') {
      const callback = callbackOf(node);
      if (!callback?.body) return;
      const title = readTitle(node) ?? '(untitled)';
      const titles = [...ctx.titles, title];
      const skipped = ctx.suiteSkipped || suite.modifiers.includes('skip') || suite.modifiers.includes('fixme');
      const pos = positionOf(node, ctx.mod.sourceFile);
      const key = `test:${ctx.mod.file}#${pos.line}:${pos.column}`;
      if (!skipped) {
        this.seeds.add(key);
        for (const part of titles) this.featureTitles.add(part);
      }
      this.walk(callback.body, { ...ctx, container: key, suiteSkipped: skipped, titles, scope: childScope(ctx.scope) });
      return;
    }
    if (suite?.kind === 'step') {
      const title = readTitle(node);
      if (title) this.steps.push({ name: title, container: ctx.container });
      this.walkCallbackArgs(node, ctx);
      return;
    }
    this.noteRoute(node, ctx);
    this.noteCallEdge(node, ctx);
    this.walkCallbackArgs(node, ctx);
  }

  private walkCallbackArgs(node: ts.CallExpression, ctx: WalkCtx): void {
    for (const arg of node.arguments) {
      const value = unwrap(arg);
      if (isFunctionLike(value) && value.body) {
        if (ts.isBlock(value.body)) {
          for (const statement of value.body.statements) this.walk(statement, { ...ctx, scope: childScope(ctx.scope) });
        } else {
          this.walk(value.body, ctx);
        }
        continue;
      }
      this.walk(arg, ctx);
    }
  }

  private walkNew(node: ts.NewExpression, ctx: WalkCtx, binding: string | undefined): void {
    const className = constructedName(node);
    if (className) {
      this.constructs.push({ className, container: ctx.container });
      if (binding) ctx.scope.instances.set(binding, className);
      const ctor = this.resolveClassCtor(ctx.mod, className);
      if (ctor) this.edge(ctx.container, ctor);
    }
    for (const arg of node.arguments ?? []) this.walk(arg, ctx);
  }

  private noteRoute(node: ts.CallExpression, ctx: WalkCtx): void {
    const expr = unwrap(node.expression);
    if (!ts.isPropertyAccessExpression(expr)) return;
    if (expr.name.text !== 'goto' && expr.name.text !== 'toHaveURL') return;
    const arg = node.arguments[0];
    const text = arg ? this.evalConst(ctx.mod, arg, [], ctx) : undefined;
    const route = text !== undefined ? normalizeRoute(text, this.baseURL) : undefined;
    if (!route) {
      this.dynamicRoutes += 1;
      return;
    }
    const pos = positionOf(node, ctx.mod.sourceFile);
    this.routeSites.push({ name: route, container: ctx.container, file: ctx.mod.file, line: pos.line, column: pos.column });
  }

  private noteCallEdge(node: ts.CallExpression, ctx: WalkCtx): void {
    const expr = unwrap(node.expression);
    if (ts.isIdentifier(expr)) {
      const key = this.resolveCallable(ctx, expr.text);
      if (key) this.edge(ctx.container, key);
      return;
    }
    if (!ts.isPropertyAccessExpression(expr) || !ts.isIdentifier(expr.name)) return;
    if (expr.name.text === 'goto' || expr.name.text === 'toHaveURL') return;
    if (expr.expression.kind === ts.SyntaxKind.ThisKeyword && ctx.className) {
      const key = methodKey(ctx.mod.file, ctx.className, expr.name.text);
      this.edge(ctx.container, key);
      return;
    }
    const receiver = unwrap(expr.expression);
    if (!ts.isIdentifier(receiver)) return;
    const namespace = ctx.mod.namespaces.get(receiver.text);
    if (namespace) {
      const target = this.moduleBySpecifier(ctx.mod.file, namespace);
      if (!target) return;
      const key = resolveFunction(target, expr.name.text, true, [], this.modules, this.noteStop);
      if (key) this.edge(ctx.container, key);
      return;
    }
    const className = lookupMap(ctx.scope, (scope) => scope.instances.get(receiver.text));
    if (!className) return;
    const key = this.resolveMethod(ctx.mod, className, expr.name.text);
    if (key) this.edge(ctx.container, key);
  }

  private resolveCallable(ctx: WalkCtx, name: string): string | undefined {
    const local = lookupMap(ctx.scope, (scope) => scope.functions.get(name));
    if (local) return local;
    const top = ctx.mod.functions.get(name);
    if (top) return top.key;
    const imported = ctx.mod.imports.get(name);
    if (!imported || imported.kind === 'namespace') return undefined;
    const target = this.moduleBySpecifier(ctx.mod.file, imported.specifier);
    if (!target) return undefined;
    return resolveFunction(target, imported.exportName, true, [], this.modules, this.noteStop);
  }

  private resolveMethod(mod: FileMod, className: string, method: string): string | undefined {
    const cls = this.resolveClassRecord(mod, className, []);
    return cls?.methods.get(method);
  }

  private resolveClassCtor(mod: FileMod, className: string): string | undefined {
    const cls = this.resolveClassRecord(mod, className, []);
    if (!cls) return undefined;
    return ctorKey(cls.file, cls.name);
  }

  private resolveClassRecord(mod: FileMod, name: string, stack: string[]): ClassRec | undefined {
    const hop = `${mod.file}#class#${name}`;
    if (stack.includes(hop)) return undefined;
    if (stack.length >= MAX_IMPORT_HOPS) {
      this.importWalkStopped = true;
      return undefined;
    }
    const next = [...stack, hop];
    const local = mod.classes.get(name);
    if (local) return local;
    const alias = mod.localExports.get(name);
    if (alias && alias !== name) return this.resolveClassRecord(mod, alias, next);
    const re = mod.reexports.get(name);
    if (re) {
      const target = this.moduleBySpecifier(mod.file, re.specifier);
      if (!target) return undefined;
      const found = this.resolveClassRecord(target, re.exportName, next);
      if (found?.exported) return found;
      return undefined;
    }
    const imported = mod.imports.get(name);
    if (imported && imported.kind !== 'namespace') {
      const target = this.moduleBySpecifier(mod.file, imported.specifier);
      if (!target) return undefined;
      const found = this.resolveClassRecord(target, imported.exportName, next);
      if (found?.exported) return found;
    }
    for (const specifier of mod.exportStars) {
      const target = this.moduleBySpecifier(mod.file, specifier);
      if (!target) continue;
      const found = this.resolveClassRecord(target, name, next);
      if (found?.exported) return found;
    }
    return undefined;
  }

  private noteStop = (): void => {
    this.importWalkStopped = true;
  };

  private moduleBySpecifier(fromFile: string, specifier: string): FileMod | undefined {
    const resolved = resolveRelativeModule(fromFile, specifier);
    if (!resolved || isHiddenPath(resolved)) return undefined;
    return this.modules.get(resolved);
  }

  private edge(from: string, to: string): void {
    const list = this.edges.get(from) ?? new Set<string>();
    list.add(to);
    this.edges.set(from, list);
  }

  private evalConst(mod: FileMod, expr: ts.Expression, stack: string[], ctx?: WalkCtx): string | undefined {
    const node = unwrap(expr);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isIdentifier(node)) {
      if (ctx) {
        const local = lookupMap(ctx.scope, (scope) => scope.consts.get(node.text));
        if (local !== undefined) return local;
      }
      return this.evalNamedConst(mod, node.text, stack);
    }
    if (
      ctx?.className &&
      ts.isPropertyAccessExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ThisKeyword
    ) {
      return mod.classes.get(ctx.className)?.fields.get(node.name.text);
    }
    return undefined;
  }

  private evalNamedConst(mod: FileMod, name: string, stack: string[]): string | undefined {
    const hop = `${mod.file}#const#${name}`;
    if (stack.includes(hop)) return undefined;
    if (stack.length >= MAX_IMPORT_HOPS) {
      this.importWalkStopped = true;
      return undefined;
    }
    const next = [...stack, hop];
    const init = mod.constInits.get(name);
    if (init) return this.evalConst(mod, init, next);
    const alias = mod.localExports.get(name);
    if (alias && alias !== name) return this.evalNamedConst(mod, alias, next);
    const re = mod.reexports.get(name);
    if (re) {
      const target = this.moduleBySpecifier(mod.file, re.specifier);
      if (!target) return undefined;
      return this.evalNamedConst(target, re.exportName, next);
    }
    const imported = mod.imports.get(name);
    if (imported && imported.kind !== 'namespace') {
      const target = this.moduleBySpecifier(mod.file, imported.specifier);
      if (!target) return undefined;
      return this.evalNamedConst(target, imported.exportName, next);
    }
    for (const specifier of mod.exportStars) {
      const target = this.moduleBySpecifier(mod.file, specifier);
      if (!target) continue;
      const found = this.evalNamedConst(target, name, next);
      if (found !== undefined) return found;
    }
    return undefined;
  }
}

function resolveFunction(
  mod: FileMod,
  name: string,
  requireExport: boolean,
  stack: string[],
  modules: Map<string, FileMod>,
  noteStop: () => void,
): string | undefined {
  const hop = `${mod.file}#fn#${name}`;
  if (stack.includes(hop)) return undefined;
  if (stack.length >= MAX_IMPORT_HOPS) {
    noteStop();
    return undefined;
  }
  const next = [...stack, hop];
  const fn = mod.functions.get(name);
  if (fn && (!requireExport || fn.exported)) return fn.key;
  const alias = mod.localExports.get(name);
  if (alias && alias !== name) return resolveFunction(mod, alias, requireExport, next, modules, noteStop);
  const re = mod.reexports.get(name);
  if (re) {
    const resolved = resolveRelativeModule(mod.file, re.specifier);
    const target = resolved ? modules.get(resolved) : undefined;
    if (!target) return undefined;
    return resolveFunction(target, re.exportName, true, next, modules, noteStop);
  }
  for (const specifier of mod.exportStars) {
    const resolved = resolveRelativeModule(mod.file, specifier);
    const target = resolved ? modules.get(resolved) : undefined;
    if (!target) continue;
    const found = resolveFunction(target, name, true, next, modules, noteStop);
    if (found) return found;
  }
  return undefined;
}

function indexFile(file: string): FileMod | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, scriptKindFor(file));
  const mod: FileMod = {
    file,
    sourceFile,
    functions: new Map(),
    classes: new Map(),
    imports: new Map(),
    namespaces: new Map(),
    reexports: new Map(),
    localExports: new Map(),
    exportStars: [],
    constInits: new Map(),
  };
  for (const statement of sourceFile.statements) indexStatement(statement, mod);
  return mod;
}

function indexStatement(statement: ts.Statement, mod: FileMod): void {
  if (ts.isImportDeclaration(statement) && statement.importClause && ts.isStringLiteral(statement.moduleSpecifier)) {
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause.name) mod.imports.set(clause.name.text, { specifier, exportName: 'default', kind: 'default' });
    const named = clause.namedBindings;
    if (named && ts.isNamespaceImport(named)) {
      mod.namespaces.set(named.name.text, specifier);
      mod.imports.set(named.name.text, { specifier, exportName: '*', kind: 'namespace' });
    }
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) {
        const exported = element.propertyName?.text ?? element.name.text;
        mod.imports.set(element.name.text, { specifier, exportName: exported, kind: 'named' });
      }
    }
  }
  if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    const key = fnKey(mod.file, statement.name.text);
    mod.functions.set(statement.name.text, { key, exported });
    if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) mod.functions.set('default', { key, exported: true });
  }
  if (ts.isVariableStatement(statement)) {
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword);
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
      const initializer = unwrap(declaration.initializer);
      if (isFunctionLike(initializer) && initializer.body) {
        const key = fnKey(mod.file, declaration.name.text);
        mod.functions.set(declaration.name.text, { key, exported });
      }
      if ((statement.declarationList.flags & ts.NodeFlags.Const) !== 0) {
        mod.constInits.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  if (ts.isClassDeclaration(statement) && statement.name && isPageClass(statement)) {
    const name = statement.name.text;
    const pos = positionOf(statement.name, mod.sourceFile);
    const exported = hasModifier(statement, ts.SyntaxKind.ExportKeyword) || hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
    const rec: ClassRec = {
      name,
      file: mod.file,
      exported,
      line: pos.line,
      column: pos.column,
      methods: new Map(),
      fields: new Map(),
    };
    for (const member of statement.members) {
      if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.body) {
        rec.methods.set(member.name.text, methodKey(mod.file, name, member.name.text));
      }
      if (ts.isGetAccessor(member) && ts.isIdentifier(member.name)) {
        rec.methods.set(member.name.text, methodKey(mod.file, name, member.name.text));
      }
      if (ts.isPropertyDeclaration(member) && member.initializer && ts.isIdentifier(member.name)) {
        const literal = unwrap(member.initializer);
        if (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) {
          rec.fields.set(member.name.text, literal.text);
        }
      }
    }
    mod.classes.set(name, rec);
    if (hasModifier(statement, ts.SyntaxKind.DefaultKeyword)) mod.classes.set('default', rec);
  }
  if (!ts.isExportDeclaration(statement)) return;
  if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
    const specifier = statement.moduleSpecifier.text;
    if (!statement.exportClause) {
      mod.exportStars.push(specifier);
      return;
    }
    if (!ts.isNamedExports(statement.exportClause)) return;
    for (const element of statement.exportClause.elements) {
      const exported = element.name.text;
      const local = element.propertyName?.text ?? element.name.text;
      mod.reexports.set(exported, { specifier, exportName: local });
    }
    return;
  }
  if (!statement.exportClause || !ts.isNamedExports(statement.exportClause)) return;
  for (const element of statement.exportClause.elements) {
    const exported = element.name.text;
    const local = element.propertyName?.text ?? exported;
    mod.localExports.set(exported, local);
    const fn = mod.functions.get(local);
    if (fn) mod.functions.set(exported, { key: fn.key, exported: true });
    const cls = mod.classes.get(local);
    if (cls) {
      cls.exported = true;
      mod.classes.set(exported, cls);
    }
  }
}

function dependencies(mod: FileMod): string[] {
  const found: string[] = [];
  const add = (specifier: string): void => {
    const resolved = resolveRelativeModule(mod.file, specifier);
    if (!resolved || isHiddenPath(resolved)) return;
    found.push(resolved);
  };
  for (const imported of mod.imports.values()) add(imported.specifier);
  for (const specifier of mod.namespaces.values()) add(specifier);
  for (const re of mod.reexports.values()) add(re.specifier);
  for (const specifier of mod.exportStars) add(specifier);
  return found;
}

function isPageClass(node: ts.ClassDeclaration): boolean {
  const name = node.name?.text ?? '';
  if (name.endsWith('Page')) return true;
  const ctor = node.members.find((member): member is ts.ConstructorDeclaration => ts.isConstructorDeclaration(member));
  if (!ctor) return false;
  return ctor.parameters.some((param) => {
    if (!ts.isIdentifier(param.name)) return false;
    return param.name.text === 'page' || isPageType(param.type);
  });
}

function isPageType(typeNode: ts.TypeNode | undefined): boolean {
  if (!typeNode || !ts.isTypeReferenceNode(typeNode)) return false;
  if (ts.isIdentifier(typeNode.typeName)) return typeNode.typeName.text === 'Page';
  return typeNode.typeName.getText() === 'Page';
}

function suiteCall(call: ts.CallExpression): { kind: 'test' | 'describe' | 'step'; modifiers: string[] } | undefined {
  const parts: string[] = [];
  let current = unwrap(call.expression);
  while (ts.isPropertyAccessExpression(current)) {
    parts.unshift(current.name.text);
    current = unwrap(current.expression);
  }
  if (!ts.isIdentifier(current) || current.text !== 'test') return undefined;
  if (parts.length === 0) return callbackOf(call) ? { kind: 'test', modifiers: [] } : undefined;
  const head = parts[0];
  if (head === 'step') return { kind: 'step', modifiers: [] };
  if (head === 'describe') {
    return { kind: 'describe', modifiers: parts.slice(1).filter((part) => part === 'skip' || part === 'fixme') };
  }
  if (head === 'skip' || head === 'fixme') {
    if (!declaredTest(call)) return undefined;
    return { kind: 'test', modifiers: [head] };
  }
  if ((head === 'only' || head === 'fail') && declaredTest(call)) return { kind: 'test', modifiers: [] };
  return undefined;
}

function declaredTest(call: ts.CallExpression): boolean {
  const first = call.arguments[0];
  if (!first || ts.isArrowFunction(first) || ts.isFunctionExpression(first)) return false;
  return callbackOf(call) !== undefined;
}

function callbackOf(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
    const arg = call.arguments[index];
    if (!arg) continue;
    const value = unwrap(arg);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
  }
  return undefined;
}

function readTitle(call: ts.CallExpression): string | undefined {
  const first = call.arguments[0];
  if (!first) return undefined;
  const value = unwrap(first);
  if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) return value.text.trim();
  return undefined;
}

function constructedName(node: ts.NewExpression): string | undefined {
  if (!node.expression) return undefined;
  const expr = unwrap(node.expression);
  if (ts.isIdentifier(expr)) return expr.text;
  return undefined;
}

function surface(
  kind: CoverageKind,
  name: string,
  tested: boolean,
  where: { file: string; line: number; column: number },
): CoverageSurface {
  return { kind, name, tested, file: where.file, line: where.line, column: where.column };
}

function firstSite(sites: readonly RouteSite[]): RouteSite {
  const ordered = [...sites].sort((left, right) => compareLoc(left, right));
  const first = ordered[0];
  if (!first) return { name: '', container: '', file: '', line: 1, column: 1 };
  return first;
}

function compareLoc(
  left: { file: string; line: number; column: number },
  right: { file: string; line: number; column: number },
): number {
  const byFile = left.file.localeCompare(right.file);
  if (byFile !== 0) return byFile;
  if (left.line !== right.line) return left.line - right.line;
  return left.column - right.column;
}

function byName(left: CoverageSurface, right: CoverageSurface): number {
  return left.name.localeCompare(right.name);
}

function tally(surfaces: readonly CoverageSurface[], kind: CoverageKind): CoverageTally {
  const rows = surfaces.filter((surface) => surface.kind === kind);
  const tested = rows.filter((surface) => surface.tested).length;
  return { seen: rows.length, tested, gaps: rows.length - tested };
}

function gapMessage(kind: CoverageKind, name: string): string {
  if (kind === 'route') return `No test opens ${name}.`;
  if (kind === 'page') return `No test constructs ${name}.`;
  return `No test names the feature ${name}.`;
}

function gapEvidence(kind: CoverageKind, name: string): string {
  if (kind === 'route') return `The suite can see the route ${name}. No test opens it.`;
  if (kind === 'page') return `The suite can see the page ${name}. No test constructs it.`;
  return `The suite can see the feature ${name}. No running test title, describe title, or test.step uses that name.`;
}

function gapFix(kind: CoverageKind, name: string, file: string): string {
  const catalog = file.endsWith(`${path.sep}qa-core-verify.coverage.json`) || file.endsWith('qa-core-verify.coverage.json');
  if (kind === 'route' && catalog) {
    return `Open ${name} from a test that runs, or remove it from qa-core-verify.coverage.json.`;
  }
  if (kind === 'route') {
    return `Open ${name} from a test that runs, or remove that goto or toHaveURL from a file the suite imports.`;
  }
  if (kind === 'page' && catalog) {
    return `Construct ${name} from a test that runs, or remove it from qa-core-verify.coverage.json.`;
  }
  if (kind === 'page') {
    return `Construct ${name} from a test that runs, or stop exporting it from a file the suite imports.`;
  }
  return `Add a running test title, describe title, or test.step named ${name}, or remove the feature from qa-core-verify.coverage.json.`;
}

function childScope(parent: Scope): Scope {
  return { parent, consts: new Map(), instances: new Map(), functions: new Map() };
}

function lookupMap<T>(scope: Scope, pick: (scope: Scope) => T | undefined): T | undefined {
  let current: Scope | undefined = scope;
  while (current) {
    const found = pick(current);
    if (found !== undefined) return found;
    current = current.parent;
  }
  return undefined;
}

function fnKey(file: string, name: string): string {
  return `fn:${file}#${name}`;
}

function methodKey(file: string, className: string, method: string): string {
  return `method:${file}#${className}#${method}`;
}

function ctorKey(file: string, className: string): string {
  return `ctor:${file}#${className}`;
}

function localKey(file: string, node: ts.Node, sourceFile: ts.SourceFile): string {
  const pos = positionOf(node, sourceFile);
  return `local:${file}#${pos.line}:${pos.column}`;
}

function isHiddenPath(file: string): boolean {
  return file.split(path.sep).some((part) => part === 'node_modules' || part === '.git');
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === kind);
}

function isFunctionLike(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function positionOf(node: ts.Node, sourceFile: ts.SourceFile): { line: number; column: number } {
  const located = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: located.line + 1, column: located.character + 1 };
}

function findConfigObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
  let found: ts.ObjectLiteralExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'defineConfig') {
      const argument = node.arguments[0];
      if (argument && ts.isObjectLiteralExpression(argument)) {
        found = argument;
        return;
      }
    }
    if (ts.isExportAssignment(node) && ts.isObjectLiteralExpression(node.expression)) {
      found = node.expression;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function objectProperty(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    if (ts.isIdentifier(property.name) && property.name.text === name) return property.initializer;
    if (ts.isStringLiteral(property.name) && property.name.text === name) return property.initializer;
  }
  return undefined;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.js') || file.endsWith('.mjs') || file.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}
