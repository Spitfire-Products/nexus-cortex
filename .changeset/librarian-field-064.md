---
"@nexus-cortex/librarian": patch
---

librarian 0.6.4: metadata `unlabelled: "first-cell"` also finds the id with its own pattern in any cell of the first header table (the id alone in the last cell of a row, or the second run of a cell) and then takes the title from the first text cell; `Rev. C` / `Rev 2` with no colon is read as the revision of a header block that has no `Revision:` label. The stored readings are made again by the next index. No type change; contract v1 unchanged.
