/**
 * Shared subtab strip across all Purchase Order views so users can move smoothly between
 * PO categories, Indent Pending for PO, and Purchase Follow-ups.
 */
import { useNavigate } from 'react-router-dom';
import { Tabs } from './ui';
import { useAuth } from '../lib/auth';

export interface PoCategoryCounts {
  all?: number;
  unreceived?: number;
  partial?: number;
  complete?: number;
  awaiting?: number;
  followups?: number;
}

export type PoSubTabKey = 'all' | 'unreceived' | 'partial' | 'complete' | 'awaiting' | 'followups';

const BASE_TABS: ReadonlyArray<{ key: PoSubTabKey; path: string; label: string; anyPerm: string[] }> = [
  { key: 'all', path: '/purchase-orders', label: 'All PO', anyPerm: ['po.view'] },
  { key: 'unreceived', path: '/purchase-orders/to-receive', label: 'Pending to be Received', anyPerm: ['po.view'] },
  { key: 'partial', path: '/purchase-orders/partial', label: 'Partially Received', anyPerm: ['po.view'] },
  { key: 'complete', path: '/purchase-orders/complete', label: 'Fully Received', anyPerm: ['po.view'] },
  { key: 'awaiting', path: '/purchase-orders/awaiting', label: 'Indent Pending for PO', anyPerm: ['po.create', 'po.view', 'indent.view'] },
  { key: 'followups', path: '/purchase-orders/follow-ups', label: 'Follow-ups', anyPerm: ['po.view'] },
];

export function PoSubTabs({ active, counts }: { active: PoSubTabKey; counts?: PoCategoryCounts }) {
  const navigate = useNavigate();
  const { can } = useAuth();
  const visible = BASE_TABS.filter((t) => t.anyPerm.some((p) => can(p)));
  return (
    <div style={{ marginBottom: 'var(--sp-4)' }}>
      <Tabs
        tabs={visible.map((t) => ({
          key: t.key,
          label: t.label,
          ...(counts && counts[t.key] !== undefined ? { count: counts[t.key] } : {}),
        }))}
        active={active}
        onChange={(k) => {
          const target = visible.find((t) => t.key === k);
          if (target) navigate(target.path);
        }}
      />
    </div>
  );
}
