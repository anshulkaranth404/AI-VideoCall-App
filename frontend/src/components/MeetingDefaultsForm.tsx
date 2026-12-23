import type { BuiltInToolId, MeetingDefaults } from '../auth/AuthContext';

interface MeetingDefaultsFormProps {
  title: string;
  settings: MeetingDefaults;
  saving?: boolean;
  onChange: (next: MeetingDefaults) => void;
  onSave: () => Promise<void>;
}

const BUILT_IN_TOOLS: Array<{ id: BuiltInToolId; label: string }> = [
  { id: 'generate_card', label: 'Workspace Card Generation' },
  { id: 'summarize_transcript', label: 'Transcript Summarization' },
];

export function MeetingDefaultsForm({
  title,
  settings,
  saving = false,
  onChange,
  onSave,
}: MeetingDefaultsFormProps) {
  const toggleBuiltIn = (id: BuiltInToolId) => {
    const exists = settings.enabledBuiltInTools.includes(id);
    const nextTools = exists
      ? settings.enabledBuiltInTools.filter((t) => t !== id)
      : [...settings.enabledBuiltInTools, id];
    onChange({ ...settings, enabledBuiltInTools: nextTools });
  };

  return (
    <section className="rounded-2xl border border-slate-200/90 bg-white/95 p-6 shadow-xs dark:border-white/[0.08] dark:bg-[#111827]/85">
      <div className="flex items-center justify-between gap-4">
        <h2 className="font-ui-display text-base font-semibold text-slate-900 dark:text-white">
          {title}
        </h2>
        <button
          type="button"
          disabled={saving}
          onClick={() => void onSave()}
          className="rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:opacity-50 dark:bg-slate-100 dark:text-slate-950"
        >
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <div className="space-y-2">
          <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">Built-In Tools</p>
          {BUILT_IN_TOOLS.map((tool) => (
            <label key={tool.id} className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={settings.enabledBuiltInTools.includes(tool.id)}
                onChange={() => toggleBuiltIn(tool.id)}
              />
              {tool.label}
            </label>
          ))}
        </div>

        <div className="space-y-2">
          <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">AI & Moderation Defaults</p>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={settings.aiBargeInEnabled}
              onChange={(e) => onChange({ ...settings, aiBargeInEnabled: e.target.checked })}
            />
            Allow AI barge-in by default
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={settings.aiStandbyOnJoin}
              onChange={(e) => onChange({ ...settings, aiStandbyOnJoin: e.target.checked })}
            />
            Start AI in standby
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={settings.allowParticipantScreenShare}
              onChange={(e) =>
                onChange({ ...settings, allowParticipantScreenShare: e.target.checked })
              }
            />
            Allow participant screen share
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <input
              type="checkbox"
              checked={settings.allowParticipantAiControl}
              onChange={(e) =>
                onChange({ ...settings, allowParticipantAiControl: e.target.checked })
              }
            />
            Allow participants to control AI & dismiss artifacts
          </label>
          <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <span>Default join role:</span>
            <select
              value={settings.defaultJoinRole}
              onChange={(e) =>
                onChange({
                  ...settings,
                  defaultJoinRole: e.target.value as 'participant' | 'viewer',
                })
              }
              className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs dark:border-white/15 dark:bg-slate-900"
            >
              <option value="participant">Participant</option>
              <option value="viewer">Viewer (read-only)</option>
            </select>
          </label>
        </div>
      </div>
    </section>
  );
}
