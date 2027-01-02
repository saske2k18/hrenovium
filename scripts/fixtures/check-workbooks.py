"""Inspect the two generated workbooks from verify-files.mjs, never execute a formula."""
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

CASES = {
    'source.xlsx': [('Название', 'Размер'), ('Подшипник', '608'), ('Защита', '2RS'),
                    ('', 'Z'), ('=1+1', '')],
    'paste.xlsx': [('Номер', 'Название', 'Цена'), ('001', 'A; B', '1,25'),
                   ('002', 'Строка\nс переносом', '12')],
}
NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'


def check(directory, independent=False):
    for name, expected in CASES.items():
        path = Path(directory) / name
        with zipfile.ZipFile(path) as book:
            assert book.testzip() is None
            assert len(book.namelist()) == len(set(book.namelist()))
            for member in book.namelist():
                assert 'external' not in member.lower() and not member.endswith('.bin')
                root = ET.fromstring(book.read(member))
                assert all(n.get('TargetMode') != 'External' for n in root.iter())
            sheet = ET.fromstring(book.read('xl/worksheets/sheet1.xml'))
            assert not list(sheet.iter(NS+'f'))
            rows = []
            for n, row in enumerate(sheet.iter(NS+'row'), 1):
                data = []
                for i, cell in enumerate(row):
                    assert cell.get('r') == chr(65+i)+str(n)
                    assert cell.get('t') == 'inlineStr'
                    data.append(cell.find(NS+'is').find(NS+'t').text or '')
                rows.append(tuple(data))
            assert rows == expected
        print('PASS ZIP, XML and text cells', name)
        if independent:
            import openpyxl
            book = openpyxl.load_workbook(path, read_only=True, data_only=False)
            try:
                assert list(book.active.values) == expected
                assert all(c.data_type == 's' for row in book.active.rows for c in row)
                print('PASS openpyxl', openpyxl.__version__, name)
            finally:
                book.close()


if __name__ == '__main__':
    check(sys.argv[1], '--openpyxl' in sys.argv[2:])
