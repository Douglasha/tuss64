"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const search = require("../src/search");
const updater = require("../src/updater");

describe("Search & Batch Tests", () => {
  let tmpDir;
  let dbPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tuss64-search-"));
    dbPath = path.join(tmpDir, "tuss64.db");
    updater.initDatabase(dbPath);

    const db = updater.connectDb(dbPath);
    try {
      const insert = db.prepare(
        "insert into rows (file, table_no, code, send_form, group_desc, search_text) values (?, ?, ?, ?, ?, ?)"
      );
      db.exec("BEGIN");
      for (let i = 0; i < 650; i += 1) {
        const code = String(10000000 + i);
        insert.run("Tab_19_1.txt", "19", code, "Individualizado", "Procedimento teste", `19 ${code} individualizado procedimento teste`);
      }
      insert.run("Tab_18.txt", "18", "00123456", "Consolidado", "Diaria enfermaria", "18 00123456 consolidado diaria enfermaria");
      insert.run("Tab_20.txt", "20", "10000000", "Consolidado", "Medicamento especial", "20 10000000 consolidado medicamento especial");
      db.exec("insert into rows_fts(rowid, search_text) select id, search_text from rows");
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("extracts codes from messy text, deduplicates, preserves order and leading zeros", () => {
    const result = search.searchBatch(
      dbPath,
      "| Sem envio: 00123456, 10000000, 1903205037 | null |\n" +
        "| :--- | inválida: 10000000 | 09/09/2026 | abc12345678 | 12345678901 |"
    );
    assert.deepEqual(result.codes, ["00123456", "10000000", "1903205037"]);
    assert.deepEqual(result.missing, ["1903205037"]);
    assert.equal(result.foundCodes, 2);
    assert.equal(result.count, 3);
    assert.equal(result.results[0]["Código TUSS"], "00123456");
  });

  it("applies table and send_form filters on batch search", () => {
    const result = search.searchBatch(dbPath, "00123456, 10000000", { table: "20", form: "Consolidado" });
    assert.equal(result.foundCodes, 1);
    assert.equal(result.count, 1);
    assert.deepEqual(result.missing, ["00123456"]);
    assert.equal(result.results[0].Terminologia, "20");
    assert.equal(result.results[0]["Código TUSS"], "10000000");
  });

  it("switches automatically between batch and text in unified search", () => {
    const batchRes = search.searchUnified(dbPath, { text: "00123456, 10000000", mode: "auto" });
    assert.equal(batchRes.mode, "batch");
    assert.equal(batchRes.foundCodes, 2);

    const textRes = search.searchUnified(dbPath, { text: "medicamento", mode: "auto" });
    assert.equal(textRes.mode, "text");
    assert.equal(textRes.count, 1);
    assert.equal(textRes.results[0]["Código TUSS"], "10000000");

    const filterOnlyRes = search.searchUnified(dbPath, { text: "", table: "18", form: "Consolidado", mode: "auto" });
    assert.equal(filterOnlyRes.mode, "text");
    assert.equal(filterOnlyRes.count, 1);
    assert.equal(filterOnlyRes.results[0]["Código TUSS"], "00123456");

    const forcedTextRes = search.searchUnified(dbPath, { text: "00123456", mode: "text" });
    assert.equal(forcedTextRes.mode, "text");
    assert.equal(forcedTextRes.count, 1);
  });

  it("handles large batches (>500 codes) completely", () => {
    const text = Array.from({ length: 650 }, (_, i) => String(10000000 + i)).join(", ");
    const result = search.searchBatch(dbPath, text);
    assert.equal(result.foundCodes, 650);
    assert.equal(result.count, 651);
    assert.deepEqual(result.missing, []);
    assert.equal(result.limited, false);
  });

  it("rejects empty, invalid, and excessive (>5000) batch inputs", () => {
    const excessive = Array.from({ length: 5001 }, (_, i) => String(10000000 + i)).join(" ");
    for (const input of ["", "null | sem códigos 123", excessive]) {
      assert.throws(() => search.searchBatch(dbPath, input));
    }
  });
});
