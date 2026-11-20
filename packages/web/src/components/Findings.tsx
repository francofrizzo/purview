import { createContext, useContext, useState, type ReactNode } from "react";
import type { ArchitectureDeviation, ChatRef, Finding } from "../api/types";
import { deviationForAgent } from "../lib/architectureForAgent";
import { useExperiment } from "../lib/experiments";
import { findingRef, type LineFlag, type LineFlagKind } from "../lib/codeLinks";
import { refKey } from "../lib/chatRefs";
import { findingForAgent } from "../lib/findingForAgent";
import { QuoteButton } from "./ChatPanel";
import { CopyLink } from "./CopyForAgent";
import { IconDeviation, IconFindingBug, IconFindingContract, IconFindingUntested, IconWarning } from "./icons";
import { UiText } from "./UiText";
import { CodeLinkContext, InlineMarkdown, type CodeLink } from "./Markdown";

/**
 * Findings are what the analysis *verified* in the local checkout, as opposed
 * to everything else on a unit, which is how it wants the diff read. They are
 * annotations: nothing here is actionable by the app, nothing is posted, and
 * a unit that verified nothing renders exactly as it always did. Only
 * warnings show (see shownFindings).
 */

/** Each kind's label and icon, here and in the diff's gutter. */
export const FLAG_LOOK: Record<LineFlagKind, { label: string; Icon: (p: { width?: number; height?: number }) => ReactNode }> = {
  bug: { label: "Possible bug", Icon: IconFindingBug },
  contract: { label: "Contract break", Icon: IconFindingContract },
  untested: { label: "Untested", Icon: IconFindingUntested },
  deviation: { label: "Deviation", Icon: IconDeviation },
};

/** What a finding's row can do beyond showing it: cite it in the chat, open the unit or the Overview row it belongs to. */
export interface FindingActions {
  cite?: (ref: ChatRef) => void;
  openUnit?: (unitId: string) => void;
  openDeviation?: (index: number) => void;
  /** the PR's code linker, for a popover drawn outside the panes that provide it */
  linkFor?: ((text: string) => CodeLink | null) | null;
}
export const FindingActionsContext = createContext<FindingActions>({});

/**
 * The unit's warnings, each with where it was verified; on hover, a cite in
 * the chat and a copy for an agent. Other units' warnings that cite this
 * unit's lines follow, each naming its unit. With finding kinds on, each says
 * what it is, and the unit's architecture deviations (written once, in the
 * Overview) follow, each opening its row there.
 */
export function FindingList({
  findings,
  unit,
  cited = [],
  deviations = [],
}: {
  findings: Finding[];
  unit: { id: string; title: string };
  /** warnings of other units that cite a line of this one (see citingFindings) */
  cited?: { unit: { id: string; title: string }; index: number; finding: Finding }[];
  /** the Overview's deviations whose code sits in this unit, by their index there */
  deviations?: { index: number; deviation: ArchitectureDeviation }[];
}) {
  const kinds = useExperiment("findingKinds");
  const own = findings.map((finding, index) => ({ finding, index })).filter(({ finding }) => finding.severity === "warning");
  return (
    <ul className="space-y-1.5" data-testid="unit-findings">
      {own.map(({ finding, index }) => (
        <FindingRow key={`own-${index}`} finding={finding} unit={unit} index={index} />
      ))}
      {cited.map((c) => (
        <FindingRow key={`cited-${c.unit.id}-${c.index}`} finding={c.finding} unit={c.unit} index={c.index} from />
      ))}
      {kinds ? deviations.map(({ index, deviation }) => <DeviationRow key={`deviation-${index}`} deviation={deviation} index={index} />) : null}
    </ul>
  );
}

/**
 * The warnings and deviations on one diff line, in the popover its gutter
 * mark opens: each with its unit, a cite in the chat and a copy for an agent.
 */
export function LineFlagsPanel({ flags }: { flags: LineFlag[] }) {
  const { linkFor } = useContext(FindingActionsContext);
  return (
    <CodeLinkContext.Provider value={linkFor ?? null}>
    <ul className="w-[360px] max-w-[calc(100vw-16px)] divide-y divide-[var(--border)] px-3 py-1 [&>li]:py-2.5" data-testid="line-flags">
      {flags.map((f) =>
        "finding" in f ? (
          <FindingRow key={refKey(f.ref)} finding={f.finding} unit={f.unit} index={Number(f.ref.id!.slice(f.ref.id!.lastIndexOf("#") + 1))} from actions />
        ) : (
          <DeviationRow key={refKey(f.ref)} deviation={f.deviation} index={f.index} actions />
        ),
      )}
    </ul>
    </CodeLinkContext.Provider>
  );
}

/** The cite and copy buttons at a row's end; on hover unless `shown`. */
function RowActions({ cite, copy, copyTip, shown }: { cite?: () => void; copy: () => string; copyTip: string; shown?: boolean }) {
  const hover = shown ? "" : "opacity-0 transition-opacity focus-within:opacity-100 group-hover/finding:opacity-100";
  return (
    <span className={`ml-auto flex flex-none items-center gap-0.5 ${hover}`}>
      {cite ? <QuoteButton onClick={cite} about="this finding" className="!opacity-100" /> : null}
      <CopyLink text={copy} label="" tip={copyTip} testId="finding-copy" />
    </span>
  );
}

function FindingRow({
  finding: f,
  unit,
  index,
  from = false,
  actions = false,
}: {
  finding: Finding;
  unit: { id: string; title: string };
  /** its place in its unit's findings: what a cite points at */
  index: number;
  /** name the unit it belongs to (another unit's, or in the gutter's popover) */
  from?: boolean;
  /** show the buttons, not only on hover */
  actions?: boolean;
}) {
  const kinds = useExperiment("findingKinds");
  const { cite, openUnit } = useContext(FindingActionsContext);
  const look = kinds && f.kind ? FLAG_LOOK[f.kind] : null;
  const Icon = look?.Icon ?? IconWarning;
  return (
    <li className="group/finding flex items-start gap-1.5 text-2xs leading-4" data-testid="unit-finding" data-kind={look ? f.kind : undefined} data-from={from ? unit.id : undefined}>
      <span className="flex-none pt-[3px]" style={{ color: "var(--warn)" }} data-tip={look?.label ?? "warning"} aria-label={look?.label ?? "warning"}>
        <Icon width={10} height={10} />
      </span>
      <span className="min-w-0">
        {look ? (
          <span className="mr-1 font-medium" style={{ color: "var(--fg)" }}>
            <UiText>{look.label}</UiText>
          </span>
        ) : null}
        <span style={{ color: "var(--fg-muted)" }}>
          <InlineMarkdown text={f.text} />
        </span>
        <Evidence places={f.evidence} />
        {from ? <UnitOf unit={unit} onOpen={openUnit} /> : null}
      </span>
      <RowActions
        cite={cite ? () => cite(findingRef(unit.id, index)) : undefined}
        copy={() => findingForAgent(f, unit.title, look?.label)}
        copyTip="Copy as a task for an agent"
        shown={actions}
      />
    </li>
  );
}

/** "in <unit>": the unit a finding belongs to, opening it. */
function UnitOf({ unit, onOpen }: { unit: { id: string; title: string }; onOpen?: (id: string) => void }) {
  // "in" sits inside the button: a button never wraps beside text, so a long title would leave it alone on its line.
  return (
    <span className="mt-1 block truncate" style={{ color: "var(--fg-faint)" }} data-testid="finding-unit">
      {onOpen ? (
        <button
          type="button"
          className="max-w-full truncate rounded text-left transition-colors hover:bg-[var(--accent-soft)]"
          data-tip={`Open the unit: ${unit.title}`}
          onClick={() => onOpen(unit.id)}
        >
          <UiText>in </UiText>
          <span className="underline decoration-dotted underline-offset-2" style={{ color: "var(--accent)" }}>
            {unit.title}
          </span>
        </button>
      ) : (
        <>
          <UiText>in </UiText>
          {unit.title}
        </>
      )}
    </span>
  );
}

function DeviationRow({ deviation: d, index, actions = false }: { deviation: ArchitectureDeviation; index: number; actions?: boolean }) {
  const { cite, openDeviation } = useContext(FindingActionsContext);
  const source = `${d.rule.source}${d.rule.heading ? ` · ${d.rule.heading}` : ""}`;
  return (
    <li className="group/finding flex items-start gap-1.5 text-2xs leading-4" data-testid="unit-deviation">
      <span className="flex-none pt-[3px]" style={{ color: "var(--warn)" }} data-tip="Architecture deviation" aria-label="Architecture deviation">
        <IconDeviation width={10} height={10} />
      </span>
      <span className="min-w-0">
        <span className="mr-1 font-medium" style={{ color: "var(--fg)" }}>
          <UiText>Deviation</UiText>
        </span>
        <span style={{ color: "var(--fg-muted)" }}>
          <InlineMarkdown text={d.what} />
        </span>
        <span className="mt-0.5 block font-mono" style={{ color: "var(--fg-faint)" }}>
          {openDeviation ? (
            <button
              type="button"
              className="rounded text-left underline decoration-dotted underline-offset-2 transition-colors hover:bg-[var(--accent-soft)]"
              style={{ color: "var(--accent)" }}
              data-testid="unit-deviation-open"
              data-tip="The rule beside the code, in the Overview's Architecture"
              onClick={() => openDeviation(index)}
            >
              {source}
            </button>
          ) : (
            source
          )}
        </span>
      </span>
      <RowActions
        cite={cite ? () => cite({ kind: "deviation", id: String(index) }) : undefined}
        copy={() => deviationForAgent(d)}
        copyTip="Copy the rule, the place and the code as a task for an agent"
        shown={actions}
      />
    </li>
  );
}

/** Places shown before the rest fold into "+N places". */
const PLACES_SHOWN = 2;

/**
 * Where the finding was verified: the places it read. Each place the diff
 * shows opens there (the same linker the chat and the brief use); a place
 * outside the diff, usually a caller the PR did not touch, stays text, and a
 * glob is where a search found nothing. Past two, the rest wait behind
 * "+N places". The whole checkout (`.`) is no place to show.
 */
function Evidence({ places: all }: { places: string[] }) {
  const linkFor = useContext(CodeLinkContext);
  const [open, setOpen] = useState(false);
  const places = all.filter((p) => p !== ".");
  if (!places.length) return null;
  const shown = open ? places : places.slice(0, PLACES_SHOWN);
  const more = places.length - shown.length;
  return (
    // Its own line under the finding, each place kept whole where it fits; a
    // name longer than the column breaks rather than running out of it.
    <span className="mt-1 flex flex-wrap gap-x-2 font-mono [overflow-wrap:anywhere]" style={{ color: "var(--fg-faint)" }} data-testid="finding-evidence">
      {shown.map((ref) => {
        const link = ref.includes("*") ? null : linkFor?.(ref);
        if (!link) {
          return (
            <span key={ref} className="max-w-full" data-tip={ref.includes("*") ? `Searched ${ref}` : ref} data-place>
              {ref.includes("*") ? ref : shortPlace(ref)}
            </span>
          );
        }
        return (
          <button
            key={ref}
            type="button"
            aria-label={ref}
            data-place
            className="max-w-full rounded text-left underline decoration-dotted underline-offset-2 transition-colors hover:bg-[var(--accent-soft)]"
            style={{ color: "var(--accent)" }}
            data-tip={`${ref}: ${link.title}`}
            onClick={link.onOpen}
          >
            {shortPlace(ref)}
          </button>
        );
      })}
      {more > 0 ? (
        <button
          type="button"
          className="font-sans transition-colors hover:text-[var(--fg-muted)]"
          data-testid="finding-evidence-more"
          data-tip={places.slice(PLACES_SHOWN).join("\n")}
          onClick={() => setOpen(true)}
        >
          <UiText>{`+${more} ${more === 1 ? "place" : "places"}`}</UiText>
        </button>
      ) : null}
    </span>
  );
}

/** "internal/x/engine.go:837–848" as "engine.go 837–848": the file and where; the folders are on hover. */
function shortPlace(ref: string): string {
  const colon = ref.indexOf(":", ref.lastIndexOf("/") + 1);
  const path = colon === -1 ? ref : ref.slice(0, colon);
  const at = colon === -1 ? "" : ref.slice(colon + 1);
  const name = path.slice(path.lastIndexOf("/") + 1);
  return at ? `${name} ${at}` : name;
}
