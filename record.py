"""Bring receipts/transactions.xlsx up to date from the receipt folders beside it.

    python record.py "G:/My Drive/Yarvo/Admin/receipt-scanner/receipts"

Receipts are filed by vendor, captures/<vendor>/<receipt>/, each receipt folder holding details.json
with colour.jpg and bw.jpg beside it; transactions.xlsx and index.json sit at the top. A receipt folder
straight under captures/, from before receipts were filed by vendor, is still read. The folders are the
record. This script owns the Transactions Log and Items rows and rewrites them all from the folders, in
internal reference order, so running it twice changes nothing, a deleted folder loses its row, and a
receipt filed while the workbook was open in Excel is picked up on the next run.

It also rewrites index.json, the list the phone reads to give the next internal reference and to refuse
a receipt already filed. The phone keeps it up to date as it files; this run is what drops a receipt
whose folder was deleted. In the receipts repo it runs from a GitHub Action on every filing.

The Dashboard is built once, when the tab is empty, and left alone after that so a format
or a note typed into it survives. The exception is By job at the bottom, rewritten every
run, because a new job needs a new row. Its totals read whole columns of the log and need
no upkeep as rows are added.
"""
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font

LOG, DASH = 'Transactions Log', 'Dashboard'
WORKBOOK = 'transactions.xlsx'
INDEX = 'index.json'

# Brisbane keeps +10 all year, so a fixed offset is exact and needs no timezone database.
BRISBANE = timezone(timedelta(hours=10))

# The same lists the page offers, from public/checks.js.
CATEGORIES = ['Materials', 'Tools', 'Hire', 'Consumables', 'Food', 'Bulk Landscaping Supplies', 'Other']
PAYMENTS = ['PowerPass Card', 'Yarvo Pools Card', 'Yarvo Landscaping Card']

# Header, width. Letters A to T; the formulas below name them. Sent by, Receipt time, Store, Internal
# reference, Corrected and Scan came after the first Dashboard was built on columns B to N, so they sit at the
# end and move nothing. Corrected lists the fields a person changed from what the phone read, and Scan how the
# camera's finder did, both from 2026-11-28 on.
COLUMNS = [
    ('Sent (Brisbane)', 17), ('Receipt date', 13), ('Supplier', 28), ('ABN', 14), ('External reference', 20),
    ('Category', 14), ('Payment', 22), ('Job', 24), ('Purchased by', 16), ('Total', 11), ('GST', 10),
    ('Ex GST', 11), ('Note', 30), ('Folder', 42), ('Sent by', 16), ('Receipt time', 12), ('Store', 24),
    ('Internal reference', 18), ('Corrected', 28), ('Scan', 30),
]

# The Items tab: a row per item line, rewritten from the folders every run, like the log.
ITEMS = 'Items'
ITEM_COLUMNS = [
    ('Sent (Brisbane)', 17), ('Receipt date', 13), ('Supplier', 24), ('Store', 20), ('External reference', 20),
    ('Job', 22), ('Code', 16), ('Description', 44), ('Qty', 7), ('Unit', 10), ('Line total', 11), ('Folder', 42),
    ('Category', 24), ('GST share', 11), ('Docket category', 24), ('Internal reference', 18),
]
MONEY = '#,##0.00'
JOB_START = 40          # By job fills the Dashboard from this row down


def font(bold=False, size=10, italic=False):
    return Font(name='Arial', bold=bold, size=size, italic=italic)


def put(ws, ref, value, fmt=None, bold=False, size=10, italic=False):
    cell = ws[ref]
    cell.value = value
    cell.font = font(bold, size, italic)
    if fmt:
        cell.number_format = fmt
    return cell


def receipts(root):
    """Every receipt folder with a readable details.json, as (path under captures/, details), in internal
    reference order, which is receipt date and time. A folder filed before references has none and sorts
    first. A folder holding details.json is a receipt; one without is a vendor, and its folders are read."""
    found = []
    filed = root / 'captures'
    if not filed.is_dir():
        return found

    def read(folder, name):
        details = folder / 'details.json'
        try:
            found.append((name, json.loads(details.read_text(encoding='utf-8'))))
        except (OSError, ValueError) as err:
            print(f'record: skipped {details}: {err}')

    for top in sorted(p for p in filed.iterdir() if p.is_dir()):
        if (top / 'details.json').is_file():
            read(top, top.name)
            continue
        for folder in sorted(p for p in top.iterdir() if p.is_dir()):
            if (folder / 'details.json').is_file():
                read(folder, f'{top.name}/{folder.name}')
    return sorted(found, key=lambda item: (item[1].get('ref') or '', item[1].get('sentAt') or '', item[0]))


def write_index(root, rows):
    """index.json from the folders, in the shape and order public/file.js writes it, so a rebuild with
    nothing deleted leaves the file byte for byte as the phone left it. Written only when it changed."""
    entries = sorted(({'folder': name, 'ref': d.get('ref') or '', 'supplier': d.get('supplier') or '',
                       'abn': d.get('abn') or '', 'reference': d.get('reference') or '',
                       'store': d.get('store') or ''} for name, d in rows),
                     key=lambda e: (e['ref'], e['folder']))
    text = json.dumps(entries, indent=2, ensure_ascii=False) + '\n'
    path = root / INDEX
    if path.exists() and path.read_bytes().decode('utf-8') == text:
        return
    with open(path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)


def sent_local(stamp):
    try:
        return datetime.fromisoformat(str(stamp).replace('Z', '+00:00')).astimezone(BRISBANE).replace(tzinfo=None)
    except ValueError:
        return None


def receipt_date(value):
    try:
        return date.fromisoformat(str(value))
    except ValueError:
        return None


def money(value):
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return None


def write_log(ws, rows):
    ws.delete_rows(1, ws.max_row)
    for col, (header, width) in enumerate(COLUMNS, start=1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = font(bold=True)
        cell.alignment = Alignment(vertical='center')
        ws.column_dimensions[cell.column_letter].width = width
    for r, (name, d) in enumerate(rows, start=2):
        values = [
            (sent_local(d.get('sentAt')), 'dd/mm/yyyy hh:mm'),
            (receipt_date(d.get('date')), 'dd/mm/yyyy'),
            (d.get('supplier') or '', None),
            (d.get('abn') or '', '@'),
            (d.get('reference') or '', '@'),
            (d.get('category') or '', None),
            (d.get('payment') or '', None),
            (d.get('job') or '', None),
            (d.get('purchasedBy') or d.get('submittedBy') or '', None),
            (money(d.get('total')), MONEY),
            (money(d.get('gst')), MONEY),
            (f'=IF(J{r}="","",J{r}-K{r})', MONEY),
            (d.get('note') or '', None),
            (name, None),
            (d.get('sentBy') or d.get('purchasedBy') or d.get('submittedBy') or '', None),
            (d.get('time') or '', '@'),
            (d.get('store') or '', None),
            (d.get('ref') or '', '@'),
            # Blank where nothing was read to compare with: a PDF, or a receipt filed before 2026-11-28.
            (corrected(d), None),
            (scanned(d), None),
        ]
        for col, (value, fmt) in enumerate(values, start=1):
            cell = ws.cell(row=r, column=col, value=value)
            cell.font = font()
            if fmt:
                cell.number_format = fmt
        # Opens the receipt's folder from the workbook; the path is relative to it.
        folder = ws.cell(row=r, column=14)
        folder.hyperlink = f'captures/{name}'
        folder.font = Font(name='Arial', size=10, color='0563C1', underline='single')
    ws.freeze_panes = 'A2'
    ws.auto_filter.ref = f'A1:T{max(1, len(rows) + 1)}'


def scanned(d):
    """How the camera's finder did: 'auto', 'auto, corners moved 4%', 'shutter button', 'shutter button,
    nothing found (dark)'. Blank for a picked photo or PDF, or a receipt filed before 2026-11-28."""
    scan = d.get('scan')
    if not isinstance(scan, dict):
        return ''
    said = ['auto' if scan.get('auto') else 'shutter button']
    moved = scan.get('moved')
    if isinstance(moved, (int, float)) and moved > 0.02:
        said.append(f'corners moved {round(moved * 100)}%')
    if not scan.get('found'):
        why = scan.get('why') or {}
        reason = why.get('why') if isinstance(why, dict) else ''
        sides = ' and '.join(why.get('sides') or []) if isinstance(why, dict) else ''
        said.append(f"nothing found ({reason}{' ' + sides if sides else ''})" if reason else 'nothing found')
    return ', '.join(said)


def corrected(d):
    """The fields a person changed from what the phone read, or 'none'. Blank when nothing was read."""
    fields = d.get('corrected')
    if not isinstance(fields, list):
        return ''
    return ', '.join(str(f) for f in fields) or 'none'


def write_items(ws, rows):
    """A row per item line on any receipt, rewritten every run from the folders, like the log."""
    ws.delete_rows(1, ws.max_row)
    for col, (header, width) in enumerate(ITEM_COLUMNS, start=1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = font(bold=True)
        ws.column_dimensions[cell.column_letter].width = width
    r = 1
    for name, d in rows:
        lines = [item for item in d.get('items') or [] if isinstance(item, dict)]
        spread = sum(money(item.get('line')) or 0 for item in lines)
        gst = money(d.get('gst'))
        docket = d.get('category') or ''
        for item in lines:
            r += 1
            # The docket's GST split across its lines by line total, which By category needs for a Mixed
            # docket. On a docket with GST-free lines it puts some GST against them; the total stays exact.
            line = money(item.get('line'))
            share = round(gst * line / spread, 2) if gst is not None and line is not None and spread else None
            # An item filed before categories went per item has none, and takes its docket's.
            category = item.get('category') or ('' if docket == 'Mixed' else docket)
            values = [
                (sent_local(d.get('sentAt')), 'dd/mm/yyyy hh:mm'),
                (receipt_date(d.get('date')), 'dd/mm/yyyy'),
                (d.get('supplier') or '', None),
                (d.get('store') or '', None),
                (d.get('reference') or '', '@'),
                (d.get('job') or '', None),
                (item.get('code') or '', '@'),
                (item.get('description') or '', None),
                (item.get('qty'), '0'),
                (money(item.get('unit')), MONEY),
                (line, MONEY),
                (name, None),
                (category, None),
                (share, MONEY),
                (docket, None),
                (d.get('ref') or '', '@'),
            ]
            for col, (value, fmt) in enumerate(values, start=1):
                cell = ws.cell(row=r, column=col, value=value)
                cell.font = font()
                if fmt:
                    cell.number_format = fmt
            folder = ws.cell(row=r, column=12)
            folder.hyperlink = f'captures/{name}'
            folder.font = Font(name='Arial', size=10, color='0563C1', underline='single')
    ws.freeze_panes = 'A2'
    ws.auto_filter.ref = f'A1:P{r}'


def build_dashboard(ws):
    """Once, into an empty tab."""
    log = "'Transactions Log'"
    put(ws, 'A1', 'Receipts', bold=True, size=14)
    put(ws, 'A2', 'Built by record.py from the receipt folders beside this workbook. '
                  'Totals read whole columns of the Transactions Log.', italic=True)
    put(ws, 'A4', 'Totals', bold=True)
    for r, (label, formula, fmt) in enumerate([
        ('Receipts', f'=COUNTA({log}!N:N)-1', '0'),
        ('Total spend', f'=SUM({log}!J:J)', MONEY),
        ('GST', f'=SUM({log}!K:K)', MONEY),
        ('Ex GST', f'=SUM({log}!L:L)', MONEY),
    ], start=5):
        put(ws, f'A{r}', label)
        put(ws, f'B{r}', formula, fmt)

    def section(top, title, labels, column):
        put(ws, f'A{top}', title, bold=True)
        for ref, head in (('B', 'Receipts'), ('C', 'Total'), ('D', 'GST')):
            put(ws, f'{ref}{top}', head, bold=True)
        for r, label in enumerate(labels, start=top + 1):
            put(ws, f'A{r}', label)
            put(ws, f'B{r}', f'=COUNTIF({log}!${column}:${column},$A{r})', '0')
            put(ws, f'C{r}', f'=SUMIFS({log}!$J:$J,{log}!${column}:${column},$A{r})', MONEY)
            put(ws, f'D{r}', f'=SUMIFS({log}!$K:$K,{log}!${column}:${column},$A{r})', MONEY)

    section(10, 'By category', CATEGORIES, 'F')
    section(20, 'By payment', PAYMENTS, 'G')

    put(ws, 'A25', 'By month of receipt date', bold=True)
    for ref, head in (('B', 'Receipts'), ('C', 'Total'), ('D', 'GST')):
        put(ws, f'{ref}25', head, bold=True)
    for i, r in enumerate(range(26, 38)):
        start = '=DATE(YEAR(TODAY()),MONTH(TODAY())-11,1)' if i == 0 else f'=EDATE(A{r - 1},1)'
        put(ws, f'A{r}', start, 'mmm yyyy')
        span = f'{log}!$B:$B,">="&$A{r},{log}!$B:$B,"<"&EDATE($A{r},1)'
        put(ws, f'B{r}', f'=COUNTIFS({span})', '0')
        put(ws, f'C{r}', f'=SUMIFS({log}!$J:$J,{span})', MONEY)
        put(ws, f'D{r}', f'=SUMIFS({log}!$K:$K,{span})', MONEY)

    ws.column_dimensions['A'].width = 26
    for ref in 'BCD':
        ws.column_dimensions[ref].width = 13


def write_payment_labels(ws):
    """By payment's labels, every run. The cards changed on 2026-09-14 after a Dashboard had been
    built with Card, Cash and Account, and its formulas read the label beside them."""
    for r, label in enumerate(PAYMENTS, start=21):
        put(ws, f'A{r}', label)


def write_jobs(ws, rows):
    """By job, rewritten every run: one row per job named on any receipt."""
    log = "'Transactions Log'"
    for row in ws.iter_rows(min_row=JOB_START - 1, max_row=max(ws.max_row, JOB_START)):
        for cell in row[:4]:
            cell.value = None
    put(ws, f'A{JOB_START - 1}', 'By job', bold=True)
    for ref, head in (('B', 'Receipts'), ('C', 'Total'), ('D', 'GST')):
        put(ws, f'{ref}{JOB_START - 1}', head, bold=True)
    jobs = sorted({(d.get('job') or '').strip() for _, d in rows} - {''}, key=str.lower)
    for r, job in enumerate(jobs, start=JOB_START):
        put(ws, f'A{r}', job)
        put(ws, f'B{r}', f'=COUNTIF({log}!$H:$H,$A{r})', '0')
        put(ws, f'C{r}', f'=SUMIFS({log}!$J:$J,{log}!$H:$H,$A{r})', MONEY)
        put(ws, f'D{r}', f'=SUMIFS({log}!$K:$K,{log}!$H:$H,$A{r})', MONEY)


def write_categories(ws):
    """By category, every run. The list changed on 2026-09-14 and the totals now read the Items tab.

    A category's Total and GST are the dockets wholly in it, from the log, plus its lines from Mixed
    dockets, from the Items tab, with the docket's GST split by line total. Receipts counts the dockets
    wholly in it and the Mixed row counts the mixed ones. Seven categories and Mixed fill rows 11 to 18,
    the rows the eight old categories used, so no section below moves."""
    last = 10 + len(CATEGORIES) + 1
    if last >= 20:
        raise SystemExit(f'record: By category needs rows 11 to {last} and By payment starts at row 20; '
                         'move the Dashboard sections down before adding a category')
    log, items = "'Transactions Log'", 'Items'
    for row in ws.iter_rows(min_row=11, max_row=19, max_col=4):
        for cell in row:
            cell.value = None
    for ref, head in (('A', 'By category'), ('B', 'Receipts'), ('C', 'Total'), ('D', 'GST')):
        put(ws, f'{ref}10', head, bold=True)
    for r, label in enumerate(CATEGORIES, start=11):
        mixed = f'{items}!$M:$M,$A{r},{items}!$O:$O,"Mixed"'
        put(ws, f'A{r}', label)
        put(ws, f'B{r}', f'=COUNTIF({log}!$F:$F,$A{r})', '0')
        put(ws, f'C{r}', f'=SUMIFS({log}!$J:$J,{log}!$F:$F,$A{r})+SUMIFS({items}!$K:$K,{mixed})', MONEY)
        put(ws, f'D{r}', f'=SUMIFS({log}!$K:$K,{log}!$F:$F,$A{r})+SUMIFS({items}!$N:$N,{mixed})', MONEY)
    put(ws, f'A{last}', 'Mixed')
    put(ws, f'B{last}', f'=COUNTIF({log}!$F:$F,$A{last})', '0')


def main():
    if len(sys.argv) != 2:
        print('record: usage: python record.py <receipts folder>')
        return 1
    root = Path(sys.argv[1])
    if not root.is_dir():
        print(f'record: {root} is not a folder; create it or pass the receipts folder')
        return 1
    path = root / WORKBOOK
    wb = load_workbook(path) if path.exists() else Workbook()
    if not path.exists():
        wb.active.title = DASH
    for name in (DASH, LOG, ITEMS):
        if name not in wb.sheetnames:
            wb.create_sheet(name)

    rows = receipts(root)
    write_index(root, rows)
    write_log(wb[LOG], rows)
    write_items(wb[ITEMS], rows)
    dash = wb[DASH]
    if dash['A1'].value is None:
        build_dashboard(dash)
    write_payment_labels(dash)
    write_categories(dash)
    write_jobs(dash, rows)
    wb.calculation.fullCalcOnLoad = True

    try:
        wb.save(path)
    except PermissionError as err:
        print(f'record: {path} could not be written ({err.strerror}); the folders are saved. '
              f'Close it in Excel and run: python record.py "{root}"')
        return 2
    print(f'record: {len(rows)} receipts in {path}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
