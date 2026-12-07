import ts from 'typescript';
import {
  functionIsAsync,
  isPageType,
  isRelativeSpecifier,
  loadRelative,
  indexParsedFile,
  type ClassBody,
  type FileIndex,
  type FunctionBody,
  type ImportRef,
} from './resolve.js';
import { chainCall, isAwaited } from './settled.js';
import type {
  BodyEvent,
  ExpectCall,
  HelperCall,
  LocatorCall,
  PageReadKind,
  ScalarLiteral,
  SourceFact,
  SubjectKind,
  UnresolvedHelper,
} from './parse.js';

export interface ExpectParts {
  expect: ExpectCall;
  subject: ts.Expression | undefined;
}

export interface AnalyzeOptions<Bindings> {
  body: ts.ConciseBody;
  parameters: readonly ts.ParameterDeclaration[];
  sourceFile: ts.SourceFile;
  bindings: Bindings;
  specPath: string;
  readExpect: (call: ts.CallExpression, file: ts.SourceFile, bindings: Bindings) => ExpectParts | null;
  bindingsFor: (file: ts.SourceFile) => Bindings;
  isStep: (call: ts.CallExpression, bindings: Bindings) => boolean;
  isIgnoredSuiteCall: (call: ts.CallExpression, bindings: Bindings) => boolean;
  isLocatorCall: (call: ts.CallExpression, locatorNames: Set<string>) => boolean;
  isLocatorExpression: (expr: ts.Expression, locatorNames: Set<string>) => boolean;
  readHelper: (call: ts.CallExpression, bindings: Bindings, file: ts.SourceFile) => HelperCall | null;
  /** Const aliases of `expect` from the file or an enclosing describe. `let` and `var` are not included. */
  expectAliases?: ReadonlySet<string>;
  /** Const aliases of `expect.soft`. `let` and `var` are not included. */
  softAliases?: ReadonlySet<string>;
  isExpectName: (name: string, bindings: Bindings) => boolean;
  /** True when `name` is a const alias of `expect.soft` already stored on the bindings. */
  isSoftName: (name: string, bindings: Bindings) => boolean;
  withExpectAliases: (bindings: Bindings, aliases: ReadonlySet<string>, softAliases: ReadonlySet<string>) => Bindings;
}

export interface BodyAnalysis {
  expects: ExpectCall[];
  locators: LocatorCall[];
  helpers: HelperCall[];
  events: BodyEvent[];
  unresolved: UnresolvedHelper[];
  floatingCalls: SourceFact[];
}

const PAGE_READS = new Set<PageReadKind>(['textContent', 'innerText', 'getAttribute', 'inputValue', 'count']);

const LOCATOR_ACTIONS = new Set([
  'click',
  'dblclick',
  'tap',
  'fill',
  'press',
  'pressSequentially',
  'type',
  'check',
  'uncheck',
  'selectOption',
  'setInputFiles',
  'hover',
  'focus',
  'clear',
  'dragTo',
]);

// page.goto is navigation, so it is not a user action and does not count as the last action.
const PAGE_ACTIONS = new Set([
  'goBack',
  'goForward',
  'reload',
  'setContent',
  'click',
  'dblclick',
  'fill',
  'type',
  'press',
  'selectOption',
  'setInputFiles',
  'hover',
  'tap',
  'dragAndDrop',
]);

const ITERATION_METHODS = new Set([
  'forEach',
  'map',
  'filter',
  'flatMap',
  'every',
  'some',
  'reduce',
  'reduceRight',
]);

type ValueKind =
  | { type: 'locator' }
  | { type: 'page' }
  | { type: 'page-read'; read: PageReadKind }
  | { type: 'literal'; literal: ScalarLiteral }
  | { type: 'instance'; classBody: ClassBody }
  | { type: 'unknown' }
  | { type: 'other' };

interface SavedScope {
  sourceFile: ts.SourceFile;
  fileIndex: FileIndex;
  bindings: unknown;
  locatorNames: Set<string>;
  pageNames: Set<string>;
  pageReads: Map<string, PageReadKind>;
  instances: Map<string, ClassBody>;
  localFns: Map<string, FunctionBody>;
  nonEmptyArrays: Set<string>;
  thisPage: boolean;
  ownerClass: ClassBody | undefined;
  returnCounts: boolean;
  returnIsAwaited: boolean;
  conditional: boolean;
  swallowed: boolean;
  expectAliases: Set<string>;
  softAliases: Set<string>;
  eventCount: number;
}

/** Relative import hops followed from the file that contains the call. */
export const MAX_IMPORT_HOPS = 32;

/**
 * Walk one test body. Relative helpers and page objects are followed until a cycle,
 * a missing file, or 32 hops. A hop that cannot be opened is unresolved instead of guessed.
 */
export function analyzeBody<Bindings>(options: AnalyzeOptions<Bindings>): BodyAnalysis {
  const walker = new BodyWalker(options);
  walker.run();
  return walker.finish();
}

class BodyWalker<Bindings> {
  private readonly options: AnalyzeOptions<Bindings>;
  private readonly specPath: string;
  private sourceFile: ts.SourceFile;
  private fileIndex: FileIndex;
  private bindings: Bindings;
  private locatorNames = new Set<string>();
  private pageNames = new Set<string>();
  private pageReads = new Map<string, PageReadKind>();
  private instances = new Map<string, ClassBody>();
  private localFns = new Map<string, FunctionBody>();
  private nonEmptyArrays = new Set<string>();
  private thisPage = false;
  private ownerClass: ClassBody | undefined;
  private returnCounts = true;
  private returnIsAwaited = false;
  private readonly frames: Array<{ fn: ts.Node; counts: boolean }> = [];
  private conditional = false;
  private swallowed = false;
  private expectAliases: Set<string>;
  private softAliases: Set<string>;
  private readonly expects: ExpectCall[] = [];
  private readonly locators: LocatorCall[] = [];
  private readonly helpers: HelperCall[] = [];
  private readonly events: BodyEvent[] = [];
  private readonly unresolved: UnresolvedHelper[] = [];
  private readonly floatingCalls: SourceFact[] = [];
  private readonly unresolvedKeys = new Set<string>();
  private readonly stack = new Set<string>();
  private readonly kindStack = new Set<string>();
  /** Import hops currently inlined. A cycle or the hop limit stops the walk. */
  private importHops = 0;

  constructor(options: AnalyzeOptions<Bindings>) {
    this.options = options;
    this.specPath = options.specPath;
    this.sourceFile = options.sourceFile;
    this.fileIndex = indexParsedFile(options.sourceFile);
    this.bindings = options.bindings;
    this.expectAliases = new Set(options.expectAliases ?? []);
    this.softAliases = new Set(options.softAliases ?? []);
    seedPageNames(options.parameters, this.pageNames);
  }

  run(): void {
    this.walk(this.options.body);
  }

  finish(): BodyAnalysis {
    return {
      expects: this.expects,
      locators: this.locators,
      helpers: this.helpers,
      events: this.events,
      unresolved: this.unresolved,
      floatingCalls: this.floatingCalls,
    };
  }

  private walk(node: ts.Node): void {
    if (isFunctionLike(node)) {
      this.walkFunction(node);
      return;
    }
    if (ts.isIfStatement(node)) {
      this.walk(node.expression);
      this.withConditional(() => this.walk(node.thenStatement));
      const elseStatement = node.elseStatement;
      if (elseStatement) this.withConditional(() => this.walk(elseStatement));
      return;
    }
    if (ts.isSwitchStatement(node)) {
      this.walk(node.expression);
      this.withConditional(() => {
        for (const clause of node.caseBlock.clauses) {
          for (const statement of clause.statements) this.walk(statement);
        }
      });
      return;
    }
    if (ts.isConditionalExpression(node)) {
      this.walk(node.condition);
      this.withConditional(() => this.walk(node.whenTrue));
      this.withConditional(() => this.walk(node.whenFalse));
      return;
    }
    if (ts.isTryStatement(node)) {
      const swallows = node.catchClause ? !catchRethrows(node.catchClause) : false;
      if (swallows) this.withSwallowed(() => this.walk(node.tryBlock));
      else this.walk(node.tryBlock);
      if (node.catchClause) this.withConditional(() => this.walk(node.catchClause as ts.CatchClause));
      if (node.finallyBlock) this.walk(node.finallyBlock);
      return;
    }
    if (ts.isForStatement(node)) {
      if (node.initializer) this.walk(node.initializer);
      if (node.condition) this.walk(node.condition);
      if (node.incrementor) this.walk(node.incrementor);
      if (forMayBeEmpty(node)) this.withConditional(() => this.walk(node.statement));
      else this.walk(node.statement);
      return;
    }
    if (ts.isForOfStatement(node)) {
      this.walk(node.expression);
      if (this.iterationMayBeEmpty(node.expression)) this.withConditional(() => this.walk(node.statement));
      else this.walk(node.statement);
      return;
    }
    if (ts.isForInStatement(node)) {
      this.walk(node.expression);
      this.withConditional(() => this.walk(node.statement));
      return;
    }
    if (ts.isWhileStatement(node)) {
      this.walk(node.expression);
      this.withConditional(() => this.walk(node.statement));
      return;
    }
    if (ts.isDoStatement(node)) {
      this.walk(node.statement);
      this.walk(node.expression);
      return;
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const initializer = unwrap(node.initializer);
      if ((ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) && initializer.body) {
        this.localFns.set(
          node.name.text,
          this.makeLocal(node.name.text, initializer.parameters, initializer.body, functionIsAsync(initializer)),
        );
        this.noteArrayConst(node);
        this.shadowAlias(node.name.text);
        return;
      }
      this.noteAlias(node);
      this.applyBinding(node.name.text, this.valueKind(node.initializer));
      this.noteArrayConst(node);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      this.applyBinding(node.left.text, this.valueKind(node.right));
    }
    if (ts.isBinaryExpression(node) && isShortCircuit(node.operatorToken.kind)) {
      this.walk(node.left);
      this.withConditional(() => this.walk(node.right));
      return;
    }
    if (ts.isCallExpression(node)) {
      if (this.onCall(node) === 'done') return;
    }
    ts.forEachChild(node, (child) => this.walk(child));
  }

  private walkFunction(node: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration): void {
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && ts.isIdentifier(node.name) && node.body) {
      this.localFns.set(node.name.text, this.makeLocal(node.name.text, node.parameters, node.body, functionIsAsync(node)));
      this.shadowAlias(node.name.text);
      return;
    }
    const body = node.body;
    if (!body) return;
    const savedReturn = this.returnCounts;
    const savedReturnAwaited = this.returnIsAwaited;
    const savedConditional = this.conditional;
    const savedAliases = this.expectAliases;
    const savedSoft = this.softAliases;
    this.returnCounts = false;
    this.returnIsAwaited = false;
    this.expectAliases = new Set(savedAliases);
    this.softAliases = new Set(savedSoft);
    this.frames.push({ fn: node, counts: false });
    const receiver = iterationReceiver(node);
    if (receiver && this.iterationMayBeEmpty(receiver)) this.conditional = true;
    this.walk(body);
    this.frames.pop();
    this.returnCounts = savedReturn;
    this.returnIsAwaited = savedReturnAwaited;
    this.conditional = savedConditional;
    this.expectAliases = savedAliases;
    this.softAliases = savedSoft;
  }

  private onCall(call: ts.CallExpression): 'done' | 'children' {
    if (this.options.isStep(call, this.bindings)) {
      const callback = callbackOf(call);
      if (callback) {
        const savedReturn = this.returnCounts;
        const savedReturnAwaited = this.returnIsAwaited;
        const savedAliases = this.expectAliases;
        const savedSoft = this.softAliases;
        const stepSettled = isAwaited(call) || this.isReturnedNode(call) || this.returnedThroughChain(call);
        const beforeExpects = this.expects.length;
        const beforeHelpers = this.helpers.length;
        const fact = this.fact(call);
        this.returnCounts = false;
        this.returnIsAwaited = stepSettled;
        this.expectAliases = new Set(savedAliases);
        this.softAliases = new Set(savedSoft);
        this.frames.push({ fn: callback, counts: false });
        this.walk(callback.body);
        this.frames.pop();
        this.returnCounts = savedReturn;
        this.returnIsAwaited = savedReturnAwaited;
        this.expectAliases = savedAliases;
        this.softAliases = savedSoft;
        const tiedToStep = this.expects.slice(beforeExpects).some((expect) => expect.awaited || expect.returned);
        const addedHelpers = this.helpers.length > beforeHelpers;
        if (!stepSettled && ts.isBlock(callback.body) && (tiedToStep || addedHelpers)) this.floatingCalls.push(fact);
      }
      return 'done';
    }
    if (this.options.isIgnoredSuiteCall(call, this.bindings)) return 'done';

    const parts = this.options.readExpect(call, this.sourceFile, this.bound());
    if (parts) {
      this.decorateExpect(parts.expect, parts.subject, call);
      this.expects.push(parts.expect);
      this.events.push({ type: 'expect', expect: parts.expect });
      return 'children';
    }

    if (this.options.isLocatorCall(call, this.locatorNames)) {
      const pos = positionOf(call, this.sourceFile);
      this.locators.push({ source: call.getText(this.sourceFile), line: pos.line, column: pos.column });
      return 'children';
    }

    if (this.isWait(call)) {
      this.events.push({ type: 'wait', fact: this.fact(call) });
      return 'children';
    }
    if (this.isAction(call)) {
      this.events.push({ type: 'action', fact: this.fact(call) });
      return 'children';
    }

    const resolved = this.resolveCallee(call);
    if (resolved && resolved !== 'unresolved') {
      if (this.isAssertionShaped(call)) this.inline(resolved, call);
    } else if (resolved === 'unresolved' && this.isAssertionShaped(call)) {
      this.noteUnresolved(call, calleeName(call));
    }
    this.recordHelper(call);
    return 'children';
  }

  private decorateExpect(expect: ExpectCall, subject: ts.Expression | undefined, call: ts.CallExpression): void {
    const kind = subject ? this.valueKind(subject) : ({ type: 'other' } as const);
    expect.subjectKind = subjectKindOf(kind);
    if (kind.type === 'page-read') expect.pageRead = kind.read;
    if (kind.type === 'literal') expect.subjectLiteral = kind.literal;
    const argument = call.arguments[0];
    if (argument) {
      expect.argumentSource = argument.getText(this.sourceFile);
      const argumentKind = this.valueKind(argument);
      if (argumentKind.type === 'literal') expect.argumentLiteral = argumentKind.literal;
    } else {
      expect.argumentSource = '';
    }
    const subjectText = subject ? subject.getText(this.sourceFile) : '';
    expect.sameSource = subjectText.length > 0 && subjectText === expect.argumentSource;
    expect.returned = this.isReturnedNode(call) || this.returnedThroughChain(call);
    this.settlePromiseAll(expect, call);
    if (this.returnIsAwaited && this.isReturnPosition(call)) expect.awaited = true;
    expect.conditional = this.conditional;
    expect.swallowed = this.swallowed;
    expect.file = this.sourceFile.fileName;
  }

  private inline(fn: FunctionBody, call: ts.CallExpression): void {
    const key = functionKey(fn);
    if (this.stack.has(key)) {
      this.noteUnresolved(call, fn.name);
      return;
    }
    const crossed = fn.filePath !== this.fileIndex.filePath;
    if (crossed && this.importHops >= MAX_IMPORT_HOPS) {
      this.noteUnresolved(call, fn.name);
      return;
    }
    const awaited = isAwaited(call);
    const returned = this.isReturnedNode(call) || this.returnedThroughChain(call);
    const callFact = this.fact(call);
    const beforeExpects = this.expects.length;
    const beforeHelpers = this.helpers.length;
    this.stack.add(key);
    if (crossed) this.importHops += 1;
    const saved = this.save();
    this.install(fn);
    this.walk(fn.body);
    const addedHelpers = this.helpers.length > beforeHelpers;
    for (let index = saved.eventCount; index < this.events.length; index += 1) {
      const event = this.events[index];
      if (!event || event.type !== 'expect' || !event.expect.returned) continue;
      event.expect.awaited = event.expect.awaited || awaited;
      event.expect.returned = returned;
    }
    // Flag the call when an assertion stays tied to the helper promise.
    // An assertion that is itself not awaited is already a finding, so the call is not flagged again.
    const stillTied = this.expects.slice(beforeExpects).some((expect) => expect.awaited || expect.returned);
    if (fn.isAsync && !awaited && !returned && (stillTied || addedHelpers)) this.floatingCalls.push(callFact);
    this.restore(saved);
    if (crossed) this.importHops -= 1;
    this.stack.delete(key);
  }

  private valueKind(expr: ts.Expression): ValueKind {
    let current = unwrap(expr);
    if (ts.isAwaitExpression(current)) current = unwrap(current.expression);
    const literal = readLiteral(current);
    if (literal) return { type: 'literal', literal };
    if (ts.isIdentifier(current)) {
      if (this.pageNames.has(current.text)) return { type: 'page' };
      if (this.locatorNames.has(current.text)) return { type: 'locator' };
      const read = this.pageReads.get(current.text);
      if (read) return { type: 'page-read', read };
      const instance = this.instances.get(current.text);
      if (instance) return { type: 'instance', classBody: instance };
      return { type: 'other' };
    }
    if (this.isThisPage(current)) return { type: 'page' };
    if (ts.isNewExpression(current) && current.expression && ts.isIdentifier(current.expression)) {
      const found = this.resolveClass(current.expression.text);
      if (found === 'unresolved') {
        this.noteUnresolved(current, current.expression.text);
        return { type: 'unknown' };
      }
      if (found) return { type: 'instance', classBody: found };
      return { type: 'other' };
    }
    if (ts.isCallExpression(current)) {
      const read = this.pageReadOf(current);
      if (read) return { type: 'page-read', read };
      if (this.options.isLocatorExpression(current, this.locatorNames) || this.locatorMethodOnKnown(current)) {
        return { type: 'locator' };
      }
      const resolved = this.resolveCallee(current);
      if (resolved === 'unresolved') {
        this.noteUnresolved(current, calleeName(current));
        return { type: 'unknown' };
      }
      if (resolved) return this.returnKindOf(resolved);
    }
    if (ts.isPropertyAccessExpression(current)) {
      if (current.expression.kind === ts.SyntaxKind.ThisKeyword) {
        if (current.name.text === 'page' && this.thisPage) return { type: 'page' };
        if (this.ownerClass) return this.memberKind(this.ownerClass, current.name.text);
        return { type: 'other' };
      }
      const base = this.valueKind(current.expression);
      if (base.type === 'instance') return this.memberKind(base.classBody, current.name.text);
    }
    return { type: 'other' };
  }

  private memberKind(classBody: ClassBody, name: string): ValueKind {
    const field = classBody.fields.get(name);
    if (!field) return { type: 'other' };
    const key = `${classBody.index.filePath}#${classBody.name}#${name}`;
    if (this.kindStack.has(key)) return { type: 'other' };
    this.kindStack.add(key);
    const saved = this.save();
    this.sourceFile = classBody.index.sourceFile;
    this.fileIndex = classBody.index;
    this.bindings = this.options.bindingsFor(classBody.index.sourceFile);
    this.locatorNames = new Set();
    this.pageNames = new Set();
    this.pageReads = new Map();
    this.instances = new Map();
    this.localFns = new Map();
    this.nonEmptyArrays = new Set();
    this.thisPage = classBody.thisPage;
    this.ownerClass = classBody;
    this.returnCounts = false;
    this.returnIsAwaited = false;
    seedPageNames(field.parameters, this.pageNames);
    const result = mergeKinds(field.exprs.map((expr) => this.valueKind(expr)));
    this.restore(saved);
    this.kindStack.delete(key);
    return result;
  }

  private locatorMethodOnKnown(call: ts.CallExpression): boolean {
    const expr = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(expr)) return false;
    if (expr.name.text !== 'filter' && expr.name.text !== 'first' && expr.name.text !== 'last' && expr.name.text !== 'nth') {
      return false;
    }
    return this.valueKind(expr.expression).type === 'locator';
  }

  private returnKindOf(fn: FunctionBody): ValueKind {
    const key = functionKey(fn);
    if (this.kindStack.has(key)) return { type: 'other' };
    const crossed = fn.filePath !== this.fileIndex.filePath;
    if (crossed && this.importHops >= MAX_IMPORT_HOPS) return { type: 'unknown' };
    this.kindStack.add(key);
    if (crossed) this.importHops += 1;
    const saved = this.save();
    this.install(fn);
    const exprs = collectReturnExprs(fn.body);
    const kinds = exprs.map((expr) => this.valueKind(expr));
    const result = mergeKinds(kinds);
    this.restore(saved);
    if (crossed) this.importHops -= 1;
    this.kindStack.delete(key);
    return result;
  }

  private resolveCallee(call: ts.CallExpression): FunctionBody | 'unresolved' | undefined {
    const expr = unwrap(call.expression);
    if (ts.isPropertyAccessExpression(expr) && expr.expression.kind === ts.SyntaxKind.ThisKeyword && this.ownerClass) {
      return this.ownerClass.methods.get(expr.name.text);
    }
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const instance = this.instances.get(expr.expression.text);
      if (instance) return instance.methods.get(expr.name.text);
      const imported = this.fileIndex.imports.get(expr.expression.text);
      if (imported?.kind === 'namespace' && isRelativeSpecifier(imported.specifier)) {
        return this.functionFromImport(imported, expr.name.text);
      }
      return undefined;
    }
    if (!ts.isIdentifier(expr)) return undefined;
    const local = this.localFns.get(expr.text);
    if (local) return local;
    const fileFn = this.fileIndex.functions.get(expr.text);
    if (fileFn) return fileFn;
    const imported = this.fileIndex.imports.get(expr.text);
    if (!imported || imported.kind === 'namespace' || !isRelativeSpecifier(imported.specifier)) return undefined;
    return this.functionFromImport(imported, imported.exportName);
  }

  private functionFromImport(imported: ImportRef, exportName: string): FunctionBody | 'unresolved' | undefined {
    const loaded = loadRelative(this.fileIndex.filePath, imported.specifier);
    if (!loaded) return 'unresolved';
    return this.functionInModule(loaded, exportName, new Set());
  }

  private functionInModule(loaded: FileIndex, exportName: string, chain: Set<string>): FunctionBody | 'unresolved' | undefined {
    const hop = `${loaded.filePath}#fn#${exportName}`;
    if (chain.has(hop) || chain.size >= MAX_IMPORT_HOPS) return 'unresolved';
    chain.add(hop);
    const fn = loaded.functions.get(exportName);
    if (fn?.exported) return fn;
    const reexport = loaded.reexports.get(exportName);
    if (reexport) {
      const next = loadRelative(loaded.filePath, reexport.specifier);
      if (!next) return 'unresolved';
      return this.functionInModule(next, reexport.exportName, chain);
    }
    for (const specifier of loaded.exportStars) {
      const next = loadRelative(loaded.filePath, specifier);
      if (!next) continue;
      const found = this.functionInModule(next, exportName, chain);
      if (found !== 'unresolved') return found;
    }
    return 'unresolved';
  }

  private resolveClass(name: string): ClassBody | 'unresolved' | undefined {
    const local = this.fileIndex.classes.get(name);
    if (local) return local;
    const imported = this.fileIndex.imports.get(name);
    if (!imported || imported.kind === 'namespace' || !isRelativeSpecifier(imported.specifier)) return undefined;
    const loaded = loadRelative(this.fileIndex.filePath, imported.specifier);
    if (!loaded) return 'unresolved';
    return this.classInModule(loaded, imported.exportName, new Set());
  }

  private classInModule(loaded: FileIndex, exportName: string, chain: Set<string>): ClassBody | 'unresolved' | undefined {
    const hop = `${loaded.filePath}#class#${exportName}`;
    if (chain.has(hop) || chain.size >= MAX_IMPORT_HOPS) return 'unresolved';
    chain.add(hop);
    const found = loaded.classes.get(exportName);
    if (found?.exported) return found;
    const reexport = loaded.reexports.get(exportName);
    if (reexport) {
      const next = loadRelative(loaded.filePath, reexport.specifier);
      if (!next) return 'unresolved';
      return this.classInModule(next, reexport.exportName, chain);
    }
    for (const specifier of loaded.exportStars) {
      const next = loadRelative(loaded.filePath, specifier);
      if (!next) continue;
      const nested = this.classInModule(next, exportName, chain);
      if (nested !== 'unresolved') return nested;
    }
    return 'unresolved';
  }

  private pageReadOf(call: ts.CallExpression): PageReadKind | undefined {
    const expr = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(expr)) return undefined;
    const name = expr.name.text;
    if (!isPageReadName(name)) return undefined;
    if (this.isLocatorValue(expr.expression) || this.isPageExpr(expr.expression)) return name;
    return undefined;
  }

  private isAction(call: ts.CallExpression): boolean {
    const expr = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(expr)) return false;
    const name = expr.name.text;
    if (LOCATOR_ACTIONS.has(name) && this.isLocatorValue(expr.expression)) return true;
    if (PAGE_ACTIONS.has(name) && this.isPageExpr(expr.expression)) return true;
    return false;
  }

  private isWait(call: ts.CallExpression): boolean {
    const expr = unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'waitForTimeout') return false;
    return this.isPageExpr(expr.expression);
  }

  private isPageExpr(expr: ts.Expression): boolean {
    const node = unwrap(expr);
    if (ts.isIdentifier(node)) return this.pageNames.has(node.text);
    return this.isThisPage(node);
  }

  private isThisPage(expr: ts.Expression): boolean {
    return (
      this.thisPage &&
      ts.isPropertyAccessExpression(expr) &&
      expr.expression.kind === ts.SyntaxKind.ThisKeyword &&
      expr.name.text === 'page'
    );
  }

  private isAssertionShaped(call: ts.CallExpression): boolean {
    let node: ts.Node = call;
    let parent = node.parent;
    while (parent && isTransparent(parent)) {
      node = parent;
      parent = parent.parent;
    }
    if (parent && ts.isExpressionStatement(parent)) return true;
    if (parent && ts.isReturnStatement(parent)) return true;
    if (parent && ts.isArrowFunction(parent) && parent.body === node) return true;
    return false;
  }

  private isReturnedNode(node: ts.Node): boolean {
    if (!this.isReturnPosition(node)) return false;
    return this.countsFor(node);
  }

  /** Nested callbacks do not return from the test. The test body and an inlined helper do. */
  private countsFor(node: ts.Node): boolean {
    let current: ts.Node | undefined = node.parent;
    while (current) {
      if (isFunctionLike(current)) {
        for (let index = this.frames.length - 1; index >= 0; index -= 1) {
          const frame = this.frames[index];
          if (frame && frame.fn === current) return frame.counts;
        }
        return true;
      }
      current = current.parent;
    }
    return true;
  }

  private isReturnPosition(node: ts.Node): boolean {
    let current: ts.Node = node;
    let parent = current.parent;
    while (parent && isTransparent(parent)) {
      current = parent;
      parent = parent.parent;
    }
    if (parent && ts.isReturnStatement(parent)) return true;
    if (parent && ts.isArrowFunction(parent) && parent.body === current) return true;
    return false;
  }

  private settlePromiseAll(expect: ExpectCall, call: ts.CallExpression): void {
    const all = promiseAllOfExpect(call);
    if (!all) return;
    if (isAwaited(all)) expect.awaited = true;
    else if (this.isReturnedNode(all)) expect.returned = true;
  }

  private iterationMayBeEmpty(expr: ts.Expression): boolean {
    const current = unwrap(expr);
    if (ts.isArrayLiteralExpression(current)) return !hasElement(current);
    if (ts.isIdentifier(current)) return !this.nonEmptyArrays.has(current.text);
    return true;
  }

  private noteArrayConst(node: ts.VariableDeclaration): void {
    if (!ts.isIdentifier(node.name)) return;
    if (isConst(node) && node.initializer && isNonEmptyArrayLiteral(node.initializer)) {
      this.nonEmptyArrays.add(node.name.text);
      return;
    }
    this.nonEmptyArrays.delete(node.name.text);
  }

  private isLocatorValue(expr: ts.Expression): boolean {
    if (this.options.isLocatorExpression(expr, this.locatorNames)) return true;
    return this.valueKind(expr).type === 'locator';
  }

  private applyBinding(name: string, kind: ValueKind): void {
    this.locatorNames.delete(name);
    this.pageNames.delete(name);
    this.pageReads.delete(name);
    this.instances.delete(name);
    if (kind.type === 'locator') this.locatorNames.add(name);
    if (kind.type === 'page') this.pageNames.add(name);
    if (kind.type === 'page-read') this.pageReads.set(name, kind.read);
    if (kind.type === 'instance') this.instances.set(name, kind.classBody);
  }

  private noteUnresolved(node: ts.Node, name: string): void {
    const pos = positionOf(node, this.sourceFile);
    const key = `${this.sourceFile.fileName}:${pos.line}:${pos.column}:${name}`;
    if (this.unresolvedKeys.has(key)) return;
    this.unresolvedKeys.add(key);
    const helper: UnresolvedHelper = {
      file: this.sourceFile.fileName,
      source: node.getText(this.sourceFile),
      line: pos.line,
      column: pos.column,
      name,
    };
    this.unresolved.push(helper);
    this.events.push({ type: 'unresolved', helper });
  }

  private recordHelper(call: ts.CallExpression): void {
    const helper = this.options.readHelper(call, this.bindings, this.sourceFile);
    if (!helper) return;
    this.helpers.push(helper);
    this.events.push({
      type: 'helper',
      fact: { file: this.sourceFile.fileName, source: helper.source, line: helper.line, column: helper.column },
    });
  }

  private fact(node: ts.Node): SourceFact {
    const pos = positionOf(node, this.sourceFile);
    return {
      file: this.sourceFile.fileName,
      source: node.getText(this.sourceFile),
      line: pos.line,
      column: pos.column,
    };
  }

  private makeLocal(
    name: string,
    parameters: readonly ts.ParameterDeclaration[],
    body: ts.ConciseBody,
    isAsync: boolean,
  ): FunctionBody {
    return {
      name,
      sourceFile: this.sourceFile,
      filePath: this.sourceFile.fileName,
      parameters,
      body,
      isAsync,
      exported: true,
      thisPage: this.thisPage,
      ownerClass: this.ownerClass,
      index: this.fileIndex,
    };
  }

  private bound(): Bindings {
    return this.options.withExpectAliases(this.bindings, this.expectAliases, this.softAliases);
  }

  private isExpectIdentifier(name: string): boolean {
    if (this.expectAliases.has(name)) return true;
    return this.options.isExpectName(name, this.bindings);
  }

  /**
   * A `const` alias of `expect` or `expect.soft` in this test.
   * `let` and `var` are not aliases, because they can be reassigned.
   */
  private noteAlias(node: ts.VariableDeclaration): void {
    if (!ts.isIdentifier(node.name)) return;
    const name = node.name.text;
    if (isConst(node) && node.initializer) {
      const init = unwrap(node.initializer);
      if (this.isSoftInitializer(init)) {
        this.softAliases.add(name);
        this.expectAliases.delete(name);
        return;
      }
      if (ts.isIdentifier(init) && this.isExpectIdentifier(init.text)) {
        this.expectAliases.add(name);
        this.softAliases.delete(name);
        return;
      }
    }
    this.shadowAlias(name);
  }

  /** `expect.soft`, or a const already known to be `expect.soft`. */
  private isSoftInitializer(expr: ts.Expression): boolean {
    if (ts.isIdentifier(expr)) return this.softAliases.has(expr.text) || this.options.isSoftName(expr.text, this.bindings);
    if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'soft') return false;
    const base = unwrap(expr.expression);
    return ts.isIdentifier(base) && this.isExpectIdentifier(base.text);
  }

  private shadowAlias(name: string): void {
    this.expectAliases.delete(name);
    this.softAliases.delete(name);
  }

  private returnedThroughChain(node: ts.Node): boolean {
    let current: ts.Node | undefined = node;
    const seen = new Set<ts.Node>();
    while (current && !seen.has(current)) {
      seen.add(current);
      const next = chainCall(current);
      if (!next) return false;
      if (this.isReturnedNode(next)) return true;
      current = next;
    }
    return false;
  }

  private install(fn: FunctionBody): void {
    this.sourceFile = fn.sourceFile;
    this.fileIndex = fn.index;
    this.bindings = this.options.bindingsFor(fn.sourceFile);
    this.locatorNames = new Set();
    this.pageNames = new Set();
    this.pageReads = new Map();
    this.instances = new Map();
    this.localFns = new Map();
    this.nonEmptyArrays = new Set();
    this.thisPage = fn.thisPage;
    this.ownerClass = fn.ownerClass;
    this.returnCounts = true;
    this.returnIsAwaited = false;
    this.expectAliases = new Set();
    this.softAliases = new Set();
    seedPageNames(fn.parameters, this.pageNames);
  }

  private save(): SavedScope {
    return {
      sourceFile: this.sourceFile,
      fileIndex: this.fileIndex,
      bindings: this.bindings,
      locatorNames: this.locatorNames,
      pageNames: this.pageNames,
      pageReads: this.pageReads,
      instances: this.instances,
      localFns: this.localFns,
      nonEmptyArrays: this.nonEmptyArrays,
      thisPage: this.thisPage,
      ownerClass: this.ownerClass,
      returnCounts: this.returnCounts,
      returnIsAwaited: this.returnIsAwaited,
      conditional: this.conditional,
      swallowed: this.swallowed,
      expectAliases: this.expectAliases,
      softAliases: this.softAliases,
      eventCount: this.events.length,
    };
  }

  private restore(saved: SavedScope): void {
    this.sourceFile = saved.sourceFile;
    this.fileIndex = saved.fileIndex;
    this.bindings = saved.bindings as Bindings;
    this.locatorNames = saved.locatorNames;
    this.pageNames = saved.pageNames;
    this.pageReads = saved.pageReads;
    this.instances = saved.instances;
    this.localFns = saved.localFns;
    this.nonEmptyArrays = saved.nonEmptyArrays;
    this.thisPage = saved.thisPage;
    this.ownerClass = saved.ownerClass;
    this.returnCounts = saved.returnCounts;
    this.returnIsAwaited = saved.returnIsAwaited;
    this.conditional = saved.conditional;
    this.swallowed = saved.swallowed;
    this.expectAliases = saved.expectAliases;
    this.softAliases = saved.softAliases;
  }

  private withConditional(run: () => void): void {
    const saved = this.conditional;
    this.conditional = true;
    run();
    this.conditional = saved;
  }

  private withSwallowed(run: () => void): void {
    const saved = this.swallowed;
    this.swallowed = true;
    run();
    this.swallowed = saved;
  }
}

function subjectKindOf(kind: ValueKind): SubjectKind {
  if (kind.type === 'locator' || kind.type === 'page' || kind.type === 'page-read' || kind.type === 'literal') return kind.type;
  if (kind.type === 'unknown') return 'unknown';
  return 'other';
}

function mergeKinds(kinds: readonly ValueKind[]): ValueKind {
  const first = kinds[0];
  if (!first) return { type: 'other' };
  if (kinds.some((kind) => kind.type === 'unknown')) return { type: 'unknown' };
  if (kinds.every((kind) => kind.type === 'locator')) return { type: 'locator' };
  if (kinds.every((kind) => kind.type === 'page')) return { type: 'page' };
  if (first.type === 'page-read' && kinds.every((kind) => kind.type === 'page-read' && kind.read === first.read)) return first;
  return { type: 'other' };
}

function isPageReadName(name: string): name is PageReadKind {
  return PAGE_READS.has(name as PageReadKind);
}

function collectReturnExprs(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body];
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node): void => {
    if (isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) found.push(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(body);
  return found;
}

function forMayBeEmpty(node: ts.ForStatement): boolean {
  const initializer = node.initializer;
  if (!initializer || !ts.isVariableDeclarationList(initializer) || initializer.declarations.length !== 1) return true;
  const declaration = initializer.declarations[0];
  if (!declaration || !ts.isIdentifier(declaration.name) || !declaration.initializer) return true;
  if (!isNumericValue(declaration.initializer, 0)) return true;
  const name = declaration.name.text;
  const condition = node.condition;
  if (!condition || !ts.isBinaryExpression(condition) || condition.operatorToken.kind !== ts.SyntaxKind.LessThanToken) return true;
  if (!ts.isIdentifier(condition.left) || condition.left.text !== name) return true;
  const limit = numericValue(condition.right);
  if (limit === undefined || limit <= 0) return true;
  const increment = node.incrementor;
  if (!increment) return true;
  if (
    (ts.isPostfixUnaryExpression(increment) || ts.isPrefixUnaryExpression(increment)) &&
    increment.operator === ts.SyntaxKind.PlusPlusToken &&
    ts.isIdentifier(increment.operand) &&
    increment.operand.text === name
  ) {
    return false;
  }
  if (
    ts.isBinaryExpression(increment) &&
    increment.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken &&
    ts.isIdentifier(increment.left) &&
    increment.left.text === name &&
    isNumericValue(increment.right, 1)
  ) {
    return false;
  }
  return true;
}

/**
 * A catch rethrows only when every path throws.
 * `catch (e) { if (x) throw e; }` still swallows when `x` is false.
 * `catch (e) { if (x) throw e; else throw e; }` rethrows on every path.
 * A switch counts only when it has a default and each clause throws on its own.
 * Fall-through is not treated as a rethrow.
 */
function catchRethrows(clause: ts.CatchClause): boolean {
  return blockAlwaysThrows(clause.block);
}

function blockAlwaysThrows(block: ts.Block): boolean {
  for (const statement of block.statements) {
    if (alwaysThrows(statement)) return true;
  }
  return false;
}

function alwaysThrows(node: ts.Node | undefined): boolean {
  if (!node) return false;
  if (ts.isThrowStatement(node)) return true;
  if (ts.isBlock(node)) return blockAlwaysThrows(node);
  if (ts.isIfStatement(node)) {
    if (!node.elseStatement) return false;
    return alwaysThrows(node.thenStatement) && alwaysThrows(node.elseStatement);
  }
  if (ts.isSwitchStatement(node)) return switchAlwaysThrows(node);
  return false;
}

function switchAlwaysThrows(node: ts.SwitchStatement): boolean {
  const clauses = node.caseBlock.clauses;
  if (!clauses.some((clause) => ts.isDefaultClause(clause))) return false;
  return clauses.every((clause) => clause.statements.some((statement) => alwaysThrows(statement)));
}

function iterationReceiver(node: ts.Node): ts.Expression | undefined {
  const parent = node.parent;
  if (!parent || !ts.isCallExpression(parent)) return undefined;
  if (!parent.arguments.some((argument) => argument === node)) return undefined;
  const expr = unwrap(parent.expression);
  if (!ts.isPropertyAccessExpression(expr) || !ITERATION_METHODS.has(expr.name.text)) return undefined;
  return expr.expression;
}

function isShortCircuit(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    kind === ts.SyntaxKind.BarBarToken ||
    kind === ts.SyntaxKind.QuestionQuestionToken
  );
}

function isConst(node: ts.VariableDeclaration): boolean {
  const list = node.parent;
  return ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
}

function isNonEmptyArrayLiteral(expr: ts.Expression): boolean {
  const current = unwrap(expr);
  return ts.isArrayLiteralExpression(current) && hasElement(current);
}

function hasElement(expr: ts.ArrayLiteralExpression): boolean {
  return expr.elements.some((element) => !!element && !ts.isOmittedExpression(element) && !ts.isSpreadElement(element));
}

function promiseAllOfExpect(call: ts.CallExpression): ts.CallExpression | undefined {
  const direct = promiseAllFromValue(call);
  if (direct) return direct;
  const mapCall = mapCallReturning(call);
  if (!mapCall) return undefined;
  return promiseAllFromValue(mapCall);
}

function promiseAllFromValue(node: ts.Node): ts.CallExpression | undefined {
  let current: ts.Node = node;
  let parent = current.parent;
  while (parent && (isTransparent(parent) || ts.isArrayLiteralExpression(parent))) {
    if (ts.isArrayLiteralExpression(parent) && !parent.elements.some((element) => element === current)) return undefined;
    current = parent;
    parent = parent.parent;
  }
  if (!parent || !ts.isCallExpression(parent)) return undefined;
  if (!parent.arguments.some((argument) => argument === current)) return undefined;
  const expr = unwrap(parent.expression);
  if (!ts.isPropertyAccessExpression(expr)) return undefined;
  if (expr.name.text !== 'all' && expr.name.text !== 'allSettled') return undefined;
  const head = unwrap(expr.expression);
  if (!ts.isIdentifier(head) || head.text !== 'Promise') return undefined;
  return parent;
}

function mapCallReturning(call: ts.CallExpression): ts.CallExpression | undefined {
  let current: ts.Node = call;
  let parent = current.parent;
  while (parent && isTransparent(parent)) {
    current = parent;
    parent = parent.parent;
  }
  let fn: ts.Node | undefined;
  if (parent && ts.isReturnStatement(parent)) {
    fn = parent.parent;
    while (fn && !isFunctionLike(fn)) fn = fn.parent;
  } else if (parent && ts.isArrowFunction(parent) && parent.body === current) {
    fn = parent;
  }
  if (!fn?.parent || !ts.isCallExpression(fn.parent)) return undefined;
  const mapCall = fn.parent;
  if (!mapCall.arguments.some((argument) => argument === fn)) return undefined;
  const expr = unwrap(mapCall.expression);
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'map') return undefined;
  return mapCall;
}

function readLiteral(expr: ts.Expression): ScalarLiteral | undefined {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return { kind: 'string', value: expr.text };
  if (ts.isNumericLiteral(expr)) return { kind: 'number', value: Number(expr.text) };
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return { kind: 'boolean', value: true };
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return { kind: 'boolean', value: false };
  if (expr.kind === ts.SyntaxKind.NullKeyword) return { kind: 'null' };
  if (ts.isIdentifier(expr) && expr.text === 'undefined') return { kind: 'undefined' };
  if (
    ts.isPrefixUnaryExpression(expr) &&
    expr.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(expr.operand)
  ) {
    return { kind: 'number', value: -Number(expr.operand.text) };
  }
  return undefined;
}

function numericValue(expr: ts.Expression): number | undefined {
  const literal = readLiteral(unwrap(expr));
  if (literal?.kind === 'number') return literal.value;
  return undefined;
}

function isNumericValue(expr: ts.Expression, expected: number): boolean {
  return numericValue(expr) === expected;
}

function functionKey(fn: FunctionBody): string {
  return `${fn.filePath}#${fn.ownerClass?.name ?? ''}#${fn.name}`;
}

function calleeName(node: ts.Node): string {
  if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
    const expr = node.expression ? unwrap(node.expression) : undefined;
    if (expr && ts.isIdentifier(expr)) return expr.text;
    if (expr && ts.isPropertyAccessExpression(expr)) return expr.name.text;
  }
  return 'helper';
}

function seedPageNames(parameters: readonly ts.ParameterDeclaration[], pageNames: Set<string>): void {
  for (const param of parameters) {
    if (ts.isIdentifier(param.name)) {
      if (param.name.text === 'page' || isPageType(param.type)) pageNames.add(param.name.text);
      continue;
    }
    if (!ts.isObjectBindingPattern(param.name)) continue;
    for (const element of param.name.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const property =
        element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : element.name.text;
      if (property === 'page') pageNames.add(element.name.text);
    }
  }
}

function isFunctionLike(
  node: ts.Node,
): node is ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | ts.MethodDeclaration {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
}

function callbackOf(call: ts.CallExpression): ts.ArrowFunction | ts.FunctionExpression | undefined {
  for (let index = call.arguments.length - 1; index >= 0; index -= 1) {
    const arg = call.arguments[index];
    if (arg && (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) return arg;
  }
  return undefined;
}

function isTransparent(node: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAwaitExpression(node)
  );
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
