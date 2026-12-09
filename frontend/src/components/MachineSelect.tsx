/**
 * Machine No. picker (URS, owner directive 5-Dec-2026): a machine of the Machine Master that the
 * signed-in user may choose, shown as "PPA-11 · Power Press" (Machine No · its department).
 *
 * The list is the server's (GET /urs/machines): every machine for purchase, store, management and
 * admin roles, else only the machines of the user's own departments; the server checks the choice
 * again on save. Optional and clearable. A line saved with a machine that is not in the user's list
 * (another department's, or one retired since) still shows that machine by its saved number, never
 * a blank box: keeping it is always accepted.
 */
import { useMemo } from 'react';
import { X } from 'lucide-react';
import { ApiError } from '../lib/api';
import { machineLabel, useAllowedMachines, type MachineOption } from '../lib/urs';
import { IconButton, SearchSelect, type Option } from './ui';

export function MachineSelect({
  value, machineNo, onChange, disabled, invalid, placeholder = 'No machine',
}: {
  value: number | null;
  /** The saved or chosen machine's number, shown when the machine is not in the user's list. */
  machineNo?: string | null;
  onChange: (machineId: number | null, machine: MachineOption | null) => void;
  disabled?: boolean;
  invalid?: boolean;
  placeholder?: string;
}) {
  const { data, isLoading, error } = useAllowedMachines();
  const machines = useMemo(() => data?.data ?? [], [data]);

  const options = useMemo<Option[]>(
    () => machines.map((m) => ({
      value: m.id,
      label: machineLabel(m),
      // The Machine Master code, when it says something the number does not.
      sublabel: m.code && m.code !== m.name ? m.code : undefined,
    })),
    [machines],
  );

  const emptyText = error instanceof ApiError && error.status === 403
    ? 'Your role cannot choose machines here. Ask your administrator.'
    : error
      ? `Could not load the machines. ${error instanceof Error ? error.message : ''}`.trim()
      : isLoading
        ? 'Loading the machines...'
        : machines.length === 0
          ? (data?.meta?.all
            ? 'The Machine Master has no active machine.'
            : 'Your department has no machine in the Machine Master.')
          : 'No machine matches. Type the Machine No. or the department.';

  return (
    <div className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
      <div className="grow" style={{ minWidth: 0 }}>
        <SearchSelect
          value={value}
          options={options}
          selectedOption={value != null ? { value, label: machineNo || `Machine ${value}` } : null}
          placeholder={placeholder}
          disabled={disabled}
          invalid={invalid}
          emptyText={emptyText}
          onChange={(v) => {
            if (v == null) { onChange(null, null); return; }
            const id = Number(v);
            onChange(id, machines.find((m) => m.id === id) ?? null);
          }}
        />
      </div>
      {value != null && !disabled && (
        <IconButton label="Clear the machine" icon={<X size={14} />} onClick={() => onChange(null, null)} />
      )}
    </div>
  );
}
