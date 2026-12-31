import AccountSignIn from "../AccountSignIn";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Toggle } from "../ui/toggle";
import { cn } from "../lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsGroup, SettingsRow, SettingsSection } from "../ui/SettingsSection";
import { useSettingsStore } from "../../stores/settingsStore";
import { BlurField, HotkeyField, useCopilotSettings } from "./CopilotFields";
import { ConnectionsSection } from "./CopilotConnections";

function Pick({
  value,
  options,
  onChange,
}: {
  value: string;
  options: [string, string][];
  onChange: (v: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-60">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([v, label]) => (
          <SelectItem key={v} value={v}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

// Wayland: the desktop asks once for permission to share the screen; after that meetings reuse it silently.
function ScreenShareRow() {
  const [st, setSt] = useState<{ supported: boolean; ready: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = () => void window.copilot?.screenShare?.status().then(setSt);
  useEffect(load, []);
  if (!st?.supported) return null;
  const run = async (fn: "setup" | "forget") => {
    setBusy(true);
    setError("");
    const r = await window.copilot?.screenShare?.[fn]();
    if (r && typeof r === "object" && !r.ok) setError(r.error || "Could not set up.");
    setBusy(false);
    load();
  };
  return (
    <SettingsRow
      label={
        error ||
        (st.ready
          ? "Screen sharing is allowed: meetings will not ask again"
          : "Allow screen sharing once, so the copilot can see your screen in meetings")
      }
    >
      <div className="flex gap-2">
        <Button size="sm" disabled={busy} onClick={() => void run("setup")}>
          {busy ? "Waiting…" : st.ready ? "Re-allow" : "Allow"}
        </Button>
        {st.ready && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("forget")}>
            Forget
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}

const BEST_MODEL = "anthropic/claude-sonnet-5.5";
const num = (v: string, min: number) => Math.max(min, Math.round(Number(v)) || min);

// `embedded`: shown inside the Copilot page, whose Audio & keys section has the key and the mic rows.
export type CopilotTabPart = "models" | "behavior" | "window" | "files" | "data";

// `show`: render only these blocks (the Settings modal splits them over sub-tabs).
export default function CopilotSettingsTab({
  embedded = false,
  show,
}: {
  embedded?: boolean;
  show?: CopilotTabPart[];
}) {
  const { settings: s, update } = useCopilotSettings();
  if (!s) return null;
  const answers = [s.mainModel, s.helpModel ?? ""];
  const quality = answers.every((m) => !m)
    ? "standard"
    : answers.every((m) => m === BEST_MODEL)
      ? "best"
      : "custom";
  const has = (part: CopilotTabPart) => !show || show.includes(part);

  return (
    <div className="space-y-6">
      {!embedded && !show && <OpenRouterKeySection />}

      {has("models") && (
        <SettingsSection
          title="Answer quality"
          description="Standard is tuned for live calls. Best writes more careful answers, costs several times more and can be slower."
        >
          <SettingsGroup>
            <SettingsRow label="Answers">
              <select
                aria-label="Answer quality"
                value={quality}
                onChange={(e) => {
                  const model = e.target.value === "best" ? BEST_MODEL : "";
                  void update({ mainModel: model, helpModel: model });
                }}
                className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              >
                <option value="standard">Standard (recommended)</option>
                <option value="best">Best</option>
                {quality === "custom" && <option value="custom">Custom</option>}
              </select>
            </SettingsRow>
          </SettingsGroup>
          <details className="mt-3">
            <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              Advanced: choose each model
            </summary>
            <p className="mt-2 text-xs text-muted-foreground">
              OpenRouter model ids. An empty field uses its default.
            </p>
            <SettingsGroup>
              <BlurField
                label="Main model"
                value={s.mainModel}
                placeholder="deepseek/deepseek-v4.1-flash-1214"
                onSave={(mainModel) => update({ mainModel })}
              />
              <BlurField
                label="Help model"
                value={s.helpModel ?? ""}
                placeholder="deepseek/deepseek-v4.1-flash-1214"
                onSave={(helpModel) => update({ helpModel })}
              />
              <BlurField
                label="Summary model"
                value={s.summaryModel}
                placeholder="deepseek/deepseek-v4.1-flash-1214"
                onSave={(summaryModel) => update({ summaryModel })}
              />
              <BlurField
                label="Query-writer model"
                value={s.queryModel ?? ""}
                placeholder="google/gemma-4-31b-it:nitro"
                onSave={(queryModel) => update({ queryModel })}
              />
            </SettingsGroup>
          </details>
        </SettingsSection>
      )}

      {has("behavior") && (
        <SettingsSection title="Behavior">
          <SettingsGroup>
            <BlurField
              label="Names people call me"
              value={s.userNames ?? ""}
              placeholder="Your name, a nickname"
              onSave={(userNames) => update({ userNames })}
            />
            <SettingsRow label="Web search in cards">
              <Toggle checked={s.web} onChange={(web) => update({ web })} />
            </SettingsRow>
            <SettingsRow
              label="Look at my screen when the meeting points at it"
              description="A picture of your screen goes to an AI model. One it judges private is thrown away and never used in a card."
            >
              <Toggle checked={s.screenWatch} onChange={(screenWatch) => update({ screenWatch })} />
            </SettingsRow>
            <ScreenShareRow />
            <SettingsRow label="Parallel answers">
              <div className="w-20">
                <BlurField
                  type="number"
                  value={String(s.maxParallel)}
                  onSave={(v) => update({ maxParallel: num(v, 1) })}
                />
              </div>
            </SettingsRow>
            <SettingsRow label="Pick the project from the calendar event">
              <Toggle checked={s.autoProject} onChange={(autoProject) => update({ autoProject })} />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      {has("window") && (
        <SettingsSection title="Window">
          <SettingsGroup>
            <SettingsRow label="Open automatically with a meeting">
              <Toggle checked={s.autoOpen} onChange={(autoOpen) => update({ autoOpen })} />
            </SettingsRow>
            <SettingsRow
              label="Shrink to the dot after (seconds)"
              description="The panel goes back to the small dot when nothing happens for this long. 0 keeps it open."
            >
              <div className="w-20">
                <BlurField
                  type="number"
                  value={String(s.panelSeconds)}
                  onSave={(v) => update({ panelSeconds: num(v, 0) })}
                />
              </div>
            </SettingsRow>
            <SettingsRow
              label="Help hotkey"
              description={
                s.hotkeyError ||
                "In a meeting: press for help. Outside one it shows / hides the window. Click, then press the keys; Backspace clears."
              }
            >
              <HotkeyField value={s.hotkey} onChange={(hotkey) => update({ hotkey })} />
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      {has("files") && (
        <SettingsSection
          title="Project files"
          description="Files you add to a project are read once, in the background, and searched during meetings."
        >
          <SettingsGroup>
            <SettingsRow label="Search project files in meetings">
              <Toggle checked={s.ragEnabled} onChange={(ragEnabled) => update({ ragEnabled })} />
            </SettingsRow>
            <SettingsRow
              label="Audio and video: minutes embedded as sound or picture"
              description="Per file. After this, it is found by its transcript only (cheaper)."
            >
              <div className="w-20">
                <BlurField
                  type="number"
                  value={String(s.mediaEmbedMinutes)}
                  onSave={(v) => update({ mediaEmbedMinutes: num(v, 0) })}
                />
              </div>
            </SettingsRow>
          </SettingsGroup>
        </SettingsSection>
      )}

      {has("data") && (
        <SettingsSection title={embedded ? "Data" : "Data and audio"}>
          <SettingsGroup>
            <SettingsRow
              label="Keep the copilot's meeting history"
              description="Its cards and transcript copies. Your notes are never deleted by this."
            >
              <select
                aria-label="Keep the copilot's meeting history"
                value={s.retentionDays}
                onChange={(e) => void update({ retentionDays: Number(e.target.value) })}
                className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
              >
                {[...new Set([30, 90, 180, 365, s.retentionDays])]
                  .filter((days) => days > 0)
                  .sort((a, b) => a - b)
                  .map((days) => (
                    <option key={days} value={days}>
                      {days === 365 ? "1 year" : `${days} days`}
                    </option>
                  ))}
                <option value={0}>Forever</option>
              </select>
            </SettingsRow>
            {!embedded && <DenoiseRow />}
          </SettingsGroup>
        </SettingsSection>
      )}
    </div>
  );
}

export function DenoiseRow() {
  const denoise = useSettingsStore((st) => st.meetingDenoiseEnabled);
  const setDenoise = useSettingsStore((st) => st.setMeetingDenoiseEnabled);
  return (
    <SettingsRow
      label="Reduce background noise on my mic during meetings"
      description="Ignored while echo cancellation is on."
    >
      <Toggle checked={denoise} onChange={setDenoise} />
    </SettingsRow>
  );
}

// Optional: the user's own Anthropic key for the cards. OpenRouter stays required and is the fallback.
function AnthropicKeySection() {
  const { settings: s, update } = useCopilotSettings();
  const [key, setKey] = useState("");
  if (!s) return null;
  const save = () => {
    if (!key.trim()) return;
    update({ anthropicKey: key.trim() });
    setKey("");
  };
  return (
    <SettingsSection
      title="Anthropic key (optional)"
      description="Cards on Claude models use this key directly. It needs API credits (a Claude subscription does not include them); if a call fails, OpenRouter answers instead."
    >
      <SettingsGroup>
        <div className="flex items-center gap-2">
          <Input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && save()}
            placeholder={
              s.anthropicFromEnv
                ? "Using the key from .env"
                : s.hasAnthropicKey
                  ? "Saved. Paste a new key to replace it"
                  : "sk-ant-…"
            }
            className="h-8"
          />
          <Button size="sm" disabled={!key.trim()} onClick={save}>
            Save
          </Button>
          {s.hasAnthropicKey && !s.anthropicFromEnv && (
            <Button size="sm" variant="outline" onClick={() => update({ anthropicKey: "" })}>
              Remove
            </Button>
          )}
        </div>
        {s.anthropicKeyError && (
          <p className="rounded-md bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
            {s.anthropicKeyError}
          </p>
        )}
      </SettingsGroup>
    </SettingsSection>
  );
}

// The OpenRouter key that runs every copilot model call.
export function OpenRouterKeySection({ setup = false }: { setup?: boolean }) {
  const { settings: s, update } = useCopilotSettings();
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  if (!s) return null;
  const save = async () => {
    if (!key.trim() || checking) return;
    setChecking(true);
    await Promise.resolve(update({ apiKey: key.trim() })).catch(() => {});
    setChecking(false);
    setKey("");
  };
  return (
    <>
      {!setup && <AccountSignIn />}
      <SettingsSection
        title="OpenRouter key"
        description="One key runs every copilot model: deciding, answering, summaries and reading project files. Kept on this computer, encrypted by your system keychain."
      >
        <SettingsGroup>
          <div className="flex items-center gap-2">
            {/* A first run has nothing to be missing yet. */}
            {(!setup || s.hasOpenRouterKey) && (
              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium",
                  s.hasOpenRouterKey
                    ? "bg-success/10 text-success"
                    : "bg-destructive/10 text-destructive"
                )}
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    s.hasOpenRouterKey ? "bg-success" : "bg-destructive"
                  )}
                />
                {s.keyFromEnv
                  ? "From .env"
                  : s.hasOpenRouterKey
                    ? s.keyStorage === "plaintext"
                      ? "Saved (not encrypted)"
                      : "Saved"
                    : "Missing"}
              </span>
            )}
            <Input
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void save()}
              aria-label="OpenRouter key"
              placeholder={s.hasOpenRouterKey ? "Paste a new key to replace it" : "sk-or-…"}
              className="h-8"
            />
            <Button size="sm" disabled={!key.trim() || checking} onClick={() => void save()}>
              {checking ? "Checking…" : "Save"}
            </Button>
          </div>
          {(s.keyError || s.keyWarning) && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
              <span className="flex-1">
                {s.keyError || `${s.keyWarning} The saved key is ignored.`}
              </span>
              {s.keyWarning && !s.keyError && (
                <Button size="sm" variant="outline" onClick={() => update({ apiKey: "" })}>
                  Remove saved key
                </Button>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => window.electronAPI?.openExternal?.("https://openrouter.ai/keys")}
            className="text-xs text-primary/80 hover:text-primary"
          >
            Get a key at openrouter.ai
          </button>
        </SettingsGroup>
      </SettingsSection>
      <ConnectionsSection />
      {!setup && <AnthropicKeySection />}
    </>
  );
}
