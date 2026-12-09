"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ExcelJS = require("exceljs");

const search = require("../src/search");
const updater = require("../src/updater");

describe("Updater TXT & XLSX Tests", () => {
  let tmpDir;
  let dbPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tuss64-updater-"));
    dbPath = path.join(tmpDir, "tuss64.db");
    updater.initDatabase(dbPath);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inspects and updates a TXT table while preserving other tables", async () => {
    const tab18Path = path.join(tmpDir, "Tab_18.txt");
    const tab20Path = path.join(tmpDir, "Tab_20.txt");

    fs.writeFileSync(
      tab18Path,
      "Cabecalho ANS\n" +
        "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n" +
        "18\t60000015\tConsolidado\t01\tDiária de Enfermaria\t01/01/2020\t\t\n",
      "utf8"
    );

    fs.writeFileSync(
      tab20Path,
      "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n" +
        "20\t90000001\tIndividualizado\t02\tDipirona Sódica\t01/01/2021\t\t\n",
      "utf8"
    );

    const info18 = await updater.inspectFile(tab18Path);
    assert.equal(info18.table_no, "18");

    await updater.updateDatabaseTables(dbPath, [tab18Path, tab20Path]);
    let status = updater.getDatabaseStatus(dbPath);
    assert.equal(status.total_rows, 2);
    assert.equal(status.tables["18"].count, 1);
    assert.equal(status.tables["20"].count, 1);

    // Atualiza apenas Tabela 18 e garante que Tabela 20 permanece intacta
    fs.writeFileSync(
      tab18Path,
      "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n" +
        "18\t60000099\tIndividualizado\t01\tTaxa de Sala Cirúrgica\t01/01/2025\t\t\n" +
        "18\t60000100\tConsolidado\t01\tOxigênio Medicinal\t01/01/2025\t\t\n",
      "utf8"
    );

    await updater.updateDatabaseTables(dbPath, [tab18Path]);
    status = updater.getDatabaseStatus(dbPath);
    assert.equal(status.total_rows, 3);
    assert.equal(status.tables["18"].count, 2);
    assert.equal(status.tables["20"].count, 1);

    const found = search.searchRows(dbPath, { q: "cirurgica" });
    assert.equal(found.count, 1);
    assert.equal(found.results[0]["Código TUSS"], "60000099");
  });

  it("inspects and imports an XLSX spreadsheet including date formatting", async () => {
    const xlsxPath = path.join(tmpDir, "Tab_22_ANS.xlsx");
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Capa").addRow(["Arquivo oficial ANS"]);
    const ws = wb.addWorksheet("Tabela 22");
    ws.addRow([
      "Terminologia",
      "Código TUSS",
      "Forma de envio",
      "Código do grupo",
      "Descrição do grupo",
      "Data de início de vigência",
      "Data de fim de vigência",
      "Data de fim de implantação",
    ]);
    ws.addRow(["22", "70000018", "Individualizado", "03", "Prótese Ortopédica", new Date(Date.UTC(2024, 4, 15)), "", ""]);
    await wb.xlsx.writeFile(xlsxPath);

    const info = await updater.inspectFile(xlsxPath);
    assert.equal(info.table_no, "22");
    assert.equal(info.is_xlsx, true);

    await updater.updateDatabaseTables(dbPath, [xlsxPath]);
    const res = search.searchBatch(dbPath, "70000018");
    assert.equal(res.foundCodes, 1);
    assert.equal(res.results[0].Terminologia, "22");
    assert.equal(res.results[0]["Data de início de vigência"], "15/05/2024");
  });

  it("streams multi-sheet large Tabela 19 XLSX with low memory", async () => {
    const xlsxPath = path.join(tmpDir, "Tab_19_Multi.xlsx");
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Capa").addRow(["TUSS Tabela 19"]);

    const header = [
      "Terminologia",
      "Código TUSS",
      "Forma de envio",
      "Código do grupo",
      "Descrição do grupo",
      "Data de início de vigência",
      "Data de fim de vigência",
      "Data de fim de implantação",
    ];

    const ws1 = wb.addWorksheet("Parte 1");
    ws1.addRow(header);
    for (let i = 0; i < 2000; i += 1) {
      ws1.addRow(["19", String(19000000 + i), "Individualizado", "01", "Procedimento Parte 1", "01/01/2025", "", ""]);
    }

    const ws2 = wb.addWorksheet("Parte 2");
    ws2.addRow(header);
    for (let i = 0; i < 1500; i += 1) {
      ws2.addRow(["19", String(19500000 + i), "Consolidado", "02", "Procedimento Parte 2", "01/02/2025", "", ""]);
    }

    await wb.xlsx.writeFile(xlsxPath);

    const info = await updater.inspectFile(xlsxPath);
    assert.equal(info.table_no, "19");
    assert.equal(info.sheet_targets.length, 2);

    await updater.updateDatabaseTables(dbPath, [xlsxPath]);
    const status = updater.getDatabaseStatus(dbPath);
    assert.equal(status.tables["19"].count, 3500);

    const batch = search.searchBatch(dbPath, "19000000, 19501499");
    assert.equal(batch.foundCodes, 2);
  });

  it("supports append mode without overwriting existing rows of the same table", async () => {
    const part1Path = path.join(tmpDir, "Tab_19_1.txt");
    const part2Path = path.join(tmpDir, "Tab_19_2.txt");

    fs.writeFileSync(
      part1Path,
      "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n" +
        "19\t19000001\tIndividualizado\t01\tProcedimento Alfa\t01/01/2025\t\t\n",
      "utf8"
    );
    fs.writeFileSync(
      part2Path,
      "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n" +
        "19\t19000002\tConsolidado\t02\tProcedimento Beta\t01/01/2025\t\t\n",
      "utf8"
    );

    await updater.updateDatabaseTables(dbPath, [part1Path], null, { mode: "replace" });
    await updater.updateDatabaseTables(dbPath, [part2Path], null, { mode: "append" });

    const status = updater.getDatabaseStatus(dbPath);
    assert.equal(status.tables["19"].count, 2);
    assert.equal(status.tables["19"].files, "Tab_19_1.txt, Tab_19_2.txt");

    const foundAlfa = search.searchRows(dbPath, { q: "alfa" });
    const foundBeta = search.searchRows(dbPath, { q: "beta" });
    assert.equal(foundAlfa.count, 1);
    assert.equal(foundBeta.count, 1);
  });

  it("records update history with previous count, new count, diff, mode, and username", async () => {
    const filePath = path.join(tmpDir, "Tab_18.txt");
    const header =
      "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n";

    fs.writeFileSync(
      filePath,
      header +
        "18\t60000001\tConsolidado\t01\tItem 1\t01/01/2025\t\t\n" +
        "18\t60000002\tConsolidado\t01\tItem 2\t01/01/2025\t\t\n" +
        "18\t60000003\tConsolidado\t01\tItem 3\t01/01/2025\t\t\n",
      "utf8"
    );
    await updater.updateDatabaseTables(dbPath, [filePath], null, { mode: "replace", username: "douglas" });

    // Nova carga com menos 1 item (item descontinuado)
    fs.writeFileSync(
      filePath,
      header +
        "18\t60000001\tConsolidado\t01\tItem 1\t01/01/2025\t\t\n" +
        "18\t60000002\tConsolidado\t01\tItem 2\t01/01/2025\t\t\n",
      "utf8"
    );
    await updater.updateDatabaseTables(dbPath, [filePath], null, { mode: "replace", username: "admin" });

    const history = updater.getUpdateHistory(dbPath, 10);
    assert.equal(history.length, 2);

    // Mais recente primeiro (3 -> 2, diff -1)
    assert.equal(history[0].table_no, "18");
    assert.equal(history[0].previous_count, 3);
    assert.equal(history[0].new_count, 2);
    assert.equal(history[0].diff, -1);
    assert.equal(history[0].username, "admin");

    // Primeira carga (0 -> 3, diff +3)
    assert.equal(history[1].previous_count, 0);
    assert.equal(history[1].new_count, 3);
    assert.equal(history[1].diff, 3);
    assert.equal(history[1].username, "douglas");

    const status = updater.getDatabaseStatus(dbPath);
    assert.equal(status.tables["18"].last_diff, -1);
  });
});
