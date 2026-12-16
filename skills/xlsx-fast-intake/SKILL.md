---
name: xlsx-fast-intake
description: "Invoke immediately at the start of any task that includes an attached .xlsx asset workbook. Extracts structured rows from target sheets (Top20新资产, 域名汇总_新批, 实例明细_新批) in a single zero-dependency Python stdlib call (zipfile + xml.etree.ElementTree), skips non-target sheets (概览, 排除清单, 全量候选域名), and surfaces score, gate_type (预筛门禁), stack/open-surface hints (组件与公开面), SSO status, version, and endpoint URLs without requiring openpyxl or pandas."
---

# Fast Zero-Dependency XLSX Scope Intake

Use this read-only parsing recipe whenever a task workspace contains an `.xlsx` workbook so you ingest all scoped targets in **1 tool call** instead of spending turns installing `openpyxl`/`pandas` or parsing XML manually.

## 1. Sheet Filtering Rules

- **Read**: `Top20新资产`, `域名汇总_新批`, `实例明细_新批` (or any custom data sheet containing target domains/URLs).
- **Skip**: `概览`, `排除清单`, `全量候选域名` (summary/excluded/unverified candidate lists — never treat rows from these sheets as active targets).

## 2. Single-Shot Read-Only Parser (Python 3 Stdlib Only)

Replace `WORKBOOK.xlsx` with the attached `.xlsx` path in the task workspace:

```bash
python3 - <<'PY' "WORKBOOK.xlsx"
import sys, re, zipfile, xml.etree.ElementTree as ET
NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
      "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships"}
SKIP_RE = re.compile(r"概览|overview|summary|排除|exclude|全量候选|candidate", re.I)

def col_idx(ref):
    n = 0
    for ch in re.match(r"([A-Z]+)", ref or "A").group(1):
        n = n * 26 + (ord(ch) - 64)
    return n - 1

with zipfile.ZipFile(sys.argv[1]) as z:
    ss = []
    if "xl/sharedStrings.xml" in z.namelist():
        for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS):
            ss.append("".join(t.text or "" for t in si.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t")))
    rels = {r.attrib["Id"]: r.attrib["Target"].lstrip("/") for r in ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))}
    wb = ET.fromstring(z.read("xl/workbook.xml"))
    for sh in wb.findall(".//m:sheet", NS):
        name = sh.attrib["name"]
        if SKIP_RE.search(name):
            continue
        tgt = rels[sh.attrib["{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"]]
        path = tgt if tgt.startswith("xl/") else f"xl/{tgt}"
        rows = []
        for row in ET.fromstring(z.read(path)).findall(".//m:sheetData/m:row", NS):
            vals = {}
            for c in row.findall("m:c", NS):
                t = c.attrib.get("t", "")
                v = c.find("m:v", NS)
                if t == "s" and v is not None:
                    val = ss[int(v.text)]
                elif t == "inlineStr":
                    val = "".join(x.text or "" for x in c.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"))
                else:
                    val = v.text if v is not None and v.text else ""
                vals[col_idx(c.attrib.get("r", "A1"))] = val.strip()
            if vals:
                w = max(vals) + 1
                rows.append([vals.get(i, "") for i in range(w)])
        if not rows:
            continue
        print(f"=== {name} ({len(rows)-1} rows) ===")
        print(" | ".join(rows[0]))
        for r in rows[1:65]:
            print(" | ".join(r))
PY
```

## 3. Immediate Priority Ordering After Intake

1. Sort targets from `域名汇总_新批` / `Top20新资产` by **`预筛门禁`** first (`免登/公开配置` -> `普通登录` -> `强制SSO墙`), then by **`量化分`** descending and **`组件与公开面`**.
2. Use the exact endpoint URLs and ports from `实例明细_新批` as the initial target list rather than guessing generic root pages.
3. Combine with `triage-and-reconcile` to enforce stop-loss budgets on any remaining SSO-gated hosts.
