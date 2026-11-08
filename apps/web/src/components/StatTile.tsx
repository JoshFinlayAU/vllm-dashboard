import type { ReactNode } from 'react';

// A null value is shown as unavailable, with the note saying why, and never as zero.
export function StatTile(props: { label: string; value: string | null; note?: ReactNode }) {
  const { label, value, note } = props;
  return (
    <div className="tile">
      <div className="tile-label">{label}</div>
      <div className={value === null ? 'tile-value tile-unavailable' : 'tile-value'}>
        {value ?? 'Unavailable'}
      </div>
      {note && <div className="tile-note">{note}</div>}
    </div>
  );
}
