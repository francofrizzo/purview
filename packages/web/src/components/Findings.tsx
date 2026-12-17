import { createContext, useContext, useState, type ReactNode } from "react";
import type { ArchitectureDeviation, ChatRef, Finding } from "../api/types";
import { deviationForAgent } from "../lib/architectureForAgent";
import { useExperiment } from "../lib/experiments";
import { findingRef, type CommentPlace, type LineFlag, type LineFlagKind } from "../lib/codeLinks";
import { refKey } from "../lib/chatRefs";
import { findingForAgent } from "../lib/findingForAgent";
import { QuoteButton } from "./ChatPanel";
import { CopyLink } from "./CopyForAgent";
import { IconComment, IconDeviation, IconFindingBug, IconFindingContract, IconFindingUntested, IconWarning } from "./icons";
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
  /** a new draft on a line of the diff, holding `body` (finding kinds on) */
  comment?: (place: CommentPlace, body: string) => void;
  /** where a comment from these places goes: the first that is a diff line (see commentPlace) */
  placeFor?: (places: string[]) => CommentPlace | null;
}
export const FindingActionsContext = createContext<FindingActions>({});

/**
 * The marked line whose popover a step through the findings (`.` and `,`)
 * opens: the diff's own flags array for that line, matched by identity, and
 * the step's nonce, so each step opens it once.
 */
export const LineFlagsOpenContext = createContext<{ flags: LineFlag[] | null; nonce: number }>({ flags: null, nonce: 0 });

/**
 * "Comment": a new draft on the first of `places` that is a line of the diff,
 * holding `body`. Where no place is one, it stays, disabled, saying why.
 * Nothing while finding kinds is off.
 */
export function CommentAction({ places, body, labeled = false }: { places: string[]; body: string; labeled?: boolean }) {
  const kinds = useExperiment("findingKinds");
  const { comment, placeFor } = useContext(FindingActionsContext);
  if (!kinds || !comment || !placeFor) return null;
  const place = placeFor(places);
  const tip = place
    ? `Comment on ${place.file.slice(place.file.lastIndexOf("/") + 1)}:${place.line}${place.side === "LEFT" ? " (removed line)" : ""}, starting from this text`
    : "None of its places is a line in this diff";
  return (
    <button
      type="button"
      className={`inline-flex flex-none items-center gap-1 rounded p-0.5 text-2xs ${place ? "hover:!text-[var(--fg)]" : "cursor-default opacity-50"}`}
      style={{ color: "var(--fg-faint)" }}
      aria-label="Comment"
      aria-disabled={place ? undefined : true}
      data-testid="finding-comment"
      data-tip={tip}
      onClick={(e) => {
        e.stopPropagation();
        if (place) comment(place, body);
      }}
    >
      <IconComment width={12} height={12} />
      {labeled ? <UiText>Comment</UiText> : null}
    </button>
  );
}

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
  body = false,
}: {
  findings: Finding[];
  unit: { id: string; title: string };
  /** warnings of other units that cite a line of this one (see citingFindings) */
  cited?: { unit: { id: string; title: string }; index: number; finding: Finding }[];
  /** the Overview's deviations whose code sits in this unit, by their index there */
  deviations?: { index: number; deviation: ArchitectureDeviation }[];
  /** at the brief's body size, not the small print (finding kinds on, where the list opens by itself) */
  body?: boolean;
}) {
  const kinds = useExperiment("findingKinds");
  const own = findings.map((finding, index) => ({ finding, index })).filter(({ finding }) => finding.severity === "warning");
  return (
    <ul className={body ? "space-y-2" : "space-y-1.5"} data-testid="unit-findings" data-size={body ? "body" : undefined}>
      {own.map(({ finding, index }) => (
        <FindingRow key={`own-${index}`} finding={finding} unit={unit} index={index} body={body} />
      ))}
      {cited.map((c) => (
        <FindingRow key={`cited-${c.unit.id}-${c.index}`} finding={c.finding} unit={c.unit} index={c.index} from body={body} />
      ))}
      {kinds ? deviations.map(({ index, deviation }) => <DeviationRow key={`deviation-${index}`} deviation={deviation} index={index} body={body} />) : null}
    </ul>
  );
}

/** A row's type and icon, by its size: the small print, or the brief's body. */
const ROW_SIZE = {
  small: { row: "gap-1.5 text-2xs leading-4", icon: 10, iconPad: "pt-[3px]" },
  body: { row: "gap-2 text-xs leading-5", icon: 12, iconPad: "pt-1" },
} as const;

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

/** The comment, cite and copy buttons at a row's end; on hover unless `shown`. */
export function RowActions({
  comment,
  cite,
  copy,
  copyTip,
  shown,
}: {
  /** a comment from the row: its places and the draft's text */
  comment?: { places: string[]; body: string };
  cite?: () => void;
  copy: () => string;
  copyTip: string;
  shown?: boolean;
}) {
  const hover = shown ? "" : "opacity-0 transition-opacity focus-within:opacity-100 group-hover/finding:opacity-100";
  return (
    <span className={`ml-auto flex flex-none flex-col items-center gap-1 self-start ${hover}`}>
      {comment ? <CommentAction places={comment.places} body={comment.body} /> : null}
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
  body = false,
}: {
  finding: Finding;
  unit: { id: string; title: string };
  /** its place in its unit's findings: what a cite points at */
  index: number;
  /** name the unit it belongs to (another unit's, or in the gutter's popover) */
  from?: boolean;
  /** show the buttons, not only on hover */
  actions?: boolean;
  /** at the brief's body size */
  body?: boolean;
}) {
  const kinds = useExperiment("findingKinds");
  const { cite, openUnit } = useContext(FindingActionsContext);
  const look = kinds && f.kind ? FLAG_LOOK[f.kind] : null;
  const Icon = look?.Icon ?? IconWarning;
  const size = ROW_SIZE[body ? "body" : "small"];
  return (
    <li className={`group/finding flex items-start ${size.row}`} data-testid="unit-finding" data-kind={look ? f.kind : undefined} data-from={from ? unit.id : undefined}>
      <span className={`flex-none ${size.iconPad}`} style={{ color: "var(--warn)" }} data-tip={look?.label ?? "warning"} aria-label={look?.label ?? "warning"}>
        <Icon width={size.icon} height={size.icon} />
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
        <Evidence places={f.evidence} className={body ? "text-2xs" : ""} />
        {from ? <UnitOf unit={unit} onOpen={openUnit} className={body ? "text-2xs" : ""} /> : null}
      </span>
      <RowActions
        comment={{ places: f.evidence, body: f.text }}
        cite={cite ? () => cite(findingRef(unit.id, index)) : undefined}
        copy={() => findingForAgent(f, unit.title, look?.label)}
        copyTip="Copy as a task for an agent"
        shown={actions}
      />
    </li>
  );
}

/** "in <unit>": the unit a finding belongs to, opening it. */
export function UnitOf({ unit, onOpen, className = "" }: { unit: { id: string; title: string }; onOpen?: (id: string) => void; className?: string }) {
  // "in" sits inside the button: a button never wraps beside text, so a long title would leave it alone on its line.
  return (
    <span className={`mt-1 block truncate ${className}`} style={{ color: "var(--fg-faint)" }} data-testid="finding-unit">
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

function DeviationRow({ deviation: d, index, actions = false, body = false }: { deviation: ArchitectureDeviation; index: number; actions?: boolean; body?: boolean }) {
  const { cite, openDeviation } = useContext(FindingActionsContext);
  const source = `${d.rule.source}${d.rule.heading ? ` · ${d.rule.heading}` : ""}`;
  const size = ROW_SIZE[body ? "body" : "small"];
  return (
    <li className={`group/finding flex items-start ${size.row}`} data-testid="unit-deviation">
      <span className={`flex-none ${size.iconPad}`} style={{ color: "var(--warn)" }} data-tip="Architecture deviation" aria-label="Architecture deviation">
        <IconDeviation width={size.icon} height={size.icon} />
      </span>
      <span className="min-w-0">
        <span className="mr-1 font-medium" style={{ color: "var(--fg)" }}>
          <UiText>Deviation</UiText>
        </span>
        <span style={{ color: "var(--fg-muted)" }}>
          <InlineMarkdown text={d.what} />
        </span>
        <span className={`mt-0.5 block font-mono ${body ? "text-2xs" : ""}`} style={{ color: "var(--fg-faint)" }}>
          {openDeviation ? (
            <button
              type="button"
              className="rounded text-left underline decoration-dotted underline-offset-2 transition-colors hover:bg-[var(--accent-soft)]"
              style={{ color: "var(--accent)" }}
              data-testid="unit-deviation-open"
              data-tip="The rule beside the code, in the Overview's Findings"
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
        comment={{ places: [`${d.code.file}:${d.code.line}`], body: d.what }}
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
export function Evidence({ places: all, className = "" }: { places: string[]; className?: string }) {
  const linkFor = useContext(CodeLinkContext);
  const kinds = useExperiment("findingKinds");
  const [open, setOpen] = useState(false);
  const given = all.filter((p) => p !== ".");
  // With finding kinds on, the problem is at its first place in the PR's
  // files (the one marked in the diff), shown first; the others are what the
  // analysis read to confirm it.
  const site = kinds ? given.findIndex((p) => /:\d/.test(p) && !p.includes("*") && linkFor?.(p)) : -1;
  const places = site > 0 ? [given[site], ...given.filter((_, i) => i !== site)] : given;
  if (!places.length) return null;
  const shown = open ? places : places.slice(0, PLACES_SHOWN);
  const more = places.length - shown.length;
  const readFrom = site !== -1 && shown.length > 1 ? 1 : -1;
  return (
    // Its own line under the finding, each place kept whole where it fits; a
    // name longer than the column breaks rather than running out of it.
    <span className={`mt-1 flex flex-wrap gap-x-2 font-mono [overflow-wrap:anywhere] ${className}`} style={{ color: "var(--fg-faint)" }} data-testid="finding-evidence">
      {shown.flatMap((ref, i) => {
        const label =
          i === readFrom ? (
            <span key="read" className="font-sans" data-testid="finding-evidence-read" data-tip="Read to confirm it; the problem is at the first place">
              <UiText>read</UiText>
            </span>
          ) : null;
        const link = ref.includes("*") ? null : linkFor?.(ref);
        if (!link) {
          return [
            label,
            <span key={ref} className="max-w-full" data-tip={ref.includes("*") ? `Searched ${ref}` : ref} data-place>
              {ref.includes("*") ? ref : shortPlace(ref)}
            </span>,
          ];
        }
        return [
          label,
          <button
            key={ref}
            type="button"
            aria-label={ref}
            data-place
            className="max-w-full rounded text-left underline decoration-dotted underline-offset-2 transition-colors hover:bg-[var(--accent-soft)]"
            style={{ color: readFrom > 0 && i >= readFrom ? "var(--fg-muted)" : "var(--accent)" }}
            data-tip={`${ref}: ${link.title}`}
            onClick={link.onOpen}
          >
            {shortPlace(ref)}
          </button>,
        ];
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
