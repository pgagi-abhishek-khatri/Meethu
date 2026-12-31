import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsSection, SettingsGroup } from "../ui/SettingsSection";
import { BlurField, useCopilotSettings } from "./CopilotFields";
import type { SettingsPatch } from "./copilotSettingsSync";

const PRESETS = [
  { name: "Ollama", url: "http://localhost:11434/v1" },
  { name: "LM Studio", url: "http://localhost:1234/v1" },
];

const JOBS = [
  {
    job: "answer",
    via: "answerVia",
    model: "customModel",
    label: "Cards, summaries and notes",
    hint: "No web search on your own server.",
    example: "llama3.1:8b",
  },
  {
    job: "embed",
    via: "embedVia",
    model: "customEmbedModel",
    label: "Search in project files",
    hint: "After a change, read your files again (Projects) to search them by meaning.",
    example: "nomic-embed-text",
  },
  {
    job: "files",
    via: "filesVia",
    model: "customFilesModel",
    label: "Reading PDFs, images and audio",
    hint: "Needs a model that accepts files. Many local servers only read pictures.",
    example: "a vision model",
  },
  {
    job: "decide",
    via: "decideVia",
    model: "customDecideModel",
    label: "Deciding when to show a card",
    hint: "The chat version is experimental. Screen reading is off with “Only when I ask”.",
    example: "a small fast model",
  },
] as const;

// The user's own OpenAI-compatible server (Ollama, LM Studio, another provider), chosen job by job.
export function ConnectionsSection() {
  const { settings: s, update } = useCopilotSettings();
  const [key, setKey] = useState("");
  const [open, setOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [results, setResults] = useState<{ job: string; ok: boolean; message: string }[]>([]);
  if (!s) return null;
  const inUse = JOBS.some((j) => s[j.via] === "custom");
  if (!open && !inUse)
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-xs text-primary/80 hover:text-primary"
      >
        Use my own server or provider instead
      </button>
    );
  const set = (patch: SettingsPatch) => {
    setResults([]);
    void update(patch);
  };
  const saveKey = () => {
    if (!key.trim()) return;
    set({ customKey: key.trim() });
    setKey("");
  };
  const test = async () => {
    setTesting(true);
    setResults((await window.copilot?.testConnection?.().catch(() => [])) ?? []);
    setTesting(false);
  };
  return (
    <SettingsSection
      title="My own server (not tested by us)"
      description="Any OpenAI-compatible address. A job set to “My server” never falls back to OpenRouter. Your server's own privacy terms apply."
    >
      <SettingsGroup>
        <div className="flex flex-wrap items-center gap-2">
          {PRESETS.map((p) => (
            <Button
              key={p.name}
              size="sm"
              variant="outline"
              onClick={() => set({ customUrl: p.url })}
            >
              {p.name}
            </Button>
          ))}
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              set({
                answerVia: "custom",
                embedVia: "custom",
                filesVia: "custom",
                decideVia: "off",
              })
            }
          >
            Use it for every job
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => set({ answerVia: "", embedVia: "", filesVia: "", decideVia: "" })}
          >
            Back to OpenRouter
          </Button>
        </div>
        <BlurField
          label="Server address"
          value={s.customUrl ?? ""}
          placeholder="http://localhost:11434/v1"
          onSave={(v) => set({ customUrl: v })}
        />
        {s.customUrlError && <p className="text-xs text-destructive">{s.customUrlError}</p>}
        <div className="flex items-center gap-2">
          <Input
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && saveKey()}
            aria-label="Server key"
            placeholder={
              s.hasCustomKey
                ? "Saved. Paste a new key to replace it"
                : "Key, if the server needs one"
            }
            className="h-8"
          />
          <Button size="sm" disabled={!key.trim()} onClick={saveKey}>
            Save
          </Button>
          {s.hasCustomKey && (
            <Button size="sm" variant="outline" onClick={() => set({ customKey: "" })}>
              Remove
            </Button>
          )}
        </div>
        {JOBS.map((j) => {
          const via = s[j.via] ?? "";
          const result = results.find((r) => r.job === j.job);
          return (
            <div key={j.job} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">{j.label}</span>
                <select
                  aria-label={j.label}
                  value={via}
                  onChange={(e) => set({ [j.via]: e.target.value })}
                  className="h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground"
                >
                  <option value="">OpenRouter</option>
                  <option value="custom">My server</option>
                  {j.job === "decide" && <option value="off">Only when I ask</option>}
                </select>
              </div>
              {via === "custom" && (
                <BlurField
                  value={s[j.model] ?? ""}
                  placeholder={`Model name, for example ${j.example}`}
                  onSave={(v) => set({ [j.model]: v })}
                />
              )}
              {via !== "off" && s.notSetUp?.includes(j.job) && (
                <p className="text-[11px] text-destructive">
                  {via === "custom"
                    ? "Enter the server address and a model name."
                    : "Needs an OpenRouter key."}
                </p>
              )}
              {(via !== "" || j.job === "decide") && (
                <p className="text-[11px] text-muted-foreground">{j.hint}</p>
              )}
              {j.job === "embed" && !!s.staleFiles && (
                <p className="text-[11px] text-destructive">
                  {s.staleFiles} file(s) were indexed with another model: found by keywords only
                  until you read them again.
                </p>
              )}
              {result && (
                <p className={`text-[11px] ${result.ok ? "text-success" : "text-destructive"}`}>
                  {result.message}
                </p>
              )}
            </div>
          );
        })}
        <Button size="sm" disabled={!inUse || testing} onClick={() => void test()}>
          {testing ? "Testing…" : "Test"}
        </Button>
      </SettingsGroup>
    </SettingsSection>
  );
}
