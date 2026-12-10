import assert from "node:assert/strict";
import fs from "node:fs";
import { createProtocolConnection } from "vscode-languageserver-protocol/node";

const connection = createProtocolConnection(process.stdin, process.stdout);
const documents = new Map();
const range = { start: { line: 0, character: 1 }, end: { line: 0, character: 7 } };
let options;
let rootUri;
const trace = (event) => fs.appendFileSync(options.trace, JSON.stringify({ event, rootUri, pid: process.pid }) + "\n");
const symbol = (name, uri) => ({ name, kind: 12, uri, range, selectionRange: range });

connection.onRequest("initialize", (params) => {
  options = params.initializationOptions;
  rootUri = params.rootUri;
  assert.deepEqual(params.capabilities.general.positionEncodings, ["utf-16"]);
  trace("initialize");
  return {
    capabilities: {
      textDocumentSync: { openClose: true, change: 2 },
      definitionProvider: true,
      referencesProvider: true,
      hoverProvider: true,
      documentSymbolProvider: true,
      workspaceSymbolProvider: true,
      implementationProvider: true,
      callHierarchyProvider: true,
    },
  };
});
const publishDiagnostics = (uri, text, version) => {
  const diagnostics = [];
  const lines = text.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    const col = lines[i].indexOf("DIAG_ERROR");
    if (col !== -1) {
      diagnostics.push({
        range: { start: { line: i, character: col }, end: { line: i, character: col + 10 } },
        severity: 1,
        source: "fixture-lsp",
        code: "E001",
        message: "Fixture diagnostic error",
      });
    }
  }
  if (text.includes("STALE_VERSION_FIRST") && version > 1) {
    connection.sendNotification("textDocument/publishDiagnostics", {
      uri,
      version: version - 1,
      diagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          severity: 1,
          source: "fixture-lsp",
          code: "STALE",
          message: "Stale diagnostic from previous version",
        },
      ],
    });
    setTimeout(() => {
      connection.sendNotification("textDocument/publishDiagnostics", { uri, version, diagnostics });
    }, 20);
    return;
  }
  connection.sendNotification("textDocument/publishDiagnostics", { uri, version, diagnostics });
};

connection.onNotification("textDocument/didOpen", ({ textDocument }) => {
  assert.ok(!documents.has(textDocument.uri));
  documents.set(textDocument.uri, textDocument);
  trace("open");
  publishDiagnostics(textDocument.uri, textDocument.text, textDocument.version);
});
connection.onNotification("textDocument/didChange", ({ textDocument, contentChanges }) => {
  const previous = documents.get(textDocument.uri);
  const oldLines = previous.text.split(/\r\n|\n|\r/);
  assert.equal(textDocument.version, previous.version + 1);
  assert.deepEqual(contentChanges[0].range, {
    start: { line: 0, character: 0 },
    end: { line: oldLines.length - 1, character: oldLines.at(-1).length },
  });
  documents.set(textDocument.uri, { ...textDocument, text: contentChanges[0].text });
  trace("change");
  publishDiagnostics(textDocument.uri, contentChanges[0].text, textDocument.version);
});
connection.onNotification("textDocument/didClose", ({ textDocument }) => {
  documents.delete(textDocument.uri);
});
connection.onRequest("textDocument/definition", ({ textDocument }) => {
  assert.ok(documents.has(textDocument.uri));
  return { uri: options.sharedUri, range };
});
connection.onRequest("textDocument/references", ({ context }) => {
  assert.equal(context.includeDeclaration, true);
  return [options.sharedUri, options.deniedUri, options.outsideUri].map((uri) => ({ uri, range }));
});
connection.onRequest("textDocument/hover", async ({ textDocument, position }) => {
  const [settings] = await connection.sendRequest("workspace/configuration", { items: [{ section: "fixture" }] });
  const edit = await connection.sendRequest("workspace/applyEdit", { edit: {} });
  const document = documents.get(textDocument.uri);
  return { contents: `${position.line}:${position.character} v${document.version} ${settings.mode} edit=${edit.applied}\n${document.text}` };
});
connection.onRequest("textDocument/documentSymbol", () => [
  { name: "parent", kind: 5, range, selectionRange: range,
    children: [{ name: "method", kind: 6, range, selectionRange: range }] },
]);
connection.onRequest("workspace/symbol", ({ query }) => {
  if (query === "fixture-exit") process.exit(23);
  return [{ name: query, kind: 12, location: { uri: options.sharedUri, range } }];
});
connection.onRequest("textDocument/implementation", () => [
  { targetUri: options.sharedUri, targetRange: range, targetSelectionRange: range },
]);
connection.onRequest("textDocument/prepareCallHierarchy", () => [
  { ...symbol("entry", options.sharedUri), data: { opaque: true } },
]);
for (const [direction, field] of [["incomingCalls", "from"], ["outgoingCalls", "to"]]) {
  connection.onRequest(`callHierarchy/${direction}`, ({ item }) => {
    assert.deepEqual(item.data, { opaque: true });
    return [{ [field]: symbol(direction, options.sharedUri), fromRanges: [range] }];
  });
}
connection.onRequest("shutdown", () => { trace("shutdown"); return null; });
connection.onNotification("exit", () => { trace("exit"); process.exit(0); });
connection.listen();
