import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import app


class BatchSearchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.db_patch = patch.object(app, "DB_PATH", Path(self.temp.name) / "index.db")
        self.db_patch.start()
        self.addCleanup(self.db_patch.stop)
        with patch.object(app, "TXT_FILES", []):
            app.ensure_index()
        self.index_patch = patch.object(app, "ensure_index")
        self.index_patch.start()
        self.addCleanup(self.index_patch.stop)
        with closing(app.connect_db()) as connection, connection:
            connection.executemany(
                "insert into rows (file, table_no, code, search_text) values (?, ?, ?, ?)",
                [("Tab_19_1.txt", "19", str(10000000 + i), "") for i in range(650)]
                + [("Tab_18.txt", "18", "00123456", ""),
                   ("Tab_20.txt", "20", "10000000", "")],
            )

    def test_messy_text_duplicates_order_and_leading_zeros(self):
        result = app.search_batch(
            "| Sem envio: 00123456, 10000000, 1903205037 | null |\n"
            "| :--- | inválida: 10000000 | 09/09/2026 | abc12345678 | 12345678901 |"
        )
        self.assertEqual(result["codes"], ["00123456", "10000000", "1903205037"])
        self.assertEqual(result["missing"], ["1903205037"])
        self.assertEqual(result["foundCodes"], 2)
        self.assertEqual(result["count"], 3)
        self.assertEqual(result["results"][0]["Código TUSS"], "00123456")

    def test_large_batch_is_complete(self):
        result = app.search_batch(", ".join(str(10000000 + i) for i in range(650)))
        self.assertEqual(result["foundCodes"], 650)
        self.assertEqual(result["count"], 651)
        self.assertEqual(result["missing"], [])
        self.assertFalse(result["limited"])

    def test_invalid_and_excessive_input(self):
        for text in ["", "null | sem códigos 123", " ".join(str(10000000 + i) for i in range(5001))]:
            with self.assertRaises(ValueError):
                app.search_batch(text)


if __name__ == "__main__":
    unittest.main()
