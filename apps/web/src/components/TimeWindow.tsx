import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

const HOUR_MS = 60 * 60 * 1000;

export const TIME_PRESETS = [
  { id: '24h', label: 'Last 24 hours', ms: 24 * HOUR_MS },
  { id: '7d', label: 'Last 7 days', ms: 7 * 24 * HOUR_MS },
  { id: '30d', label: 'Last 30 days', ms: 30 * 24 * HOUR_MS },
] as const;

export type TimePresetId = (typeof TIME_PRESETS)[number]['id'];

interface TimeWindowValue {
  preset: TimePresetId;
  setPreset: (preset: TimePresetId) => void;
}

const TimeWindowContext = createContext<TimeWindowValue | null>(null);

// Held above the pages, so the chosen period carries across them.
export function TimeWindowProvider({ children }: { children: ReactNode }) {
  const [preset, setPreset] = useState<TimePresetId>('24h');
  const value = useMemo(() => ({ preset, setPreset }), [preset]);
  return <TimeWindowContext.Provider value={value}>{children}</TimeWindowContext.Provider>;
}

export function useTimeWindow(): TimeWindowValue {
  const value = useContext(TimeWindowContext);
  if (!value) throw new Error('useTimeWindow needs a TimeWindowProvider');
  return value;
}

// The query parameters for a preset, measured from now, in the browser's own time zone.
export function windowParams(preset: TimePresetId): { from: string; to: string; tz: string } {
  const to = new Date();
  const { ms } = TIME_PRESETS.find((candidate) => candidate.id === preset)!;
  return {
    from: new Date(to.getTime() - ms).toISOString(),
    to: to.toISOString(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function TimeWindowSelect() {
  const { preset, setPreset } = useTimeWindow();
  return (
    <label className="filter">
      Period
      <select value={preset} onChange={(event) => setPreset(event.target.value as TimePresetId)}>
        {TIME_PRESETS.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}
