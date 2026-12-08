"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const ExcelJS = require("exceljs");

const TABLE_NAMES = {
  "18": "Diárias, taxas e gases medicinais",
  "19": "Procedimentos médicos",
  "20": "Medicamentos",
  "22": "Materiais e OPME",
};

const BATCH_YIELD_SIZE = 5000;

function normalize(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

function nowStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function stripQuotes(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed.replace(/^"+|"+$/g, "").trim();
}

function formatExcelDate(val) {
  if (val === null || val === undefined || val === "") return "";
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(val.getUTCDate())}/${pad(val.getUTCMonth() + 1)}/${val.getUTCFullYear()}`;
  }
  if (typeof val === "number" && val >= 32874 && val <= 73050 && Number.isInteger(val)) {
    const epoch = Date.UTC(1899, 11, 30);
    const d = new Date(epoch + val * 86400000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  }
  if (typeof val === "string") {
    const num = Number(val);
    if (!Number.isNaN(num) && num >= 32874 && num <= 73050 && Number.isInteger(num)) {
      return formatExcelDate(num);
    }
    return val.trim();
  }
  return String(val).trim();
}

function cellToString(val) {
  if (val === null || val === undefined) return "";
  if (val instanceof Date) return formatExcelDate(val);
  if (typeof val === "object") {
    if (Array.isArray(val.richText)) {
      return val.richText.map((part) => part.text || "").join("").trim();
    }
    if (val.text !== undefined) return String(val.text).trim();
    if (val.result !== undefined) return cellToString(val.result);
  }
  return String(val).trim();
}

function detectFileEncoding(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(65536);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const slice = buf.subarray(0, bytesRead);
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(slice);
      return "utf-8";
    } catch {
      return "windows-1252";
    }
  } finally {
    fs.closeSync(fd);
  }
}

function findHeader(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const parts = lines[i].replace(/\r?\n$/, "").split("\t").map(stripQuotes);
    if (parts.length > 0 && normalize(parts[0]) === "terminologia") {
      return { headerIndex: i, header: parts };
    }
  }
  return { headerIndex: -1, header: [] };
}

function connectDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: 30000 });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 15000;");
  return db;
}

function initDatabase(dbPath, legacyDbPath = null) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  if (!fs.existsSync(dbPath) && legacyDbPath && fs.existsSync(legacyDbPath)) {
    try {
      fs.copyFileSync(legacyDbPath, dbPath);
    } catch {
      // Ignore copy failure and create fresh DB
    }
  }

  const db = connectDb(dbPath);
  try {
    db.exec(`
      create table if not exists meta (
        key text primary key,
        value text not null
      );

      create table if not exists rows (
        id integer primary key,
        file text not null,
        table_no text,
        code text,
        send_form text,
        group_code text,
        group_desc text,
        start_date text,
        end_date text,
        implant_end_date text,
        search_text text not null
      );

      create virtual table if not exists rows_fts using fts5(
        search_text,
        content='rows',
        content_rowid='id',
        tokenize='unicode61 remove_diacritics 2'
      );

      create index if not exists idx_rows_code on rows(code);
      create index if not exists idx_rows_table on rows(table_no);
      create index if not exists idx_rows_form on rows(send_form);
      create index if not exists idx_rows_file on rows(file);
    `);
  } finally {
    db.close();
  }
}

function getDatabaseStatus(dbPath) {
  if (!fs.existsSync(dbPath)) {
    const tables = {};
    for (const [num, name] of Object.entries(TABLE_NAMES)) {
      tables[num] = { name, count: 0, last_update: null, files: null };
    }
    return { ready: false, total_rows: 0, tables, last_update: null };
  }

  const db = connectDb(dbPath);
  try {
    const countsRows = db.prepare("select table_no, count(*) as cnt from rows group by table_no").all();
    const countsByTable = {};
    for (const row of countsRows) {
      countsByTable[row.table_no] = Number(row.cnt);
    }

    const metaRows = db.prepare("select key, value from meta").all();
    const meta = {};
    for (const row of metaRows) {
      meta[row.key] = row.value;
    }

    const tables = {};
    let totalRows = 0;
    for (const [num, name] of Object.entries(TABLE_NAMES)) {
      const count = countsByTable[num] || 0;
      totalRows += count;
      tables[num] = {
        name,
        count,
        last_update: meta[`table_${num}_updated_at`] || null,
        files: meta[`table_${num}_files`] || null,
      };
    }

    return {
      ready: totalRows > 0,
      total_rows: totalRows,
      tables,
      last_update: meta.last_updated_at || null,
    };
  } finally {
    db.close();
  }
}

async function* readTextLines(filePath, encoding) {
  const decoder = new TextDecoder(encoding);
  let carry = "";
  const stream = fs.createReadStream(filePath, { highWaterMark: 65536 });

  for await (const chunk of stream) {
    carry += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = carry.indexOf("\n")) !== -1) {
      yield carry.slice(0, idx).replace(/\r$/, "");
      carry = carry.slice(idx + 1);
    }
  }
  carry += decoder.decode();
  if (carry.length > 0) {
    yield carry.replace(/\r$/, "");
  }
}

async function inspectXlsx(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error(`Arquivo vazio ou inexistente: ${path.basename(filePath)}`);
  }

  let targetSheetName = null;
  let detectedTableNo = null;
  let detectedHeader = null;
  let firstNonCapaSheet = null;
  let firstSheet = null;

  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);

    for (const worksheet of workbook.worksheets) {
      const sheetName = worksheet.name || "";
      if (!firstSheet) firstSheet = sheetName;
      if (workbook.worksheets.length > 1 && normalize(sheetName) === "capa") {
        continue;
      }
      if (!firstNonCapaSheet) firstNonCapaSheet = sheetName;

      let header = null;
      let tableNo = null;
      let scannedRows = 0;

      for (let r = 1; r <= Math.min(worksheet.rowCount, 200); r += 1) {
        scannedRows += 1;
        const row = worksheet.getRow(r);
        const rawVals = row.values || [];
        const vals = [];
        for (let col = 1; col < rawVals.length; col += 1) {
          vals.push(cellToString(rawVals[col]));
        }

        if (!header) {
          if (vals[0] && normalize(vals[0]).startsWith("terminologia")) {
            header = vals;
          }
        } else if (vals.some(Boolean) && vals[0]) {
          const candidate = vals[0].trim();
          if (TABLE_NAMES[candidate]) {
            tableNo = candidate;
            break;
          }
        }
        if (scannedRows >= 200) break;
      }

      if (header && tableNo) {
        targetSheetName = sheetName;
        detectedHeader = header;
        detectedTableNo = tableNo;
        break;
      }
    }
  } catch (err) {
    throw new Error(`Arquivo Excel inválido ou corrompido: '${path.basename(filePath)}' (${err.message}).`);
  }

  if (!detectedTableNo) {
    const match = path.basename(filePath).match(/(?:tab(?:ela)?_?)(18|19|20|22)\b/i);
    if (match && (firstNonCapaSheet || firstSheet)) {
      detectedTableNo = match[1];
      targetSheetName = firstNonCapaSheet || firstSheet;
      detectedHeader = [
        "Terminologia",
        "Código TUSS",
        "Forma de envio",
        "Código do grupo",
        "Descrição do grupo",
        "Data de início de vigência",
        "Data de fim de vigência",
        "Data de fim de implantação",
      ];
    }
  }

  if (!detectedTableNo || !TABLE_NAMES[detectedTableNo]) {
    throw new Error(`Não foi possível identificar a Tabela (18, 19, 20 ou 22) na planilha '${path.basename(filePath)}'.`);
  }

  return {
    file_name: path.basename(filePath),
    file_path: filePath,
    table_no: detectedTableNo,
    table_name: TABLE_NAMES[detectedTableNo],
    header: detectedHeader,
    sheet_name: targetSheetName,
    encoding: "utf-8",
    file_size: stat.size,
    is_xlsx: true,
  };
}

async function inspectFile(filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
    throw new Error(`Arquivo vazio ou inexistente: ${path.basename(filePath)}`);
  }

  if (path.extname(filePath).toLowerCase() === ".xlsx") {
    return inspectXlsx(filePath);
  }

  const stat = fs.statSync(filePath);
  const encoding = detectFileEncoding(filePath);
  const lines = [];
  let headerIndex = -1;
  let header = [];
  let detectedTableNo = null;
  let lineCount = 0;

  for await (const line of readTextLines(filePath, encoding)) {
    lineCount += 1;
    lines.push(line);

    if (headerIndex === -1) {
      const found = findHeader(lines);
      if (found.headerIndex >= 0) {
        headerIndex = found.headerIndex;
        header = found.header;
      }
    } else if (line.trim()) {
      const parts = line.split("\t").map(stripQuotes);
      if (parts[0] && TABLE_NAMES[parts[0]]) {
        detectedTableNo = parts[0];
        break;
      }
    }

    if (lineCount >= 150) break;
  }

  if (!detectedTableNo) {
    const match = path.basename(filePath).match(/(?:tab(?:ela)?_?)(18|19|20|22)\b/i);
    if (match) detectedTableNo = match[1];
  }

  if (!detectedTableNo || !TABLE_NAMES[detectedTableNo]) {
    throw new Error(
      `Não foi possível identificar a Tabela (18, 19, 20 ou 22) no arquivo '${path.basename(filePath)}'. Verifique se o arquivo segue o formato padrão da ANS com a coluna 'Terminologia'.`
    );
  }

  if (headerIndex === -1) {
    throw new Error(`Cabeçalho com a coluna 'Terminologia' não encontrado no arquivo '${path.basename(filePath)}'.`);
  }

  return {
    file_name: path.basename(filePath),
    file_path: filePath,
    table_no: detectedTableNo,
    table_name: TABLE_NAMES[detectedTableNo],
    header_index: headerIndex,
    header,
    encoding,
    file_size: stat.size,
    is_xlsx: false,
  };
}

async function* iterXlsxRows(info) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(info.file_path);

  const worksheet =
    (info.sheet_name && workbook.getWorksheet(info.sheet_name)) ||
    workbook.worksheets.find((ws) => normalize(ws.name) !== "capa") ||
    workbook.worksheets[0];

  if (!worksheet) return;

  let headerFound = false;
  for (let r = 1; r <= worksheet.rowCount; r += 1) {
    const row = worksheet.getRow(r);
    const rawVals = row.values || [];
    const vals = [];
    for (let col = 1; col < rawVals.length; col += 1) {
      vals.push(rawVals[col]);
    }

    const strVals = vals.map(cellToString);
    if (!headerFound) {
      if (strVals[0] && normalize(strVals[0]).startsWith("terminologia")) {
        headerFound = true;
      }
      continue;
    }

    if (!strVals.some(Boolean)) continue;

    const terminologia = strVals[0] || info.table_no;
    const code = strVals[1] || "";
    const sendForm = strVals[2] || "";
    const groupCode = strVals[3] || "";
    const groupDesc = strVals[4] || "";
    const startDate = formatExcelDate(vals[5]);
    const endDate = formatExcelDate(vals[6]);
    const implantEndDate = formatExcelDate(vals[7]);

    const raw = [
      info.file_name,
      terminologia,
      code,
      sendForm,
      groupCode,
      groupDesc,
      startDate,
      endDate,
      implantEndDate,
    ];
    raw.push(normalize(raw.join(" ")));
    yield raw;
  }
}

async function* iterFileRows(info) {
  if (info.is_xlsx) {
    yield* iterXlsxRows(info);
    return;
  }

  let lineIdx = -1;
  const header = info.header;

  // Map normalized header names for resilience against encoding differences
  const colIndex = {};
  header.forEach((colName, idx) => {
    colIndex[normalize(colName)] = idx;
  });

  const getCol = (parts, ...names) => {
    for (const name of names) {
      const idx = colIndex[normalize(name)];
      if (idx !== undefined && idx < parts.length) {
        return stripQuotes(parts[idx]);
      }
    }
    return "";
  };

  for await (const line of readTextLines(info.file_path, info.encoding)) {
    lineIdx += 1;
    if (lineIdx <= info.header_index) continue;
    if (!line.trim()) continue;

    const parts = line.split("\t").map(stripQuotes);
    const terminologia = getCol(parts, "Terminologia") || info.table_no;
    const code = getCol(parts, "Código TUSS", "Codigo TUSS");
    const sendForm = getCol(parts, "Forma de envio");
    const groupCode = getCol(parts, "Código do grupo", "Codigo do grupo");
    const groupDesc = getCol(parts, "Descrição do grupo", "Descricao do grupo");
    const startDate = getCol(parts, "Data de início de vigência", "Data de inicio de vigencia");
    const endDate = getCol(parts, "Data de fim de vigência", "Data de fim de vigencia");
    const implantEndDate = getCol(parts, "Data de fim de implantação", "Data de fim de implantacao");

    const raw = [
      info.file_name,
      terminologia,
      code,
      sendForm,
      groupCode,
      groupDesc,
      startDate,
      endDate,
      implantEndDate,
    ];
    raw.push(normalize(raw.join(" ")));
    yield raw;
  }
}

function cleanFiles(filePaths) {
  for (const p of filePaths) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        fs.unlinkSync(p);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

async function updateDatabaseTables(dbPath, filePaths, progressCb = null) {
  initDatabase(dbPath);

  if (progressCb) progressCb("Inspecionando arquivos enviados...", 0.05);

  const filesByTable = new Map();
  for (const p of filePaths) {
    const info = await inspectFile(p);
    if (!filesByTable.has(info.table_no)) {
      filesByTable.set(info.table_no, []);
    }
    filesByTable.get(info.table_no).push(info);
  }

  if (filesByTable.size === 0) {
    throw new Error("Nenhum arquivo válido para importação.");
  }

  const totalTables = filesByTable.size;
  const results = {};
  const timestamp = nowStr();

  const db = connectDb(dbPath);
  try {
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA cache_size = -64000;");

    const deleteFtsStmt = db.prepare(
      "insert into rows_fts(rows_fts, rowid, search_text) select 'delete', id, search_text from rows where table_no = ?"
    );
    const deleteRowsStmt = db.prepare("delete from rows where table_no = ?");
    const insertRowStmt = db.prepare(`
      insert into rows (
        file, table_no, code, send_form, group_code, group_desc,
        start_date, end_date, implant_end_date, search_text
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const indexFtsStmt = db.prepare(
      "insert into rows_fts(rowid, search_text) select id, search_text from rows where table_no = ?"
    );
    const upsertMetaStmt = db.prepare("insert or replace into meta (key, value) values (?, ?)");

    let tableIdx = 0;
    for (const [tableNo, fileInfos] of filesByTable.entries()) {
      const tableName = TABLE_NAMES[tableNo];
      const filenamesStr = fileInfos.map((i) => i.file_name).join(", ");
      const basePct = (tableIdx / totalTables) * 0.9 + 0.05;

      if (progressCb) {
        progressCb(`Removendo registros antigos da Tabela ${tableNo} (${tableName})...`, basePct);
      }

      db.exec("BEGIN");
      try {
        deleteFtsStmt.run(tableNo);
        deleteRowsStmt.run(tableNo);

        let insertedCount = 0;
        for (const info of fileInfos) {
          if (progressCb) {
            progressCb(`Importando ${info.file_name} para Tabela ${tableNo}...`, basePct);
          }
          for await (const rowValues of iterFileRows(info)) {
            insertRowStmt.run(...rowValues);
            insertedCount += 1;
            if (insertedCount % BATCH_YIELD_SIZE === 0) {
              await new Promise((resolve) => setImmediate(resolve));
            }
          }
        }

        if (progressCb) {
          progressCb(`Indexando busca da Tabela ${tableNo} (${insertedCount.toLocaleString("pt-BR")} registros)...`, basePct + 0.05);
        }

        indexFtsStmt.run(tableNo);

        upsertMetaStmt.run(`table_${tableNo}_updated_at`, timestamp);
        upsertMetaStmt.run(`table_${tableNo}_files`, filenamesStr);
        upsertMetaStmt.run(`table_${tableNo}_count`, String(insertedCount));
        upsertMetaStmt.run("last_updated_at", timestamp);

        db.exec("COMMIT");

        results[tableNo] = {
          name: tableName,
          count: insertedCount,
          files: filenamesStr,
          updated_at: timestamp,
        };
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }

      tableIdx += 1;
    }
  } finally {
    db.close();
  }

  if (progressCb) progressCb("Atualização finalizada com sucesso!", 1.0);

  return {
    success: true,
    updated_tables: results,
    last_update: timestamp,
  };
}

module.exports = {
  TABLE_NAMES,
  normalize,
  connectDb,
  initDatabase,
  getDatabaseStatus,
  inspectFile,
  iterFileRows,
  cleanFiles,
  updateDatabaseTables,
};
