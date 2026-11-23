import { useCallback, useEffect, useRef, useState } from "react";
import type { AmpStatus } from "../../api/types";
import { useAmpStatus, useSendToAmp } from "../../api/hooks";
import { useExperiment } from "../../lib/experiments";
import { formatCompactAge } from "../../lib/reviewRequest";
import { FloatingPanel } from "../FloatingPanel";
import { IconAmp, IconExternal, IconSpinner } from "../icons";
import { UiText } from "../UiText";

/**
 * The Amp integration (an experiment): the thread a PR names, where its notes
 * for agents go, shown in the top bar and over the notes. A save sends them
 * by itself (the server waits a few seconds for more); a failed send can be
 * retried from either place.
 */

const SOURCE: Record<"description" | "commit" | "link", string> = {
  description: "named in the description",
  commit: "named in a commit",
  link: "linked in the description",
};

/** The PR's Amp status while the experiment is on; re-read once a save's send is due. */
function useAmp(prKey: string, pending?: number) {
  const on = useExperiment("ampIntegration");
  const status = useAmpStatus(prKey, on);
  const send = useSendToAmp(prKey);
  const { refetch } = status;
  useEffect(() => {
    if (!on || !pending) return;
    const timer = window.setTimeout(() => void refetch(), 5_000);
    return () => window.clearTimeout(timer);
  }, [on, pending, refetch]);
  return { status: on ? status.data : undefined, send };
}

/**
 * How the last send went: sending, failed (with a retry), when, or that saves
 * send. Notes waiting (saved before the integration was on, or still
 * settling) can go now.
 */
function SendState({ status: s, send, pending = 0 }: { status: AmpStatus; send: ReturnType<typeof useSendToAmp>; pending?: number }) {
  if (s.sending || send.isPending) {
    return (
      <span className="inline-flex items-center gap-1">
        <IconSpinner width={10} height={10} />
        <UiText>sending…</UiText>
      </span>
    );
  }
  if (s.error) {
    return (
      <>
        <span style={{ color: "var(--risk)" }} data-tip={s.error} data-testid="amp-error">
          <UiText>last send failed</UiText>
        </span>
        <button type="button" className="btn" data-testid="amp-retry" onClick={() => send.mutate()}>
          <UiText>retry</UiText>
        </button>
      </>
    );
  }
  if (pending > 0) {
    return (
      <button type="button" className="btn" data-testid="amp-send-now" onClick={() => send.mutate()}>
        <UiText>{`send ${pending} now`}</UiText>
      </button>
    );
  }
  if (s.sentAt) {
    const age = formatCompactAge(Math.max(0, Date.now() - Date.parse(s.sentAt)));
    const notes = s.sent === undefined ? "" : ` ${s.sent} ${s.sent === 1 ? "note" : "notes"}`;
    return <UiText>{`sent${notes} ${age === "just now" ? age : `${age} ago`}`}</UiText>;
  }
  return <UiText>notes go as you save them</UiText>;
}

/** Over the drawer's notes for agents: the thread they go to, and the last send. */
export function AmpThreadLine({ prKey, pending }: { prKey: string; pending: number }) {
  const { status: s, send } = useAmp(prKey, pending);
  if (!s?.mine) return null;
  const faint = { color: "var(--fg-faint)" };
  if (!s.thread) {
    return (
      <p className="px-0.5 text-2xs" style={faint} data-testid="amp-thread">
        <UiText>No Amp thread to send these to: add an Amp-Thread-ID: line to the description.</UiText>
      </p>
    );
  }
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 px-0.5 text-2xs" style={faint} data-testid="amp-thread" data-thread={s.thread.id}>
      <UiText>Notes go to</UiText>
      <IconAmp height={11} className="translate-y-[2px]" aria-label="Amp" role="img" aria-hidden={false} />
      <UiText>thread</UiText>
      <a
        href={s.thread.url}
        target="_blank"
        rel="noreferrer"
        className="font-mono underline decoration-dotted underline-offset-2"
        style={{ color: "var(--agent)" }}
        data-tip={`${s.thread.id}, ${SOURCE[s.thread.source]}`}
      >
        {s.thread.id.slice(0, 10)}
      </a>
      <span aria-hidden>·</span>
      <SendState status={s} send={send} pending={pending} />
    </p>
  );
}

/**
 * The top bar's sign that the PR is linked to an Amp thread: Amp's mark, busy
 * while a send runs and dotted when the last one failed. Hovering or pressing
 * it opens the thread's link, where it was named, and the last send.
 */
export function AmpThreadChip({ prKey }: { prKey: string }) {
  const { status: s, send } = useAmp(prKey);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const leaving = useRef<number | null>(null);
  const close = useCallback(() => setOpen(false), []);
  const stay = () => {
    if (leaving.current !== null) window.clearTimeout(leaving.current);
    leaving.current = null;
  };
  const leave = () => {
    stay();
    leaving.current = window.setTimeout(close, 160);
  };
  if (!s?.thread) return null;
  const thread = s.thread;
  const sending = s.sending || send.isPending;
  return (
    <span ref={anchorRef} className="inline-flex flex-none" onMouseLeave={leave}>
      <button
        type="button"
        className="chip flex-none"
        style={{ background: "var(--agent-soft)", color: "var(--agent)" }}
        aria-label={`Linked to Amp thread ${thread.id}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="topbar-amp"
        data-state={sending ? "sending" : s.error ? "failed" : "linked"}
        onMouseEnter={() => {
          stay();
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
      >
        {sending ? <IconSpinner width={10} height={10} /> : null}
        <IconAmp height={11} className="translate-y-px" />
        {s.error ? <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--risk)" }} /> : null}
      </button>
      {open ? (
        <FloatingPanel anchorRef={anchorRef} onClose={close} label="Amp thread" className="text-2xs">
          <div className="flex max-w-[22rem] flex-col gap-1.5 p-2.5" data-testid="topbar-amp-panel" onMouseEnter={stay} onMouseLeave={leave}>
            <a
              href={thread.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-mono underline decoration-dotted underline-offset-2"
              style={{ color: "var(--agent)" }}
              data-testid="topbar-amp-link"
            >
              {thread.id}
              <IconExternal width={10} height={10} />
            </a>
            <span style={{ color: "var(--fg-muted)" }}>
              <UiText>{`The Amp thread ${SOURCE[thread.source]}, where notes for agents go.`}</UiText>
            </span>
            <span className="flex flex-wrap items-center gap-x-1.5" style={{ color: "var(--fg-faint)" }}>
              <SendState status={s} send={send} />
            </span>
            {s.error ? (
              <span className="[overflow-wrap:anywhere]" style={{ color: "var(--fg-muted)" }} data-testid="topbar-amp-error">
                {s.error}
              </span>
            ) : null}
          </div>
        </FloatingPanel>
      ) : null}
    </span>
  );
}
