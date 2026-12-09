"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { SaxesParser } = require("saxes");
const yauzl = require("yauzl");

const TABLE_NAMES = {
  "18": "Diárias, taxas e gases medicinais",
  "19": "Procedimentos médicos",
  "20": "Medicamentos",
  "22": "Materiais e OPME",
};

const BATCH_YIELD_SIZE = 5000;
const PROGRESS_ROW_INTERVAL = 25000;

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

function colToIdx(colStr) {
  let idx = 0;
  for (let i = 0; i < colStr.length; i += 1) {
    const code = colStr.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return Math.max(0, idx - 1);
}

function formatExcelDate(val) {
  if (val === null || val === undefined || val === "") return "";
  const str = String(val).trim();
  if (!str) return "";
  // ISO date string (e.g. 2024-05-15 or 2024-05-15T00:00:00.000Z)
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (isoMatch) {
    return `${isoMatch[3]}/${isoMatch[2]}/${isoMatch[1]}`;
  }
  const num = Number(str);
  if (!Number.isNaN(num) && num >= 32874 && num <= 73050 && Number.isInteger(num)) {
    const epoch = Date.UTC(1899, 11, 30);
    const d = new Date(epoch + num * 86400000);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  }
  return str;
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

      create table if not exists update_history (
        id integer primary key autoincrement,
        updated_at text not null,
        table_no text not null,
        mode text not null default 'replace',
        previous_count integer not null default 0,
        new_count integer not null default 0,
        diff integer not null default 0,
        inserted_count integer not null default 0,
        files text not null default '',
        username text not null default ''
      );

      create index if not exists idx_update_history_table on update_history(table_no, id desc);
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

    const lastDiffByTable = {};
    try {
      const historyRows = db.prepare(`
        select h.table_no, h.diff, h.previous_count, h.new_count
        from update_history h
        inner join (
          select table_no, max(id) as max_id
          from update_history
          group by table_no
        ) latest on latest.max_id = h.id
      `).all();
      for (const h of historyRows) {
        lastDiffByTable[h.table_no] = {
          diff: Number(h.diff),
          previous_count: Number(h.previous_count),
          new_count: Number(h.new_count),
        };
      }
    } catch {
      // Base antiga sem tabela update_history ainda
    }

    const tables = {};
    let totalRows = 0;
    for (const [num, name] of Object.entries(TABLE_NAMES)) {
      const count = countsByTable[num] || 0;
      totalRows += count;
      const lastChange = lastDiffByTable[num] || null;
      tables[num] = {
        name,
        count,
        last_update: meta[`table_${num}_updated_at`] || null,
        files: meta[`table_${num}_files`] || null,
        last_diff: lastChange ? lastChange.diff : null,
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

function getUpdateHistory(dbPath, limit = 50) {
  initDatabase(dbPath);
  const safeLimit = Math.max(1, Math.min(Number.parseInt(String(limit || 50), 10) || 50, 200));
  const db = connectDb(dbPath);
  try {
    const rows = db.prepare(`
      select id, updated_at, table_no, mode, previous_count, new_count, diff, inserted_count, files, username
      from update_history
      order by id desc
      limit ?
    `).all(safeLimit);

    return rows.map((row) => ({
      id: Number(row.id),
      updated_at: row.updated_at,
      table_no: row.table_no,
      table_name: TABLE_NAMES[row.table_no] || `Tabela ${row.table_no}`,
      mode: row.mode || "replace",
      previous_count: Number(row.previous_count),
      new_count: Number(row.new_count),
      diff: Number(row.diff),
      inserted_count: Number(row.inserted_count),
      files: row.files || "",
      username: row.username || "",
    }));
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

// ==================== Streaming XLSX (yauzl + saxes) ====================

function openZipEntries(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err) return reject(err);
      const entries = new Map();
      const lowerEntries = new Map();

      zipfile.on("entry", (entry) => {
        const key = entry.fileName.replace(/\\/g, "/").replace(/^\/+/, "");
        entries.set(key, entry);
        lowerEntries.set(key.toLowerCase(), entry);
        zipfile.readEntry();
      });

      zipfile.on("end", () => resolve({ zipfile, entries, lowerEntries }));
      zipfile.on("error", (zErr) => {
        try {
          zipfile.close();
        } catch {
          // ignore
        }
        reject(zErr);
      });

      zipfile.readEntry();
    });
  });
}

function findZipEntry(zipCtx, entryPath) {
  const clean = String(entryPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  return zipCtx.entries.get(clean) || zipCtx.lowerEntries.get(clean.toLowerCase()) || null;
}

function openEntryStream(zipfile, entry) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err) return reject(err);
      resolve(stream);
    });
  });
}

async function readEntryText(zipfile, entry) {
  const stream = await openEntryStream(zipfile, entry);
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function localName(tagName) {
  const idx = tagName.indexOf(":");
  return idx === -1 ? tagName : tagName.slice(idx + 1);
}

async function readXlsxSheets(zipCtx) {
  const wbEntry = findZipEntry(zipCtx, "xl/workbook.xml");
  const relsEntry = findZipEntry(zipCtx, "xl/_rels/workbook.xml.rels");
  if (!wbEntry || !relsEntry) {
    throw new Error("Estrutura XML de planilha Excel inválida (workbook.xml ausente).");
  }

  const [wbXml, relsXml] = await Promise.all([
    readEntryText(zipCtx.zipfile, wbEntry),
    readEntryText(zipCtx.zipfile, relsEntry),
  ]);

  const relMap = new Map();
  const relParser = new SaxesParser({ xmlns: false });
  relParser.on("opentag", (node) => {
    if (localName(node.name) === "Relationship") {
      const id = node.attributes.Id;
      const target = node.attributes.Target;
      if (id && target) relMap.set(id, target);
    }
  });
  relParser.write(relsXml).close();

  const sheets = [];
  const wbParser = new SaxesParser({ xmlns: false });
  wbParser.on("opentag", (node) => {
    if (localName(node.name) === "sheet") {
      const name = node.attributes.name || "";
      const rid = node.attributes["r:id"] || node.attributes.id || "";
      const rawTarget = relMap.get(rid);
      if (rawTarget) {
        let normalizedTarget = rawTarget.replace(/\\/g, "/");
        if (normalizedTarget.startsWith("/")) {
          normalizedTarget = normalizedTarget.replace(/^\/+/, "");
        } else if (!normalizedTarget.toLowerCase().startsWith("xl/")) {
          normalizedTarget = path.posix.normalize(`xl/${normalizedTarget}`);
        }
        sheets.push({ name, target: normalizedTarget });
      }
    }
  });
  wbParser.write(wbXml).close();

  return sheets;
}

async function readSharedStrings(zipCtx, neededIndices = null) {
  const entry = findZipEntry(zipCtx, "xl/sharedStrings.xml");
  if (!entry) {
    return neededIndices ? new Map() : [];
  }

  let maxNeeded = -1;
  if (neededIndices) {
    if (neededIndices.size === 0) return new Map();
    for (const idx of neededIndices) {
      if (idx > maxNeeded) maxNeeded = idx;
    }
  }

  const result = neededIndices ? new Map() : [];
  const stream = await openEntryStream(zipCtx.zipfile, entry);
  const decoder = new TextDecoder("utf-8");
  const parser = new SaxesParser({ xmlns: false });

  let inSi = false;
  let inT = false;
  let inRPh = false;
  let currentIndex = 0;
  let currentText = "";
  let stopEarly = false;

  parser.on("opentag", (node) => {
    const name = localName(node.name);
    if (name === "si") {
      inSi = true;
      currentText = "";
    } else if (inSi && name === "rPh") {
      inRPh = true;
    } else if (inSi && !inRPh && name === "t") {
      inT = true;
    }
  });

  parser.on("text", (text) => {
    if (inSi && inT && !inRPh) {
      currentText += text;
    }
  });

  parser.on("closetag", (node) => {
    const name = localName(node.name);
    if (name === "t") {
      inT = false;
    } else if (name === "rPh") {
      inRPh = false;
    } else if (name === "si") {
      if (neededIndices) {
        if (neededIndices.has(currentIndex)) {
          result.set(currentIndex, currentText);
        }
        if (result.size >= neededIndices.size || currentIndex >= maxNeeded) {
          stopEarly = true;
        }
      } else {
        result.push(currentText);
      }
      currentIndex += 1;
      inSi = false;
      currentText = "";
    }
  });

  try {
    for await (const chunk of stream) {
      parser.write(decoder.decode(chunk, { stream: true }));
      if (stopEarly) {
        stream.destroy();
        break;
      }
    }
    if (!stopEarly) {
      const tail = decoder.decode();
      if (tail) parser.write(tail);
      parser.close();
    }
  } catch (err) {
    if (!stopEarly) throw err;
  }

  return result;
}

/**
 * Streams worksheet rows one-by-one using constant memory.
 * If sharedStrings is null, shared-string cells are returned as `{ sstIdx: number }`
 * so inspectXlsx can resolve only the tiny set of strings used in the first 200 rows.
 */
async function* streamWorksheetRows(zipfile, entry, sharedStrings = null, maxRows = Infinity) {
  const stream = await openEntryStream(zipfile, entry);
  const decoder = new TextDecoder("utf-8");
  const parser = new SaxesParser({ xmlns: false });

  const pendingRows = [];
  let inRow = false;
  let inCell = false;
  let inValue = false;
  let inInlineStr = false;
  let inInlineT = false;

  let rowCells = [];
  let currentColIdx = -1;
  let currentCellType = "";
  let currentCellVal = "";

  parser.on("opentag", (node) => {
    const name = localName(node.name);
    if (name === "row") {
      inRow = true;
      rowCells = [];
      currentColIdx = -1;
    } else if (inRow && name === "c") {
      inCell = true;
      currentCellType = node.attributes.t || "";
      currentCellVal = "";
      const ref = node.attributes.r || "";
      if (ref) {
        const letters = ref.replace(/[^A-Za-z]/g, "");
        currentColIdx = letters ? colToIdx(letters) : currentColIdx + 1;
      } else {
        currentColIdx += 1;
      }
    } else if (inCell && name === "v") {
      inValue = true;
    } else if (inCell && name === "is") {
      inInlineStr = true;
    } else if (inInlineStr && name === "t") {
      inInlineT = true;
    }
  });

  parser.on("text", (text) => {
    if (inValue || inInlineT) {
      currentCellVal += text;
    }
  });

  parser.on("closetag", (node) => {
    const name = localName(node.name);
    if (name === "v") {
      inValue = false;
    } else if (name === "t" && inInlineStr) {
      inInlineT = false;
    } else if (name === "is") {
      inInlineStr = false;
    } else if (name === "c" && inCell) {
      let resolved = currentCellVal.trim();
      if (currentCellType === "s") {
        const idx = Number.parseInt(resolved, 10);
        if (!Number.isNaN(idx)) {
          if (sharedStrings === null) {
            resolved = { sstIdx: idx };
          } else if (sharedStrings instanceof Map) {
            resolved = (sharedStrings.get(idx) ?? "").trim();
          } else if (Array.isArray(sharedStrings)) {
            resolved = (sharedStrings[idx] ?? "").trim();
          }
        }
      }
      if (currentColIdx >= 0) {
        rowCells[currentColIdx] = resolved;
      }
      inCell = false;
      currentCellType = "";
      currentCellVal = "";
    } else if (name === "row" && inRow) {
      inRow = false;
      pendingRows.push(rowCells);
      rowCells = [];
    }
  });

  let yielded = 0;
  let destroyedEarly = false;

  try {
    for await (const chunk of stream) {
      parser.write(decoder.decode(chunk, { stream: true }));
      while (pendingRows.length > 0) {
        yield pendingRows.shift();
        yielded += 1;
        if (yielded >= maxRows) {
          destroyedEarly = true;
          stream.destroy();
          return;
        }
      }
    }
    const tail = decoder.decode();
    if (tail) parser.write(tail);
    parser.close();
    while (pendingRows.length > 0) {
      yield pendingRows.shift();
      yielded += 1;
      if (yielded >= maxRows) return;
    }
  } catch (err) {
    if (!destroyedEarly) throw err;
  }
}

function resolveRawCell(cell, sstMap) {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "object" && typeof cell.sstIdx === "number") {
    return (sstMap.get(cell.sstIdx) ?? "").trim();
  }
  return String(cell).trim();
}

async function inspectXlsx(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size === 0) {
    throw new Error(`Arquivo vazio ou inexistente: ${path.basename(filePath)}`);
  }

  let zipCtx = null;
  try {
    zipCtx = await openZipEntries(filePath);
    const sheets = await readXlsxSheets(zipCtx);
    if (sheets.length === 0) {
      throw new Error("Nenhuma aba encontrada na planilha.");
    }

    const candidateSheets =
      sheets.length > 1 ? sheets.filter((s) => normalize(s.name) !== "capa") : sheets;
    const sheetsToScan = candidateSheets.length > 0 ? candidateSheets : sheets;

    // 1. Lê no máximo as primeiras 200 linhas de cada aba candidata e coleta os índices de sharedStrings necessários
    const sampledSheets = [];
    const neededSstIndices = new Set();

    for (const sheet of sheetsToScan) {
      const entry = findZipEntry(zipCtx, sheet.target);
      if (!entry) continue;

      const rawRows = [];
      for await (const row of streamWorksheetRows(zipCtx.zipfile, entry, null, 200)) {
        rawRows.push(row);
        for (const cell of row) {
          if (cell && typeof cell === "object" && typeof cell.sstIdx === "number") {
            neededSstIndices.add(cell.sstIdx);
          }
        }
      }
      sampledSheets.push({ ...sheet, rawRows });
    }

    // 2. Lê apenas os poucos índices necessários do sharedStrings.xml (constante em memória)
    const sstMap = await readSharedStrings(zipCtx, neededSstIndices);

    // 3. Identifica todas as abas de dados válidas e a tabela correspondente
    const matchedSheets = [];
    let detectedTableNo = null;
    let detectedHeader = null;

    for (const sheet of sampledSheets) {
      let header = null;
      let tableNo = null;

      for (const rawRow of sheet.rawRows) {
        const vals = Array.from({ length: rawRow.length }, (_, i) => resolveRawCell(rawRow[i], sstMap));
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
      }

      if (header && tableNo) {
        if (!detectedTableNo) {
          detectedTableNo = tableNo;
          detectedHeader = header;
        }
        if (tableNo === detectedTableNo) {
          matchedSheets.push({ name: sheet.name, target: sheet.target, header });
        }
      }
    }

    if (!detectedTableNo) {
      const match = path.basename(filePath).match(/(?:tab(?:ela)?_?)(18|19|20|22)\b/i);
      if (match && sheetsToScan.length > 0) {
        detectedTableNo = match[1];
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
        matchedSheets.push({ name: sheetsToScan[0].name, target: sheetsToScan[0].target, header: detectedHeader });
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
      sheet_name: matchedSheets[0].name,
      sheet_targets: matchedSheets.map((s) => s.target),
      encoding: "utf-8",
      file_size: stat.size,
      is_xlsx: true,
    };
  } catch (err) {
    if (String(err.message || "").includes("Não foi possível identificar a Tabela")) {
      throw err;
    }
    throw new Error(`Arquivo Excel inválido ou corrompido: '${path.basename(filePath)}' (${err.message}).`);
  } finally {
    if (zipCtx?.zipfile) {
      try {
        zipCtx.zipfile.close();
      } catch {
        // ignore
      }
    }
  }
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

function buildColumnGetter(header) {
  const colIndex = {};
  (header || []).forEach((colName, idx) => {
    colIndex[normalize(colName)] = idx;
  });

  return (parts, fallbackIdx, ...names) => {
    for (const name of names) {
      const idx = colIndex[normalize(name)];
      if (idx !== undefined) {
        return stripQuotes(parts[idx] ?? "");
      }
    }
    return stripQuotes(parts[fallbackIdx] ?? "");
  };
}

async function* iterXlsxRows(info) {
  const zipCtx = await openZipEntries(info.file_path);
  try {
    const sharedStrings = await readSharedStrings(zipCtx, null);
    const targets = info.sheet_targets && info.sheet_targets.length > 0 ? info.sheet_targets : [];

    for (const target of targets) {
      const entry = findZipEntry(zipCtx, target);
      if (!entry) continue;

      let headerFound = false;
      let getCol = buildColumnGetter(info.header);

      for await (const rawRow of streamWorksheetRows(zipCtx.zipfile, entry, sharedStrings)) {
        const strVals = Array.from({ length: rawRow.length }, (_, i) => String(rawRow[i] ?? "").trim());
        if (!headerFound) {
          if (strVals[0] && normalize(strVals[0]).startsWith("terminologia")) {
            headerFound = true;
            getCol = buildColumnGetter(strVals);
          }
          continue;
        }

        if (!strVals.some(Boolean)) continue;

        const terminologia = getCol(strVals, 0, "Terminologia") || info.table_no;
        const code = getCol(strVals, 1, "Código TUSS", "Codigo TUSS");
        const sendForm = getCol(strVals, 2, "Forma de envio");
        const groupCode = getCol(strVals, 3, "Código do grupo", "Codigo do grupo");
        const groupDesc = getCol(strVals, 4, "Descrição do grupo", "Descricao do grupo");
        const startDate = formatExcelDate(getCol(strVals, 5, "Data de início de vigência", "Data de inicio de vigencia"));
        const endDate = formatExcelDate(getCol(strVals, 6, "Data de fim de vigência", "Data de fim de vigencia"));
        const implantEndDate = formatExcelDate(getCol(strVals, 7, "Data de fim de implantação", "Data de fim de implantacao"));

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
  } finally {
    try {
      zipCtx.zipfile.close();
    } catch {
      // ignore
    }
  }
}

async function* iterFileRows(info) {
  if (info.is_xlsx) {
    yield* iterXlsxRows(info);
    return;
  }

  let lineIdx = -1;
  const getCol = buildColumnGetter(info.header);

  for await (const line of readTextLines(info.file_path, info.encoding)) {
    lineIdx += 1;
    if (lineIdx <= info.header_index) continue;
    if (!line.trim()) continue;

    const parts = line.split("\t").map(stripQuotes);
    const terminologia = getCol(parts, 0, "Terminologia") || info.table_no;
    const code = getCol(parts, 1, "Código TUSS", "Codigo TUSS");
    const sendForm = getCol(parts, 2, "Forma de envio");
    const groupCode = getCol(parts, 3, "Código do grupo", "Codigo do grupo");
    const groupDesc = getCol(parts, 4, "Descrição do grupo", "Descricao do grupo");
    const startDate = getCol(parts, 5, "Data de início de vigência", "Data de inicio de vigencia");
    const endDate = getCol(parts, 6, "Data de fim de vigência", "Data de fim de vigencia");
    const implantEndDate = getCol(parts, 7, "Data de fim de implantação", "Data de fim de implantacao");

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

async function updateDatabaseTables(dbPath, filePaths, progressCb = null, options = {}) {
  initDatabase(dbPath);
  const mode = options && options.mode === "append" ? "append" : "replace";
  const username = String(options && options.username ? options.username : "").trim();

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
    const indexFtsAllStmt = db.prepare(
      "insert into rows_fts(rowid, search_text) select id, search_text from rows where table_no = ?"
    );
    const indexFtsNewStmt = db.prepare(
      "insert into rows_fts(rowid, search_text) select id, search_text from rows where table_no = ? and id > ?"
    );
    const getMaxIdStmt = db.prepare("select coalesce(max(id), 0) as max_id from rows");
    const getTableCountStmt = db.prepare("select count(*) as cnt from rows where table_no = ?");
    const getMetaStmt = db.prepare("select value from meta where key = ?");
    const upsertMetaStmt = db.prepare("insert or replace into meta (key, value) values (?, ?)");
    const insertHistoryStmt = db.prepare(`
      insert into update_history (
        updated_at, table_no, mode, previous_count, new_count, diff, inserted_count, files, username
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let tableIdx = 0;
    for (const [tableNo, fileInfos] of filesByTable.entries()) {
      const tableName = TABLE_NAMES[tableNo];
      const newFilenames = fileInfos.map((i) => i.file_name);
      const tableSpan = 0.9 / totalTables;
      const basePct = 0.05 + tableIdx * tableSpan;

      if (progressCb) {
        const startMsg =
          mode === "append"
            ? `Preparando anexação na Tabela ${tableNo} (${tableName})...`
            : `Removendo registros antigos da Tabela ${tableNo} (${tableName})...`;
        progressCb(startMsg, basePct);
      }
      await new Promise((resolve) => setImmediate(resolve));

      db.exec("BEGIN");
      try {
        const previousCount = Number(getTableCountStmt.get(tableNo).cnt);
        let prevMaxId = 0;
        if (mode === "append") {
          prevMaxId = Number(getMaxIdStmt.get().max_id);
        } else {
          deleteFtsStmt.run(tableNo);
          deleteRowsStmt.run(tableNo);
        }

        let insertedCount = 0;
        for (let fileIdx = 0; fileIdx < fileInfos.length; fileIdx += 1) {
          const info = fileInfos[fileIdx];
          if (progressCb) {
            progressCb(
              `Importando ${info.file_name} para Tabela ${tableNo}...`,
              basePct + tableSpan * (0.1 + (fileIdx / fileInfos.length) * 0.65)
            );
          }

          for await (const rowValues of iterFileRows(info)) {
            insertRowStmt.run(...rowValues);
            insertedCount += 1;
            if (insertedCount % BATCH_YIELD_SIZE === 0) {
              if (progressCb && insertedCount % PROGRESS_ROW_INTERVAL === 0) {
                const subPct = Math.min(0.72, 0.12 + (fileIdx / fileInfos.length) * 0.55);
                progressCb(
                  `Importando ${info.file_name} — ${insertedCount.toLocaleString("pt-BR")} registros lidos...`,
                  basePct + tableSpan * subPct
                );
              }
              await new Promise((resolve) => setImmediate(resolve));
            }
          }
        }

        if (progressCb) {
          progressCb(
            `Indexando busca da Tabela ${tableNo} (${insertedCount.toLocaleString("pt-BR")} registros)...`,
            basePct + tableSpan * 0.8
          );
        }
        await new Promise((resolve) => setImmediate(resolve));

        if (mode === "append") {
          indexFtsNewStmt.run(tableNo, prevMaxId);
        } else {
          indexFtsAllStmt.run(tableNo);
        }

        const totalTableCount =
          mode === "append" ? Number(getTableCountStmt.get(tableNo).cnt) : insertedCount;

        let filenamesStr = newFilenames.join(", ");
        if (mode === "append") {
          const existingMeta = getMetaStmt.get(`table_${tableNo}_files`);
          if (existingMeta && existingMeta.value) {
            const combined = Array.from(
              new Set([
                ...existingMeta.value.split(",").map((s) => s.trim()).filter(Boolean),
                ...newFilenames,
              ])
            );
            filenamesStr = combined.join(", ");
          }
        }

        const diff = totalTableCount - previousCount;

        upsertMetaStmt.run(`table_${tableNo}_updated_at`, timestamp);
        upsertMetaStmt.run(`table_${tableNo}_files`, filenamesStr);
        upsertMetaStmt.run(`table_${tableNo}_count`, String(totalTableCount));
        upsertMetaStmt.run("last_updated_at", timestamp);

        insertHistoryStmt.run(
          timestamp,
          tableNo,
          mode,
          previousCount,
          totalTableCount,
          diff,
          insertedCount,
          newFilenames.join(", "),
          username
        );

        db.exec("COMMIT");

        results[tableNo] = {
          name: tableName,
          previous_count: previousCount,
          count: totalTableCount,
          diff,
          inserted: insertedCount,
          mode,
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
    mode,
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
  getUpdateHistory,
  inspectFile,
  iterFileRows,
  cleanFiles,
  updateDatabaseTables,
};
