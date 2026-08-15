import * as vscode from "vscode";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const babelParser = require("@babel/parser");

interface CdataBlock {
  innerStart: number;
  innerEnd: number;
  content: string;
}

interface BabelError {
  message: string;
  loc?: { line: number; column: number };
  pos?: number;
  reasonCode?: string;
}

interface BabelFile {
  errors?: BabelError[];
}

let diagnosticCollection: vscode.DiagnosticCollection;
let outputChannel: vscode.OutputChannel;

const SUPPORTED_LANGS = ["xml", "cdata"];
const isSupported = (doc: vscode.TextDocument) => SUPPORTED_LANGS.includes(doc.languageId);

// ─── Find CDATA blocks ───────────────────────────────────────────────────────

function findCdataBlocks(text: string): CdataBlock[] {
  const blocks: CdataBlock[] = [];
  // Only match CDATA that is directly inside <code> tags
  const pattern = /<code[^>]*>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/code>/g;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(text)) !== null) {
    const cdataToken = "<![CDATA[";
    const cdataStart = m.index + m[0].indexOf(cdataToken);
    const innerStart = cdataStart + cdataToken.length;
    blocks.push({ innerStart, innerEnd: innerStart + m[1].length, content: m[1] });
  }
  return blocks;
}

// ─── Build diagnostic from a babel error ─────────────────────────────────────
// lineOffset: how many lines we prepended to the code before parsing
// colOffset:  how many chars we prepended on the first line

function makeDiagnostic(
  document: vscode.TextDocument,
  block: CdataBlock,
  e: BabelError,
  lineOffset: number
): vscode.Diagnostic | null {
  if (!e.loc) { return null; }

  // Adjust for the wrapper we added before parsing
  const contentLine0 = e.loc.line - 1 - lineOffset; // 0-based line in block.content
  const col          = e.loc.column;

  if (contentLine0 < 0) { return null; } // error is inside our wrapper, not user code

  const lines = block.content.split("\n");
  let off = 0;
  for (let i = 0; i < contentLine0 && i < lines.length; i++) { off += lines[i].length + 1; }
  off += col;

  const diagPos   = document.positionAt(block.innerStart + off);
  const errorLine = document.lineAt(diagPos.line);
  const lineStart = new vscode.Position(diagPos.line, errorLine.firstNonWhitespaceCharacterIndex);
  const lineEnd   = new vscode.Position(diagPos.line, errorLine.text.trimEnd().length);
  const range     = new vscode.Range(lineStart, lineEnd);

  const msg  = e.message.split("\n")[0].replace(/\s*\(\d+:\d+\)\s*$/, "");
  const diag = new vscode.Diagnostic(range, msg, vscode.DiagnosticSeverity.Error);
  diag.source = "CDATA JS";
  if (e.reasonCode) { diag.code = e.reasonCode; }
  return diag;
}

// ─── Syntax check ────────────────────────────────────────────────────────────
// Wrap content in `void (\n<content>\n)` so that:
//   • anonymous function expressions are valid  → function(a,b){} no longer errors
//   • structural errors (missing ), }) etc.) are correctly located

function checkJsSyntax(document: vscode.TextDocument, block: CdataBlock): vscode.Diagnostic[] {
  if (!block.content.trim()) { return []; }

  // Wrapper adds exactly 1 line before user code
  const wrapped     = `void (\n${block.content}\n)`;
  const lineOffset  = 1; // we prepended 1 line

  let ast: BabelFile;
  try {
    ast = babelParser.parse(wrapped, {
      sourceType: "script",
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowSuperOutsideMethod: true,
      allowUndeclaredExports: true,
      errorRecovery: true,  // collect ALL errors, not just the first
      plugins: ["jsx"],
    }) as BabelFile;
  } catch (raw: unknown) {
    const e = raw as BabelError;
    outputChannel.appendLine(`[HARD ERR] ${e.message}`);
    const d = makeDiagnostic(document, block, e, lineOffset);
    return d ? [d] : [];
  }

  const errors: BabelError[] = ast.errors ?? [];
  outputChannel.appendLine(`[LINT] block@${block.innerStart} — ${errors.length} error(s)`);

  const diags: vscode.Diagnostic[] = [];
  for (const e of errors) {
    outputChannel.appendLine(`  → ${e.reasonCode ?? ""} ${e.message} at ${JSON.stringify(e.loc)}`);
    const d = makeDiagnostic(document, block, e, lineOffset);
    if (d) { diags.push(d); }
  }
  return diags;
}

// ─── Lint document ───────────────────────────────────────────────────────────

function lintDocument(document: vscode.TextDocument): void {
  if (!isSupported(document)) { return; }
  const blocks = findCdataBlocks(document.getText());
  outputChannel.appendLine(`[LINT] ${document.fileName} — ${blocks.length} CDATA block(s)`);
  const diags: vscode.Diagnostic[] = [];
  for (const b of blocks) { diags.push(...checkJsSyntax(document, b)); }
  diagnosticCollection.set(document.uri, diags);
  outputChannel.appendLine(`[LINT] ${diags.length} total diagnostic(s)`);
}

// ─── Activate ────────────────────────────────────────────────────────────────

export function activate(context: vscode.ExtensionContext): void {
  try {
    outputChannel = vscode.window.createOutputChannel("CDATA Formatter");
    context.subscriptions.push(outputChannel);
    outputChannel.appendLine("✅ CDATA Formatter activated");
    outputChannel.appendLine(`@babel/parser: ${typeof babelParser.parse}`);

    diagnosticCollection = vscode.languages.createDiagnosticCollection("cdataFormatter");
    context.subscriptions.push(diagnosticCollection);

    let debounce: ReturnType<typeof setTimeout>;

    context.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (isSupported(doc)) {
          outputChannel.appendLine(`[OPEN] ${doc.fileName} lang=${doc.languageId}`);
          lintDocument(doc);
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (!isSupported(document)) { return; }
        clearTimeout(debounce);
        debounce = setTimeout(() => lintDocument(document), 300);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => diagnosticCollection.delete(doc.uri)),
      vscode.commands.registerCommand("cdataFormatter.formatNow", async () => {
        const ed = vscode.window.activeTextEditor;
        if (!ed || !isSupported(ed.document)) {
          vscode.window.showWarningMessage("Open an XML/CDATA file first."); return;
        }
        lintDocument(ed.document);
        vscode.window.showInformationMessage("CDATA validation complete.");
      })
    );

    vscode.workspace.textDocuments.filter(isSupported).forEach((doc) => {
      outputChannel.appendLine(`[INIT] ${doc.fileName}`);
      lintDocument(doc);
    });

  } catch (err) {
    vscode.window.showErrorMessage(`CDATA Formatter failed to activate: ${err}`);
    outputChannel?.appendLine(`[CRASH] ${err}`);
  }
}

export function deactivate(): void {
  diagnosticCollection?.clear();
  diagnosticCollection?.dispose();
}
