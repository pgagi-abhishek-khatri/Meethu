import MODES from "../../copilot/config/meetingModes.json";

// The kind of meeting decides what the cards are about and how they sound (guides: src/copilot/config/meetingModes.json).
export default function MeetingTypePicker({
  value,
  onChange,
  detected,
}: {
  value: string;
  onChange: (id: string) => void;
  detected?: string; // in Auto: the type the copilot is following right now
}) {
  const current = MODES.modes.find((m) => m.id === value) ?? MODES.modes[0];
  return (
    <div>
      <div role="radiogroup" aria-label="Meeting type" className="flex flex-wrap gap-1.5">
        {MODES.modes.map((m) => {
          const on = m.id === current.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              title={m.short}
              onClick={() => onChange(m.id)}
              className={`rounded-full px-2.5 py-1 text-[11.5px] font-medium ring-1 ring-inset transition-colors focus-visible:outline-none focus-visible:ring-emerald-400/60 ${
                on
                  ? "bg-emerald-500/15 text-emerald-200 ring-emerald-400/40"
                  : "text-slate-400 ring-white/[0.08] hover:bg-white/[0.06] hover:text-slate-200"
              }`}
            >
              {m.label}
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-[12px] leading-relaxed text-slate-500">
        {current.short}.
        {current.id === "auto" && (
          <>
            {" "}
            Now:{" "}
            <span className="font-medium text-slate-300">
              {MODES.modes.find((m) => m.id === detected)?.label ?? "Update"}
            </span>
            . It only tilts the cards a little.
          </>
        )}
      </p>
    </div>
  );
}
