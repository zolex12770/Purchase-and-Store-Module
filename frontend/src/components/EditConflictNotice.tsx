/**
 * "Changed elsewhere — reload" (owner P0 2026-12-01, lines F5/F6; lib/editForm.ts): shown on an
 * edit form when someone else saved the record after the form was filled, or when the save was
 * refused for that reason. The form keeps what the user typed until they choose to reload.
 */
import { RotateCcw } from 'lucide-react';
import { Banner, Button } from './ui';

export function EditConflictNotice({ what, onReload }: { what: string; onReload: () => void }) {
  return (
    <div style={{ marginBottom: 'var(--sp-4)' }}>
      <Banner
        tone="warning"
        action={<Button size="sm" variant="secondary" icon={<RotateCcw size={13} />} onClick={onReload}>Reload</Button>}
      >
        <strong>{what} was changed by someone else after you opened it.</strong> Your changes here are not saved,
        and a save now is refused so that their changes are not overwritten. Reload to see the saved copy (what you
        typed here is then lost), and make your change again.
      </Banner>
    </div>
  );
}
