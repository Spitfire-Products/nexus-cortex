---
"@nexus-cortex/librarian": patch
---

librarian 0.6.5: metadata: the "id anywhere" search of 0.6.3 / 0.6.4 is limited to header cells (never page 1 of a PDF or a body) and a number-looking match must be a whole standalone token or the whole cell (`Plotter 1:1` gives no id). PDF copies: a passage that cannot be aligned lies between its neighbours' pages and is exact when they are the same page (a one-page copy makes every passage exact; the last passage of a short document); text-box notes are not matched; table passages start and end by their first and last row (merged cells); a header table of up to 60 words is stripped from the pages; copies of two pages have their header and footer stripped. No type change.
