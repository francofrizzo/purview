import { EditorSection } from "../components/Editor";
import { useEffect, useMemo, useState } from "react";
import { errorText } from "../api/errors";
import {
  useAgents,
  useGlobalConfig,
  useLanAccess,
  useRegenerateLanToken,
  useCheckForUpdate,
  useSaveGlobalConfig,
  useVersion,
  useSkillManifest,
  useSkillTargets,
  useInstallSkill,
} from "../api/hooks";
import type { AgentSelection, AgentsInfo, ResolvedAgent, SkillTarget } from "../api/types";
import { HANDOFF_LAN_REASON, isLoopbackHostname } from "../lib/chatHandoff";
import {
  editSelection,
  effortOptions,
  harnessOptions,
  inheritedHarness,
  manifestOf,
  modelLabel,
  modelOptions,
  offersHarnessChoice,
} from "../lib/agentSelection";
import { AttentionChip, ChangedBadge, KindChip, Progress } from "../components/Chips";
import { Modal, useCloseModal } from "../components/Modal";
import { Section, SettingsLayout, type SettingsNavGroup } from "../components/SettingsSections";
import { CopyPathButton } from "../components/DiffPane";
import { AMP_INSTALL_COMMAND } from "../components/AmpThread";
import { UPDATE_COMMAND } from "../components/UpdateAvailable";
import { WhatsNew } from "../components/WhatsNew";
import { IconSettings } from "../components/icons";
import { tokenizeLines, type Tok } from "../lib/highlight";
import {
  CURATED_MONO_FONTS,
  UNSUPPORTED_MESSAGE,
  filterFamilies,
  localFontsSupported,
  queryLocalFontFamilies,
  type LocalFontResult,
} from "../lib/localFonts";
import {
  MAX_CODE_FONT_SIZE,
  MAX_REQUEST_AGE_DAYS,
  MIN_CODE_FONT_SIZE,
  TAB_SIZES,
  useSettings,
  type RequestAgeDays,
  type Settings as SettingsShape,
} from "../lib/settings";
import { parseLoginList } from "../lib/threads";
import { EXPERIMENTS, type Experiment } from "../lib/experiments";
import { MONOKAI_PRO_NOTE, THEMES, previewColors, shikiThemeFor } from "../lib/themes";

/** App-wide appearance settings, floating over whatever route is underneath. */
const APP_SETTINGS_NAV: SettingsNavGroup[] = [
  {
    label: "Appearance",
    items: [
      { id: "theme", title: "Theme" },
      { id: "typography", title: "Typography" },
      { id: "spacing", title: "Spacing" },
      { id: "diff", title: "Diff defaults" },
      { id: "overview", title: "Overview" },
      { id: "pr-list", title: "PR list" },
    ],
  },
  {
    label: "Review",
    items: [
      { id: "agents", title: "Models" },
      { id: "threads", title: "GitHub review threads" },
      { id: "your-prs", title: "Your pull requests" },
    ],
  },
  {
    label: "System",
    items: [
      { id: "network", title: "Network access" },
      { id: "coding-agents", title: "Coding agents" },
      { id: "amp", title: "Amp" },
      { id: "editor", title: "Editor" },
      // Only while there is something to try.
      ...(EXPERIMENTS.length ? [{ id: "experiments", title: "Experiments" }] : []),
      { id: "about", title: "About" },
    ],
  },
];

export function SettingsModal() {
  const { settings, appearance, update, reset } = useSettings();
  const close = useCloseModal();

  return (
    <Modal
      testId="settings-modal"
      icon={<IconSettings width={14} height={14} />}
      title="Settings"
      subtitle="Appearance is stored in this browser; the model defaults are stored on the server. Every change applies immediately."
      onClose={close}
      actions={
        <button type="button" className="btn" onClick={reset}>
          reset to defaults
        </button>
      }
    >
      <SettingsLayout groups={APP_SETTINGS_NAV}>
      <Section id="theme" title="Theme" hint={MONOKAI_PRO_NOTE}>
        <ThemeSection themeId={settings.themeId} update={update} />
        <ThemePreview />
      </Section>
      <Section
        id="typography"
        title="Typography"
        hint="Applies to the diff and every other code surface. The UI font follows it only if you ask it to."
      >
        <FontSection settings={settings} update={update} />
      </Section>
      <Section id="spacing" title="Spacing" hint="How a PR's panes sit around the diff.">
        <div className="flex flex-wrap items-center gap-6">
          <Field label="Panes">
            <Segmented
              value={settings.flatWorkspace ? "flat" : "cards"}
              options={[
                { value: "cards", label: "cards on a desk" },
                { value: "flat", label: "flat" },
              ]}
              onChange={(v) => update({ flatWorkspace: v === "flat" })}
            />
          </Field>
        </div>
      </Section>
      <Section id="diff" title="Diff defaults" hint="The same preferences the d / w keys toggle while reviewing.">
        <div className="flex flex-wrap items-center gap-6">
          <Field label="Layout">
            <Segmented
              value={settings.diffViewMode}
              options={[
                { value: "unified", label: "unified" },
                { value: "split", label: "side-by-side" },
              ]}
              onChange={(v) => update({ diffViewMode: v as SettingsShape["diffViewMode"] })}
            />
          </Field>
          <Field label="Long lines">
            <Segmented
              value={settings.diffWrap ? "wrap" : "scroll"}
              options={[
                { value: "wrap", label: "wrap" },
                { value: "scroll", label: "scroll" },
              ]}
              onChange={(v) => update({ diffWrap: v === "wrap" })}
            />
          </Field>
          <Field label="Viewed hunks">
            <Segmented
              value={settings.autoCollapseViewedHunks ? "fold" : "keep"}
              options={[
                { value: "fold", label: "fold shut" },
                { value: "keep", label: "leave open" },
              ]}
              onChange={(v) => update({ autoCollapseViewedHunks: v === "fold" })}
            />
          </Field>
          <Field label="Skippable hunks">
            <Segmented
              value={settings.foldSkippableHunks ? "fold" : "show"}
              options={[
                { value: "fold", label: "fold shut" },
                { value: "show", label: "show muted" },
              ]}
              onChange={(v) => update({ foldSkippableHunks: v === "fold" })}
            />
          </Field>
          <Field label="Line counts">
            <Segmented
              value={settings.omitGeneratedLines ? "omit" : "all"}
              options={[
                { value: "all", label: "every file" },
                { value: "omit", label: "leave out generated" },
              ]}
              // The PR header's own count follows: "all" and "all but
              // generated" trade places, the implementation's stays.
              onChange={(v) => {
                const omit = v === "omit";
                const lineCounts =
                  omit && settings.lineCounts === "all"
                    ? "authored"
                    : !omit && settings.lineCounts === "authored"
                      ? "all"
                      : settings.lineCounts;
                update({ omitGeneratedLines: omit, lineCounts });
              }}
            />
          </Field>
          <Field label="Moved blocks">
            <Segmented
              value={settings.foldMovedBlocks ? "fold" : "open"}
              options={[
                { value: "fold", label: "fold shut" },
                { value: "open", label: "leave open" },
              ]}
              onChange={(v) => update({ foldMovedBlocks: v === "fold" })}
            />
          </Field>
        </div>
        <p className="mt-2 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
          Folding a viewed hunk clears it out of the way; un-viewing brings it back. You can always
          fold or unfold a hunk by hand from its <span className="font-mono">@@</span> header, and
          that choice sticks until its viewed state next changes.
        </p>
      </Section>
      <Section id="overview" title="Overview" hint="A PR's overview page: what Purview made of it, and the author's description.">
        <div className="flex flex-wrap items-center gap-6">
          <Field label="Description">
            <Segmented
              value={settings.descriptionFirst ? "first" : "last"}
              options={[
                { value: "last", label: "after Purview's sections" },
                { value: "first", label: "first" },
              ]}
              onChange={(v) => update({ descriptionFirst: v === "first" })}
            />
          </Field>
        </div>
      </Section>
      <Section
        id="pr-list"
        title="PR list"
        hint={`How long a review request may wait before "asked you 3d ago" changes color.`}
      >
        <RequestAgeFields days={settings.requestAgeDays} update={update} />
      </Section>
      <AgentsSection />
      <ReviewThreadsSection settings={settings} update={update} />
      <YourPrsSection />
      <NetworkSection />
      <CodingAgentsSection />
      <AmpSection />
      <EditorSection />
      {EXPERIMENTS.length ? <ExperimentsSection /> : null}
      <AboutSection />
      <p className="text-2xs" style={{ color: "var(--fg-faint)" }}>
        Stored under <span className="font-mono">reviewer.settings</span> in localStorage · active
        theme <span className="font-mono">{appearance.theme.id}</span>
      </p>
      </SettingsLayout>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// typography
// ---------------------------------------------------------------------------

/** The family as typed: settings keep it trimmed, so the box holds its own
 *  text and a space typed at the end ("Rec Mono ") stays while you type on.
 *  A family picked elsewhere (a chip, the installed list) replaces it. */
function FontFamilyInput({ value, onChange }: { value: string; onChange: (family: string) => void }) {
  const [text, setText] = useState(value);
  useEffect(() => {
    setText((cur) => (cur.trim() === value ? cur : value));
  }, [value]);
  return (
    <input
      className="input font-mono text-xs"
      style={{ width: "18rem", fontFamily: "var(--font-code)" }}
      placeholder="default monospace stack"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(e.target.value);
      }}
    />
  );
}

function FontSection({
  settings,
  update,
}: {
  settings: SettingsShape;
  update: (patch: Partial<SettingsShape>) => void;
}) {
  const [result, setResult] = useState<LocalFontResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const supported = localFontsSupported();

  const shown = useMemo(
    () => (result?.families.length ? filterFamilies(result.families, query) : []),
    [result, query],
  );

  const pick = async () => {
    setLoading(true);
    const r = await queryLocalFontFamilies();
    setResult(r);
    setLoading(false);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Code font family">
          <FontFamilyInput value={settings.codeFont} onChange={(codeFont) => update({ codeFont })} />
        </Field>
        <Field label={`Size — ${settings.codeFontSize}px`}>
          <input
            type="range"
            min={MIN_CODE_FONT_SIZE}
            max={MAX_CODE_FONT_SIZE}
            step={1}
            value={settings.codeFontSize}
            onChange={(e) => update({ codeFontSize: Number(e.target.value) })}
            style={{ width: "10rem", accentColor: "var(--accent)" }}
          />
        </Field>
        <Field label="Tab width">
          <Segmented
            value={String(settings.tabSize)}
            options={TAB_SIZES.map((n) => ({ value: String(n), label: String(n) }))}
            onChange={(v) => update({ tabSize: Number(v) as SettingsShape["tabSize"] })}
          />
        </Field>
      </div>

      <label className="flex w-fit items-center gap-2 text-xs" style={{ color: "var(--fg-muted)" }}>
        <input
          type="checkbox"
          checked={settings.useCodeFontForUi}
          onChange={(e) => update({ useCodeFontForUi: e.target.checked })}
          style={{ accentColor: "var(--accent)" }}
        />
        Use the same font for the UI
      </label>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn" onClick={pick} disabled={loading}>
          {loading ? "waiting for permission…" : "Choose from installed fonts…"}
        </button>
        {settings.codeFont ? (
          <button type="button" className="btn" onClick={() => update({ codeFont: "" })}>
            use default stack
          </button>
        ) : null}
        {!supported ? (
          <span className="text-2xs" style={{ color: "var(--fg-faint)" }}>
            {UNSUPPORTED_MESSAGE}
          </span>
        ) : null}
      </div>

      {result && result.status !== "ok" ? (
        <p
          className="rounded px-2.5 py-1.5 text-2xs leading-4"
          style={{ background: "var(--warn-soft)", color: "var(--warn)" }}
        >
          {result.message}
        </p>
      ) : null}

      {result?.status === "ok" ? (
        <div className="flex flex-col gap-2">
          <input
            className="input text-xs"
            placeholder={`Filter ${result.families.length} families…`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div
            className="max-h-56 overflow-y-auto rounded"
            style={{ border: "1px solid var(--border)", background: "var(--bg-inset)" }}
          >
            {shown.map((family) => (
              <button
                key={family}
                type="button"
                onClick={() => update({ codeFont: family })}
                className="flex w-full items-baseline gap-3 px-2.5 py-1 text-left text-xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{
                  color: settings.codeFont === family ? "var(--accent)" : "var(--fg)",
                  background:
                    settings.codeFont === family ? "var(--accent-soft)" : undefined,
                }}
              >
                {/* each name rendered in its own family */}
                <span style={{ fontFamily: `"${family}"` }}>{family}</span>
                <span className="ml-auto text-2xs" style={{ fontFamily: `"${family}"`, color: "var(--fg-faint)" }}>
                  const x = 42;
                </span>
              </button>
            ))}
            {!shown.length ? (
              <p className="px-2.5 py-2 text-2xs" style={{ color: "var(--fg-faint)" }}>
                No family matches “{query}”.
              </p>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
          Common monospace families
        </span>
        <div className="flex flex-wrap gap-1.5">
          {CURATED_MONO_FONTS.map((family) => {
            const active = settings.codeFont === family;
            return (
              <button
                key={family}
                type="button"
                onClick={() => update({ codeFont: family })}
                className="rounded px-2 py-1 text-2xs transition-colors"
                style={{
                  fontFamily: `"${family}", monospace`,
                  border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                  background: active ? "var(--accent-soft)" : "var(--bg-raised)",
                  color: active ? "var(--accent)" : "var(--fg-muted)",
                }}
              >
                {family}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// theme
// ---------------------------------------------------------------------------

const THEME_GROUPS = ["Reviewer", "Editor themes", "Monokai"];

function ThemeSection({
  themeId,
  update,
}: {
  themeId: string;
  update: (patch: Partial<SettingsShape>) => void;
}) {
  const groups = THEME_GROUPS.map((group) => ({
    group,
    themes: THEMES.filter((t) => t.group === group),
  }));

  return (
    <div className="flex flex-col gap-3">
      <div>
        <GroupLabel>System</GroupLabel>
        <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
          <ThemeCard
            active={themeId === "system"}
            label="Follow system"
            sub="dark / light"
            colors={["#0c0d10", "#fbfbfc", "#7aa2f7", "#4ec27f", "#f0787a", "#c4a7ff"]}
            onClick={() => update({ themeId: "system" })}
          />
        </div>
      </div>
      {groups.map(({ group, themes }) => (
        <div key={group}>
          <GroupLabel>{group}</GroupLabel>
          <div className="mt-1.5 grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {themes.map((t) => (
              <ThemeCard
                key={t.id}
                active={themeId === t.id}
                label={t.label}
                sub={t.mode}
                colors={previewColors(t)}
                onClick={() => update({ themeId: t.id })}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function GroupLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
      {children}
    </span>
  );
}

function ThemeCard({
  active,
  label,
  sub,
  colors,
  onClick,
}: {
  active: boolean;
  label: string;
  sub: string;
  colors: string[];
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-testid={`theme-${label}`}
      onClick={onClick}
      className="flex items-center gap-2 rounded px-2 py-1.5 text-left transition-colors"
      style={{
        border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
        background: active ? "var(--accent-soft)" : "var(--bg-raised)",
      }}
    >
      <span
        className="flex h-6 w-6 flex-none flex-wrap overflow-hidden rounded"
        style={{ border: "1px solid var(--border)" }}
      >
        {colors.slice(0, 6).map((c, i) => (
          <span key={i} style={{ background: c, width: "50%", height: "33.333%" }} />
        ))}
      </span>
      <span className="min-w-0">
        <span
          className="block truncate text-2xs font-medium"
          style={{ color: active ? "var(--accent)" : "var(--fg)" }}
        >
          {label}
        </span>
        <span className="block text-2xs" style={{ color: "var(--fg-faint)" }}>
          {sub}
        </span>
      </span>
    </button>
  );
}

const PREVIEW_LINES: { type: "add" | "del" | "ctx"; text: string }[] = [
  { type: "ctx", text: "export function riskFor(unit: ReviewUnit): number {" },
  { type: "del", text: '  const weight = unit.attention === "skim" ? 1 : 2; // old' },
  { type: "add", text: '  const weight = unit.attention === "must-read" ? 3 : 1;' },
  { type: "ctx", text: "  return weight * unit.riskFlags.length;" },
  { type: "ctx", text: "}" },
];

/** Live sample: chrome tokens, syntax colors and diff tints in one place. */
function ThemePreview() {
  const { appearance } = useSettings();
  const shiki = shikiThemeFor(appearance.theme);
  const [tokens, setTokens] = useState<Tok[][] | null>(null);

  useEffect(() => {
    let alive = true;
    const code = PREVIEW_LINES.map((l) => l.text).join("\n");
    void tokenizeLines("settings-preview", code, "typescript", shiki).then((t) => {
      if (alive) setTokens(t);
    });
    return () => {
      alive = false;
    };
  }, [shiki]);

  return (
    // Sticky: the theme grid is taller than the modal, and the point of the
    // grid is watching this card change.
    <div
      className="sticky bottom-0 mt-4 overflow-hidden rounded"
      style={{ border: "1px solid var(--border)", background: "var(--bg-raised)" }}
    >
      <div
        className="flex items-center gap-2 border-b px-2.5 py-1.5"
        style={{ borderColor: "var(--border)", background: "var(--bg-raised)" }}
      >
        <span className="text-2xs" style={{ color: "var(--fg-muted)" }}>
          preview
        </span>
        <KindChip kind="core-logic" />
        <AttentionChip attention="must-read" />
        <ChangedBadge />
        <span className="ml-auto">
          <Progress viewed={3} total={5} />
        </span>
      </div>
      <div style={{ background: "var(--bg)" }}>
        {PREVIEW_LINES.map((line, i) => (
          <div
            key={i}
            className="diff-line"
            data-type={line.type === "ctx" ? "ctx" : line.type}
            style={{
              background:
                line.type === "add"
                  ? "var(--add-bg)"
                  : line.type === "del"
                    ? "var(--del-bg)"
                    : "transparent",
            }}
          >
            <span className="diff-gutter">{i + 1}</span>
            <span
              className="diff-marker"
              style={{
                color:
                  line.type === "add"
                    ? "var(--ok)"
                    : line.type === "del"
                      ? "var(--risk)"
                      : "var(--fg-faint)",
              }}
            >
              {line.type === "add" ? "+" : line.type === "del" ? "-" : " "}
            </span>
            <span className="diff-code min-w-0 flex-1 pr-4">
              {tokens?.[i]
                ? tokens[i].map((t, j) => (
                    <span key={j} style={t.color ? { color: t.color } : undefined}>
                      {t.content}
                    </span>
                  ))
                : line.text}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Reaching this Purview from another device on the same network. Nothing here
 * switches it on — that is the `--lan` flag on the command that started the
 * server, because it decides what the server binds to. This section only shows
 * what the running process is doing, and what the token behind it is worth.
 */
function NetworkSection() {
  const lan = useLanAccess();
  const regenerate = useRegenerateLanToken();
  const data = lan.data;

  return (
    <Section
      id="network"
      title="Network access"
      hint="Read a PR from the couch: your iPad or phone on the same network can open this Purview, with a QR code to get it onto the device."
    >
      {lan.isLoading ? (
        <p className="text-2xs" style={{ color: "var(--fg-faint)" }}>
          Loading…
        </p>
      ) : lan.error || !data ? (
        <p className="text-2xs" style={{ color: "var(--risk)" }}>
          {errorText(lan.error) ||
            "Could not read the network settings. They are only available on the machine Purview runs on."}
        </p>
      ) : !data.active || !data.url ? (
        <p className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
          Off for this run. Start Purview with <span className="font-mono">--lan</span> —{" "}
          <span className="font-mono">pnpm start --lan</span> from a checkout, or{" "}
          <span className="font-mono">purview --lan</span> — and the QR code to scan appears both
          here and in the startup log. Only do it on a network you trust: the access token it
          hands out is the only thing between that network and a Purview that can run agents on
          your account and post to GitHub as you.
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start gap-4">
            {data.qrSvg ? (
              <span
                className="flex h-36 w-36 flex-none items-center justify-center rounded bg-white p-1.5"
                style={{ border: "1px solid var(--border)" }}
                // The SVG comes from our own server's QR renderer.
                dangerouslySetInnerHTML={{ __html: data.qrSvg }}
              />
            ) : null}
            <div className="flex min-w-0 flex-col gap-2">
              <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
                Scan, or open this address
              </span>
              <code
                className="break-all rounded px-2 py-1 font-mono text-2xs"
                style={{ background: "var(--bg-inset)", color: "var(--fg-muted)" }}
              >
                {data.url}
              </code>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn"
                  disabled={regenerate.isPending}
                  onClick={() => regenerate.mutate()}
                >
                  {regenerate.isPending ? "regenerating…" : "Regenerate token"}
                </button>
                <span className="text-2xs" style={{ color: "var(--fg-faint)" }}>
                  Takes effect at once: every device that scanned an older code loses access and
                  has to scan again.
                </span>
              </div>
            </div>
          </div>

          <p className="text-2xs leading-4" style={{ color: "var(--risk)" }}>
            {data.warning} Only stay on a network you trust.
          </p>

          {regenerate.error ? (
            <p className="text-2xs" style={{ color: "var(--risk)" }}>
              {errorText(regenerate.error)}
            </p>
          ) : null}
        </div>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// small shared bits
// ---------------------------------------------------------------------------

/**
 * The machine-wide half of the agent layering: what every repo inherits when
 * it, and the team's committed config, say nothing. "inherit" here is the end
 * of the chain — it means the harness's own defaults, from its manifest.
 */
function AgentsSection() {
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  const agents = useAgents();

  return (
    <Section
      id="agents"
      title="Models"
      hint="Which model analysis runs and review chats use in every repo without its own setting, and through which CLI. Runs go through that CLI on this machine, so this is what they cost you."
    >
      {config.isLoading || agents.isLoading ? (
        <p className="text-2xs" style={{ color: "var(--fg-faint)" }}>
          Loading…
        </p>
      ) : config.error || !config.data ? (
        <p className="text-2xs" style={{ color: "var(--risk)" }}>
          {errorText(config.error) || "Could not read the server's settings."}
        </p>
      ) : (
        <div className="flex flex-col gap-4">
          <div>
            <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
              <GlobalAgentFields
                kind="analysis"
                agents={agents.data}
                layer={config.data.analysisAgent}
                resolved={config.data.effective.analysisAgent}
                disabled={save.isPending}
                onChange={(analysisAgent) => save.mutate({ analysisAgent })}
              />
              <GlobalAgentFields
                kind="chat"
                agents={agents.data}
                layer={config.data.chatAgent}
                resolved={config.data.effective.chatAgent}
                disabled={save.isPending}
                onChange={(chatAgent) => save.mutate({ chatAgent })}
              />
            </div>
            <p className="mt-3 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
              <span className="font-mono">inherit</span> means the built-in default, named in brackets.
            </p>
            {save.error ? (
              <p className="mt-1 text-2xs" style={{ color: "var(--risk)" }}>
                {errorText(save.error)}
              </p>
            ) : null}
          </div>
          <AnalysisLanguageField
            value={config.data.analysisLanguage}
            disabled={save.isPending}
            onChange={(analysisLanguage) => save.mutate({ analysisLanguage })}
          />
          <label
            className="flex items-start gap-2 border-t pt-3"
            style={{ borderColor: "var(--border)" }}
          >
            <input
              type="checkbox"
              className="mt-0.5"
              data-testid="global-managed-checkouts"
              checked={config.data.managedCheckouts}
              disabled={save.isPending}
              onChange={(e) => save.mutate({ managedCheckouts: e.target.checked })}
              style={{ accentColor: "var(--accent)" }}
            />
            <span className="flex flex-col gap-0.5">
              <span className="text-xs" style={{ color: "var(--fg-muted)" }}>
                Managed checkouts
              </span>
              <span className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
                Runs get an exact checkout of the PR head under{" "}
                <span className="font-mono">~/.purview/checkouts</span>.
              </span>
            </span>
          </label>
        </div>
      )}
    </Section>
  );
}

/** Features being tried, each off until turned on here (lib/experiments.ts). */
function ExperimentsSection() {
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  return (
    <Section id="experiments" title="Experiments" hint="Features still being tried. Each is off until you turn it on.">
      {!config.data ? null : (
        <div className="flex flex-col gap-3">
          {EXPERIMENTS.map((x: Experiment) => (
            <label key={x.id} className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-0.5"
                data-testid={`experiment-${x.id}`}
                checked={config.data.experiments?.[x.id] === true}
                disabled={save.isPending}
                onChange={(e) => save.mutate({ experiments: { [x.id]: e.target.checked } })}
                style={{ accentColor: "var(--accent)" }}
              />
              <span className="flex flex-col gap-0.5">
                <span className="text-xs" style={{ color: "var(--fg-muted)" }}>
                  {x.title}
                </span>
                <span className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
                  {x.hint}
                </span>
              </span>
            </label>
          ))}
          {save.error ? (
            <p className="text-2xs" style={{ color: "var(--risk)" }}>
              {errorText(save.error)}
            </p>
          ) : null}
        </div>
      )}
    </Section>
  );
}

/** Language names as the analysis prompt reads them, shown as their speakers write them. */
const ANALYSIS_LANGUAGES = [
  { value: "English", label: "Always English" },
  { value: "Spanish", label: "Español" },
  { value: "Portuguese", label: "Português" },
  { value: "French", label: "Français" },
  { value: "German", label: "Deutsch" },
  { value: "Italian", label: "Italiano" },
];

/**
 * The language the guide is written in: English unless changed, or the PR
 * description's (a rubric that names one still wins; see the server's
 * `languageRule`). It is a PR's at its first analysis: a refresh keeps writing
 * in it, and Analyze from scratch rewrites the PR in the current one. A name
 * not in the list is "Other", typed as the agent should read it ("Rioplatense
 * Spanish").
 */
function AnalysisLanguageField({
  value,
  disabled,
  onChange,
}: {
  value: string | null;
  disabled?: boolean;
  onChange: (language: string | null) => void;
}) {
  const custom = value !== null && !ANALYSIS_LANGUAGES.some((l) => l.value === value);
  const [typing, setTyping] = useState(custom);
  const [draft, setDraft] = useState(custom ? value : "");
  useEffect(() => {
    if (custom) {
      setTyping(true);
      setDraft(value);
    }
  }, [custom, value]);

  const commit = () => {
    const name = draft.trim();
    if (name !== "" && name !== value) onChange(name);
    else if (name === "" && custom) setDraft(value);
    else if (name === "") setTyping(false);
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Analysis language">
          <select
            data-testid="global-analysis-language-select"
            className="select pl-2 py-1 text-xs"
            value={typing ? "other" : (value ?? "pr")}
            disabled={disabled}
            onChange={(e) => {
              const v = e.target.value;
              if (v === "other") {
                setTyping(true);
                setDraft("");
                return;
              }
              setTyping(false);
              onChange(v === "pr" ? null : v);
            }}
          >
            <option value={ANALYSIS_LANGUAGES[0].value}>{ANALYSIS_LANGUAGES[0].label}</option>
            <option value="pr">Same as the PR</option>
            {ANALYSIS_LANGUAGES.slice(1).map((l) => (
              <option key={l.value} value={l.value}>
                {l.label}
              </option>
            ))}
            <option value="other">Other…</option>
          </select>
        </Field>
        {typing ? (
          <input
            data-testid="global-analysis-language-other"
            className="input w-56 px-2 py-1 text-xs"
            aria-label="Analysis language name"
            placeholder="e.g. Rioplatense Spanish"
            maxLength={40}
            autoFocus={!custom}
            value={draft}
            disabled={disabled}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") commit();
            }}
          />
        ) : null}
      </div>
      <p className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
        Titles, summaries and notes of the guide; code and names stay as they are. A repo whose rubric names a language
        keeps it. A PR keeps the language of its first analysis; Analyze from scratch rewrites it.
      </p>
    </div>
  );
}

/**
 * GitHub review threads: which logins count as AI reviewers (server-side, so
 * the threads come back already labelled) and what this browser shows.
 */
function ReviewThreadsSection({
  settings,
  update,
}: {
  settings: SettingsShape;
  update: (patch: Partial<SettingsShape>) => void;
}) {
  return (
    <Section
      id="threads"
      title="GitHub review threads"
      hint="Everyone's review comments on the PR show inline next to yours. GitHub's own bots are recognized as AI reviewers; list any other logins that should count too."
    >
      <div className="flex flex-col gap-3">
        <LoginListField
          field="aiReviewers"
          label="Extra AI reviewers"
          testId="ai-reviewers"
          placeholder="e.g. acme-review-bot, sweep-ai"
          note="applies on the next refresh of a PR's threads"
        />
        <div className="flex flex-wrap items-center gap-6">
          <Field label="Resolved threads">
            <Segmented
              value={settings.showResolvedThreads ? "show" : "hide"}
              options={[
                { value: "show", label: "collapsed" },
                { value: "hide", label: "hidden" },
              ]}
              onChange={(v) => update({ showResolvedThreads: v === "show" })}
            />
          </Field>
          <Field label="AI reviewers">
            <Segmented
              value={settings.showAiReviewers ? "show" : "hide"}
              options={[
                { value: "show", label: "show" },
                { value: "hide", label: "hide" },
              ]}
              onChange={(v) => update({ showAiReviewers: v === "show" })}
            />
          </Field>
          {settings.hiddenBots.length ? (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
                Hidden one by one
              </span>
              <span className="flex flex-wrap items-center gap-1">
                {settings.hiddenBots.map((b) => (
                  <button
                    key={b}
                    type="button"
                    className="chip"
                    style={{ background: "var(--bot-soft)", color: "var(--bot)" }}
                    data-tip={`Show ${b}'s threads again`}
                    onClick={() => update({ hiddenBots: settings.hiddenBots.filter((x) => x !== b) })}
                  >
                    {b} ×
                  </button>
                ))}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </Section>
  );
}

/**
 * The global-layer sibling of RepoSettings' `SelectField`: same "inherit vs.
 * pinned value" shape, but "inherit" here is the *end* of the chain, so the
 * option itself names the built-in default.
 */
function GlobalSelectField({
  label,
  ariaLabel,
  testId,
  value,
  fallback,
  disabled,
  options,
  onChange,
}: {
  label: string;
  /** the select's name out of context, when `label` leans on its block */
  ariaLabel?: string;
  testId: string;
  value: string | null;
  /** what inheriting means here, as shown */
  fallback: string;
  disabled?: boolean;
  options: { value: string; label: string; title?: string }[];
  onChange: (value: string | null) => void;
}) {
  return (
    <Field label={label}>
      <select
        data-testid={`${testId}-select`}
        aria-label={ariaLabel}
        className="select w-full py-1 pl-2 text-xs"
        value={value ?? "inherit"}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value === "inherit" ? null : e.target.value)}
      >
        <option value="inherit">inherit ({fallback})</option>
        {options.map((o) => (
          <option key={o.value} value={o.value} title={o.title}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/**
 * One kind of work's agent at the global layer, as one block: the agent on
 * top, and under it, on a rule, the model (and effort) that only mean
 * something for that agent. Inheriting falls through to the default harness
 * and, for a model or effort, to the harness's manifest defaults.
 */
function GlobalAgentFields<T extends AgentSelection>({
  kind,
  agents,
  layer,
  resolved,
  disabled,
  onChange,
}: {
  kind: "analysis" | "chat";
  agents: AgentsInfo | undefined;
  layer: T | null;
  resolved: ResolvedAgent;
  disabled?: boolean;
  onChange: (selection: T | null) => void;
}) {
  const manifest = manifestOf(agents, resolved.harness);
  const inherited = inheritedHarness(agents, layer, resolved.harness);
  const edit = (field: "harness" | "model" | "effort", value: string | null) =>
    onChange(editSelection(layer, field, value, resolved.harness, inherited, manifest));
  const title = kind === "analysis" ? "Analysis" : "Chat";
  const prefix = `global-${kind}`;
  const choice = offersHarnessChoice(agents);
  return (
    <div className="flex min-w-0 max-w-sm flex-col gap-2" data-testid={`${prefix}-agent`}>
      {choice ? (
        <GlobalSelectField
          label={`${title} runs on`}
          testId={`${prefix}-harness`}
          value={layer?.harness ?? null}
          fallback={manifestOf(agents, agents!.default)?.name ?? agents!.default}
          disabled={disabled}
          options={harnessOptions(agents)}
          onChange={(v) => edit("harness", v)}
        />
      ) : null}
      <div
        className={choice ? "ml-1.5 flex flex-col gap-2 border-l pl-3" : "flex flex-col gap-2"}
        style={choice ? { borderColor: "var(--border)" } : undefined}
      >
        <GlobalSelectField
          label={choice ? "Model" : `${title} model`}
          ariaLabel={`${title} model`}
          testId={`${prefix}-model`}
          value={layer?.model ?? null}
          fallback={modelLabel(manifest, manifest?.defaults.model ?? resolved.model)}
          disabled={disabled}
          options={modelOptions(manifest)}
          onChange={(v) => edit("model", v)}
        />
        {kind === "analysis" ? (
          <GlobalSelectField
            label={choice ? "Effort" : `${title} effort`}
            ariaLabel={`${title} effort`}
            testId={`${prefix}-effort`}
            value={layer?.effort ?? null}
            fallback={manifest?.defaults.effort ?? resolved.effort ?? ""}
            disabled={disabled}
            options={effortOptions(manifest, resolved.model)}
            onChange={(v) => edit("effort", v)}
          />
        ) : null}
      </div>
      {resolved.problem ? (
        <p className="text-2xs leading-4" style={{ color: "var(--risk)" }}>
          {resolved.problem}
        </p>
      ) : null}
    </div>
  );
}

const REQUEST_AGE_LEVELS = [
  { name: "yellow", color: "var(--age-1)" },
  { name: "orange", color: "var(--age-2)" },
  { name: "red", color: "var(--age-3)" },
] as const;

function RequestAgeFields({
  days,
  update,
}: {
  days: RequestAgeDays;
  update: (patch: Partial<SettingsShape>) => void;
}) {
  const set = (i: number, value: number) => {
    const next = [...days] as RequestAgeDays;
    next[i] = value;
    update({ requestAgeDays: next });
  };
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-xs">
      {REQUEST_AGE_LEVELS.map((level, i) => (
        <label
          key={level.name}
          className="flex items-center gap-2"
          data-testid={`request-age-${level.name}`}
        >
          <span
            aria-hidden
            className="h-2 w-2 flex-none rounded-full"
            style={{ background: level.color }}
          />
          <span style={{ color: level.color }}>{level.name}</span>
          <span style={{ color: "var(--fg-faint)" }}>after</span>
          <input
            type="number"
            min={0}
            max={MAX_REQUEST_AGE_DAYS}
            className="input w-14 px-1.5 py-0.5 text-2xs tabular-nums"
            value={days[i]}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isFinite(n)) set(i, n);
            }}
          />
          <span style={{ color: "var(--fg-faint)" }}>{days[i] === 1 ? "day" : "days"}</span>
        </label>
      ))}
    </div>
  );
}

/**
 * Which PRs the home screen files under "Your PRs" besides the ones you
 * opened: an agent working on your behalf opens its PRs from its own bot
 * account, and without this they would sit under "Other PRs".
 */
function YourPrsSection() {
  return (
    <Section
      id="your-prs"
      title="Your pull requests"
      hint="The PR list groups what you opened under “Your PRs”. An agent that opens PRs for you from a bot account lands under “Other PRs” unless its login is listed here; the row keeps showing who opened it. Review threads still count only your own comments as yours."
    >
      <div className="flex flex-col gap-3">
        <LoginListField
          field="extraAuthors"
          label="Also treat as yours"
          testId="extra-authors"
          placeholder="e.g. acme-agent[bot], my-agent"
          note="[bot] suffix optional · applies on the next load of the list"
        />
      </div>
    </Section>
  );
}

/**
 * One of the global config's login lists (`aiReviewers`, `extraAuthors`) as a
 * text field: edited as free text, parsed into logins on commit (blur or
 * Enter), saved to the server only when the parsed list actually changed.
 */
function LoginListField({
  field,
  label,
  testId,
  placeholder,
  note,
}: {
  field: "aiReviewers" | "extraAuthors";
  label: string;
  testId: string;
  placeholder: string;
  note: string;
}) {
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  const saved = (config.data?.[field] ?? []).join(", ");
  const [text, setText] = useState<string | null>(null);
  const value = text ?? saved;
  const commit = () => {
    if (text === null) return;
    const next = parseLoginList(text);
    setText(null);
    if (next.join(", ") !== saved) save.mutate({ [field]: next });
  };
  return (
    <>
      {/* A form, so Enter saves: the modal stops keydown before React sees it,
          but the implicit submit that Enter triggers still arrives. */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
      >
        <Field label={label}>
          <input
            className="input max-w-md px-2 py-1 font-mono text-xs"
            data-testid={testId}
            placeholder={placeholder}
            value={value}
            disabled={!config.data || save.isPending}
            onChange={(e) => setText(e.target.value)}
            onBlur={commit}
          />
        </Field>
      </form>
      {config.error ? (
        <p className="text-2xs" style={{ color: "var(--risk)" }}>
          {errorText(config.error) || "Could not read the server's settings."}
        </p>
      ) : save.error ? (
        <p className="text-2xs" style={{ color: "var(--risk)" }}>
          {errorText(save.error)}
        </p>
      ) : (
        <p className="-mt-2 text-2xs" style={{ color: "var(--fg-faint)" }}>
          Comma or space separated · stored on the server · {note}
        </p>
      )}
    </>
  );
}

/** What one place holds, in a few words, and the colour it reads in. */
function skillTargetState(t: SkillTarget): { text: string; color: string } {
  if (t.installed && t.current) return { text: "Installed, up to date", color: "var(--ok)" };
  if (t.installed) return { text: "Installed, older revision", color: "var(--warn)" };
  if (!t.exists) return { text: `No ~/.${t.id} folder`, color: "var(--fg-faint)" };
  return { text: "Not installed", color: "var(--fg-muted)" };
}

/**
 * The skill's places in the server's home, each with what it holds and a
 * button that installs or updates it there, as `purview skill install` does.
 * Writes on the machine Purview runs on, so only from that machine.
 */
function SkillTargetList() {
  const targets = useSkillTargets();
  const install = useInstallSkill();
  const loopback = isLoopbackHostname(window.location.hostname);
  if (targets.error) return <p role="alert" style={{ color: "var(--risk)" }}>{errorText(targets.error)}</p>;
  if (!targets.data) return <p style={{ color: "var(--fg-faint)" }}>loading…</p>;
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>Install the skill</span>
      <ul className="flex flex-col gap-1" data-testid="skill-targets">
        {targets.data.targets.map((t) => {
          const state = skillTargetState(t);
          const busy = install.isPending && install.variables?.includes(t.id);
          // An agent that is not set up here gets no folder made for it;
          // ~/.agents is a shared convention any agent may read, so it may.
          const reason = !loopback
            ? HANDOFF_LAN_REASON
            : t.current
              ? `Already at revision ${t.installedRevision}`
              : !t.exists && t.id !== "agents"
                ? `${t.label} is not set up on this machine`
                : null;
          return (
            <li key={t.id} className="flex items-center gap-3" data-testid={`skill-target-${t.id}`}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span style={{ color: "var(--fg)" }}>{t.label}</span>
                <span className="truncate font-mono" style={{ color: "var(--fg-faint)" }} data-tip={t.dir}>
                  {t.dir}
                </span>
              </span>
              <span data-testid={`skill-target-state-${t.id}`} style={{ color: state.color }}>
                {state.text}
              </span>
              {/* A disabled button gets no pointer events: the reason sits on its wrapper. */}
              <span data-tip={reason ?? undefined}>
                <button
                  type="button"
                  className="btn w-[4.75rem] justify-center"
                  data-testid={`skill-install-${t.id}`}
                  disabled={reason !== null || install.isPending}
                  onClick={() => install.mutate([t.id])}
                >
                  {busy ? "…" : t.installed ? "Update" : "Install"}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {install.error ? <p role="alert" style={{ color: "var(--risk)" }}>{errorText(install.error)}</p> : null}
    </div>
  );
}

function CodingAgentsSection() {
  const manifest = useSkillManifest();
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  return (
    <Section
      id="coding-agents"
      title="Coding agents"
      hint="The Purview skill lets your coding agent track, list, refresh and re-analyze PRs in Purview and read what the analysis found. It never writes your review."
    >
      <div className="flex flex-col gap-2 text-2xs">
        <SkillTargetList />
        <Field label="Any other agent: paste this into it">
          <textarea
            className="input font-mono !text-xs leading-5 resize-y"
            readOnly
            rows={6}
            value={manifest.data?.installPrompt ?? ""}
            placeholder={manifest.isPending ? "loading…" : undefined}
            aria-busy={manifest.isPending}
          />
        </Field>
        {manifest.error ? <p role="alert" style={{ color: "var(--risk)" }}>{errorText(manifest.error)}</p> : null}
        {manifest.data ? (
          <div><CopyPathButton path={manifest.data.installPrompt} what="prompt" label="copy prompt" /></div>
        ) : null}
        <p style={{ color: "var(--fg-muted)" }}>
          CLI: <code>purview skill install</code> — installs into <code>~/.claude/skills</code>, <code>~/.codex/skills</code> and <code>~/.agents/skills</code>, whichever exist.
        </p>
        <label className="flex items-center gap-2" style={{ color: "var(--fg-muted)" }}>
          <input
            type="checkbox"
            data-testid="global-agent-github-drafts"
            checked={config.data?.agentGithubDrafts === true}
            disabled={!config.data || save.isPending}
            onChange={(e) => save.mutate({ agentGithubDrafts: e.target.checked })}
            style={{ accentColor: "var(--accent)" }}
          />
          Also send GitHub drafts — agents picking up your notes get your GitHub review drafts too, each labelled as one
        </label>
      </div>
    </Section>
  );
}

/** Whether your PRs that name an Amp thread send their notes for agents to it, until switched on the PR. */
function AmpSection() {
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  return (
    <Section
      id="amp"
      title="Amp"
      hint="On your own PRs that name an Amp thread (Amp writes an Amp-Thread-ID: line on each commit it makes), notes for agents can go to that thread a few seconds after you save them, Orb threads included. The Amp chip in a PR's top bar turns it on or off for that PR."
    >
      <div className="flex flex-col gap-2 text-2xs">
        <label className="flex items-center gap-2" style={{ color: "var(--fg-muted)" }}>
          <input
            type="checkbox"
            data-testid="global-amp-default"
            checked={config.data?.ampByDefault === true}
            disabled={!config.data || save.isPending}
            onChange={(e) => save.mutate({ ampByDefault: e.target.checked })}
            style={{ accentColor: "var(--accent)" }}
          />
          Send notes to the PR's Amp thread by default
        </label>
        <p className="flex flex-wrap items-center gap-1.5" style={{ color: "var(--fg-muted)" }}>
          Sent with the amp CLI, signed in on this machine. To install it: <code>{AMP_INSTALL_COMMAND}</code>
          <CopyPathButton path={AMP_INSTALL_COMMAND} what="command" />
        </p>
      </div>
    </Section>
  );
}

/** Version and the full changelog: the version is the newest CHANGELOG.md heading. */
function AboutSection() {
  const version = useVersion();
  const config = useGlobalConfig();
  const save = useSaveGlobalConfig();
  const check = useCheckForUpdate();
  const [log, setLog] = useState(false);
  const v = version.data;
  // The server reads the flag from the same config; an unknown (older server) counts as on.
  const checking = config.data?.updateCheck ?? v?.updateCheck ?? true;
  return (
    <Section id="about" title="About" hint="The version is defined by the changelog: it moves when there is something to tell you.">
      <div className="flex flex-wrap items-center gap-3 text-2xs">
        <span className="font-mono" style={{ color: "var(--fg-muted)" }} data-testid="about-version">
          Purview {v?.version ?? "—"}
          {v?.sha ? <span style={{ color: "var(--fg-faint)" }}> · {v.sha}</span> : null}
        </span>
        <button type="button" className="btn" onClick={() => setLog(true)} disabled={!v?.entries.length}>
          What's new
        </button>
      </div>
      <div className="mt-3 flex flex-col gap-2 text-2xs">
        <label className="flex items-center gap-2" style={{ color: "var(--fg-muted)" }}>
          <input
            type="checkbox"
            data-testid="global-update-check"
            checked={checking}
            disabled={!config.data || save.isPending}
            onChange={(e) => save.mutate({ updateCheck: e.target.checked })}
            style={{ accentColor: "var(--accent)" }}
          />
          Check for updates once a day — asks GitHub for a newer release and shows it on the home page
        </label>
        {!checking || !v ? null : (
          <div className="flex flex-wrap items-center gap-3">
            {v.latest ? (
              <p data-testid="about-update" style={{ color: "var(--fg-muted)" }}>
                <span style={{ color: "var(--accent)" }}>Purview {v.latest} is available.</span> In the checkout, run{" "}
                <span className="font-mono">{UPDATE_COMMAND}</span> and reload.
              </p>
            ) : v.checkedAt ? (
              <p data-testid="about-update" style={{ color: "var(--fg-faint)" }}>
                Up to date · last checked {new Date(v.checkedAt).toLocaleString()}
              </p>
            ) : (
              <p data-testid="about-update" style={{ color: "var(--fg-faint)" }}>
                Not checked yet — this needs a git checkout with an <span className="font-mono">origin</span> remote.
              </p>
            )}
            <button
              type="button"
              className="btn"
              data-testid="about-check-now"
              disabled={check.isPending}
              onClick={() => check.mutate()}
            >
              {check.isPending ? "checking…" : "Check now"}
            </button>
            {check.error ? (
              <span style={{ color: "var(--risk)" }}>{errorText(check.error) || "Could not reach origin."}</span>
            ) : null}
          </div>
        )}
      </div>
      {log && v ? <WhatsNew entries={v.entries} version={v.version} title="Changelog" onClose={() => setLog(false)} /> : null}
    </Section>
  );
}


function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
        {label}
      </span>
      {children}
    </label>
  );
}

function Segmented({
  value,
  options,
  onChange,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div
      className="inline-flex flex-none items-center rounded p-px"
      style={{ background: "var(--bg-inset)", border: "1px solid var(--border)" }}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            data-testid={`opt-${o.value}`}
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className="rounded-sm px-2 py-0.5 text-2xs font-medium transition-colors"
            style={{
              background: active ? "var(--bg-raised)" : "transparent",
              color: active ? "var(--fg)" : "var(--fg-faint)",
              boxShadow: active ? "0 0 0 1px var(--border-strong)" : undefined,
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
