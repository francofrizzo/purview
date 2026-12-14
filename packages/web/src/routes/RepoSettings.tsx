/**
 * Per-repo settings. Everything here is server-persisted (nothing touches
 * localStorage): the local half lives beside the PR state on this machine, the
 * committed half lives in the target repo's `.purview/` folder and is shown
 * read-only, because the team maintains it through git.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { repoKey } from "../api/client";
import { errorText } from "../api/errors";
import { useAgents, useRepoConfig, useSaveRepoConfig, useRepos } from "../api/hooks";
import type { AgentSelection, AgentsInfo, ConfigSource, RepoConfig, ResolvedAgent } from "../api/types";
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
import { parsePatternLines } from "../lib/generated";
import { useExperiment } from "../lib/experiments";
import { Markdown } from "../components/Markdown";
import { Modal, useCloseModal, useModalBackground } from "../components/Modal";
import { RepoDangerZone } from "../components/RepoActions";
import { SavedFlash, useFlash } from "../components/SavedFlash";
import { Section, SettingsLayout, type SettingsNavGroup } from "../components/SettingsSections";
import { IconChevron, IconFile, IconSettings } from "../components/icons";

/** Long committed rubrics start collapsed; short ones are shown whole. */
const COLLAPSE_OVER_CHARS = 600;

/** Per-repo settings, floating over whatever route is underneath. */
export function RepoSettingsModal() {
  const params = useParams();
  const host = params.host ?? "";
  const owner = params.owner ?? "";
  const repo = params.repo ?? "";
  const rkey = repoKey({ host, owner, repo });

  const { data: config, isLoading, error } = useRepoConfig(rkey);
  const { data: repos } = useRepos();
  const summary = repos?.find((r) => repoKey(r) === rkey);

  const close = useCloseModal();
  const navigate = useNavigate();
  const background = useModalBackground();
  // Set by the PR list's "remove from Purview…": open with the confirm expanded.
  const confirmRemove =
    (useLocation().state as { confirmRemove?: boolean } | null)?.confirmRemove === true;

  return (
    <Modal
      testId="repo-settings-modal"
      icon={<IconSettings width={14} height={14} className="flex-none" />}
      title={`${owner}/${repo}`}
      subtitle="Repo settings. Stored by the server, shared by every PR in this repo."
      onClose={close}
      actions={
        <button
          type="button"
          className="btn"
          data-testid="open-app-settings"
          // Same backdrop, replacing this entry so closing lands where the
          // user came from rather than back on the repo settings modal.
          onClick={() => navigate("/settings", { state: { background }, replace: true })}
        >
          app settings
        </button>
      }
    >
      {isLoading ? (
        <p className="surface rounded-md p-4 text-xs" style={{ color: "var(--fg-faint)" }}>
          Loading repo settings…
        </p>
      ) : error || !config ? (
        <p className="surface rounded-md p-4 text-xs" style={{ color: "var(--risk)" }}>
          {error ? errorText(error) : "This repo is not tracked locally."}
        </p>
      ) : (
        <RepoSettingsBody
          rkey={rkey}
          host={host}
          owner={owner}
          repo={repo}
          config={config}
          prCount={summary?.prCount}
          archivedCount={summary?.archivedCount}
          repoArchived={summary?.archived === true}
          confirmRemove={confirmRemove}
        />
      )}
    </Modal>
  );
}

function RepoSettingsBody({
  rkey,
  host,
  owner,
  repo,
  config,
  prCount,
  archivedCount,
  repoArchived,
  confirmRemove,
}: {
  rkey: string;
  host: string;
  owner: string;
  repo: string;
  config: RepoConfig;
  prCount?: number;
  archivedCount?: number;
  repoArchived: boolean;
  confirmRemove: boolean;
}) {
  const save = useSaveRepoConfig(rkey);
  // The `architecture` experiment's docs, only while it is on.
  const architectureOn = useExperiment("architecture");
  const nav = architectureOn
    ? REPO_SETTINGS_NAV.map((g) =>
        g.label === "Review"
          ? { ...g, items: [...g.items.slice(0, 2), { id: "architecture", title: "Architecture docs" }, ...g.items.slice(2)] }
          : g,
      )
    : REPO_SETTINGS_NAV;

  return (
    <SettingsLayout groups={nav}>
      <Section id="overview" title="Overview">
        <dl className="flex flex-wrap gap-x-8 gap-y-2">
          <Stat label="Repository">
            <span className="font-mono text-xs">
              {owner}/{repo}
            </span>
            {host !== "github.com" ? (
              <span className="ml-1.5 text-2xs" style={{ color: "var(--fg-faint)" }}>
                on {host}
              </span>
            ) : null}
            {repoArchived ? (
              <span
                className="chip ml-1.5"
                data-testid="repo-settings-archived"
                style={{ color: "var(--fg-muted)", background: "var(--bg-inset)" }}
              >
                archived
              </span>
            ) : null}
          </Stat>
          <Stat label="Tracked PRs">
            <span className="text-xs tabular-nums">{prCount ?? "—"}</span>
            {archivedCount ? (
              <span className="ml-1.5 text-2xs" style={{ color: "var(--fg-faint)" }}>
                + {archivedCount} archived
              </span>
            ) : null}
          </Stat>
          <Stat label="Team config">
            {config.committed.present ? (
              <span
                className="chip"
                style={{ color: "var(--ok)", background: "var(--ok-soft)" }}
                data-tip="A .purview/ folder is committed in this repo"
              >
                team config present in repo
              </span>
            ) : (
              <span className="text-2xs" style={{ color: "var(--fg-faint)" }}>
                no <span className="font-mono">.purview/</span> folder committed
              </span>
            )}
          </Stat>
        </dl>
      </Section>

      <AnalysisSection config={config} save={save} />
      <RubricSection config={config} save={save} />
      {architectureOn ? <ArchitectureDocsSection config={config} save={save} /> : null}
      <GeneratedSection config={config} save={save} />
      <ChatInstructionsSection config={config} save={save} />
      <WatchSection config={config} save={save} />
      <CheckoutSection config={config} save={save} />
      <div id="settings-danger" className="scroll-mt-4">
      <RepoDangerZone
        repo={{ host, owner, repo }}
        archived={repoArchived}
        watchReviews={config.local.watchReviews === true}
        startConfirming={confirmRemove}
      />
      </div>

      <p className="text-2xs" style={{ color: "var(--fg-faint)" }}>
        Saved on the server under <span className="font-mono">{rkey}</span>. The committed half is
        read-only here — edit it in the repo and commit.
      </p>
    </SettingsLayout>
  );
}

/* --------------------------------------------------------------- analysis */

type Save = ReturnType<typeof useSaveRepoConfig>;

const REPO_SETTINGS_NAV: SettingsNavGroup[] = [
  { label: "Repo", items: [{ id: "overview", title: "Overview" }] },
  {
    label: "Review",
    items: [
      { id: "analysis", title: "Analysis" },
      { id: "rubric", title: "Rubric" },
      { id: "generated", title: "Generated files" },
      { id: "chat", title: "Chat instructions" },
    ],
  },
  {
    label: "Sources",
    items: [
      { id: "watch", title: "Watch" },
      { id: "checkout", title: "Local checkout" },
    ],
  },
  { label: "Danger", items: [{ id: "danger", title: "Archive or remove" }] },
];

const AUTO_ANALYZE_OPTIONS = [
  { value: "inherit", label: "inherit default" },
  { value: "on", label: "on" },
  { value: "off", label: "off" },
];

const toOption = (v: boolean | null) => (v === null ? "inherit" : v ? "on" : "off");
const fromOption = (v: string): boolean | null => (v === "inherit" ? null : v === "on");

function AnalysisSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const { data: agents } = useAgents();
  const local = config.local.autoAnalyze;
  const committedAuto = (config.committed.config as { autoAnalyze?: boolean } | null)?.autoAnalyze;

  const source =
    local !== null
      ? "this repo's local setting"
      : committedAuto !== undefined
        ? "the committed team config"
        : "the built-in default";

  return (
    <Section
      id="analysis"
      title="Analysis"
      hint="Whether a new revision is analyzed automatically as soon as it is fetched, and which model runs the analysis."
    >
      <div className="flex flex-wrap items-end gap-4">
        <Field label="Auto-analyze">
          <Segmented
            value={toOption(local)}
            options={AUTO_ANALYZE_OPTIONS}
            disabled={save.isPending}
            onChange={(v) =>
              save.mutate({ autoAnalyze: fromOption(v) }, { onSuccess: () => setFlash() })
            }
          />
        </Field>
        <p className="pb-1 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
          Effective:{" "}
          <span style={{ color: config.effective.autoAnalyze ? "var(--ok)" : "var(--fg-muted)" }}>
            {config.effective.autoAnalyze ? "on" : "off"}
          </span>{" "}
          — from {source}.
        </p>
        <SavedFlash shown={flash} error={save.error} />
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-4">
        <AgentFields
          kind="analysis"
          agents={agents}
          layer={config.local.analysisAgent}
          resolved={config.effective.analysisAgent}
          disabled={save.isPending}
          onChange={(analysisAgent) => save.mutate({ analysisAgent }, { onSuccess: () => setFlash() })}
        />
        <AgentFields
          kind="chat"
          agents={agents}
          layer={config.local.chatAgent}
          resolved={config.effective.chatAgent}
          disabled={save.isPending}
          onChange={(chatAgent) => save.mutate({ chatAgent }, { onSuccess: () => setFlash() })}
        />
        <p className="pb-1 max-w-xs text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
          Every run passes the model explicitly, so nothing inherits whatever the agent&apos;s own
          CLI happens to default to.
        </p>
      </div>
    </Section>
  );
}

/* ------------------------------------------------------------------ watch */

/**
 * Machine-local, not layered — there is no committed-team half of this
 * setting, so unlike `AnalysisSection`'s tri-state control a plain checkbox
 * is enough: checked -> true, unchecked -> null (both read as "off").
 */
function WatchSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const watching = config.local.watchReviews === true;

  return (
    <Section
      id="watch"
      title="Watch"
      hint="Choose which PRs to import automatically from GitHub."
    >
      <label className="flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          data-testid="watch-reviews-checkbox"
          checked={watching}
          disabled={save.isPending}
          onChange={(e) =>
            save.mutate(
              { watchReviews: e.target.checked ? true : null },
              { onSuccess: () => setFlash() },
            )
          }
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-xs">watch for review requests</span>
          <span className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
            Checks GitHub every 5 minutes for open PRs assigned to you for review in the last 24
            hours, imports the new ones and analyzes them automatically. A PR you archived comes
            back when your review is asked for again.
          </span>
        </span>
      </label>
      <label className="mt-3 flex items-start gap-2">
        <input
          type="checkbox"
          className="mt-0.5"
          data-testid="watch-own-checkbox"
          checked={config.local.watchOwn === true}
          disabled={save.isPending}
          onChange={(e) =>
            save.mutate(
              { watchOwn: e.target.checked ? true : null },
              { onSuccess: () => setFlash() },
            )
          }
        />
        <span className="flex flex-col gap-0.5">
          <span className="text-xs">watch for my own PRs</span>
          <span className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
            Checks GitHub every 5 minutes for open PRs you opened in the last 24 hours, drafts included, imports the new ones and analyzes them automatically. PRs by the extra logins in Settings count as yours.
          </span>
        </span>
      </label>
      <div className="mt-2">
        <SavedFlash shown={flash} error={save.error} />
      </div>
    </Section>
  );
}

/* --------------------------------------------------------------- checkout */

function CheckoutSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const [path, setPath] = useState(config.local.repoPath ?? "");

  useEffect(() => {
    setPath(config.local.repoPath ?? "");
  }, [config.local.repoPath]);

  const dirty = path.trim() !== (config.local.repoPath ?? "");
  const commit = () => {
    if (!dirty) return;
    save.mutate({ repoPath: path.trim() || null }, { onSuccess: () => setFlash() });
  };

  return (
    <Section
      id="checkout"
      title="Local checkout"
      hint="The agent reads the working tree here to answer questions about code the diff only touches partially, and analysis uses it for context."
    >
      <div className="flex items-center gap-2">
        <IconFile width={12} height={12} />
        <input
          className="input font-mono text-xs"
          data-testid="repo-path"
          placeholder="/Users/you/code/repo"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
        />
        <button
          type="button"
          className="btn flex-none"
          data-testid="repo-path-save"
          disabled={!dirty || save.isPending}
          onClick={commit}
        >
          {save.isPending ? "saving…" : "save"}
        </button>
        <SavedFlash shown={flash} error={save.error} />
      </div>
      <p className="mt-2 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
        A git worktree works too — point this at the worktree for the branch under review and the
        checkout stays on whatever you had open elsewhere. A relative path is resolved against the
        server's working directory.
      </p>
    </Section>
  );
}

/* ----------------------------------------------------------------- rubric */

function RubricSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const [rubric, setRubric] = useState(config.local.rubric ?? "");
  const committed = config.committed.rubric ?? "";
  const [expanded, setExpanded] = useState(committed.length <= COLLAPSE_OVER_CHARS);

  useEffect(() => {
    setRubric(config.local.rubric ?? "");
  }, [config.local.rubric]);

  const dirty = rubric !== (config.local.rubric ?? "");

  return (
    <Section
      id="rubric"
      title="Rubric"
      hint="What the analysis should treat as must-read, skim or skip in this repo. Layering: the local overlay refines the committed team rubric, which refines the built-in one."
    >
      <div className="flex flex-col gap-4">
        <div>
          <PaneLabel>
            Team rubric (committed)
            {committed ? (
              <span className="ml-1.5 font-normal" style={{ color: "var(--fg-faint)" }}>
                read-only · <span className="font-mono">.purview/rubric.md</span>
              </span>
            ) : null}
          </PaneLabel>
          {committed ? (
            <div
              className="mt-1 rounded"
              style={{ border: "1px solid var(--border)", background: "var(--bg-inset)" }}
            >
              <button
                type="button"
                data-testid="committed-rubric-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-2xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--fg-faint)" }}
              >
                <IconChevron open={expanded} width={10} height={10} />
                {expanded ? "hide" : "show"} — {committed.split("\n").length} lines
              </button>
              {expanded ? (
                <div
                  className="max-h-80 overflow-y-auto px-2.5 pb-2.5"
                  data-testid="committed-rubric"
                >
                  <Markdown text={committed} />
                </div>
              ) : null}
            </div>
          ) : (
            <p className="mt-1 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
              No committed rubric. Add <span className="font-mono">.purview/rubric.md</span> to the
              repo and everyone on the team picks it up.
            </p>
          )}
        </div>

        <div>
          <PaneLabel>Local rubric overlay</PaneLabel>
          <Autosize
            value={rubric}
            rows={12}
            onChange={setRubric}
            placeholder={"Anything under src/billing/ is must-read.\nGenerated clients are skip."}
          />
          <div className="mt-1.5 flex items-center gap-2">
            <button
              type="button"
              className="btn"
              data-testid="rubric-save"
              disabled={!dirty || save.isPending}
              onClick={() => save.mutate({ rubric }, { onSuccess: () => setFlash() })}
            >
              {save.isPending ? "saving…" : "save rubric"}
            </button>
            <SavedFlash shown={flash} error={save.error} />
          </div>
        </div>
      </div>
    </Section>
  );
}

function ChatInstructionsSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const [chatInstructions, setChatInstructions] = useState(config.local.chatInstructions ?? "");
  const committed = config.committed.chat ?? "";
  const [expanded, setExpanded] = useState(committed.length <= COLLAPSE_OVER_CHARS);

  useEffect(() => {
    setChatInstructions(config.local.chatInstructions ?? "");
  }, [config.local.chatInstructions]);

  const dirty = chatInstructions !== (config.local.chatInstructions ?? "");

  return (
    <Section
      id="chat"
      title="Chat instructions"
      hint="Guidance for the review chat only — not the analysis rubric. Layering: the local overlay refines the committed team chat instructions."
    >
      <div className="flex flex-col gap-4">
        <div>
          <PaneLabel>
            Team chat instructions (committed)
            {committed ? (
              <span className="ml-1.5 font-normal" style={{ color: "var(--fg-faint)" }}>
                read-only · <span className="font-mono">.purview/CHAT.md</span>
              </span>
            ) : null}
          </PaneLabel>
          {committed ? (
            <div
              className="mt-1 rounded"
              style={{ border: "1px solid var(--border)", background: "var(--bg-inset)" }}
            >
              <button
                type="button"
                data-testid="committed-chat-instructions-toggle"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-2xs transition-colors hover:bg-[var(--bg-hover)]"
                style={{ color: "var(--fg-faint)" }}
              >
                <IconChevron open={expanded} width={10} height={10} />
                {expanded ? "hide" : "show"} — {committed.split("\n").length} lines
              </button>
              {expanded ? (
                <div
                  className="max-h-80 overflow-y-auto px-2.5 pb-2.5"
                  data-testid="committed-chat-instructions"
                >
                  <Markdown text={committed} />
                </div>
              ) : null}
            </div>
          ) : (
            <p className="mt-1 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
              No committed chat instructions. Add <span className="font-mono">.purview/CHAT.md</span>{" "}
              to the repo and everyone on the team picks it up.
            </p>
          )}
        </div>

        <div>
          <PaneLabel>Local chat instructions overlay</PaneLabel>
          <Autosize
            value={chatInstructions}
            rows={12}
            onChange={setChatInstructions}
            placeholder={"When asked about tests, point at the e2e suite under tests/e2e.\nPrefer short answers."}
          />
          <div className="mt-1.5 flex items-center gap-2">
            <button
              type="button"
              className="btn"
              data-testid="chat-instructions-save"
              disabled={!dirty || save.isPending}
              onClick={() =>
                save.mutate({ chatInstructions }, { onSuccess: () => setFlash() })
              }
            >
              {save.isPending ? "saving…" : "save chat instructions"}
            </button>
            <SavedFlash shown={flash} error={save.error} />
          </div>
        </div>
      </div>
    </Section>
  );
}

/* -------------------------------------------------------------- generated */

/**
 * The repo's overrides of the generated-file detection. Both lists are saved
 * together (the PUT writes `generated` whole); the file header's "Not
 * generated" / "Treat as generated" land here too, as exact paths. Changes
 * apply as each PR's next revision is classified — or right away for a PR
 * whose file header was used.
 */
function GeneratedSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  const saved = config.local.generated ?? { include: [], exclude: [] };
  // The team's lists in `.purview/config.json`: they decide what these leave open.
  const team = (config.committed.config as { generated?: { include?: string[]; exclude?: string[] } } | null)?.generated;
  const savedInclude = saved.include.join("\n");
  const savedExclude = saved.exclude.join("\n");
  const [include, setInclude] = useState(savedInclude);
  const [exclude, setExclude] = useState(savedExclude);

  useEffect(() => setInclude(savedInclude), [savedInclude]);
  useEffect(() => setExclude(savedExclude), [savedExclude]);

  const next = { include: parsePatternLines(include), exclude: parsePatternLines(exclude) };
  const dirty =
    next.include.join("\n") !== saved.include.join("\n") ||
    next.exclude.join("\n") !== saved.exclude.join("\n");

  return (
    <Section
      id="generated"
      title="Generated files"
      hint="Generated files and lockfiles go to one skip unit the analysis never reads. Lockfiles, generated-code paths and “Code generated … DO NOT EDIT” markers are detected on their own; these lists adjust that for this repo. One glob per line. A team can commit the same lists in .purview/config.json as generated.include and generated.exclude; these win over them."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <PaneLabel>Always treat as generated</PaneLabel>
          <Autosize
            value={include}
            rows={4}
            testId="generated-include"
            onChange={setInclude}
            placeholder={"src/api/__generated__/**\n*.snap"}
          />
          <CommittedPatterns patterns={team?.include} testId="committed-generated-include" />
        </div>
        <div>
          <PaneLabel>Never treat as generated</PaneLabel>
          <Autosize
            value={exclude}
            rows={4}
            testId="generated-exclude"
            onChange={setExclude}
            placeholder={"gen/handwritten/**"}
          />
          <CommittedPatterns patterns={team?.exclude} testId="committed-generated-exclude" />
        </div>
      </div>
      <p className="mt-1.5 text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
        The PR head&apos;s <span className="font-mono">.gitattributes</span> is read too (
        <span className="font-mono">linguist-generated</span>,{" "}
        <span className="font-mono">linguist-vendored</span>); “never” wins over everything.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          className="btn"
          data-testid="generated-save"
          disabled={!dirty || save.isPending}
          onClick={() => save.mutate({ generated: next }, { onSuccess: () => setFlash() })}
        >
          {save.isPending ? "saving…" : "save patterns"}
        </button>
        <SavedFlash shown={flash} error={save.error} />
      </div>
    </Section>
  );
}

/** A list the team committed in `.purview/config.json`, under the local one it yields to. */
function CommittedPatterns({ patterns, testId }: { patterns?: string[]; testId: string }) {
  if (!patterns?.length) return null;
  return (
    <p className="mt-1 text-xs leading-[18px]" style={{ color: "var(--fg-muted)" }} data-testid={testId}>
      Committed in <span className="font-mono">.purview/config.json</span>:{" "}
      {patterns.map((g, i) => (
        <span key={g}>
          {i ? ", " : null}
          <span className="font-mono">{g}</span>
        </span>
      ))}
    </p>
  );
}

/* ---------------------------------------------------- architecture docs */

/**
 * Where this repo documents its architecture (the `architecture` experiment).
 * Set, an analysis reads these docs and looks for no others; empty, it looks
 * for them itself. Saved whole.
 */
function ArchitectureDocsSection({ config, save }: { config: RepoConfig; save: Save }) {
  const [flash, setFlash] = useFlash();
  // The team's list in `.purview/config.json`; a list saved here replaces it.
  const committed = (config.committed.config as { architectureDocs?: string[] } | null)?.architectureDocs ?? [];
  const saved = (config.local.architectureDocs ?? []).join("\n");
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  const next = parsePatternLines(text);
  const dirty = next.join("\n") !== saved;
  return (
    <Section
      id="architecture"
      title="Architecture docs"
      hint="The docs an analysis holds this repo's PRs against, one repo path per line. Empty, it takes the list committed in .purview/config.json as architectureDocs, or else looks for them: ARCHITECTURE.md, docs/architecture*, docs/adr/, the rule sections of AGENTS.md or CLAUDE.md, or the docs the rubric names."
    >
      {committed.length ? (
        <p className="mt-1 text-xs leading-[18px]" style={{ color: "var(--fg-muted)" }} data-testid="committed-architecture-docs">
          Committed in <span className="font-mono">.purview/config.json</span>:{" "}
          {committed.map((d, i) => (
            <span key={d}>
              {i ? ", " : null}
              <span className="font-mono">{d}</span>
            </span>
          ))}
          . {next.length ? "The list below replaces it." : "A list saved below replaces it."}
        </p>
      ) : null}
      <Autosize
        value={text}
        rows={3}
        testId="architecture-docs"
        onChange={setText}
        placeholder={committed.length ? committed.join("\n") : "docs/ARCHITECTURE.md\ndocs/adr/"}
      />
      <div className="mt-2 flex items-center gap-2">
        <button
          type="button"
          className="btn"
          data-testid="architecture-docs-save"
          disabled={!dirty || save.isPending}
          onClick={() => save.mutate({ architectureDocs: next }, { onSuccess: () => setFlash() })}
        >
          {save.isPending ? "saving…" : "save docs"}
        </button>
        <SavedFlash shown={flash} error={save.error} />
      </div>
    </Section>
  );
}

/** Grows with its content, from `rows` lines up to a scrolling ceiling. */
function Autosize({
  value,
  rows,
  onChange,
  placeholder,
  testId = "rubric-textarea",
}: {
  value: string;
  rows: number;
  onChange: (v: string) => void;
  placeholder?: string;
  testId?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    const line = 18;
    el.style.height = `${Math.min(Math.max(el.scrollHeight, rows * line), 40 * line)}px`;
  }, [value, rows]);

  return (
    <textarea
      ref={ref}
      className="input mt-1 resize-none text-xs leading-[18px]"
      data-testid={testId}
      spellCheck={false}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/* ------------------------------------------------------- small shared bits */


function PaneLabel({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
      {children}
    </span>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs font-semibold" style={{ color: "var(--fg-muted)" }}>
        {label}
      </dt>
      <dd className="flex items-baseline">{children}</dd>
    </div>
  );
}

const SOURCE_LABEL: Record<ConfigSource, string> = {
  env: "the server's environment",
  chat: "this conversation",
  pr: "this PR's override",
  repo: "this repo",
  committed: "the committed team config",
  global: "your global settings",
  default: "the built-in default",
};

/**
 * One tri-state-plus choice — "inherit" plus a set of pinnable values — with
 * what it resolves to underneath it. `inherit` is a real option, not an
 * absence: it is what lets the repo sit between the team's committed config
 * and the machine-wide setting. Every agent field below is this with the
 * options its harness's manifest lists.
 */
export function SelectField({
  label,
  testId,
  value,
  effective,
  source,
  disabled,
  options,
  onChange,
}: {
  label: string;
  testId: string;
  value: string | null;
  /** what the field resolves to, as shown */
  effective: string;
  source?: ConfigSource;
  disabled?: boolean;
  options: { value: string; label: string; title?: string }[];
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="flex flex-col gap-1">
      <Field label={label}>
        <select
          data-testid={`${testId}-select`}
          className="select pl-2 py-1 text-xs"
          value={value ?? "inherit"}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value === "inherit" ? null : e.target.value)}
        >
          <option value="inherit">inherit</option>
          {options.map((o) => (
            <option key={o.value} value={o.value} title={o.title}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>
      <p className="text-2xs leading-4" style={{ color: "var(--fg-faint)" }}>
        Effective: <span style={{ color: "var(--fg-muted)" }}>{effective}</span>
        {source ? ` — from ${SOURCE_LABEL[source]}.` : "."}
      </p>
    </div>
  );
}

/**
 * One kind of work's agent at the repo layer: which harness (only when there
 * is more than one to choose from), its model and, for analysis, its effort.
 * The choices come from the harness's manifest; a model or effort is pinned on
 * the harness the repo runs that work on.
 */
export function AgentFields<T extends AgentSelection>({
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
  return (
    <>
      {offersHarnessChoice(agents) ? (
        <SelectField
          label={`${title} runs on`}
          testId={`${kind}-harness`}
          value={layer?.harness ?? null}
          effective={manifest?.name ?? resolved.harness}
          source={resolved.sources.harness}
          disabled={disabled}
          options={harnessOptions(agents)}
          onChange={(v) => edit("harness", v)}
        />
      ) : null}
      <SelectField
        label={`${title} model`}
        testId={`${kind}-model`}
        value={layer?.model ?? null}
        effective={modelLabel(manifest, resolved.model)}
        source={resolved.sources.model}
        disabled={disabled}
        options={modelOptions(manifest)}
        onChange={(v) => edit("model", v)}
      />
      {kind === "analysis" && resolved.effort !== undefined ? (
        <SelectField
          label="Effort"
          testId={`${kind}-effort`}
          value={layer?.effort ?? null}
          effective={resolved.effort}
          source={resolved.sources.effort}
          disabled={disabled}
          options={effortOptions(manifest, resolved.model)}
          onChange={(v) => edit("effort", v)}
        />
      ) : null}
      {resolved.problem ? (
        <p className="pb-1 max-w-xs text-2xs leading-4" style={{ color: "var(--risk)" }}>
          {resolved.problem}
        </p>
      ) : null}
    </>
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
  disabled,
}: {
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
  disabled?: boolean;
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
            disabled={disabled}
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
