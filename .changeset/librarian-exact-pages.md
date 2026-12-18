---
"@nexus-cortex/librarian": patch
---

librarian 0.6.2: in a PDF copy of a Word file the header / footer text is page 1 (`loc.kind: "header"`, exact) and a passage with a table is aligned cell by cell (page of the first cell, pageEnd of the last; approximate only when a cell cannot be found); the copy's PDF reader keeps lines that repeat at the foot of pages, and the stored mappings are made again from the stored copies on the next index. New optional `loc.kind`; contract v1 unchanged.
