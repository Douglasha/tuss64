from __future__ import annotations

import datetime
import os
import re
import shutil
import sqlite3
import unicodedata
from pathlib import Path
from typing import Callable, Generator

import zipfile
import xml.etree.ElementTree as ET

TABLE_NAMES = {
    "18": "Diárias, taxas e gases medicinais",
    "19": "Procedimentos médicos",
    "20": "Medicamentos",
    "22": "Materiais e OPME",
}

DEFAULT_ENCODING = "cp1252"
BATCH_SIZE = 5000


def normalize(value: str) -> str:
    value = unicodedata.normalize("NFKD", str(value or ""))
    value = "".join(char for char in value if not unicodedata.combining(char))
    return value.casefold()


def detect_file_encoding(path: Path) -> str:
    """Detects encoding by trying utf-8 then cp1252."""
    try:
        with path.open("r", encoding="utf-8") as f:
            for _ in range(50):
                if not f.readline():
                    break
            return "utf-8"
    except UnicodeDecodeError:
        return "cp1252"


def find_header(lines: list[str]) -> tuple[int, list[str]]:
    for index, line in enumerate(lines):
        parts = [part.strip().strip('"') for part in line.rstrip("\n\r").split("\t")]
        if parts and normalize(parts[0]) == "terminologia":
            return index, parts
    return -1, []


def col_to_idx(col_str: str) -> int:
    """Converts column letters like 'A', 'B', 'Z', 'AA' to 0-based index."""
    idx = 0
    for char in col_str.upper():
        if "A" <= char <= "Z":
            idx = idx * 26 + (ord(char) - ord("A") + 1)
    return max(0, idx - 1)


def excel_serial_to_date(val: str) -> str:
    """Converts Excel serial date number to DD/MM/YYYY string if applicable."""
    try:
        num = float(val)
        if 32874 <= num <= 73050 and num == int(num):
            d = datetime.date(1899, 12, 30) + datetime.timedelta(days=int(num))
            return d.strftime("%d/%m/%Y")
    except (ValueError, OverflowError):
        pass
    return val


def get_xlsx_shared_strings(z: zipfile.ZipFile) -> list[str]:
    shared_strings = []
    if "xl/sharedStrings.xml" in z.namelist():
        sst_root = ET.fromstring(z.read("xl/sharedStrings.xml"))
        for si in sst_root.findall(".//{*}si"):
            text_parts = [t.text or "" for t in si.findall(".//{*}t")]
            shared_strings.append("".join(text_parts))
    return shared_strings


def get_xlsx_sheets(z: zipfile.ZipFile) -> list[tuple[str, str]]:
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    wb_rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
    rel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in wb_rels.findall(".//{*}Relationship")}

    sheets = []
    for sheet in wb.findall(".//{*}sheet"):
        name = sheet.attrib.get("name", "")
        rid = sheet.attrib.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
        if rid and rid in rel_map:
            target = "xl/" + rel_map[rid].lstrip("/")
            sheets.append((name, target))
    return sheets


def inspect_xlsx(file_path: Path) -> dict:
    if not file_path.exists() or file_path.stat().st_size == 0:
        raise ValueError(f"Arquivo vazio ou inexistente: {file_path.name}")

    try:
        with zipfile.ZipFile(file_path) as z:
            shared_strings = get_xlsx_shared_strings(z)
            sheets = get_xlsx_sheets(z)

            target_sheet_info = None
            for sheet_name, target in sheets:
                if len(sheets) > 1 and normalize(sheet_name) == "capa":
                    continue

                header = None
                detected_table_no = None
                header_index = -1
                row_idx = 0

                with z.open(target) as sheet_xml:
                    context = ET.iterparse(sheet_xml, events=("end",))
                    for event, elem in context:
                        if elem.tag.endswith("row"):
                            row_idx += 1
                            cells = {}
                            max_col = -1
                            for c in elem.findall(".//{*}c"):
                                r_attr = c.attrib.get("r", "")
                                col_letters = "".join(filter(str.isalpha, r_attr))
                                if not col_letters:
                                    continue
                                c_idx = col_to_idx(col_letters)
                                if c_idx > max_col:
                                    max_col = c_idx

                                t = c.attrib.get("t")
                                v = c.find(".//{*}v")
                                val = v.text if v is not None else ""
                                if t == "s" and val.isdigit() and int(val) < len(shared_strings):
                                    val = shared_strings[int(val)]
                                elif t == "inlineStr":
                                    is_elem = c.find(".//{*}is")
                                    if is_elem is not None:
                                        val = "".join(t_part.text or "" for t_part in is_elem.findall(".//{*}t"))
                                cells[c_idx] = val.strip()

                            row_vals = [cells.get(i, "") for i in range(max_col + 1)] if max_col >= 0 else []

                            if header is None:
                                if row_vals and normalize(row_vals[0]).startswith("terminologia"):
                                    header = row_vals
                                    header_index = row_idx
                            else:
                                if any(row_vals) and row_vals[0]:
                                    val = row_vals[0].strip()
                                    if val in TABLE_NAMES:
                                        detected_table_no = val
                                        break
                            elem.clear()

                if header and detected_table_no:
                    target_sheet_info = {
                        "sheet_name": sheet_name,
                        "sheet_target": target,
                        "header": header,
                        "header_index": header_index,
                        "table_no": detected_table_no,
                    }
                    break

            if not target_sheet_info:
                name_match = re.search(r"(?:tab(?:ela)?_?)(18|19|20|22)\b", file_path.name, re.IGNORECASE)
                if name_match and sheets:
                    fallback_no = name_match.group(1)
                    chosen_name, chosen_target = next(
                        ((n, t) for n, t in sheets if normalize(n) != "capa"), sheets[0]
                    )
                    target_sheet_info = {
                        "sheet_name": chosen_name,
                        "sheet_target": chosen_target,
                        "header": ["Terminologia", "Código TUSS", "Forma de envio", "Código do grupo", "Descrição do grupo", "Data de início de vigência", "Data de fim de vigência", "Data de fim de implantação"],
                        "header_index": 1,
                        "table_no": fallback_no,
                    }

            if not target_sheet_info or target_sheet_info["table_no"] not in TABLE_NAMES:
                raise ValueError(
                    f"Não foi possível identificar a Tabela (18, 19, 20 ou 22) na planilha '{file_path.name}'."
                )

            return {
                "file_name": file_path.name,
                "file_path": file_path,
                "table_no": target_sheet_info["table_no"],
                "table_name": TABLE_NAMES[target_sheet_info["table_no"]],
                "header_index": target_sheet_info["header_index"],
                "header": target_sheet_info["header"],
                "sheet_target": target_sheet_info["sheet_target"],
                "encoding": "utf-8",
                "file_size": file_path.stat().st_size,
                "is_xlsx": True,
            }
    except zipfile.BadZipFile:
        raise ValueError(f"Arquivo Excel inválido ou corrompido: '{file_path.name}'.")


def iter_xlsx_rows(info: dict) -> Generator[list[str], None, None]:
    file_path: Path = info["file_path"]
    sheet_target: str = info["sheet_target"]
    table_no: str = info["table_no"]
    file_name: str = info["file_name"]

    with zipfile.ZipFile(file_path) as z:
        shared_strings = get_xlsx_shared_strings(z)
        header_found = False

        with z.open(sheet_target) as sheet_xml:
            context = ET.iterparse(sheet_xml, events=("end",))
            for event, elem in context:
                if elem.tag.endswith("row"):
                    cells = {}
                    max_col = -1
                    for c in elem.findall(".//{*}c"):
                        r_attr = c.attrib.get("r", "")
                        col_letters = "".join(filter(str.isalpha, r_attr))
                        if not col_letters:
                            continue
                        c_idx = col_to_idx(col_letters)
                        if c_idx > max_col:
                            max_col = c_idx

                        t = c.attrib.get("t")
                        v = c.find(".//{*}v")
                        val = v.text if v is not None else ""
                        if t == "s" and val.isdigit() and int(val) < len(shared_strings):
                            val = shared_strings[int(val)]
                        elif t == "inlineStr":
                            is_elem = c.find(".//{*}is")
                            if is_elem is not None:
                                val = "".join(t_part.text or "" for t_part in is_elem.findall(".//{*}t"))
                        cells[c_idx] = val.strip()

                    row_vals = [cells.get(i, "") for i in range(max_col + 1)] if max_col >= 0 else []

                    if not header_found:
                        if row_vals and normalize(row_vals[0]).startswith("terminologia"):
                            header_found = True
                    else:
                        if any(row_vals):
                            terminologia = row_vals[0] if len(row_vals) > 0 and row_vals[0] else table_no
                            code = row_vals[1] if len(row_vals) > 1 else ""
                            send_form = row_vals[2] if len(row_vals) > 2 else ""
                            group_code = row_vals[3] if len(row_vals) > 3 else ""
                            group_desc = row_vals[4] if len(row_vals) > 4 else ""
                            start_date = excel_serial_to_date(row_vals[5]) if len(row_vals) > 5 else ""
                            end_date = excel_serial_to_date(row_vals[6]) if len(row_vals) > 6 else ""
                            implant_end_date = excel_serial_to_date(row_vals[7]) if len(row_vals) > 7 else ""

                            raw_values = [
                                file_name,
                                terminologia,
                                code,
                                send_form,
                                group_code,
                                group_desc,
                                start_date,
                                end_date,
                                implant_end_date,
                            ]
                            search_text = normalize(" ".join(raw_values))
                            raw_values.append(search_text)
                            yield raw_values

                    elem.clear()


def inspect_file(file_path: Path) -> dict:
    """
    Inspects a data file (txt or xlsx) and extracts table number, table name, encoding, and header.
    Raises ValueError if file cannot be identified.
    """
    if not file_path.exists() or file_path.stat().st_size == 0:
        raise ValueError(f"Arquivo vazio ou inexistente: {file_path.name}")

    if file_path.suffix.lower() == ".xlsx":
        return inspect_xlsx(file_path)

    encoding = detect_file_encoding(file_path)
    lines: list[str] = []
    header: list[str] = []
    header_index = -1
    detected_table_no: str | None = None

    with file_path.open("r", encoding=encoding, errors="replace") as f:
        for _ in range(150):
            line = f.readline()
            if not line:
                break
            lines.append(line)
            if header_index == -1:
                idx, cols = find_header(lines)
                if idx >= 0:
                    header_index = idx
                    header = cols
            else:
                # Header found; look at the first non-empty data row to get the Terminologia number
                stripped = line.strip()
                if stripped:
                    parts = [p.strip().strip('"') for p in line.rstrip("\n\r").split("\t")]
                    if parts and parts[0]:
                        val = parts[0].strip()
                        if val in TABLE_NAMES:
                            detected_table_no = val
                            break

    # If first data row didn't yield table_no, attempt fallback from filename
    if not detected_table_no:
        name_match = re.search(r"(?:tab(?:ela)?_?)(18|19|20|22)\b", file_path.name, re.IGNORECASE)
        if name_match:
            detected_table_no = name_match.group(1)

    if not detected_table_no or detected_table_no not in TABLE_NAMES:
        raise ValueError(
            f"Não foi possível identificar a Tabela (18, 19, 20 ou 22) no arquivo '{file_path.name}'. "
            f"Verifique se o arquivo segue o formato padrão da ANS com a coluna 'Terminologia'."
        )

    if header_index == -1:
        raise ValueError(
            f"Cabeçalho com a coluna 'Terminologia' não encontrado no arquivo '{file_path.name}'."
        )

    return {
        "file_name": file_path.name,
        "file_path": file_path,
        "table_no": detected_table_no,
        "table_name": TABLE_NAMES[detected_table_no],
        "header_index": header_index,
        "header": header,
        "encoding": encoding,
        "file_size": file_path.stat().st_size,
        "is_xlsx": False,
    }


def clean_files(file_paths: list[Path]) -> None:
    """Safely deletes the given files from disk."""
    for p in file_paths:
        try:
            if p.exists() and p.is_file():
                p.unlink()
        except Exception:
            pass


def iter_file_rows(info: dict) -> Generator[list[str], None, None]:
    """
    Yields normalized row values for insertion into the database.
    Supports both .txt and .xlsx formats.
    """
    if info.get("is_xlsx"):
        yield from iter_xlsx_rows(info)
        return

    file_path: Path = info["file_path"]
    encoding: str = info["encoding"]
    header: list[str] = info["header"]
    header_index: int = info["header_index"]
    table_no: str = info["table_no"]
    file_name: str = info["file_name"]

    with file_path.open("r", encoding=encoding, newline="", errors="replace") as f:
        # Skip lines before header
        for _ in range(header_index + 1):
            f.readline()

        for raw_line in f:
            stripped = raw_line.strip()
            if not stripped:
                continue

            parts = [part.strip().strip('"') for part in raw_line.rstrip("\n\r").split("\t")]
            if len(parts) < len(header):
                parts.extend([""] * (len(header) - len(parts)))

            row_dict = dict(zip(header, parts))
            terminologia = (row_dict.get("Terminologia", "") or table_no).strip().strip('"')
            code = row_dict.get("Código TUSS", "").strip().strip('"')
            send_form = row_dict.get("Forma de envio", "").strip().strip('"')
            group_code = row_dict.get("Código do grupo", "").strip().strip('"')
            group_desc = row_dict.get("Descrição do grupo", "").strip().strip('"')
            start_date = row_dict.get("Data de início de vigência", "").strip().strip('"')
            end_date = row_dict.get("Data de fim de vigência", "").strip().strip('"')
            implant_end_date = row_dict.get("Data de fim de implantação", "").strip().strip('"')

            raw_values = [
                file_name,
                terminologia,
                code,
                send_form,
                group_code,
                group_desc,
                start_date,
                end_date,
                implant_end_date,
            ]
            search_text = normalize(" ".join(raw_values))
            raw_values.append(search_text)
            yield raw_values


def connect_db(db_path: Path) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path, timeout=30.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    conn.execute("PRAGMA busy_timeout=15000;")
    return conn


from contextlib import closing


def init_database(db_path: Path, legacy_db_path: Path | None = None) -> None:
    """Initializes the database schema or migrates from legacy_db_path if available."""
    db_path.parent.mkdir(parents=True, exist_ok=True)

    if not db_path.exists():
        if legacy_db_path and legacy_db_path.exists():
            # Migrate legacy DB file to new path
            try:
                shutil.copy2(legacy_db_path, db_path)
            except Exception:
                # If copy fails, create fresh schema
                pass

    with closing(connect_db(db_path)) as conn, conn:
        conn.executescript(
            """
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
            """
        )


def get_database_status(db_path: Path) -> dict:
    if not db_path.exists():
        return {
            "ready": False,
            "total_rows": 0,
            "tables": {num: {"name": name, "count": 0, "last_update": None} for num, name in TABLE_NAMES.items()},
            "last_update": None,
        }

    with closing(connect_db(db_path)) as conn:
        # Check counts per table
        counts_res = conn.execute(
            "select table_no, count(*) as cnt from rows group by table_no"
        ).fetchall()
        counts_by_table = {row["table_no"]: row["cnt"] for row in counts_res}

        # Check meta entries
        meta_rows = conn.execute("select key, value from meta").fetchall()
        meta_dict = {row["key"]: row["value"] for row in meta_rows}

        tables_data = {}
        total_rows = 0
        for num, name in TABLE_NAMES.items():
            count = counts_by_table.get(num, 0)
            total_rows += count
            tables_data[num] = {
                "name": name,
                "count": count,
                "last_update": meta_dict.get(f"table_{num}_updated_at"),
                "files": meta_dict.get(f"table_{num}_files"),
            }

        return {
            "ready": total_rows > 0,
            "total_rows": total_rows,
            "tables": tables_data,
            "last_update": meta_dict.get("last_updated_at"),
        }


def update_database_tables(
    db_path: Path,
    file_paths: list[Path],
    progress_cb: Callable[[str, float], None] | None = None,
) -> dict:
    """
    Updates the database with the provided file(s).
    Inspects files, groups by table_no, and updates ONLY the affected tables.
    Preserves all other tables intact.
    Performs transactional update per table:
    1. Removes existing FTS entries for table_no.
    2. Deletes existing rows for table_no.
    3. Batch inserts new rows into rows.
    4. Indexes new rows into rows_fts.
    5. Updates metadata.
    """
    init_database(db_path)

    # 1. Inspect all files first and group by table_no
    if progress_cb:
        progress_cb("Inspecionando arquivos enviados...", 0.05)

    files_by_table: dict[str, list[dict]] = {}
    for p in file_paths:
        info = inspect_file(p)
        table_no = info["table_no"]
        files_by_table.setdefault(table_no, []).append(info)

    if not files_by_table:
        raise ValueError("Nenhum arquivo válido para importação.")

    total_tables = len(files_by_table)
    results = {}
    now_str = datetime.datetime.now().strftime("%d/%m/%Y %H:%M:%S")

    with closing(connect_db(db_path)) as conn:
        # SQLite tuning for bulk update speed within transaction
        conn.execute("PRAGMA synchronous = NORMAL;")
        conn.execute("PRAGMA cache_size = -64000;")  # 64MB cache

        for table_idx, (table_no, file_infos) in enumerate(files_by_table.items()):
            table_name = TABLE_NAMES[table_no]
            filenames_str = ", ".join(info["file_name"] for info in file_infos)

            if progress_cb:
                pct = (table_idx / total_tables) * 0.9 + 0.05
                progress_cb(f"Removendo registros antigos da Tabela {table_no} ({table_name})...", pct)

            with conn:
                # Step A: Delete old records from FTS & rows
                conn.execute(
                    "insert into rows_fts(rows_fts, rowid, search_text) select 'delete', id, search_text from rows where table_no = ?",
                    (table_no,),
                )
                conn.execute("delete from rows where table_no = ?", (table_no,))

                # Step B: Insert new rows in batches
                insert_sql = """
                    insert into rows (
                        file, table_no, code, send_form, group_code, group_desc,
                        start_date, end_date, implant_end_date, search_text
                    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """

                inserted_count = 0
                batch = []

                for info in file_infos:
                    f_name = info["file_name"]
                    if progress_cb:
                        progress_cb(f"Importando {f_name} para Tabela {table_no}...", pct)

                    for row_values in iter_file_rows(info):
                        batch.append(row_values)
                        if len(batch) >= BATCH_SIZE:
                            conn.executemany(insert_sql, batch)
                            inserted_count += len(batch)
                            batch.clear()

                if batch:
                    conn.executemany(insert_sql, batch)
                    inserted_count += len(batch)
                    batch.clear()

                # Step C: Index new records into rows_fts
                if progress_cb:
                    progress_cb(f"Indexando busca da Tabela {table_no} ({inserted_count:,} registros)...", pct + 0.05)

                conn.execute(
                    "insert into rows_fts(rowid, search_text) select id, search_text from rows where table_no = ?",
                    (table_no,),
                )

                # Step D: Update metadata
                conn.execute(
                    "insert or replace into meta (key, value) values (?, ?)",
                    (f"table_{table_no}_updated_at", now_str),
                )
                conn.execute(
                    "insert or replace into meta (key, value) values (?, ?)",
                    (f"table_{table_no}_files", filenames_str),
                )
                conn.execute(
                    "insert or replace into meta (key, value) values (?, ?)",
                    (f"table_{table_no}_count", str(inserted_count)),
                )
                conn.execute(
                    "insert or replace into meta (key, value) values ('last_updated_at', ?)",
                    (now_str,),
                )

            results[table_no] = {
                "name": table_name,
                "count": inserted_count,
                "files": filenames_str,
                "updated_at": now_str,
            }

    if progress_cb:
        progress_cb("Atualização finalizada com sucesso!", 1.0)

    return {
        "success": True,
        "updated_tables": results,
        "last_update": now_str,
    }
