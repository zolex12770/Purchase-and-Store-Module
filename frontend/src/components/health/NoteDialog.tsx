/**
 * Asks for the note an audited System Health change needs: resolving a sheet
 * issue, ignoring or reopening an inventory row. 3 to 500 characters, as the
 * server requires; the dialog does not close until the change is answered.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Button, Field, Modal, Textarea } from '../ui';
import { NOTE_MAX, noteProblem } from './healthModel';

export function NoteDialog({
  open, title, subtitle, label, placeholder, confirmLabel, busy, onClose, onConfirm, children,
}: {
  open: boolean;
  title: string;
  subtitle?: ReactNode;
  label: string;
  placeholder?: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (note: string) => void;
  /** What the change is about, shown above the note. */
  children?: ReactNode;
}) {
  const [note, setNote] = useState('');
  // Each opening starts with an empty note.
  useEffect(() => { if (open) setNote(''); }, [open]);
  const problem = noteProblem(note);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      subtitle={subtitle}
      size="md"
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={problem !== null} onClick={() => onConfirm(note.trim())}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      <Field
        label={label}
        required
        error={note.length > 0 && problem ? problem : undefined}
        hint={`${note.trim().length} of ${NOTE_MAX} characters · recorded in the audit trail`}
      >
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={NOTE_MAX} placeholder={placeholder} autoFocus />
      </Field>
    </Modal>
  );
}
