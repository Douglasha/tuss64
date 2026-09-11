from __future__ import annotations

import csv
import datetime
import html
import json
import os
import re
import shutil
import sqlite3
import threading
import unicodedata
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import updater

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
DB_PATH = DATA_DIR / "tuss64.db"
TEMP_DIR = DATA_DIR / "temp"
INBOX_DIR = DATA_DIR / "inbox"
LEGACY_DB_PATH = BASE_DIR / "tuss64_index.db"

TXT_FILES = [
    "Tab_18.txt",
    "Tab_19_1.txt",
    "Tab_19_2.txt",
    "Tab_20.txt",
    "Tab_22.txt",
]
ENCODING = "cp1252"
MAX_RESULTS = 300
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

UPDATE_LOCK = threading.Lock()
UPDATE_STATE = {
    "running": False,
    "progress": 0.0,
    "message": "",
    "error": None,
    "result": None,
}


def set_update_state(
    running: bool,
    progress: float,
    message: str,
    error: str | None = None,
    result: dict | None = None,
):
    with UPDATE_LOCK:
        UPDATE_STATE["running"] = running
        UPDATE_STATE["progress"] = progress
        UPDATE_STATE["message"] = message
        UPDATE_STATE["error"] = error
        UPDATE_STATE["result"] = result


def get_update_state() -> dict:
    with UPDATE_LOCK:
        return dict(UPDATE_STATE)


def ensure_storage():
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    TEMP_DIR.mkdir(parents=True, exist_ok=True)
    INBOX_DIR.mkdir(parents=True, exist_ok=True)
    if not DB_PATH.exists() and LEGACY_DB_PATH.exists():
        try:
            os.replace(LEGACY_DB_PATH, DB_PATH)
        except Exception:
            try:
                shutil.copy2(LEGACY_DB_PATH, DB_PATH)
            except Exception:
                pass


def connect_db() -> sqlite3.Connection:
    ensure_storage()
    return updater.connect_db(DB_PATH)


def ensure_index():
    ensure_storage()
    updater.init_database(DB_PATH, LEGACY_DB_PATH)


def run_update_worker(file_paths: list[Path]):
    def progress_cb(msg: str, pct: float):
        set_update_state(True, pct, msg)

    try:
        set_update_state(True, 0.05, "Iniciando processo de atualização...")
        res = updater.update_database_tables(DB_PATH, file_paths, progress_cb=progress_cb)
        updater.clean_files(file_paths)
        set_update_state(False, 1.0, "Atualização concluída com sucesso!", result=res)
    except Exception as exc:
        set_update_state(False, 0.0, f"Erro na atualização: {exc}", error=str(exc))


def normalize(value: str) -> str:
    return updater.normalize(value)


def find_header(lines: list[str]) -> tuple[int, list[str]]:
    return updater.find_header(lines)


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
        "query": "",
        "codes": codes,
        "missing": missing,
        "foundCodes": len(codes) - len(missing),
        "count": len(results),
        "limited": False,
        "results": results,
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


def make_safe_filename(name: str) -> str:
    base = Path(name).name
    cleaned = re.sub(r"[^\w\.-]", "_", base)
    return cleaned or "tuss_upload.txt"


INDEX_HTML = r"""<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Pesquisa TUSS 64</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --panel: #ffffff;
      --ink: #0f172a;
      --muted: #64748b;
      --line: #e2e8f0;
      --line-dark: #cbd5e1;
      --accent: #2563eb;
      --accent-dark: #1d4ed8;
      --soft: #eff6ff;
      --good: #0f766e;
      --shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.08), 0 8px 10px -6px rgba(15, 23, 42, 0.04);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      color: var(--ink);
      background: var(--bg);
    }
    header {
      background: #ffffff;
      border-bottom: 1px solid var(--line);
    }
    .wrap {
      width: min(1440px, calc(100% - 32px));
      margin: 0 auto;
    }
    .top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 16px 0;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      line-height: 1.2;
      font-weight: 700;
      color: #0f172a;
    }
    .subtitle {
      color: var(--muted);
      font-size: 13px;
      margin-top: 3px;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .base-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: var(--soft);
      color: var(--accent-dark);
      border: 1px solid rgba(37, 99, 235, 0.2);
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      margin-top: 5px;
    }
    .base-badge-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #10b981;
    }
    main {
      padding: 16px 0 28px;
    }

    /* Abas Principais de Pesquisa */
    .tabs-nav {
      display: flex;
      gap: 6px;
      margin-bottom: 12px;
      border-bottom: 2px solid var(--line);
    }
    .tab-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: transparent;
      border: 0;
      border-bottom: 3px solid transparent;
      padding: 10px 18px;
      font-size: 14px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
      border-radius: 8px 8px 0 0;
      transition: all 0.15s ease;
      margin-bottom: -2px;
      width: auto;
      min-height: auto;
    }
    .tab-btn:hover {
      color: var(--accent);
      background: rgba(37, 99, 235, 0.05);
    }
    .tab-btn.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
      background: #ffffff;
      font-weight: 700;
    }
    .tab-panel {
      display: none;
    }
    .tab-panel.active {
      display: block;
    }

    .search-panel {
      background: var(--panel);
      border: 1px solid var(--line);
      border-radius: 10px;
      box-shadow: var(--shadow);
      padding: 16px 20px;
    }
    .grid {
      display: grid;
      grid-template-columns: 1fr 160px 190px 150px;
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
      border: 1px solid var(--line-dark);
      padding: 8px 11px;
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
      font-size: 13.5px;
      white-space: nowrap;
      cursor: pointer;
    }
    .checkline input {
      width: 16px;
      min-height: 16px;
      height: 16px;
      margin: 0;
      cursor: pointer;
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
      border: 1px solid var(--line-dark);
      border-radius: 999px;
      padding: 6px 12px;
      background: #fff;
      font-size: 13px;
      color: var(--ink);
      cursor: pointer;
    }
    .file-option:hover {
      background: #f1f5f9;
    }
    .file-option input {
      width: 14px;
      min-height: 14px;
      height: 14px;
      margin: 0;
      cursor: pointer;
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
      padding: 0 16px;
      cursor: pointer;
      border-radius: 7px;
      transition: background 0.15s ease;
    }
    button:hover { background: var(--accent-dark); }
    button:disabled { opacity: .6; cursor: wait; }
    textarea { resize: vertical; min-height: 110px; font-family: monospace; font-size: 13px; }

    button.secondary {
      background: #f1f5f9;
      color: var(--ink);
      border: 1px solid var(--line-dark);
    }
    button.secondary:hover { background: #e2e8f0; }

    /* Caixa de Alerta de Códigos Não Encontrados na Pesquisa em Lote */
    .missing-box {
      margin-top: 14px;
      padding: 12px 16px;
      background: #fff7ed;
      border: 1px solid #fed7aa;
      border-radius: 8px;
    }
    .missing-box-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .missing-box-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13.5px;
      font-weight: 700;
      color: #9a3412;
    }
    .missing-box-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn-chip-action {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: #ffffff;
      border: 1px solid #fdba74;
      color: #9a3412;
      font-size: 12px;
      font-weight: 600;
      padding: 5px 11px;
      border-radius: 6px;
      cursor: pointer;
      width: auto;
      min-height: auto;
      transition: all 0.15s ease;
    }
    .btn-chip-action:hover {
      background: #ffedd5;
    }
    .chips-container {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      max-height: 84px;
      overflow-y: auto;
      margin-top: 10px;
      padding: 8px;
      background: #ffffff;
      border: 1px solid #fed7aa;
      border-radius: 6px;
    }
    .code-chip {
      display: inline-block;
      font-family: Consolas, "Courier New", monospace;
      font-size: 12px;
      font-weight: 700;
      color: #c2410c;
      background: #fff7ed;
      border: 1px solid #ffedd5;
      padding: 2px 7px;
      border-radius: 4px;
      user-select: all;
    }
    .code-chip.chip-more {
      font-family: inherit;
      color: var(--muted);
      background: #f8fafc;
      border-color: var(--line);
      font-weight: 600;
    }
    .success-box {
      margin-top: 14px;
      padding: 10px 14px;
      background: #ecfdf5;
      border: 1px solid #a7f3d0;
      border-radius: 8px;
      color: #065f46;
      font-size: 13px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    /* Barra de Status e Sub-Abas de Resultados */
    .status {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 14px;
      margin: 16px 0 10px;
      color: var(--muted);
      font-size: 13.5px;
    }
    .status strong { color: var(--ink); }

    .results-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 10px;
      flex-wrap: wrap;
    }
    .results-subtabs {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .subtab-btn {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: #f1f5f9;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 7px 14px;
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
      cursor: pointer;
      transition: all 0.15s ease;
      width: auto;
      min-height: auto;
    }
    .subtab-btn:hover {
      background: #e2e8f0;
      color: var(--ink);
    }
    .subtab-btn.active {
      background: #ffffff;
      border-color: var(--accent);
      color: var(--accent-dark);
      box-shadow: 0 2px 5px rgba(15, 23, 42, 0.06);
    }
    .subtab-btn.active.tab-missing {
      border-color: #ef4444;
      color: #b91c1c;
    }
    .badge-count {
      display: inline-block;
      font-size: 11px;
      font-weight: 700;
      padding: 1px 7px;
      border-radius: 999px;
      background: #e2e8f0;
      color: var(--ink);
    }
    .subtab-btn.active .badge-count {
      background: var(--soft);
      color: var(--accent);
    }
    .subtab-btn.active.tab-missing .badge-count {
      background: #fee2e2;
      color: #dc2626;
    }
    .dot-status {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      display: inline-block;
    }
    .dot-green { background: #10b981; }
    .dot-red { background: #ef4444; }

    .results-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .results-actions button {
      width: auto;
      min-height: 34px;
      padding: 0 12px;
      font-size: 13px;
    }

    /* Grids e Tabelas */
    .table-shell {
      background: #fff;
      border: 1px solid var(--line);
      border-radius: 8px;
      overflow: hidden;
      box-shadow: var(--shadow);
    }
    .table-scroll {
      overflow: auto;
      max-height: calc(100vh - 270px);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 980px;
      font-size: 13px;
    }
    th, td {
      border-bottom: 1px solid var(--line);
      padding: 8px 10px;
      text-align: left;
      vertical-align: top;
    }
    th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: #f8fafc;
      color: #334155;
      font-size: 12px;
    }
    tr:hover td { background: #f8fbff; }
    .sort-button {
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: 700;
      text-align: left;
      padding: 0;
      min-height: 28px;
      white-space: nowrap;
      border-radius: 4px;
    }
    .sort-button:hover { background: var(--soft); color: var(--accent); }
    .sort-button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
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
      border: 1px dashed var(--line-dark);
      border-radius: 8px;
    }
    mark {
      background: #fff2a8;
      color: inherit;
      padding: 0 1px;
      border-radius: 2px;
    }

    /* Estilos da Tabela de Códigos Não Encontrados */
    .code-missing {
      font-family: Consolas, "Courier New", monospace;
      font-weight: 700;
      color: #b91c1c;
      background: #fee2e2;
      border: 1px solid #fecaca;
      padding: 2px 7px;
      border-radius: 4px;
      display: inline-block;
    }
    .badge-missing-status {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      background: #fef2f2;
      color: #991b1b;
      border: 1px solid #fecaca;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
    }
    .btn-search-approx {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: #eff6ff;
      color: var(--accent-dark);
      border: 1px solid #bfdbfe;
      padding: 4px 10px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      width: auto;
      min-height: auto;
      transition: all 0.15s ease;
    }
    .btn-search-approx:hover {
      background: #dbeafe;
      border-color: var(--accent);
    }

    /* Modal de Atualização */
    .modal-overlay {
      position: fixed;
      inset: 0;
      background: rgba(15, 23, 42, 0.55);
      backdrop-filter: blur(4px);
      z-index: 1000;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s ease;
    }
    .modal-overlay.open {
      opacity: 1;
      pointer-events: auto;
    }
    .modal {
      background: #ffffff;
      border-radius: 12px;
      width: min(720px, 100%);
      max-height: 90vh;
      display: flex;
      flex-direction: column;
      box-shadow: 0 20px 40px rgba(15, 23, 42, 0.25);
      overflow: hidden;
      transform: translateY(12px);
      transition: transform 0.2s ease;
    }
    .modal-overlay.open .modal {
      transform: translateY(0);
    }
    .modal-header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      padding: 18px 24px;
      border-bottom: 1px solid var(--line);
      background: #f8fafc;
    }
    .modal-header h2 {
      margin: 0;
      font-size: 18px;
      color: var(--ink);
    }
    .modal-sub {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 13px;
    }
    .close-btn {
      background: transparent;
      border: 0;
      font-size: 24px;
      line-height: 1;
      color: var(--muted);
      cursor: pointer;
      padding: 4px 8px;
      min-height: auto;
      width: auto;
      border-radius: 6px;
    }
    .close-btn:hover {
      background: #e2e8f0;
      color: var(--ink);
    }
    .modal-body {
      padding: 20px 24px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .modal-footer {
      display: flex;
      justify-content: flex-end;
      gap: 10px;
      padding: 16px 24px;
      border-top: 1px solid var(--line);
      background: #f8fafc;
    }
    .section-title {
      font-size: 12px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--muted);
    }
    .table-cards-grid {
      display: grid;
      grid-template-columns: repeat(2, 1fr);
      gap: 10px;
    }
    .table-card {
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 10px 12px;
      background: #fff;
    }
    .table-card-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 4px;
    }
    .table-badge {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
    }
    .badge-18 { background: #e0f2fe; color: #0369a1; }
    .badge-19 { background: #ede9fe; color: #6d28d9; }
    .badge-20 { background: #dcfce7; color: #15803d; }
    .badge-22 { background: #fef3c7; color: #b45309; }
    .table-card-count {
      font-weight: 700;
      color: var(--ink);
      font-size: 14px;
    }
    .table-card-desc {
      font-size: 12px;
      color: var(--muted);
    }
    .table-card-time {
      font-size: 11px;
      color: #94a3b8;
      margin-top: 4px;
    }
    .dropzone {
      border: 2px dashed #cbd5e1;
      border-radius: 10px;
      padding: 22px;
      text-align: center;
      background: #f8fafc;
      cursor: pointer;
      transition: all 0.2s ease;
    }
    .dropzone:hover, .dropzone.dragover {
      border-color: var(--accent);
      background: var(--soft);
    }
    .dropzone-icon {
      font-size: 28px;
      margin-bottom: 6px;
    }
    .dropzone-text {
      font-size: 14px;
      color: var(--ink);
    }
    .dropzone-link {
      color: var(--accent);
      text-decoration: underline;
      font-weight: 600;
    }
    .dropzone-hint {
      font-size: 12px;
      color: var(--muted);
      margin-top: 4px;
    }
    .inbox-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 12px;
      background: #f1f5f9;
      border-radius: 8px;
      font-size: 12px;
      color: var(--muted);
    }
    .btn-subtle {
      background: #fff;
      border: 1px solid var(--line);
      color: var(--ink);
      font-size: 12px;
      font-weight: 600;
      padding: 5px 12px;
      min-height: auto;
      width: auto;
      border-radius: 6px;
      cursor: pointer;
    }
    .btn-subtle:hover {
      background: #e2e8f0;
    }
    .staged-list {
      background: #f8fafc;
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 12px;
    }
    .staged-header {
      font-size: 12px;
      font-weight: 700;
      color: var(--ink);
      margin-bottom: 8px;
    }
    .staged-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 8px 10px;
      background: #fff;
      border: 1px solid var(--line);
      border-radius: 6px;
      margin-bottom: 6px;
      font-size: 13px;
    }
    .staged-item-info {
      display: flex;
      align-items: center;
      gap: 8px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .progress-section {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .progress-bar-wrap {
      width: 100%;
      height: 8px;
      background: #e2e8f0;
      border-radius: 999px;
      overflow: hidden;
    }
    .progress-bar {
      height: 100%;
      background: var(--accent);
      transition: width 0.3s ease;
    }
    .progress-label {
      font-size: 12px;
      color: var(--muted);
      font-weight: 500;
    }
    .modal-alert {
      padding: 10px 12px;
      border-radius: 6px;
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .modal-alert.success {
      background: #ecfdf5;
      color: #065f46;
      border: 1px solid #a7f3d0;
    }
    .modal-alert.error {
      background: #fef2f2;
      color: #991b1b;
      border: 1px solid #fecaca;
    }

    @media (max-width: 860px) {
      .grid { grid-template-columns: 1fr 1fr; }
      .actions { flex-direction: column; }
      .top { align-items: flex-start; flex-direction: column; }
      .table-cards-grid { grid-template-columns: 1fr; }
      .results-bar { flex-direction: column; align-items: stretch; }
    }
    @media (max-width: 560px) {
      .wrap { width: min(100% - 20px, 1440px); }
      .grid { grid-template-columns: 1fr; }
      h1 { font-size: 20px; }
      .table-scroll { max-height: calc(100vh - 380px); }
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap top">
      <div>
        <h1>Pesquisa TUSS 64</h1>
        <div class="subtitle">Busca rápida e exata nas tabelas 18, 19, 20 e 22</div>
        <div class="base-badge" id="baseBadge">
          <span class="base-badge-dot"></span>
          <span id="baseBadgeText">Carregando status da base...</span>
        </div>
      </div>
      <div class="header-actions">
        <button class="secondary" type="button" id="manageBtn">⚙ Gerenciar Tabelas</button>
        <button class="secondary" type="button" id="clearBtn">Limpar</button>
      </div>
    </div>
  </header>

  <main class="wrap">
    <!-- Abas de Modos de Pesquisa -->
    <div class="tabs-nav" role="tablist">
      <button type="button" class="tab-btn active" id="tabBtnSingle" role="tab" aria-selected="true" aria-controls="tabSingle">
        🔍 Pesquisa Individual &amp; Filtros
      </button>
      <button type="button" class="tab-btn" id="tabBtnBatch" role="tab" aria-selected="false" aria-controls="tabBatch">
        📋 Pesquisa em Lote por Texto
      </button>
    </div>

    <!-- Painel 1: Pesquisa Individual -->
    <div id="tabSingle" class="tab-panel active" role="tabpanel" aria-labelledby="tabBtnSingle">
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
              <option value="18">18 - Diárias e Taxas</option>
              <option value="19">19 - Procedimentos</option>
              <option value="20">20 - Medicamentos</option>
              <option value="22">22 - Materiais e OPME</option>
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

        <div class="files" aria-label="Arquivos" id="filesContainer">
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
    </div>

    <!-- Painel 2: Pesquisa em Lote -->
    <div id="tabBatch" class="tab-panel" role="tabpanel" aria-labelledby="tabBtnBatch">
      <form class="search-panel" id="batchForm">
        <label for="batchText" style="font-size: 13.5px; color: var(--ink);">Cole o texto contendo os códigos TUSS:</label>
        <textarea id="batchText" maxlength="1000000" placeholder="Ex.: Existem procedimentos sem forma de envio: 1903205037, 75678420, 60036656..." aria-describedby="batchHelp"></textarea>
        <p class="subtitle" id="batchHelp">Extraímos automaticamente números de 8 a 10 dígitos, removemos duplicatas e pesquisamos com correspondência exata em todas as tabelas (até 5.000 códigos únicos).</p>
        <div class="actions">
          <button type="submit">Extrair e Pesquisar Códigos</button>
        </div>
        <div id="batchInfo" aria-live="polite"></div>
      </form>
    </div>

    <!-- Barra de Status da Busca -->
    <div class="status" role="status">
      <div id="summary">Digite uma busca e pressione Pesquisar.</div>
      <div id="timing"></div>
    </div>

    <!-- Barra de Sub-Abas dos Resultados (Encontrados vs Não Encontrados) -->
    <div class="results-bar" id="resultsBar" hidden>
      <div class="results-subtabs" role="tablist">
        <button type="button" class="subtab-btn active" id="subtabFound" role="tab" aria-selected="true">
          <span class="dot-status dot-green"></span>
          <span>Códigos Encontrados</span>
          <span class="badge-count" id="countFoundBadge">0</span>
        </button>
        <button type="button" class="subtab-btn tab-missing" id="subtabMissing" role="tab" aria-selected="false" hidden>
          <span class="dot-status dot-red"></span>
          <span>Códigos Não Encontrados</span>
          <span class="badge-count" id="countMissingBadge">0</span>
        </button>
      </div>

      <div class="results-actions">
        <button class="secondary" type="button" id="copyMissingBtn" hidden title="Copiar lista de códigos não encontrados para a área de transferência">📋 Copiar Não Encontrados</button>
        <button class="secondary" type="button" id="csvExportBtn">📥 Exportar CSV</button>
      </div>
    </div>

    <!-- Grid / Tabela de Resultados -->
    <section id="results" class="empty">Nenhuma pesquisa executada ainda.</section>
  </main>

  <!-- Modal Gerenciar e Atualizar Tabelas -->
  <div class="modal-overlay" id="manageModal" aria-hidden="true">
    <div class="modal" role="dialog" aria-labelledby="modalTitle">
      <div class="modal-header">
        <div>
          <h2 id="modalTitle">Gerenciador de Tabelas TUSS</h2>
          <p class="modal-sub">Atualize apenas as tabelas que mudaram ou todas de uma vez a partir dos arquivos .txt ou planilhas .xlsx da ANS.</p>
        </div>
        <button type="button" class="close-btn" id="closeModalBtn" aria-label="Fechar">&times;</button>
      </div>

      <div class="modal-body">
        <div class="section-title">Base Atual do Sistema</div>
        <div class="table-cards-grid" id="modalCardsGrid">
          <!-- Renderizado via JS -->
        </div>

        <div class="section-title" style="margin-top: 10px;">Atualização de Tabelas</div>
        <div class="dropzone" id="dropzone">
          <div class="dropzone-icon">📥</div>
          <div class="dropzone-text"><strong>Arraste os arquivos .txt ou .xlsx da ANS aqui</strong> ou <span class="dropzone-link">clique para selecionar</span></div>
          <div class="dropzone-hint">Você pode enviar arquivos de texto (.txt) ou planilhas Excel (.xlsx), para uma tabela única ou várias ao mesmo tempo.</div>
          <input type="file" id="fileInput" multiple accept=".txt,.xlsx" style="display:none">
        </div>

        <div class="inbox-bar">
          <span>Ou utilize os arquivos copiados na pasta <code>data/inbox/</code></span>
          <button type="button" class="btn-subtle" id="checkInboxBtn">Verificar pasta inbox</button>
        </div>

        <div class="staged-list" id="stagedList" hidden>
          <div class="staged-header">Arquivos identificados e prontos para aplicar:</div>
          <div id="stagedItems"></div>
        </div>

        <div class="progress-section" id="progressSection" hidden>
          <div class="progress-bar-wrap">
            <div class="progress-bar" id="progressBar" style="width: 0%"></div>
          </div>
          <div class="progress-label" id="progressLabel">Preparando atualização...</div>
        </div>

        <div class="modal-alert" id="modalAlert" hidden></div>
      </div>

      <div class="modal-footer">
        <button type="button" class="secondary" id="modalCloseBtn">Fechar</button>
        <button type="button" id="applyUpdateBtn" disabled>Iniciar Atualização</button>
      </div>
    </div>
  </div>

  <script>
    // Seletores principais
    const tabBtnSingle = document.querySelector("#tabBtnSingle");
    const tabBtnBatch = document.querySelector("#tabBtnBatch");
    const tabSingle = document.querySelector("#tabSingle");
    const tabBatch = document.querySelector("#tabBatch");

    const form = document.querySelector("#searchForm");
    const batchForm = document.querySelector("#batchForm");
    const batchInfo = document.querySelector("#batchInfo");
    const results = document.querySelector("#results");
    const resultsBar = document.querySelector("#resultsBar");
    const subtabFound = document.querySelector("#subtabFound");
    const subtabMissing = document.querySelector("#subtabMissing");
    const countFoundBadge = document.querySelector("#countFoundBadge");
    const countMissingBadge = document.querySelector("#countMissingBadge");
    const summary = document.querySelector("#summary");
    const timing = document.querySelector("#timing");
    const clearBtn = document.querySelector("#clearBtn");
    const csvBtn = document.querySelector("#csvBtn");
    const csvExportBtn = document.querySelector("#csvExportBtn");
    const copyMissingBtn = document.querySelector("#copyMissingBtn");
    const baseBadgeText = document.querySelector("#baseBadgeText");

    // Modal elements
    const manageBtn = document.querySelector("#manageBtn");
    const manageModal = document.querySelector("#manageModal");
    const closeModalBtn = document.querySelector("#closeModalBtn");
    const modalCloseBtn = document.querySelector("#modalCloseBtn");
    const dropzone = document.querySelector("#dropzone");
    const fileInput = document.querySelector("#fileInput");
    const stagedList = document.querySelector("#stagedList");
    const stagedItems = document.querySelector("#stagedItems");
    const applyUpdateBtn = document.querySelector("#applyUpdateBtn");
    const progressSection = document.querySelector("#progressSection");
    const progressBar = document.querySelector("#progressBar");
    const progressLabel = document.querySelector("#progressLabel");
    const modalAlert = document.querySelector("#modalAlert");
    const modalCardsGrid = document.querySelector("#modalCardsGrid");
    const checkInboxBtn = document.querySelector("#checkInboxBtn");

    // Estado da aplicação
    let busy = false;
    let activeMainTab = "single"; // "single" | "batch"
    let activeResultsView = "found"; // "found" | "missing"
    let lastFoundRows = [];
    let lastMissingCodes = [];
    let sortColumn = null;
    let sortDirection = 1;
    let missingSortColumn = "index";
    let missingSortDirection = 1;
    let lastQuery = "";
    let stagedFiles = [];
    let pollInterval = null;

    const resultColumns = [
      "_arquivo",
      "Terminologia",
      "Código TUSS",
      "Forma de envio",
      "Código do grupo",
      "Descrição do grupo",
      "Data de início de vigência",
      "Data de fim de vigência",
      "Data de fim de implantação"
    ];

    function formatNumber(num) {
      return Number(num || 0).toLocaleString("pt-BR");
    }

    function htmlEscape(value) {
      return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function highlight(text, query) {
      const safeText = htmlEscape(text);
      if (!query) return safeText;
      const terms = query.split(/\s+/).map(t => t.trim()).filter(Boolean);
      if (!terms.length) return safeText;
      const escapedTerms = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      const pattern = new RegExp(`(${escapedTerms.join("|")})`, "gi");
      return safeText.replace(pattern, "<mark>$1</mark>");
    }

    // Navegação entre Abas Principais
    function switchMainTab(tab) {
      activeMainTab = tab;
      if (tab === "single") {
        tabBtnSingle.classList.add("active");
        tabBtnSingle.setAttribute("aria-selected", "true");
        tabBtnBatch.classList.remove("active");
        tabBtnBatch.setAttribute("aria-selected", "false");
        tabSingle.classList.add("active");
        tabBatch.classList.remove("active");
        document.querySelector("#q").focus();
      } else {
        tabBtnBatch.classList.add("active");
        tabBtnBatch.setAttribute("aria-selected", "true");
        tabBtnSingle.classList.remove("active");
        tabBtnSingle.setAttribute("aria-selected", "false");
        tabBatch.classList.add("active");
        tabSingle.classList.remove("active");
        document.querySelector("#batchText").focus();
      }
    }

    tabBtnSingle.addEventListener("click", () => switchMainTab("single"));
    tabBtnBatch.addEventListener("click", () => switchMainTab("batch"));

    // Navegação entre Sub-Abas de Resultados (Encontrados vs Não Encontrados)
    function switchResultsView(view) {
      activeResultsView = view;
      if (view === "found") {
        subtabFound.classList.add("active");
        subtabFound.setAttribute("aria-selected", "true");
        subtabMissing.classList.remove("active");
        subtabMissing.setAttribute("aria-selected", "false");
        csvExportBtn.textContent = "📥 Exportar Encontrados (CSV)";
        renderFoundTable(lastFoundRows, lastQuery);
      } else {
        subtabMissing.classList.add("active");
        subtabMissing.setAttribute("aria-selected", "true");
        subtabFound.classList.remove("active");
        subtabFound.setAttribute("aria-selected", "false");
        csvExportBtn.textContent = "📥 Exportar Não Encontrados (CSV)";
        renderMissingTable(lastMissingCodes);
      }
    }

    subtabFound.addEventListener("click", () => switchResultsView("found"));
    subtabMissing.addEventListener("click", () => switchResultsView("missing"));

    // Renderização do Grid de Códigos Encontrados
    function renderFoundTable(rows, query) {
      if (!rows || !rows.length) {
        results.className = "empty";
        results.textContent = "Nenhum resultado encontrado para os critérios informados.";
        return;
      }
      const sorted = [...rows];
      if (sortColumn) {
        sorted.sort((a, b) => {
          const valA = String(a[sortColumn] ?? "");
          const valB = String(b[sortColumn] ?? "");
          return valA.localeCompare(valB, "pt-BR", { numeric: true }) * sortDirection;
        });
      }
      const headers = resultColumns.map(column => {
        const arrow = sortColumn === column ? (sortDirection === 1 ? " ▲" : " ▼") : "";
        return `<th><button type="button" class="sort-button" data-column="${htmlEscape(column)}">${htmlEscape(column)}${arrow}</button></th>`;
      }).join("");

      const body = sorted.map(row => {
        return `<tr>` + resultColumns.map(column => {
          const value = row[column] ?? "";
          if (column === "Código TUSS") {
            return `<td class="code">${highlight(value, query)}</td>`;
          }
          return `<td>${highlight(value, query)}</td>`;
        }).join("") + `</tr>`;
      }).join("");

      results.className = "table-shell";
      results.innerHTML = `<div class="table-scroll"><table><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;
      results.querySelectorAll(".sort-button").forEach(button => {
        button.addEventListener("click", () => {
          const col = button.dataset.column;
          if (sortColumn === col) {
            sortDirection *= -1;
          } else {
            sortColumn = col;
            sortDirection = 1;
          }
          renderFoundTable(lastFoundRows, lastQuery);
        });
      });
    }

    // Renderização do Grid Separado de Códigos Não Encontrados
    function renderMissingTable(codes) {
      if (!codes || !codes.length) {
        results.className = "empty";
        results.textContent = "Nenhum código não encontrado.";
        return;
      }

      let items = codes.map((code, idx) => ({
        index: idx + 1,
        code: code,
        digits: `${code.length} dígitos`,
        status: "Não localizado nas tabelas 18, 19, 20 e 22"
      }));

      if (missingSortColumn === "code") {
        items.sort((a, b) => a.code.localeCompare(b.code, "pt-BR", { numeric: true }) * missingSortDirection);
      } else {
        items.sort((a, b) => (a.index - b.index) * missingSortDirection);
      }

      const arrowIndex = missingSortColumn === "index" ? (missingSortDirection === 1 ? " ▲" : " ▼") : "";
      const arrowCode = missingSortColumn === "code" ? (missingSortDirection === 1 ? " ▲" : " ▼") : "";

      const headers = `
        <th style="width: 70px;"><button type="button" class="sort-button" id="sortMissingIdx">#${arrowIndex}</button></th>
        <th style="width: 200px;"><button type="button" class="sort-button" id="sortMissingCode">Código Pesquisado${arrowCode}</button></th>
        <th style="width: 140px;">Extensão</th>
        <th>Situação na Base</th>
        <th style="width: 180px; text-align: center;">Ação Sugerida</th>
      `;

      const body = items.map(item => `
        <tr>
          <td style="color: var(--muted); font-size: 12px; font-weight: 600;">${item.index}</td>
          <td><span class="code-missing">${htmlEscape(item.code)}</span></td>
          <td style="color: var(--muted); font-size: 12.5px;">${item.digits}</td>
          <td>
            <span class="badge-missing-status">
              <span class="dot-status dot-red"></span>
              ${item.status}
            </span>
          </td>
          <td style="text-align: center;">
            <button type="button" class="btn-search-approx" data-approx="${htmlEscape(item.code)}">
              🔍 Buscar aproximado
            </button>
          </td>
        </tr>
      `).join("");

      results.className = "table-shell";
      results.innerHTML = `<div class="table-scroll"><table><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table></div>`;

      document.querySelector("#sortMissingIdx").addEventListener("click", () => {
        if (missingSortColumn === "index") {
          missingSortDirection *= -1;
        } else {
          missingSortColumn = "index";
          missingSortDirection = 1;
        }
        renderMissingTable(lastMissingCodes);
      });

      document.querySelector("#sortMissingCode").addEventListener("click", () => {
        if (missingSortColumn === "code") {
          missingSortDirection *= -1;
        } else {
          missingSortColumn = "code";
          missingSortDirection = 1;
        }
        renderMissingTable(lastMissingCodes);
      });

      results.querySelectorAll("[data-approx]").forEach(btn => {
        btn.addEventListener("click", () => {
          searchApproximate(btn.dataset.approx);
        });
      });
    }

    // Ação: Buscar Aproximado na Aba Individual
    function searchApproximate(code) {
      switchMainTab("single");
      const qInput = document.querySelector("#q");
      qInput.value = code;
      document.querySelector("#exact").checked = false;
      document.querySelector("#table").value = "";
      document.querySelector("#form").value = "";
      form.dispatchEvent(new Event("submit", { cancelable: true }));
      window.scrollTo({ top: 180, behavior: "smooth" });
    }

    // Ação: Copiar Lista de Códigos Não Encontrados para o Clipboard
    async function copyMissingList(btnElement) {
      if (!lastMissingCodes.length) return;
      const textToCopy = lastMissingCodes.join("\n");
      try {
        await navigator.clipboard.writeText(textToCopy);
        const originalText = btnElement.textContent;
        btnElement.textContent = "✓ Lista Copiada!";
        btnElement.style.color = "#15803d";
        btnElement.style.borderColor = "#86efac";
        setTimeout(() => {
          btnElement.textContent = originalText;
          btnElement.style.color = "";
          btnElement.style.borderColor = "";
        }, 2500);
      } catch (err) {
        // Fallback caso navigator.clipboard falhe
        const textarea = document.createElement("textarea");
        textarea.value = textToCopy;
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand("copy");
        document.body.removeChild(textarea);
        btnElement.textContent = "✓ Copiado!";
        setTimeout(() => { btnElement.textContent = "📋 Copiar Lista"; }, 2500);
      }
    }

    copyMissingBtn.addEventListener("click", () => copyMissingList(copyMissingBtn));

    // Exportação CSV
    function exportFoundCSV() {
      if (!lastFoundRows.length) return;
      const csv = [
        resultColumns.join(";"),
        ...lastFoundRows.map(row => resultColumns.map(column => {
          const value = String(row[column] ?? "").replace(/"/g, '""');
          return /[";\n\r]/.test(value) ? `"${value}"` : value;
        }).join(";"))
      ].join("\n");
      downloadCSV(csv, "resultado_tuss_encontrados.csv");
    }

    function exportMissingCSV() {
      if (!lastMissingCodes.length) return;
      const csv = [
        "#;Código TUSS;Extensão;Situação",
        ...lastMissingCodes.map((code, idx) => `${idx + 1};"${code}";"${code.length} dígitos";"Não localizado nas tabelas 18, 19, 20 e 22"`)
      ].join("\n");
      downloadCSV(csv, "codigos_nao_encontrados.csv");
    }

    function downloadCSV(csvContent, filename) {
      const blob = new Blob(["\ufeff" + csvContent], { type: "text/csv;charset=utf-8" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      link.click();
      URL.revokeObjectURL(link.href);
    }

    csvBtn.addEventListener("click", exportFoundCSV);
    csvExportBtn.addEventListener("click", () => {
      if (activeResultsView === "missing") {
        exportMissingCSV();
      } else {
        exportFoundCSV();
      }
    });

    function setBusy(state) {
      busy = state;
      form.querySelectorAll("button, input, select").forEach(item => item.disabled = state);
      batchForm.querySelectorAll("button, textarea").forEach(item => item.disabled = state);
    }

    // Submissão: Pesquisa Individual
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      const started = performance.now();
      summary.textContent = "Pesquisando...";
      timing.textContent = "";

      const params = new URLSearchParams(new FormData(form));
      lastQuery = params.get("q") || "";

      try {
        const res = await fetch(`/api/search?${params.toString()}`);
        if (!res.ok) throw new Error("Erro na consulta.");
        const data = await res.json();

        lastFoundRows = data.results || [];
        lastMissingCodes = [];
        sortColumn = null;
        sortDirection = 1;

        // Atualizar abas de resultados
        resultsBar.hidden = false;
        subtabMissing.hidden = true;
        copyMissingBtn.hidden = true;
        countFoundBadge.textContent = formatNumber(data.count);
        countMissingBadge.textContent = "0";
        activeResultsView = "found";
        subtabFound.classList.add("active");
        subtabMissing.classList.remove("active");
        csvExportBtn.textContent = "📥 Exportar CSV";

        const elapsed = ((performance.now() - started) / 1000).toFixed(2);
        summary.innerHTML = `Encontrados <strong>${formatNumber(data.count)}</strong> resultados${data.limited ? " (exibindo os primeiros " + data.maxResults + ")" : ""}.`;
        timing.textContent = `Tempo: ${elapsed}s`;
        renderFoundTable(lastFoundRows, lastQuery);
      } catch (err) {
        summary.textContent = "Erro ao executar pesquisa.";
        results.className = "empty";
        results.textContent = err.message;
      } finally {
        setBusy(false);
      }
    });

    // Submissão: Pesquisa em Lote
    batchForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (busy) return;
      const text = document.querySelector("#batchText").value.trim();
      if (!text) return;
      setBusy(true);
      batchInfo.innerHTML = `<div style="padding: 10px; color: var(--muted); font-size: 13px;">Extraindo e pesquisando códigos no banco...</div>`;

      try {
        const res = await fetch("/api/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Erro na consulta em lote.");

        lastFoundRows = data.results || [];
        lastMissingCodes = data.missing || [];
        lastQuery = "";
        sortColumn = null;
        sortDirection = 1;
        missingSortColumn = "index";
        missingSortDirection = 1;

        const totalPesquisados = data.codes ? data.codes.length : 0;
        const totalEncontrados = data.foundCodes || 0;
        const totalLinhas = data.count || 0;
        const totalNaoEncontrados = lastMissingCodes.length;

        summary.innerHTML = `Códigos pesquisados: <strong>${formatNumber(totalPesquisados)}</strong> | Encontrados: <strong>${formatNumber(totalEncontrados)}</strong> | Resultados: <strong>${formatNumber(totalLinhas)}</strong> | Não encontrados: <strong style="color:${totalNaoEncontrados ? '#b91c1c' : '#15803d'};">${formatNumber(totalNaoEncontrados)}</strong>`;
        timing.textContent = "";

        // Atualiza barra de resultados e sub-abas
        resultsBar.hidden = false;
        countFoundBadge.textContent = formatNumber(totalLinhas);
        countMissingBadge.textContent = formatNumber(totalNaoEncontrados);

        if (totalNaoEncontrados > 0) {
          subtabMissing.hidden = false;
          copyMissingBtn.hidden = false;

          // Renderizar caixa de alerta no batchInfo sem estourar tela
          const chipsLimit = 60;
          const displayChips = lastMissingCodes.slice(0, chipsLimit);
          const remaining = totalNaoEncontrados - chipsLimit;

          batchInfo.innerHTML = `
            <div class="missing-box">
              <div class="missing-box-header">
                <div class="missing-box-title">
                  <span>⚠️</span>
                  <span><strong>${formatNumber(totalNaoEncontrados)}</strong> código(s) não foram localizados na base de dados</span>
                </div>
                <div class="missing-box-actions">
                  <button type="button" class="btn-chip-action" id="openMissingGridBtn">📊 Abrir Grid de Não Encontrados</button>
                  <button type="button" class="btn-chip-action" id="copyMissingChipsBtn">📋 Copiar Lista</button>
                </div>
              </div>
              <div class="chips-container">
                ${displayChips.map(c => `<span class="code-chip">${htmlEscape(c)}</span>`).join("")}
                ${remaining > 0 ? `<span class="code-chip chip-more">+${formatNumber(remaining)} outros códigos...</span>` : ""}
              </div>
            </div>
          `;

          document.querySelector("#openMissingGridBtn").addEventListener("click", () => {
            switchResultsView("missing");
            results.scrollIntoView({ behavior: "smooth", block: "start" });
          });
          document.querySelector("#copyMissingChipsBtn").addEventListener("click", function() {
            copyMissingList(this);
          });

          // Se nenhum código foi encontrado, focar diretamente na aba de não encontrados
          if (totalEncontrados === 0) {
            switchResultsView("missing");
          } else {
            switchResultsView("found");
          }

        } else {
          subtabMissing.hidden = true;
          copyMissingBtn.hidden = true;
          batchInfo.innerHTML = `
            <div class="success-box">
              <span>✓</span>
              <span>Todos os <strong>${formatNumber(totalPesquisados)}</strong> códigos pesquisados foram localizados com sucesso nas tabelas TUSS!</span>
            </div>
          `;
          switchResultsView("found");
        }

      } catch (err) {
        batchInfo.innerHTML = `<div style="padding: 10px; color: #991b1b; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; font-size: 13px;">${htmlEscape(err.message)}</div>`;
      } finally {
        setBusy(false);
      }
    });

    // Botão Limpar
    clearBtn.addEventListener("click", () => {
      form.reset();
      batchForm.reset();
      batchInfo.innerHTML = "";
      document.querySelectorAll("input[name=file]").forEach(item => item.checked = true);
      lastFoundRows = [];
      lastMissingCodes = [];
      sortColumn = null;
      sortDirection = 1;
      missingSortColumn = "index";
      missingSortDirection = 1;
      lastQuery = "";
      resultsBar.hidden = true;
      subtabMissing.hidden = true;
      copyMissingBtn.hidden = true;
      summary.textContent = "Digite uma busca e pressione Pesquisar.";
      timing.textContent = "";
      results.className = "empty";
      results.textContent = "Nenhuma pesquisa executada ainda.";
      if (activeMainTab === "single") {
        document.querySelector("#q").focus();
      } else {
        document.querySelector("#batchText").focus();
      }
    });

    // Atualização de Status da Base
    async function refreshStatus() {
      try {
        const res = await fetch("/api/status");
        if (!res.ok) return;
        const data = await res.json();
        const total = formatNumber(data.total_rows);
        const lastUp = data.last_update ? ` • Atualizado em ${data.last_update}` : "";
        baseBadgeText.textContent = `Base ativa: ${total} registros${lastUp}`;

        modalCardsGrid.innerHTML = "";
        const tableNos = ["18", "19", "20", "22"];
        tableNos.forEach(num => {
          const info = data.tables[num] || { name: "", count: 0, last_update: null };
          const card = document.createElement("div");
          card.className = "table-card";
          card.innerHTML = `
            <div class="table-card-top">
              <span class="table-badge badge-${num}">Tabela ${num}</span>
              <span class="table-card-count">${formatNumber(info.count)}</span>
            </div>
            <div class="table-card-desc">${htmlEscape(info.name)}</div>
            <div class="table-card-time">${info.last_update ? "Última carga: " + htmlEscape(info.last_update) : "Nenhuma carga registrada"}</div>
          `;
          modalCardsGrid.appendChild(card);
        });
      } catch (err) {
        baseBadgeText.textContent = "Base TUSS local pronta";
      }
    }

    // Modal de Atualização
    function openModal() {
      manageModal.classList.add("open");
      manageModal.setAttribute("aria-hidden", "false");
      refreshStatus();
      modalAlert.hidden = true;
    }

    function closeModal() {
      manageModal.classList.remove("open");
      manageModal.setAttribute("aria-hidden", "true");
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
    }

    manageBtn.addEventListener("click", openModal);
    closeModalBtn.addEventListener("click", closeModal);
    modalCloseBtn.addEventListener("click", closeModal);
    manageModal.addEventListener("click", (e) => {
      if (e.target === manageModal) closeModal();
    });

    // Dropzone & File upload
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("dragover");
      if (e.dataTransfer.files && e.dataTransfer.files.length) {
        handleFilesSelected(e.dataTransfer.files);
      }
    });

    fileInput.addEventListener("change", () => {
      if (fileInput.files && fileInput.files.length) {
        handleFilesSelected(fileInput.files);
      }
    });

    async function handleFilesSelected(fileList) {
      modalAlert.hidden = true;
      progressSection.hidden = false;
      progressBar.style.width = "10%";
      progressLabel.textContent = `Enviando e validando ${fileList.length} arquivo(s)...`;

      for (let i = 0; i < fileList.length; i++) {
        const file = fileList[i];
        try {
          const uploadRes = await fetch(`/api/admin/upload?filename=${encodeURIComponent(file.name)}`, {
            method: "POST",
            headers: { "Content-Type": "application/octet-stream" },
            body: file
          });

          const data = await uploadRes.json();
          if (!uploadRes.ok) {
            throw new Error(data.error || `Falha no envio de ${file.name}`);
          }

          stagedFiles.push(data);
        } catch (err) {
          showAlert("error", err.message);
        }
      }

      progressSection.hidden = true;
      fileInput.value = "";
      renderStagedList();
    }

    function renderStagedList() {
      if (!stagedFiles.length) {
        stagedList.hidden = true;
        applyUpdateBtn.disabled = true;
        return;
      }

      stagedList.hidden = false;
      stagedItems.innerHTML = "";
      stagedFiles.forEach((item, idx) => {
        const row = document.createElement("div");
        row.className = "staged-item";
        row.innerHTML = `
          <div class="staged-item-info">
            <span class="table-badge badge-${item.table_no}">Tabela ${item.table_no}</span>
            <strong>${htmlEscape(item.filename)}</strong>
            <span style="color:var(--muted)">(${htmlEscape(item.table_name)})</span>
          </div>
          <button type="button" class="close-btn" style="font-size:16px;" title="Remover">&times;</button>
        `;
        row.querySelector("button").addEventListener("click", () => {
          stagedFiles.splice(idx, 1);
          renderStagedList();
        });
        stagedItems.appendChild(row);
      });

      applyUpdateBtn.disabled = false;
    }

    function showAlert(type, message) {
      modalAlert.className = `modal-alert ${type}`;
      modalAlert.textContent = message;
      modalAlert.hidden = false;
    }

    // Botão verificar inbox
    checkInboxBtn.addEventListener("click", async () => {
      modalAlert.hidden = true;
      try {
        const res = await fetch("/api/admin/inbox");
        const data = await res.json();
        if (!data.files || !data.files.length) {
          showAlert("error", "Nenhum arquivo .txt ou .xlsx encontrado na pasta data/inbox/.");
          return;
        }

        stagedFiles = data.files.map(f => ({
          filename: f.filename,
          table_no: f.table_no,
          table_name: f.table_name,
          from_inbox: true
        }));
        renderStagedList();
        showAlert("success", `${stagedFiles.length} arquivo(s) identificado(s) na pasta data/inbox/.`);
      } catch (err) {
        showAlert("error", "Erro ao verificar pasta inbox: " + err.message);
      }
    });

    // Disparar atualização das tabelas
    applyUpdateBtn.addEventListener("click", async () => {
      if (!stagedFiles.length) return;
      applyUpdateBtn.disabled = true;
      modalCloseBtn.disabled = true;
      modalAlert.hidden = true;
      progressSection.hidden = false;
      progressBar.style.width = "5%";
      progressLabel.textContent = "Disparando atualização no banco de dados...";

      const hasInbox = stagedFiles.some(f => f.from_inbox);
      const endpoint = hasInbox ? "/api/admin/process-inbox" : "/api/admin/process";
      const payload = hasInbox ? {} : { files: stagedFiles.map(f => f.filename) };

      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });

        const initData = await res.json();
        if (!res.ok) {
          throw new Error(initData.error || "Falha ao iniciar atualização.");
        }

        pollInterval = setInterval(async () => {
          try {
            const pRes = await fetch("/api/admin/progress");
            const pData = await pRes.json();
            const pct = Math.min(100, Math.round((pData.progress || 0) * 100));
            progressBar.style.width = `${pct}%`;
            progressLabel.textContent = pData.message || "Processando...";

            if (pData.error) {
              clearInterval(pollInterval);
              pollInterval = null;
              progressSection.hidden = true;
              applyUpdateBtn.disabled = false;
              modalCloseBtn.disabled = false;
              showAlert("error", pData.error);
            } else if (!pData.running && pct >= 100) {
              clearInterval(pollInterval);
              pollInterval = null;
              progressSection.hidden = true;
              applyUpdateBtn.disabled = false;
              modalCloseBtn.disabled = false;
              stagedFiles = [];
              renderStagedList();
              showAlert("success", "Tabelas atualizadas com sucesso! A base já está ativa.");
              refreshStatus();
            }
          } catch (pErr) {
            // Ignorar erro transitório durante checkpoint
          }
        }, 600);

      } catch (err) {
        progressSection.hidden = true;
        applyUpdateBtn.disabled = false;
        modalCloseBtn.disabled = false;
        showAlert("error", err.message);
      }
    });

    refreshStatus();
    document.querySelector("#q").focus();
  </script>
</body>
</html>
"""


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        parsed = urlparse(self.path)

        if parsed.path == "/api/batch":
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
            return

        if parsed.path == "/api/admin/upload":
            try:
                query_params = parse_qs(parsed.query)
                raw_filename = query_params.get("filename", [""])[0]
                if not raw_filename:
                    raise ValueError("Nome do arquivo não informado.")

                safe_name = make_safe_filename(raw_filename)
                ensure_storage()
                temp_file_path = TEMP_DIR / safe_name

                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0:
                    raise ValueError("Conteúdo do arquivo vazio.")
                if length > 300_000_000:  # 300MB
                    raise ValueError("Arquivo muito grande (máximo 300MB).")

                # Stream file to disk in 64KB chunks to conserve RAM
                with temp_file_path.open("wb") as f:
                    remaining = length
                    while remaining > 0:
                        chunk_size = min(remaining, 65536)
                        chunk = self.rfile.read(chunk_size)
                        if not chunk:
                            break
                        f.write(chunk)
                        remaining -= len(chunk)

                # Inspect uploaded file to verify format and identify table
                info = updater.inspect_file(temp_file_path)
                self.send_json({
                    "success": True,
                    "filename": safe_name,
                    "table_no": info["table_no"],
                    "table_name": info["table_name"],
                    "file_size": info["file_size"],
                })
            except Exception as err:
                # Clean up failed temp file if it was created
                try:
                    if "temp_file_path" in locals() and temp_file_path.exists():
                        temp_file_path.unlink()
                except Exception:
                    pass
                self.send_json({"error": str(err)}, status=400)
            return

        if parsed.path == "/api/admin/process":
            if get_update_state()["running"]:
                self.send_json({"error": "Já existe uma atualização em andamento."}, status=409)
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
                payload = {}
                if length > 0:
                    payload = json.loads(self.rfile.read(length).decode("utf-8"))

                filenames = payload.get("files", [])
                ensure_storage()
                if filenames:
                    file_paths = [TEMP_DIR / make_safe_filename(f) for f in filenames if (TEMP_DIR / make_safe_filename(f)).exists()]
                else:
                    file_paths = [p for p in TEMP_DIR.glob("*") if p.is_file() and p.suffix.lower() in [".txt", ".xlsx"]]

                if not file_paths:
                    raise ValueError("Nenhum arquivo encontrado para processamento.")

                # Start worker in background
                worker_thread = threading.Thread(target=run_update_worker, args=(file_paths,), daemon=True)
                worker_thread.start()
                self.send_json({"started": True, "message": "Atualização iniciada com sucesso."})
            except Exception as err:
                self.send_json({"error": str(err)}, status=400)
            return

        if parsed.path == "/api/admin/process-inbox":
            if get_update_state()["running"]:
                self.send_json({"error": "Já existe uma atualização em andamento."}, status=409)
                return

            try:
                ensure_storage()
                inbox_files = [p for p in INBOX_DIR.glob("*") if p.is_file() and p.suffix.lower() in [".txt", ".xlsx"]]
                if not inbox_files:
                    raise ValueError("Nenhum arquivo .txt ou .xlsx encontrado em data/inbox/.")

                worker_thread = threading.Thread(target=run_update_worker, args=(inbox_files,), daemon=True)
                worker_thread.start()
                self.send_json({"started": True, "message": "Atualização dos arquivos da pasta inbox iniciada."})
            except Exception as err:
                self.send_json({"error": str(err)}, status=400)
            return

        if parsed.path == "/api/admin/cancel-upload":
            try:
                ensure_storage()
                updater.clean_files(list(TEMP_DIR.glob("*")))
                self.send_json({"success": True})
            except Exception as err:
                self.send_json({"error": str(err)}, status=400)
            return

        self.send_error(404)

    def do_GET(self):
        parsed = urlparse(self.path)

        if parsed.path == "/":
            self.send_text(INDEX_HTML, "text/html; charset=utf-8")
            return

        if parsed.path == "/api/search":
            payload = search_rows(parse_qs(parsed.query))
            self.send_json(payload)
            return

        if parsed.path == "/api/status":
            ensure_index()
            status = updater.get_database_status(DB_PATH)
            self.send_json(status)
            return

        if parsed.path == "/api/admin/progress":
            self.send_json(get_update_state())
            return

        if parsed.path == "/api/admin/inbox":
            ensure_storage()
            inbox_files = []
            for p in INBOX_DIR.glob("*"):
                if p.is_file() and p.suffix.lower() in [".txt", ".xlsx"]:
                    try:
                        info = updater.inspect_file(p)
                        inbox_files.append({
                            "filename": p.name,
                            "table_no": info["table_no"],
                            "table_name": info["table_name"],
                            "file_size": info["file_size"],
                        })
                    except Exception:
                        pass
            self.send_json({"files": inbox_files})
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


class AppServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    ensure_index()
    server = AppServer(("127.0.0.1", 8000), Handler)
    print("Pesquisa TUSS 64")
    print("Acesse: http://127.0.0.1:8000")
    print("Pressione Ctrl+C para encerrar.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
