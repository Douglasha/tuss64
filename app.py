from __future__ import annotations

import csv
import html
import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse


BASE_DIR = Path(__file__).resolve().parent
TXT_FILES = [
    "Tab_18.txt",
    "Tab_19_1.txt",
    "Tab_19_2.txt",
    "Tab_20.txt",
    "Tab_22.txt",
]
ENCODING = "cp1252"
MAX_RESULTS = 300
DB_PATH = BASE_DIR / "tuss64_index.db"
COLUMNS = [
    "_arquivo",
    "Terminologia",
    "Código TUSS",
    "Forma de envio",
    "Código do grupo",
    "Descrição do grupo",
    "Data de início de vigência",
    "Data de fim de vigência",
    "Data de fim de implantação",
]


def normalize(value: str) -> str:
    value = unicodedata.normalize("NFKD", value)
    value = "".join(char for char in value if not unicodedata.combining(char))
    return value.casefold()


def find_header(lines: list[str]) -> tuple[int, list[str]]:
    for index, line in enumerate(lines):
        columns = [part.strip().strip('"') for part in line.rstrip("\n\r").split("\t")]
        if columns and normalize(columns[0]) == "terminologia":
            return index, columns
    return -1, []


def iter_rows(selected_files: set[str] | None = None):
    for file_name in TXT_FILES:
        if selected_files and file_name not in selected_files:
            continue

        path = BASE_DIR / file_name
        if not path.exists():
            continue

        with path.open("r", encoding=ENCODING, newline="") as file:
            lines = []
            header = None

            for raw_line in file:
                if header is None:
                    lines.append(raw_line)
                    header_index, columns = find_header(lines)
                    if header_index >= 0:
                        header = columns
                    continue

                if not raw_line.strip():
                    continue

                values = [part.strip().strip('"') for part in raw_line.rstrip("\n\r").split("\t")]
                if len(values) < len(header):
                    values.extend([""] * (len(header) - len(values)))

                row = dict(zip(header, values))
                row["_arquivo"] = file_name
                yield row


def source_signature() -> str:
    parts = []
    for file_name in TXT_FILES:
        path = BASE_DIR / file_name
        if path.exists():
            stat = path.stat()
            parts.append(f"{file_name}:{stat.st_size}:{int(stat.st_mtime)}")
    return "|".join(parts)


def connect_db() -> sqlite3.Connection:
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    return connection


def index_is_current(connection: sqlite3.Connection) -> bool:
    try:
        current = connection.execute("select value from meta where key = 'source_signature'").fetchone()
    except sqlite3.Error:
        return False
    return bool(current and current["value"] == source_signature())


def rebuild_index(connection: sqlite3.Connection):
    connection.executescript(
        """
        drop table if exists rows;
        drop table if exists rows_fts;
        drop table if exists meta;

        create table meta (
            key text primary key,
            value text not null
        );

        create table rows (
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

        create virtual table rows_fts using fts5(
            search_text,
            content='rows',
            content_rowid='id',
            tokenize='unicode61 remove_diacritics 2'
        );

        create index idx_rows_code on rows(code);
        create index idx_rows_table on rows(table_no);
        create index idx_rows_form on rows(send_form);
        create index idx_rows_file on rows(file);
        """
    )

    insert_sql = """
        insert into rows (
            file, table_no, code, send_form, group_code, group_desc,
            start_date, end_date, implant_end_date, search_text
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    """

    batch = []
    for row in iter_rows():
        values = [
            row.get("_arquivo", ""),
            row.get("Terminologia", ""),
            row.get("Código TUSS", ""),
            row.get("Forma de envio", ""),
            row.get("Código do grupo", ""),
            row.get("Descrição do grupo", ""),
            row.get("Data de início de vigência", ""),
            row.get("Data de fim de vigência", ""),
            row.get("Data de fim de implantação", ""),
        ]
        values.append(normalize(" ".join(values)))
        batch.append(values)
        if len(batch) >= 5000:
            connection.executemany(insert_sql, batch)
            batch.clear()

    if batch:
        connection.executemany(insert_sql, batch)

    connection.execute("insert into rows_fts(rows_fts) values('rebuild')")
    connection.execute(
        "insert into meta(key, value) values('source_signature', ?)",
        (source_signature(),),
    )
    connection.commit()


def ensure_index():
    with closing(connect_db()) as connection:
        if not index_is_current(connection):
            rebuild_index(connection)


def fts_query(query: str) -> str:
    tokens = re.findall(r"[\w]+", normalize(query), flags=re.UNICODE)
    return " AND ".join(f"{token}*" for token in tokens if token)


def db_row_to_result(row: sqlite3.Row) -> dict:
    return {
        "_arquivo": row["file"],
        "Terminologia": row["table_no"],
        "Código TUSS": row["code"],
        "Forma de envio": row["send_form"],
        "Código do grupo": row["group_code"],
        "Descrição do grupo": row["group_desc"],
        "Data de início de vigência": row["start_date"],
        "Data de fim de vigência": row["end_date"],
        "Data de fim de implantação": row["implant_end_date"],
    }


def search_rows(params: dict[str, list[str]]) -> dict:
    ensure_index()

    query = params.get("q", [""])[0].strip()
    table = params.get("table", [""])[0].strip()
    form = params.get("form", [""])[0].strip()
    selected = set(params.get("file", [])) or None
    exact_code = params.get("exact", [""])[0] == "1"

    where = []
    values = []
    join_fts = False

    if selected:
        placeholders = ",".join("?" for _ in selected)
        where.append(f"rows.file in ({placeholders})")
        values.extend(sorted(selected))
    if table:
        where.append("rows.table_no = ?")
        values.append(table)
    if form:
        where.append("rows.send_form = ?")
        values.append(form)

    if query:
        if exact_code:
            where.append("rows.code = ?")
            values.append(query)
        else:
            match = fts_query(query)
            if match:
                join_fts = True
                where.append("rows_fts.search_text match ?")
                values.append(match)

    where_sql = " where " + " and ".join(where) if where else ""
    from_sql = "rows join rows_fts on rows_fts.rowid = rows.id" if join_fts else "rows"

    with closing(connect_db()) as connection:
        total_matches = connection.execute(
            f"select count(*) as count from {from_sql}{where_sql}",
            values,
        ).fetchone()["count"]
        found = connection.execute(
            f"""
            select rows.* from {from_sql}
            {where_sql}
            order by rows.table_no, rows.code
            limit ?
            """,
            [*values, MAX_RESULTS],
        ).fetchall()
        results = [db_row_to_result(row) for row in found]

    return {
        "query": query,
        "count": total_matches,
        "limited": total_matches > MAX_RESULTS,
        "maxResults": MAX_RESULTS,
        "results": results,
    }


def search_batch(text: str) -> dict:
    codes = list(dict.fromkeys(re.findall(r"(?<!\w)[0-9]{8,10}(?!\w)", text)))
    if not codes:
        raise ValueError("Nenhum código encontrado. Cole um texto com códigos de 8 a 10 dígitos.")
    if len(codes) > 5000:
        raise ValueError("Pesquise no máximo 5.000 códigos únicos por vez.")
    ensure_index()
    by_code = {code: [] for code in codes}
    with closing(connect_db()) as connection:
        for offset in range(0, len(codes), 500):
            batch = codes[offset:offset + 500]
            placeholders = ",".join("?" for _ in batch)
            for row in connection.execute(
                f"select * from rows where code in ({placeholders}) order by table_no, id",
                batch,
            ):
                by_code[row["code"]].append(db_row_to_result(row))
    results = [row for code in codes for row in by_code[code]]
    missing = [code for code in codes if not by_code[code]]
    return {
        "query": "", "codes": codes, "missing": missing,
        "foundCodes": len(codes) - len(missing),
        "count": len(results), "limited": False, "results": results,
    }


def make_csv(rows: list[dict]) -> str:
    if not rows:
        return ""

    columns = [
        "_arquivo",
        "Terminologia",
        "Código TUSS",
        "Forma de envio",
        "Código do grupo",
        "Descrição do grupo",
        "Data de início de vigência",
        "Data de fim de vigência",
        "Data de fim de implantação",
    ]
    output = []
    output.append(";".join(columns))
    for row in rows:
        output.append(";".join(csv_escape(row.get(column, "")) for column in columns))
    return "\n".join(output)


def csv_escape(value: str) -> str:
    value = str(value).replace('"', '""')
    if any(char in value for char in ['"', ";", "\n", "\r"]):
        return f'"{value}"'
    return value


INDEX_HTML = r"""<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pesquisa TUSS 64</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f6f7f9;
      --panel: #ffffff;
      --ink: #17202a;
      --muted: #64748b;
      --line: #d8dee8;
      --accent: #2563eb;
      --accent-dark: #1749b5;
      --soft: #eaf1ff;
      --good: #0f766e;
      --shadow: 0 12px 28px rgba(15, 23, 42, .08);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Segoe UI", Arial, sans-serif;
      color: var(--ink);
      background: var(--bg);
    }
    header {
      background: #ffffff;
      border-bottom: 1px solid var(--line);
    }
    .wrap {
      width: min(1180px, calc(100% - 32px));
      margin: 0 auto;
    }
    .top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 18px 0;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      line-height: 1.2;
      letter-spacing: 0;
    }
    .subtitle {
      color: var(--muted);
      font-size: 13px;
      margin-top: 4px;
    }
    main {
      padding: 22px 0 34px;
    }
    .search-panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 8px;
      box-shadow: var(--shadow);
      padding: 16px;
    }
    .grid {
      display: grid;
      grid-template-columns: 1fr 150px 190px 150px;
      gap: 12px;
      align-items: end;
    }
    label {
      display: block;
      color: var(--muted);
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 6px;
    }
    input, select, button, textarea {
      width: 100%;
      min-height: 40px;
      border-radius: 7px;
      font: inherit;
    }
    input, select, textarea {
      border: 1px solid var(--line);
      padding: 8px 10px;
      background: #fff;
      color: var(--ink);
    }
    input:focus, select:focus, textarea:focus {
      border-color: var(--accent);
      outline: 3px solid rgba(37, 99, 235, .15);
    }
    .checkline {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 40px;
      color: var(--ink);
      font-size: 14px;
      white-space: nowrap;
    }
    .checkline input {
      width: 16px;
      min-height: 16px;
      height: 16px;
      margin: 0;
    }
    .files {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 14px;
      padding-top: 14px;
      border-top: 1px solid var(--line);
    }
    .file-option {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      border: 1px solid var(--line);
      border-radius: 999px;
      padding: 7px 10px;
      background: #fff;
      font-size: 13px;
      color: var(--ink);
      cursor: pointer;
    }
    .file-option input {
      width: 14px;
      min-height: 14px;
      height: 14px;
      margin: 0;
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 14px;
    }
    button {
      border: 0;
      background: var(--accent);
      color: #fff;
      font-weight: 700;
      padding: 0 14px;
      cursor: pointer;
    }
    button:hover { background: var(--accent-dark); }
    button:disabled { opacity: .6; cursor: wait; }
    .batch-panel { margin-top: 16px; }
    .batch-panel h2 { margin: 0 0 10px; font-size: 18px; }
    textarea { resize: vertical; min-height: 120px; }
    .batch-info { margin-top: 12px; overflow-wrap: anywhere; }
    .batch-info summary { cursor: pointer; margin-top: 8px; }
    button.secondary {
      background: #eef2f7;
      color: var(--ink);
      border: 1px solid var(--line);
    }
    button.secondary:hover { background: #e2e8f0; }
    .status {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
      margin: 18px 0 10px;
      color: var(--muted);
      font-size: 14px;
    }
    .status strong { color: var(--ink); }
    .table-shell {
      background: #fff;
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .table-scroll {
      overflow: auto;
      max-height: calc(100vh - 292px);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 980px;
      font-size: 13px;
    }
    th, td {
      border-bottom: 1px solid var(--line);
      padding: 9px 10px;
      text-align: left;
      vertical-align: top;
    }
    th {
      position: sticky;
      top: 0;
      z-index: 1;
      background: #f8fafc;
      color: #334155;
      font-size: 12px;
    }
    tr:hover td { background: #f8fbff; }
    .sort-button { background: transparent; color: inherit; font: inherit; font-weight: 700; text-align: left; padding: 0; min-height: 28px; white-space: nowrap; }
    .sort-button:hover { background: var(--soft); }
    .sort-button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .code {
      font-family: Consolas, "Courier New", monospace;
      font-weight: 700;
      color: var(--good);
      white-space: nowrap;
    }
    .empty {
      padding: 36px 16px;
      text-align: center;
      color: var(--muted);
      background: #fff;
      border: 1px dashed var(--line);
      border-radius: 8px;
    }
    mark {
      background: #fff2a8;
      color: inherit;
      padding: 0 1px;
      border-radius: 2px;
    }
    @media (max-width: 860px) {
      .grid { grid-template-columns: 1fr 1fr; }
      .actions { flex-direction: column; }
      .top { align-items: flex-start; flex-direction: column; }
    }
    @media (max-width: 560px) {
      .wrap { width: min(100% - 20px, 1180px); }
      .grid { grid-template-columns: 1fr; }
      h1 { font-size: 20px; }
      .table-scroll { max-height: calc(100vh - 390px); }
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap top">
      <div>
        <h1>Pesquisa TUSS 64</h1>
        <div class="subtitle">Busca local nos arquivos Tab_18, Tab_19, Tab_20 e Tab_22</div>
      </div>
      <button class="secondary" type="button" id="clearBtn">Limpar</button>
    </div>
  </header>

  <main class="wrap">
    <form class="search-panel" id="searchForm">
      <div class="grid">
        <div>
          <label for="q">Código ou texto</label>
          <input id="q" name="q" autocomplete="off" placeholder="Ex.: 70000018, medicamentos, individualizado">
        </div>
        <div>
          <label for="table">Tabela</label>
          <select id="table" name="table">
            <option value="">Todas</option>
            <option value="18">18</option>
            <option value="19">19</option>
            <option value="20">20</option>
            <option value="22">22</option>
          </select>
        </div>
        <div>
          <label for="form">Forma de envio</label>
          <select id="form" name="form">
            <option value="">Todas</option>
            <option value="Consolidado">Consolidado</option>
            <option value="Individualizado">Individualizado</option>
          </select>
        </div>
        <label class="checkline">
          <input type="checkbox" id="exact" name="exact" value="1">
          Código exato
        </label>
      </div>

      <div class="files" aria-label="Arquivos">
        <label class="file-option"><input type="checkbox" name="file" value="Tab_18.txt" checked>Tab_18</label>
        <label class="file-option"><input type="checkbox" name="file" value="Tab_19_1.txt" checked>Tab_19_1</label>
        <label class="file-option"><input type="checkbox" name="file" value="Tab_19_2.txt" checked>Tab_19_2</label>
        <label class="file-option"><input type="checkbox" name="file" value="Tab_20.txt" checked>Tab_20</label>
        <label class="file-option"><input type="checkbox" name="file" value="Tab_22.txt" checked>Tab_22</label>
      </div>

      <div class="actions">
        <button type="submit">Pesquisar</button>
        <button class="secondary" type="button" id="csvBtn">Exportar CSV</button>
      </div>
    </form>

    <form class="search-panel batch-panel" id="batchForm">
      <h2>Pesquisa em lote</h2>
      <label for="batchText">Cole o texto com os códigos</label>
      <textarea id="batchText" maxlength="1000000" placeholder="Ex.: Existem procedimentos sem forma de envio: 1903205037, 75678420, 60036656" aria-describedby="batchHelp"></textarea>
      <p class="subtitle" id="batchHelp">Extraímos números de 8 a 10 dígitos, ignoramos o restante do texto e removemos repetições. Busca exata em todas as tabelas, sem aplicar os filtros acima. Até 5.000 códigos únicos.</p>
      <div class="actions"><button type="submit">Extrair e pesquisar códigos</button></div>
      <div id="batchInfo" class="batch-info" aria-live="polite"></div>
    </form>

    <div class="status" role="status">
      <div id="summary">Digite uma busca e pressione Pesquisar.</div>
      <div id="timing"></div>
    </div>

    <section id="results" class="empty">Nenhuma pesquisa executada ainda.</section>
  </main>

  <script>
    const form = document.querySelector("#searchForm");
    const results = document.querySelector("#results");
    const summary = document.querySelector("#summary");
    const timing = document.querySelector("#timing");
    const clearBtn = document.querySelector("#clearBtn");
    const csvBtn = document.querySelector("#csvBtn");
    const batchForm = document.querySelector("#batchForm");
    const batchInfo = document.querySelector("#batchInfo");
    let busy = false;

    function setBusy(value) {
      busy = value;
      document.querySelectorAll('button[type="submit"], #clearBtn').forEach(button => button.disabled = value);
    }
    let lastRows = [];
    let sortColumn = null;
    let sortDirection = 1;
    let lastQuery = "";
    const collator = new Intl.Collator("pt-BR", {numeric: true, sensitivity: "base"});
    const resultColumns = ["_arquivo", "Terminologia", "Código TUSS", "Forma de envio", "Código do grupo", "Descrição do grupo", "Data de início de vigência", "Data de fim de vigência", "Data de fim de implantação"];
    const columnLabels = ["Arquivo", "Tabela", "Código TUSS", "Forma", "Grupo", "Descrição", "Início", "Fim", "Implantação"];

    function sortRows() {
      if (sortColumn === null) return;
      const column = resultColumns[sortColumn];
      function sortValue(row) {
        const value = String(row[column] ?? "").trim();
        const date = sortColumn >= 6 && value.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        return date ? `${date[3]}${date[2]}${date[1]}` : value;
      }
      lastRows.sort((a, b) => {
        const left = sortValue(a), right = sortValue(b);
        if (!left || !right) return left ? -1 : right ? 1 : 0;
        return sortDirection * collator.compare(left, right);
      });
    }

    function escapeHtml(value) {
      return String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
      }[char]));
    }

    function normalize(value) {
      return String(value ?? "").normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();
    }

    function highlight(value, query) {
      const text = escapeHtml(value);
      const plainQuery = query.trim();
      if (!plainQuery || plainQuery.length < 2) return text;

      const source = String(value ?? "");
      const normalizedSource = normalize(source);
      const normalizedQuery = normalize(plainQuery);
      const index = normalizedSource.indexOf(normalizedQuery);
      if (index < 0) return text;

      const before = escapeHtml(source.slice(0, index));
      const match = escapeHtml(source.slice(index, index + plainQuery.length));
      const after = escapeHtml(source.slice(index + plainQuery.length));
      return `${before}<mark>${match}</mark>${after}`;
    }

    function paramsFromForm() {
      const data = new FormData(form);
      const selectedFiles = data.getAll("file");
      if (selectedFiles.length === 0) {
        document.querySelectorAll("input[name=file]").forEach(item => item.checked = true);
      }
      return new URLSearchParams(new FormData(form));
    }

    function rowKey(row) {
      return resultColumns.map(column => String(row[column] ?? "")).join("\\u001f");
    }

    function appendRows(rows) {
      const existing = new Set(lastRows.map(rowKey));
      let added = 0;

      rows.forEach(row => {
        const key = rowKey(row);
        if (existing.has(key)) return;

        existing.add(key);
        lastRows.push(row);
        added += 1;
      });

      return added;
    }

    function renderRows(payload) {
      lastQuery = payload.query || "";
      const added = appendRows(payload.results);
      const shown = lastRows.length;
      summary.innerHTML = `<strong>${payload.count}</strong> resultado(s) nesta pesquisa` +
        (payload.limited ? `, recebidos os primeiros ${payload.maxResults}` : "") +
        `. <strong>${added}</strong> novo(s) adicionado(s). <strong>${shown}</strong> acumulado(s) na lista.`;

      if (!shown) {
        results.className = "empty";
        results.textContent = "Nenhum resultado para os filtros atuais.";
        return;
      }

      renderTable();
    }

    function renderTable() {
      sortRows();
      const q = lastQuery;
      results.className = "table-shell";
      results.innerHTML = `
        <div class="table-scroll">
          <table>
            <thead>
              <tr>
                ${columnLabels.map((label, index) => `<th scope="col" aria-sort="${sortColumn === index ? (sortDirection === 1 ? "ascending" : "descending") : "none"}"><button type="button" class="sort-button" data-sort="${index}" title="Ordenar por ${label}">${label} <span aria-hidden="true">${sortColumn === index ? (sortDirection === 1 ? "▲" : "▼") : "↕"}</span></button></th>`).join("")}
              </tr>
            </thead>
            <tbody>
              ${lastRows.map(row => `
                <tr>
                  <td>${escapeHtml(row._arquivo)}</td>
                  <td>${escapeHtml(row.Terminologia)}</td>
                  <td class="code">${highlight(row["Código TUSS"], q)}</td>
                  <td>${highlight(row["Forma de envio"], q)}</td>
                  <td>${highlight(row["Código do grupo"], q)}</td>
                  <td>${highlight(row["Descrição do grupo"], q)}</td>
                  <td>${escapeHtml(row["Data de início de vigência"])}</td>
                  <td>${escapeHtml(row["Data de fim de vigência"])}</td>
                  <td>${escapeHtml(row["Data de fim de implantação"])}</td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>`;
    }

    results.addEventListener("click", event => {
      const button = event.target.closest("button[data-sort]");
      if (!button) return;
      const column = Number(button.dataset.sort);
      sortDirection = sortColumn === column ? -sortDirection : 1;
      sortColumn = column;
      const scroll = results.querySelector(".table-scroll");
      const left = scroll.scrollLeft, top = scroll.scrollTop;
      renderTable();
      results.querySelector(`[data-sort="${column}"]`).focus({preventScroll: true});
      results.querySelector(".table-scroll").scrollLeft = left;
      results.querySelector(".table-scroll").scrollTop = top;
    });

    async function search() {
      const start = performance.now();
      summary.textContent = "Pesquisando...";
      timing.textContent = "";
      if (!lastRows.length) {
        results.className = "empty";
        results.textContent = "Lendo os arquivos locais.";
      }

      const response = await fetch(`/api/search?${paramsFromForm().toString()}`);
      if (!response.ok) throw new Error("Falha ao pesquisar");
      const payload = await response.json();
      renderRows(payload);
      timing.textContent = `${Math.round(performance.now() - start)} ms`;
    }

    form.addEventListener("submit", event => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      search().catch(error => {
        summary.textContent = lastRows.length ? `${error.message}. Resultados anteriores mantidos.` : error.message;
        if (!lastRows.length) {
          results.className = "empty";
          results.textContent = "Não foi possível concluir a pesquisa.";
        }
      }).finally(() => setBusy(false));
    });

    batchForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      const start = performance.now();
      batchInfo.textContent = "Extraindo e pesquisando códigos...";
      timing.textContent = "";
      try {
        const response = await fetch("/api/batch", {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body: JSON.stringify({text: document.querySelector("#batchText").value})
        });
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error || "Falha ao pesquisar códigos.");
        renderRows(payload);
        batchInfo.innerHTML = `<strong>${payload.codes.length}</strong> código(s) único(s) · ` +
          `<strong>${payload.foundCodes}</strong> encontrado(s) · <strong>${payload.missing.length}</strong> não encontrado(s).` +
          `<details><summary>Ver códigos extraídos</summary><p>${escapeHtml(payload.codes.join(", "))}</p></details>` +
          (payload.missing.length ? `<details open><summary>Códigos não encontrados na base local</summary><p>${escapeHtml(payload.missing.join(", "))}</p></details>` : "");
        timing.textContent = `${Math.round(performance.now() - start)} ms`;
      } catch (error) {
        batchInfo.textContent = error.message;
      } finally {
        setBusy(false);
      }
    });

    clearBtn.addEventListener("click", () => {
      form.reset();
      batchForm.reset();
      batchInfo.textContent = "";
      document.querySelectorAll("input[name=file]").forEach(item => item.checked = true);
      lastRows = [];
      sortColumn = null;
      sortDirection = 1;
      lastQuery = "";
      summary.textContent = "Digite uma busca e pressione Pesquisar.";
      timing.textContent = "";
      results.className = "empty";
      results.textContent = "Nenhuma pesquisa executada ainda.";
      document.querySelector("#q").focus();
    });

    csvBtn.addEventListener("click", () => {
      if (!lastRows.length) return;
      const csv = [
        resultColumns.join(";"),
        ...lastRows.map(row => resultColumns.map(column => {
          const value = String(row[column] ?? "").replace(/"/g, '""');
          return /[";\n\r]/.test(value) ? `"${value}"` : value;
        }).join(";"))
      ].join("\n");
      const blob = new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "resultado_tuss.csv";
      link.click();
      URL.revokeObjectURL(link.href);
    });

    document.querySelector("#q").focus();
  </script>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if urlparse(self.path).path != "/api/batch":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= 4_000_000:
                raise ValueError("Texto vazio ou muito grande. Cole até 1 milhão de caracteres.")
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict) or not isinstance(payload.get("text"), str):
                raise ValueError("Envie um texto para extrair os códigos.")
            if len(payload["text"]) > 1_000_000:
                raise ValueError("Cole até 1 milhão de caracteres.")
            result = search_batch(payload["text"])
        except (ValueError, UnicodeError) as error:
            self.send_json({"error": str(error)}, status=400)
            return
        self.send_json(result)

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/":
            self.send_text(INDEX_HTML, "text/html; charset=utf-8")
            return

        if parsed.path == "/api/search":
            payload = search_rows(parse_qs(parsed.query))
            self.send_json(payload)
            return

        self.send_error(404)

    def log_message(self, format, *args):
        return

    def send_text(self, body: str, content_type: str):
        data = body.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, payload: dict, status: int = 200):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 8000), Handler)
    print("Pesquisa TUSS 64")
    print("Acesse: http://127.0.0.1:8000")
    print("Pressione Ctrl+C para encerrar.")
    server.serve_forever()


if __name__ == "__main__":
    main()
