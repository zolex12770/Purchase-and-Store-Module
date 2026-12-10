/**
 * The URS of a form's lines (IndentForm, and PoForm's Direct lines), owner directive 5-Dec-2026.
 *
 * useLineUrs asks the server which chosen items are new (GET /urs/new-items: never indented, ordered or
 * received outside this document, while the URS is switched on), marks those lines, and opens the URS form
 * of each new one that has no URS yet, one after another. The URS filled is kept with its line and goes with
 * the document's save (lib/urs.ts lineUrsPayload): one transaction, never a separate one.
 *
 * UrsCell is a line's URS button: "Fill URS" (red: a new item needs it), "URS ✓" (filled: open to change)
 * or "Add URS" (optional for any other item).
 */
import { useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { Check } from 'lucide-react';
import {
  checkNewItems, hasUrs, isNewItemIn, isUrsDepartment, ursButtonState, ursDialogStart, withFilledUrs,
  type LineUrsState, type NewItemsCheck,
} from '../lib/urs';
import { Button } from './ui';
import { UrsDialog } from './UrsDialog';

export interface UrsLine extends LineUrsState {
  uid: string;
  itemId: number | null;
  itemCode: string;
  itemDescription: string;
}

export function useLineUrs<L extends UrsLine>({
  lines, setLines, context, takesUrs, exempt, savesWith, fieldErrorsOf,
}: {
  lines: readonly L[];
  setLines: Dispatch<SetStateAction<L[]>>;
  /** The document being edited: its own lines are not the item's purchase history. */
  context: { indentId?: number | null; poId?: number | null };
  /** The lines that take a URS here (e.g., Maintenance lines only, Direct PO lines). Default: all. */
  takesUrs?: (l: L, departmentIds?: readonly number[]) => boolean;
  /** Lines the rule leaves out though their item is new (a line the HOD rejected). */
  exempt?: (l: L) => boolean;
  /** The document, as the form says it: "Saves with the indent". */
  savesWith: string;
  /** The server's issues of a line's URS by URS field, from the last save. */
  fieldErrorsOf?: (uid: string) => Record<string, string>;
}) {
  const [openUid, setOpenUid] = useState<string | null>(null);
  const [departmentIds, setDepartmentIds] = useState<number[] | undefined>(undefined);
  // Read by answers that arrive later (the new-item check): what was last shown and the lines as last rendered.
  const openRef = useRef<string | null>(null);
  const queue = useRef<string[]>([]);
  const latest = useRef({ lines, context, takesUrs, exempt, departmentIds });
  latest.current = { lines, context, takesUrs, exempt, departmentIds };

  const show = (uid: string | null) => {
    openRef.current = uid;
    setOpenUid(uid);
  };
  const takes = (l: L, deptIds = latest.current.departmentIds) => latest.current.takesUrs?.(l, deptIds) ?? true;
  const stillNeeds = (l: L | undefined): boolean => l != null && l.itemId != null && l.isNewItem && !hasUrs(l);

  /** Opens the URS form of these lines one after another (after the one open now, if any). */
  function openInTurn(uids: readonly string[]) {
    const fresh = uids.filter((u, i) => uids.indexOf(u) === i && u !== openRef.current && !queue.current.includes(u));
    if (fresh.length === 0) return;
    if (openRef.current != null) {
      queue.current.push(...fresh);
      return;
    }
    const [first, ...rest] = fresh;
    queue.current = rest;
    show(first!);
  }

  /** The next queued line that still needs its URS, or none. */
  function next() {
    while (queue.current.length > 0) {
      const uid = queue.current.shift()!;
      if (stillNeeds(latest.current.lines.find((l) => l.uid === uid))) {
        show(uid);
        return;
      }
    }
    show(null);
  }

  /**
   * Asks which of these lines' items are new and marks them. With `open`, the URS form of each new one
   * without a URS opens, one after another. A failed check marks nothing: the server checks again on
   * submit and its answer names the line.
   */
  async function check(targets: ReadonlyArray<{ uid: string; itemId: number }>, open: boolean): Promise<void> {
    if (targets.length === 0) return;
    let answer: NewItemsCheck;
    try {
      answer = await checkNewItems(targets.map((t) => t.itemId), latest.current.context);
    } catch {
      return;
    }
    if (answer.departmentIds) setDepartmentIds(answer.departmentIds);
    const itemOf = new Map(targets.map((t) => [t.uid, t.itemId]));
    // Only onto a line that still has the item asked about (it may have been changed meanwhile).
    const asked = (l: L) => itemOf.has(l.uid) && l.itemId === itemOf.get(l.uid) && String(l.itemId) in (answer.items ?? {});
    const isNew = (l: L) => isNewItemIn(answer, itemOf.get(l.uid)!) && !(latest.current.exempt?.(l) ?? false);
    setLines((ls) => ls.map((l) => (asked(l) && l.isNewItem !== isNew(l) ? { ...l, isNewItem: isNew(l) } : l)));
    if (open) {
      openInTurn(
        latest.current.lines
          .filter((l) => asked(l) && (latest.current.takesUrs?.({ ...l, isNewItem: isNew(l) }, answer.departmentIds) ?? true) && isNew(l) && !hasUrs(l))
          .map((l) => l.uid),
      );
    }
  }

  const index = openUid != null ? lines.findIndex((l) => l.uid === openUid && l.itemId != null) : -1;
  const line = index >= 0 ? lines[index] : undefined;
  const start = line ? ursDialogStart(line) : null;

  const dialog: ReactNode = (
    <UrsDialog
      // A new line's URS starts afresh in the same dialog.
      key={line?.uid ?? 'closed'}
      open={line != null}
      onClose={() => {
        queue.current = [];
        show(null);
      }}
      value={start?.value ?? null}
      labels={start?.labels ?? null}
      itemLabel={line ? `Line ${index + 1}: ${line.itemCode} · ${line.itemDescription}. Saved with the ${savesWith}.` : undefined}
      fieldErrors={line ? fieldErrorsOf?.(line.uid) : null}
      readOnly={line != null && !takes(line)}
      saveLabel="Done"
      onSave={(input, labels) => {
        const uid = line?.uid;
        if (uid == null) return;
        const startMachineId = start?.value.machineId ?? null;
        setLines((ls) => ls.map((l) => (l.uid === uid ? { ...l, ...withFilledUrs(input, labels, startMachineId) } : l)));
        next();
      }}
    />
  );

  return {
    check,
    departmentIds,
    isUrsDept: (departmentId: number | string | null | undefined, departmentName?: string | null) =>
      isUrsDepartment(departmentId, departmentIds, departmentName),
    /** Opens one line's URS form (its URS button). */
    open: (uid: string) => openInTurn([uid]),
    openInTurn,
    dialog,
  };
}

/** A line's URS button, with what it means under it. */
export function UrsCell({
  line, issue, onOpen, savesWith, ursApplies = true,
}: {
  line: Pick<UrsLine, 'itemId' | 'isNewItem' | 'urs' | 'ursId' | 'ursNo' | 'ursDirty'>;
  /** The server's issue for this line's URS on the last save, shown in place of the caption. */
  issue?: string;
  onOpen: () => void;
  /** The document: "Saves with the indent". */
  savesWith: string;
  /** Owner 8-Dec-2026: URS applies only to Maintenance; non-Maintenance lines only view existing records read-only. */
  ursApplies?: boolean;
}) {
  const state = ursButtonState(line);
  if (state === 'none') return <span className="cell-muted">—</span>;
  if (!ursApplies) {
    if (state === 'filled') {
      return (
        <div>
          <Button size="sm" variant="secondary" iconRight={<Check size={13} aria-hidden />}
                  title="Saved URS record (read-only: URS Require is No in Item Master)" onClick={onOpen}>
            URS
          </Button>
          {line.ursNo && (
            <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{line.ursNo}</div>
          )}
        </div>
      );
    }
    return <span className="cell-muted" title="URS not required (Item Master Col V: URS Require is No or blank)">—</span>;
  }
  const caption = issue ? (
    <div role="alert" className="field-error" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>{issue}</div>
  ) : state === 'required' ? (
    <div style={{ fontSize: 'var(--text-2xs)', color: 'var(--tone-danger-fg)', fontWeight: 600, marginTop: 2 }}>URS required</div>
  ) : state === 'filled' ? (
    <div className="cell-muted" style={{ fontSize: 'var(--text-2xs)', marginTop: 2 }}>
      {line.ursDirty ? `Saves with the ${savesWith}` : line.ursNo ?? ''}
    </div>
  ) : null;
  return (
    <div>
      <Button
        size="sm"
        variant={state === 'required' ? 'danger' : state === 'filled' ? 'secondary' : 'ghost'}
        iconRight={state === 'filled' ? <Check size={13} aria-hidden /> : undefined}
        title={state === 'required'
          ? 'Item Master URS Require is Yes — fill URS'
          : state === 'filled' ? 'Open the URS to see or change it' : 'Add a URS for this item (optional)'}
        onClick={onOpen}
      >
        {state === 'required' ? 'Fill URS' : state === 'filled' ? 'URS' : 'Add URS'}
      </Button>
      {caption}
    </div>
  );
}
