import ts from 'typescript';

// Rollup can split modules but not a function. The pinned DS layoutMeasuredPass
// contains a 55 kB placement pass inside its closure. Lift that pass verbatim
// into an ES module, supplying its lexical inputs at each synchronous call.
export function splitLayoutPass() {
  const moduleId = '\0focus-layout-pass';
  let factory;
  return {
    name: 'focus-layout-pass',
    resolveId(id) { if (id === moduleId) return id; },
    load(id) { if (id === moduleId) return factory; },
    transform(code, id) {
      if (!id.endsWith('/@sentropic/diagram-canvas/dist/layout/measured.js')) return;
      const options = { allowJs: true, noResolve: true, noLib: true };
      const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
      const host = ts.createCompilerHost(options);
      host.getSourceFile = name => name === id ? source : undefined;
      const checker = ts.createProgram([id], options, host).getTypeChecker();
      const layout = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'layoutMeasuredPass');
      const pass = layout?.body.statements.filter(ts.isVariableStatement)
        .flatMap(statement => [...statement.declarationList.declarations])
        .find(declaration => declaration.name.getText() === 'runPass')?.initializer;
      if (!pass || !ts.isArrowFunction(pass)) throw new Error('Cannot locate the DS layout pass for the shared Focus build');

      const captures = new Set();
      function visit(node) {
        if (ts.isIdentifier(node)) {
          const symbol = ts.isShorthandPropertyAssignment(node.parent)
            ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
          const captured = symbol?.declarations?.some(decl =>
            decl.getSourceFile() === source && (decl.pos < pass.pos || decl.end > pass.end) &&
            (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isImportSpecifier(decl) ||
              ts.isFunctionDeclaration(decl) || ts.isBindingElement(decl)));
          if (captured) captures.add(node.text);
        }
        ts.forEachChild(node, visit);
      }
      visit(pass);
      const parameters = [...captures].sort().join(', ');
      factory = `export const createLayoutPass = (${parameters}) => ${pass.getText(source)};`;
      return `import { createLayoutPass } from ${JSON.stringify(moduleId)};\n` +
        code.slice(0, pass.getStart(source)) + `(...args) => createLayoutPass(${parameters})(...args)` + code.slice(pass.end);
    },
  };
}
