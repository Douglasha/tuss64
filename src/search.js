"use strict";

const updater = require("./updater");

const MAX_RESULTS = 300;
const BATCH_CODE_RE = /(?<!\w)[0-9]{8,10}(?!\w)/g;

function ftsQuery(query) {
  const tokens = updater.normalize(query).match(/[\p{L}\p{N}_]+/gu) || [];
  return tokens.filter(Boolean).map((token) => `${token}*`).join(" AND ");
}

function dbRowToResult(row) {
  return {
    _arquivo: row.file || "",
    Terminologia: row.table_no || "",
    "Código TUSS": row.code || "",
    "Forma de envio": row.send_form || "",
    "Código do grupo": row.group_code || "",
    "Descrição do grupo": row.group_desc || "",
    "Data de início de vigência": row.start_date || "",
    "Data de fim de vigência": row.end_date || "",
    "Data de fim de implantação": row.implant_end_date || "",
  };
}

function searchRows(dbPath, { q = "", table = "", form = "", exact = false } = {}) {
  updater.initDatabase(dbPath);

  const query = String(q || "").trim();
  const cleanTable = String(table || "").trim();
  const cleanForm = String(form || "").trim();
  const exactCode = Boolean(exact);

  const where = [];
  const values = [];
  let joinFts = false;

  if (cleanTable) {
    where.push("rows.table_no = ?");
    values.push(cleanTable);
  }
  if (cleanForm) {
    where.push("rows.send_form = ?");
    values.push(cleanForm);
  }

  if (query) {
    if (exactCode) {
      where.push("rows.code = ?");
      values.push(query);
    } else {
      const match = ftsQuery(query);
      if (match) {
        joinFts = true;
        where.push("rows_fts.search_text match ?");
        values.push(match);
      }
    }
  }

  const whereSql = where.length ? ` where ${where.join(" and ")}` : "";
  const fromSql = joinFts ? "rows join rows_fts on rows_fts.rowid = rows.id" : "rows";

  const db = updater.connectDb(dbPath);
  try {
    const countRow = db.prepare(`select count(*) as count from ${fromSql}${whereSql}`).get(...values);
    const totalMatches = Number(countRow.count);

    const found = db.prepare(`
      select rows.* from ${fromSql}
      ${whereSql}
      order by rows.table_no, rows.code
      limit ?
    `).all(...values, MAX_RESULTS);

    return {
      mode: "text",
      query,
      table: cleanTable,
      form: cleanForm,
      count: totalMatches,
      limited: totalMatches > MAX_RESULTS,
      maxResults: MAX_RESULTS,
      results: found.map(dbRowToResult),
    };
  } finally {
    db.close();
  }
}

function searchBatch(dbPath, text, { table = "", form = "" } = {}) {
  const matches = String(text || "").match(BATCH_CODE_RE) || [];
  const codes = Array.from(new Set(matches));

  if (codes.length === 0) {
    throw new Error("Nenhum código encontrado. Cole um texto com códigos de 8 a 10 dígitos.");
  }
  if (codes.length > 5000) {
    throw new Error("Pesquise no máximo 5.000 códigos únicos por vez.");
  }

  const cleanTable = String(table || "").trim();
  const cleanForm = String(form || "").trim();

  updater.initDatabase(dbPath);
  const byCode = new Map(codes.map((code) => [code, []]));

  const extraWhere = [];
  const extraValues = [];
  if (cleanTable) {
    extraWhere.push("table_no = ?");
    extraValues.push(cleanTable);
  }
  if (cleanForm) {
    extraWhere.push("send_form = ?");
    extraValues.push(cleanForm);
  }
  const extraSql = extraWhere.length ? ` and ${extraWhere.join(" and ")}` : "";

  const db = updater.connectDb(dbPath);
  try {
    for (let offset = 0; offset < codes.length; offset += 500) {
      const batch = codes.slice(offset, offset + 500);
      const placeholders = batch.map(() => "?").join(",");
      const rows = db.prepare(
        `select * from rows where code in (${placeholders})${extraSql} order by table_no, id`
      ).all(...batch, ...extraValues);

      for (const row of rows) {
        const list = byCode.get(row.code);
        if (list) list.push(dbRowToResult(row));
      }
    }
  } finally {
    db.close();
  }

  const results = [];
  const missing = [];
  for (const code of codes) {
    const rows = byCode.get(code) || [];
    if (rows.length === 0) {
      missing.push(code);
    } else {
      results.push(...rows);
    }
  }

  return {
    mode: "batch",
    query: "",
    table: cleanTable,
    form: cleanForm,
    codes,
    missing,
    foundCodes: codes.length - missing.length,
    count: results.length,
    limited: false,
    results,
  };
}

function searchUnified(dbPath, { text = "", table = "", form = "", mode = "auto" } = {}) {
  const cleanedText = String(text || "").trim();
  const cleanedTable = String(table || "").trim();
  const cleanedForm = String(form || "").trim();
  const cleanedMode = ["auto", "batch", "text"].includes(String(mode || "").toLowerCase())
    ? String(mode).toLowerCase()
    : "auto";

  if (cleanedMode === "batch") {
    return searchBatch(dbPath, cleanedText, { table: cleanedTable, form: cleanedForm });
  }
  if (cleanedMode === "text") {
    return searchRows(dbPath, { q: cleanedText, table: cleanedTable, form: cleanedForm });
  }

  if (cleanedText && /(?<!\w)[0-9]{8,10}(?!\w)/.test(cleanedText)) {
    return searchBatch(dbPath, cleanedText, { table: cleanedTable, form: cleanedForm });
  }

  return searchRows(dbPath, { q: cleanedText, table: cleanedTable, form: cleanedForm });
}

module.exports = {
  MAX_RESULTS,
  searchRows,
  searchBatch,
  searchUnified,
};
