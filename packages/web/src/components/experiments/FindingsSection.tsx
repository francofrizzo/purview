import { useContext, useMemo, useState, type ReactNode } from "react";
import type { Architecture, ArchitectureDeviation, Finding, PrMeta, ReviewUnit } from "../../api/types";
import { deviationForAgent } from "../../lib/architectureForAgent";
import { findingRef, type LineFlagKind } from "../../lib/codeLinks";
import { findingForAgent, findingsForAgent } from "../../lib/findingForAgent";
import { CopyLink } from "../CopyForAgent";
import { Evidence, FindingActionsContext, FLAG_LOOK, RowActions, UnitOf } from "../Findings";
import { IconComment, IconWarning } from "../icons";
import { InlineMarkdown } from "../Markdown";
import { SectionHead } from "../SectionHead";
import { UiText } from "../UiText";
import { CodeCell, DecisionList, RuleCell, SourcesButton, useFocusMark } from "./Architecture";

/**
 * Every finding of the analysis in one place (the `findingKinds`
 * experiment, where it takes the Architecture section's place): the units'
 * warnings and, with Architecture on, the deviations, grouped by kind. Each
 * row opens its places and its unit, starts a comment, cites in the chat and
 * copies for an agent; ticked rows (or all, when none is) copy as one task
 * list. What the docs miss closes the section: notes, not findings.
 */

type Group = LineFlagKind | "other";

const GROUPS: { id: Group; label: string }[] = [
  { id: "bug", label: "Possible bugs" },
  { id: "contract", label: "Contract breaks" },
  { id: "untested", label: "Untested" },
  { id: "deviation", label: "Deviations" },
  { id: "other", label: "Other warnings" },
];

type Item =
  | { key: string; group: Group; unit: ReviewUnit; index: number; finding: Finding }
  | { key: string; group: "deviation"; unit?: ReviewUnit; index: number; deviation: ArchitectureDeviation };

/** The rows, by group then by their unit's reading order. */
function findingItems(ordered: ReviewUnit[], deviations: ArchitectureDeviation[]): Item[] {
  const items: Item[] = [];
  for (const unit of ordered) {
    (unit.findings ?? []).forEach((finding, index) => {
      if (finding.severity !== "warning") return;
      items.push({ key: `f:${unit.id}#${index}`, group: finding.kind ?? "other", unit, index, finding });
    });
  }
  const rank = new Map(ordered.map((u, i) => [u.id, i]));
  deviations
    .map((deviation, index) => ({ deviation, index }))
    .sort((a, b) => (rank.get(a.deviation.code.unit) ?? Infinity) - (rank.get(b.deviation.code.unit) ?? Infinity))
    .forEach(({ deviation, index }) =>
      items.push({ key: `d:${index}`, group: "deviation", unit: ordered.find((u) => u.id === deviation.code.unit), index, deviation }),
    );
  const order = new Map(GROUPS.map((g, i) => [g.id, i]));
  // A stable sort: within a group, the order above.
  return items.sort((a, b) => order.get(a.group)! - order.get(b.group)!);
}

const agentText = (item: Item) =>
  "finding" in item
    ? findingForAgent(item.finding, item.unit.title, item.finding.kind ? FLAG_LOOK[item.finding.kind].label : undefined)
    : deviationForAgent(item.deviation);

export function FindingsSection({
  meta,
  ordered,
  numbers,
  architecture,
  paths,
  onOpenUnit,
  onOpenFile,
  onOpenCode,
  onCommentWithRule,
  inDiff,
  focus,
}: {
  meta: Pick<PrMeta, "owner" | "repo" | "number" | "title">;
  /** the units in reading order */
  ordered: ReviewUnit[];
  numbers: Map<string, number>;
  /** the analysis's architecture, while that experiment is on */
  architecture?: Architecture;
  paths: Set<string>;
  onOpenUnit: (unitId: string) => void;
  onOpenFile: (path: string) => void;
  onOpenCode: (unitId: string, file: string, line: number) => void;
  onCommentWithRule?: (deviation: ArchitectureDeviation) => void;
  /** whether a line of the head is in the diff, where a draft can sit */
  inDiff: (file: string, line: number) => boolean;
  /** a deviation a unit opened: scrolled to and marked for a moment */
  focus?: { index: number; nonce: number } | null;
}) {
  const items = useMemo(() => findingItems(ordered, architecture?.deviations ?? []), [ordered, architecture]);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  // Ticks of rows a refresh took away count for nothing.
  const ticked = items.filter((i) => checked.has(i.key));
  const all = ticked.length === items.length && items.length > 0;
  const toggle = (key: string) =>
    setChecked((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const pr = `${meta.owner}/${meta.repo}#${meta.number}${meta.title ? ` (“${meta.title}”)` : ""}`;
  const unitIds = useMemo(() => new Set(ordered.map((u) => u.id)), [ordered]);
  const decisions = architecture?.decisions ?? [];
  return (
    <section data-testid="overview-findings" data-section="findings">
      <SectionHead title="Findings">
        {items.length ? (
          <span className="flex items-center gap-3 text-2xs">
            <button
              type="button"
              className="transition-colors hover:text-[var(--fg-muted)]"
              style={{ color: "var(--fg-faint)" }}
              data-testid="findings-select-all"
              onClick={() => setChecked(all ? new Set() : new Set(items.map((i) => i.key)))}
            >
              <UiText>{all ? "Select none" : "Select all"}</UiText>
            </button>
            <CopyLink
              text={() => findingsForAgent(pr, (ticked.length ? ticked : items).map(agentText))}
              label={ticked.length ? `Copy ${ticked.length}` : `Copy all (${items.length})`}
              tip={ticked.length ? "Copy the ticked findings as one task list for an agent" : "Copy every finding as one task list for an agent"}
              testId="findings-copy"
            />
          </span>
        ) : null}
      </SectionHead>

      {items.length ? (
        <div className="flex flex-col gap-5">
          {GROUPS.map((g) => {
            const rows = items.filter((i) => i.group === g.id);
            if (!rows.length) return null;
            const Icon = g.id === "other" ? IconWarning : FLAG_LOOK[g.id].Icon;
            return (
              <div key={g.id} data-testid="findings-group" data-group={g.id}>
                <p className="mb-1 flex items-center gap-1.5 text-2xs font-medium" style={{ color: "var(--fg-faint)" }}>
                  <Icon width={11} height={11} />
                  <UiText>{g.label}</UiText>
                  <span className="tabular-nums" data-testid="findings-group-count">
                    {rows.length}
                  </span>
                </p>
                <ul className="flex flex-col">
                  {rows.map((item) =>
                    "finding" in item ? (
                      <FindingItem key={item.key} item={item} checked={checked.has(item.key)} onCheck={() => toggle(item.key)} onOpenUnit={onOpenUnit} />
                    ) : (
                      <DeviationItem
                        key={item.key}
                        item={item}
                        checked={checked.has(item.key)}
                        onCheck={() => toggle(item.key)}
                        onOpenUnit={onOpenUnit}
                        onOpen={() =>
                          item.unit ? onOpenCode(item.unit.id, item.deviation.code.file, item.deviation.code.line) : onOpenFile(item.deviation.code.file)
                        }
                        onCommentWithRule={
                          onCommentWithRule && item.unit && inDiff(item.deviation.code.file, item.deviation.code.line)
                            ? () => onCommentWithRule(item.deviation)
                            : undefined
                        }
                        focused={focus?.index === item.index ? focus.nonce : undefined}
                      />
                    ),
                  )}
                </ul>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-[13px] leading-5" style={{ color: "var(--fg-muted)" }} data-testid="findings-none">
          <UiText>No warnings in this analysis.</UiText>
        </p>
      )}

      {architecture && decisions.length ? (
        <div className="mt-8 border-t pt-3" style={{ borderColor: "var(--border)" }} data-testid="findings-docs">
          <p className="mb-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs" style={{ color: "var(--fg-faint)" }}>
            <UiText className="font-medium">Worth documenting</UiText>
            {architecture.sources.length ? <SourcesButton sources={architecture.sources} paths={paths} onOpenFile={onOpenFile} /> : null}
            {architecture.checked.length ? (
              <span data-testid="findings-docs-checked" data-tip={architecture.checked.map((c) => `“${c.rule}” (${c.source})`).join("\n")}>
                <UiText>{`checked ${architecture.checked.length} ${architecture.checked.length === 1 ? "rule" : "rules"}`}</UiText>
              </span>
            ) : null}
          </p>
          <DecisionList decisions={decisions} numbers={numbers} units={unitIds} onOpenUnit={onOpenUnit} />
        </div>
      ) : null}
    </section>
  );
}

/** A row's frame: the tick, the kind's icon, what it says, and its actions at the end. */
function Row({
  checked,
  onCheck,
  label,
  icon,
  kind,
  actions,
  focused,
  children,
}: {
  checked: boolean;
  onCheck: () => void;
  /** what the tick includes, for the screen reader */
  label: string;
  icon: ReactNode;
  kind: Group;
  actions: ReactNode;
  focused?: number;
  children: ReactNode;
}) {
  const [ref, marked] = useFocusMark(focused);
  return (
    <li
      ref={ref}
      className="group/finding -mx-2 flex items-start gap-2 rounded-md px-2 py-1.5 transition-colors duration-500"
      style={{ background: marked ? "var(--accent-soft)" : undefined }}
      data-testid="overview-finding"
      data-kind={kind}
      data-focused={marked || undefined}
    >
      <input
        type="checkbox"
        className="mt-[3px] flex-none cursor-pointer"
        style={{ accentColor: "var(--accent)" }}
        checked={checked}
        onChange={onCheck}
        aria-label={`Include in the copy: ${label}`}
        data-testid="finding-check"
      />
      <span className="flex-none pt-[3px]" style={{ color: "var(--warn)" }}>
        {icon}
      </span>
      <div className="min-w-0 flex-1 text-[13px] leading-5">{children}</div>
      {actions}
    </li>
  );
}

function FindingItem({
  item,
  checked,
  onCheck,
  onOpenUnit,
}: {
  item: Extract<Item, { finding: Finding }>;
  checked: boolean;
  onCheck: () => void;
  onOpenUnit: (unitId: string) => void;
}) {
  const { cite } = useContext(FindingActionsContext);
  const { finding: f, unit, index } = item;
  const look = f.kind ? FLAG_LOOK[f.kind] : null;
  const Icon = look?.Icon ?? IconWarning;
  return (
    <Row
      checked={checked}
      onCheck={onCheck}
      label={f.text}
      kind={item.group}
      icon={
        <span data-tip={look?.label ?? "Warning"} aria-label={look?.label ?? "Warning"}>
          <Icon width={13} height={13} />
        </span>
      }
      actions={
        <RowActions
          comment={{ places: f.evidence, body: f.text }}
          cite={cite ? () => cite(findingRef(unit.id, index)) : undefined}
          copy={() => agentText(item)}
          copyTip="Copy as a task for an agent"
        />
      }
    >
      <span style={{ color: "var(--fg)" }}>
        <InlineMarkdown text={f.text} />
      </span>
      <Evidence places={f.evidence} className="text-xs" />
      <UnitOf unit={unit} onOpen={onOpenUnit} className="text-xs" />
    </Row>
  );
}

/**
 * A deviation as the Architecture section showed it: what it is, the rule
 * beside the PR's code (opening the unit at the line), the analysis's note;
 * then its unit, and the comment that quotes the rule.
 */
function DeviationItem({
  item,
  checked,
  onCheck,
  onOpenUnit,
  onOpen,
  onCommentWithRule,
  focused,
}: {
  item: Extract<Item, { deviation: ArchitectureDeviation }>;
  checked: boolean;
  onCheck: () => void;
  onOpenUnit: (unitId: string) => void;
  onOpen: () => void;
  onCommentWithRule?: () => void;
  focused?: number;
}) {
  const { cite } = useContext(FindingActionsContext);
  const { deviation: d, unit, index } = item;
  const Icon = FLAG_LOOK.deviation.Icon;
  return (
    <Row
      checked={checked}
      onCheck={onCheck}
      label={d.what}
      kind="deviation"
      focused={focused}
      icon={
        <span data-tip="Architecture deviation" aria-label="Architecture deviation">
          <Icon width={13} height={13} />
        </span>
      }
      actions={
        <RowActions
          comment={{ places: [`${d.code.file}:${d.code.line}`], body: d.what }}
          cite={cite ? () => cite({ kind: "deviation", id: String(index) }) : undefined}
          copy={() => agentText(item)}
          copyTip="Copy the rule, the place and the code as a task for an agent"
        />
      }
    >
      <span className="font-medium" style={{ color: "var(--fg)" }}>
        <InlineMarkdown text={d.what} />
      </span>
      <button
        type="button"
        className="group/arch mt-1.5 grid w-full grid-cols-1 gap-2 rounded-md text-left sm:grid-cols-2"
        data-tip="Open the unit at this line"
        data-testid="finding-deviation-open"
        onClick={onOpen}
      >
        <RuleCell deviation={d} />
        <CodeCell deviation={d} />
      </button>
      {d.why ? (
        <p className="mt-1 text-xs leading-[18px]" style={{ color: "var(--fg-faint)" }} data-testid="architecture-why">
          <InlineMarkdown text={d.why} />
        </p>
      ) : null}
      <span className="flex items-center gap-3 text-xs">
        {unit ? <UnitOf unit={unit} onOpen={onOpenUnit} className="min-w-0" /> : null}
        {onCommentWithRule ? (
          <button
            type="button"
            className="ml-auto mt-1 inline-flex flex-none items-center gap-1 text-2xs opacity-0 transition-opacity hover:!text-[var(--fg)] focus-visible:opacity-100 group-hover/finding:opacity-100"
            style={{ color: "var(--fg-faint)" }}
            data-testid="architecture-comment"
            data-tip="A draft on this line, quoting the rule"
            onClick={onCommentWithRule}
          >
            <IconComment width={12} height={12} />
            <UiText>Comment with the rule</UiText>
          </button>
        ) : null}
      </span>
    </Row>
  );
}
