import React, { useEffect, useRef } from 'react';
import { Static } from 'ink';
import { printedPrefixLength, type PrintedLedger } from './appendOnly.js';

/**
 * The transcript printed above the live region. The app swaps its whole screen for /help and /config, which unmounts this component; the
 * ledger (kept by the app, outside the component) remembers what was printed so that mounting it again prints only what is new.
 */
export function HistoryStatic<T extends { id: string }>({ items, ledgerRef, ledgerKey, children }: {
  items: readonly T[];
  ledgerRef: React.MutableRefObject<PrintedLedger | null>;
  ledgerKey: string;
  children: (item: T) => React.ReactNode;
}): React.ReactElement {
  const baseRef = useRef<number | null>(null);
  if (baseRef.current === null) baseRef.current = printedPrefixLength(items, ledgerRef.current, ledgerKey);
  useEffect(() => { ledgerRef.current = { key: ledgerKey, ids: new Set(items.map((item) => item.id)) }; }, [items, ledgerKey, ledgerRef]);
  return <Static items={items.slice(baseRef.current)}>{children}</Static>;
}
