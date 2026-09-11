from contextlib import closing
import tempfile
import unittest
from pathlib import Path

import updater


SAMPLE_TAB_18 = (
    "Tabela 64 - Diárias\n"
    "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n"
    '18\t60000015\tConsolidado\t031\t"DIARIAS E TAXAS"\t10/10/2012\t\t31/08/2014\n'
    '18\t60000023\tConsolidado\t031\t"DIARIAS E TAXAS"\t10/10/2012\t\t31/08/2014\n'
)

SAMPLE_TAB_20 = (
    "Tabela 64 - Medicamentos\n"
    "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n"
    '20\t90000018\tIndividualizado\t050\t"ANTIBIOTICOS"\t01/01/2015\t\t31/12/2015\n'
)

SAMPLE_TAB_18_V2 = (
    "Tabela 64 - Diárias Versão Nova\n"
    "Terminologia\tCódigo TUSS\tForma de envio\tCódigo do grupo\tDescrição do grupo\tData de início de vigência\tData de fim de vigência\tData de fim de implantação\n"
    '18\t60000099\tConsolidado\t031\t"DIARIAS NOVAS"\t01/01/2026\t\t31/12/2026\n'
)


class UpdaterTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.dir_path = Path(self.temp_dir.name)
        self.db_path = self.dir_path / "test_tuss.db"

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_inspect_file(self):
        file18 = self.dir_path / "qualquer_nome_18.txt"
        file18.write_text(SAMPLE_TAB_18, encoding="cp1252")

        info = updater.inspect_file(file18)
        self.assertEqual(info["table_no"], "18")
        self.assertEqual(info["table_name"], "Diárias, taxas e gases medicinais")
        self.assertIn("Terminologia", info["header"])

    def test_update_single_table_and_search(self):
        file18 = self.dir_path / "tab18.txt"
        file18.write_text(SAMPLE_TAB_18, encoding="cp1252")

        res = updater.update_database_tables(self.db_path, [file18])
        self.assertTrue(res["success"])
        self.assertEqual(res["updated_tables"]["18"]["count"], 2)

        status = updater.get_database_status(self.db_path)
        self.assertEqual(status["total_rows"], 2)
        self.assertEqual(status["tables"]["18"]["count"], 2)
        self.assertEqual(status["tables"]["19"]["count"], 0)

        with closing(updater.connect_db(self.db_path)) as conn:
            # Check rows
            rows = conn.execute("select * from rows where table_no = '18'").fetchall()
            self.assertEqual(len(rows), 2)
            # Check FTS5
            fts_rows = conn.execute(
                "select rows.* from rows join rows_fts on rows_fts.rowid = rows.id where rows_fts.search_text match 'diarias'"
            ).fetchall()
            self.assertEqual(len(fts_rows), 2)

    def test_granular_update_preserves_other_tables(self):
        # 1. Insert Table 18
        file18 = self.dir_path / "tab18.txt"
        file18.write_text(SAMPLE_TAB_18, encoding="cp1252")
        updater.update_database_tables(self.db_path, [file18])

        # 2. Insert Table 20 (Table 18 must be preserved!)
        file20 = self.dir_path / "tab20.txt"
        file20.write_text(SAMPLE_TAB_20, encoding="cp1252")
        updater.update_database_tables(self.db_path, [file20])

        status = updater.get_database_status(self.db_path)
        self.assertEqual(status["total_rows"], 3)
        self.assertEqual(status["tables"]["18"]["count"], 2)
        self.assertEqual(status["tables"]["20"]["count"], 1)

        # 3. Update Table 18 with V2 (Table 20 must still be 1, Table 18 must be 1 with new code)
        file18_v2 = self.dir_path / "tab18_v2.txt"
        file18_v2.write_text(SAMPLE_TAB_18_V2, encoding="cp1252")
        updater.update_database_tables(self.db_path, [file18_v2])

        status2 = updater.get_database_status(self.db_path)
        self.assertEqual(status2["total_rows"], 2)  # 1 from 18_v2 + 1 from 20
        self.assertEqual(status2["tables"]["18"]["count"], 1)
        self.assertEqual(status2["tables"]["20"]["count"], 1)

        with closing(updater.connect_db(self.db_path)) as conn:
            # Old code 60000015 should be gone
            old = conn.execute("select * from rows where code = '60000015'").fetchall()
            self.assertEqual(len(old), 0)
            # New code 60000099 should be present
            new_r = conn.execute("select * from rows where code = '60000099'").fetchall()
            self.assertEqual(len(new_r), 1)
            # Table 20 code 90000018 should still be present
            tab20_r = conn.execute("select * from rows where code = '90000018'").fetchall()
            self.assertEqual(len(tab20_r), 1)

    def test_xlsx_inspection_and_update(self):
        sample_xlsx = Path(__file__).resolve().parent / "docs" / "TUSS 64 - Envio de dados para ANS - Versão 202607_Tab_18.xlsx"
        if not sample_xlsx.exists():
            self.skipTest("Sample xlsx not found in docs")

        info = updater.inspect_file(sample_xlsx)
        self.assertEqual(info["table_no"], "18")
        self.assertTrue(info["is_xlsx"])

        res = updater.update_database_tables(self.db_path, [sample_xlsx])
        self.assertTrue(res["success"])
        self.assertEqual(res["updated_tables"]["18"]["count"], 3683)

        with closing(updater.connect_db(self.db_path)) as conn:
            rows = conn.execute("select * from rows where table_no = '18' and code = '60000015'").fetchall()
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["start_date"], "10/10/2012")
            self.assertEqual(rows[0]["implant_end_date"], "31/08/2014")


if __name__ == "__main__":
    unittest.main()

