interface DeviceOption {
  deviceId: string;
  label: string;
}

interface DeviceSelectorProps {
  id: string;
  label: string;
  devices: DeviceOption[];
  selectedId: string;
  onChange: (deviceId: string) => void;
  disabled?: boolean;
}

export function DeviceSelector({
  id,
  label,
  devices,
  selectedId,
  onChange,
  disabled = false,
}: DeviceSelectorProps) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs font-medium text-slate-600 dark:text-slate-400">
        {label}
      </label>
      <select
        id={id}
        value={selectedId}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm text-slate-900 outline-none transition-colors focus:border-slate-400 disabled:opacity-50 dark:border-white/[0.08] dark:bg-slate-900/90 dark:text-slate-100 dark:focus:border-slate-500"
      >
        {devices.length === 0 ? (
          <option value="">Default device</option>
        ) : (
          devices.map((d, index) => (
            <option key={d.deviceId || index} value={d.deviceId}>
              {d.label || `${label} ${index + 1}`}
            </option>
          ))
        )}
      </select>
    </div>
  );
}
