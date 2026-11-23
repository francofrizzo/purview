import { useCallback, useEffect, useRef, useState } from "react";
import type { AmpStatus } from "../api/types";
import { useAmpStatus, useSendToAmp, useSetAmp } from "../api/hooks";
import { formatCompactAge } from "../lib/reviewRequest";
import { CopyPathButton } from "./DiffPane";
import { FloatingPanel } from "./FloatingPanel";
import { IconAmp, IconExternal, IconSpinner } from "./icons";
import { UiText } from "./UiText";

/**
 * Amp: the thread a PR names, where its notes for agents go while the PR's
 * switch is on, shown in the top bar and over the notes. Only on your own PRs.
 * A save sends them by itself (the server waits a few seconds for more); a
 * failed send can be retried from either place.
 */

/** How to get the amp CLI (from ampcode.com). */
export const AMP_INSTALL_COMMAND = "curl -fsSL https://ampcode.com/install.sh | bash";

const SOURCE: Record<"description" | "commit" | "link", string> = {
  description: "named in the description",
  commit: "named in a commit",
  link: "linked in the description",
};

/** The PR's Amp status; re-read once a save's send is due. */
function useAmp(prKey: string, pending?: number) {
  const status = useAmpStatus(prKey);
  const send = useSendToAmp(prKey);
  const { refetch } = status;
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => void refetch(), 5_000);
    return () => window.clearTimeout(timer);
  }, [pending, refetch]);
  return { status: status.data, send };
}

/**
 * How the last send went: sending, failed (with a retry), when, or that saves
 * send. Notes waiting (saved while it was off, or still settling) can go now.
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

/** Over the drawer's notes for agents: the thread they go to and the last send, or that sending is off. */
export function AmpThreadLine({ prKey, pending }: { prKey: string; pending: number }) {
  const { status: s, send } = useAmp(prKey, pending);
  const setAmp = useSetAmp(prKey);
  if (!s?.mine || (!s.on && !s.thread)) return null;
  const faint = { color: "var(--fg-faint)" };
  if (!s.thread) {
    return (
      <p className="px-0.5 text-2xs" style={faint} data-testid="amp-thread">
        <UiText>No Amp thread to send these to: add an Amp-Thread-ID: line to the description.</UiText>
      </p>
    );
  }
  const logo = <IconAmp height={11} className="translate-y-[2px]" aria-label="Amp" role="img" aria-hidden={false} />;
  const thread = (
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
  );
  if (!s.on) {
    return (
      <p className="flex flex-wrap items-center gap-x-1.5 px-0.5 text-2xs" style={faint} data-testid="amp-thread" data-state="off" data-thread={s.thread.id}>
        <UiText>Sending to</UiText>
        {logo}
        <UiText>thread</UiText>
        {thread}
        <UiText>is off</UiText>
        <span aria-hidden>·</span>
        <button type="button" className="btn" data-testid="amp-turn-on" disabled={setAmp.isPending} onClick={() => setAmp.mutate(true)}>
          <UiText>turn on</UiText>
        </button>
      </p>
    );
  }
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 px-0.5 text-2xs" style={faint} data-testid="amp-thread" data-state="on" data-thread={s.thread.id}>
      <UiText>Notes go to</UiText>
      {logo}
      <UiText>thread</UiText>
      {thread}
      <span aria-hidden>·</span>
      {s.cli === false ? (
        <span style={{ color: "var(--risk)" }} data-tip={`Install it: ${AMP_INSTALL_COMMAND}`} data-testid="amp-no-cli">
          <UiText>the amp CLI is not installed</UiText>
        </span>
      ) : (
        <SendState status={s} send={send} pending={pending} />
      )}
    </p>
  );
}

/**
 * The top bar's sign that your PR names an Amp thread: Amp's mark, faint
 * while sending is off, busy while a send runs and dotted when the last one
 * failed or the CLI is missing. Hovering or pressing it opens the thread's
 * link, the PR's switch, and the last send or how to install the CLI.
 */
export function AmpThreadChip({ prKey }: { prKey: string }) {
  const { status: s, send } = useAmp(prKey);
  const setAmp = useSetAmp(prKey);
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
  if (!s?.mine || !s.thread) return null;
  const thread = s.thread;
  const on = s.on === true;
  const sending = s.sending || send.isPending;
  const noCli = on && s.cli === false;
  const state = !on ? "off" : sending ? "sending" : noCli ? "no-cli" : s.error ? "failed" : "linked";
  return (
    <span ref={anchorRef} className="inline-flex flex-none" onMouseLeave={leave}>
      <button
        type="button"
        className="chip flex-none"
        style={on ? { background: "var(--agent-soft)", color: "var(--agent)" } : { background: "var(--bg-inset)", color: "var(--fg-faint)" }}
        aria-label={`Amp thread ${thread.id}, sending ${on ? "on" : "off"}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="topbar-amp"
        data-state={state}
        onMouseEnter={() => {
          stay();
          setOpen(true);
        }}
        onClick={() => setOpen(true)}
      >
        {sending ? <IconSpinner width={10} height={10} /> : null}
        <IconAmp height={11} className="translate-y-px" />
        {state === "failed" || state === "no-cli" ? <span className="h-1.5 w-1.5 rounded-full" style={{ background: "var(--risk)" }} /> : null}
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
              <UiText>{`The Amp thread ${SOURCE[thread.source]}.`}</UiText>
            </span>
            <label className="flex items-center gap-2" style={{ color: "var(--fg)" }}>
              <input
                type="checkbox"
                data-testid="topbar-amp-switch"
                checked={on}
                disabled={setAmp.isPending}
                onChange={(e) => setAmp.mutate(e.target.checked)}
                style={{ accentColor: "var(--agent)" }}
              />
              <UiText>Send notes for agents to this thread</UiText>
            </label>
            <span className="flex flex-wrap items-center gap-x-1.5" style={{ color: "var(--fg-faint)" }}>
              {s.override === null || s.override === undefined ? (
                <UiText>{`${on ? "On" : "Off"} as in Settings → Amp.`}</UiText>
              ) : (
                <>
                  <UiText>Set for this PR.</UiText>
                  <button type="button" className="underline decoration-dotted underline-offset-2" data-testid="topbar-amp-reset" onClick={() => setAmp.mutate(null)}>
                    <UiText>Use Settings' default</UiText>
                  </button>
                </>
              )}
            </span>
            {noCli ? (
              <div className="flex flex-col gap-1" data-testid="topbar-amp-install">
                <span style={{ color: "var(--risk)" }}>
                  <UiText>The amp CLI is not installed here, so notes can't go yet. Install it, then sign in with amp login:</UiText>
                </span>
                <span className="flex items-start gap-1.5">
                  <code className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]" style={{ color: "var(--fg)" }}>
                    {AMP_INSTALL_COMMAND}
                  </code>
                  <span className="mt-0.5">
                    <CopyPathButton path={AMP_INSTALL_COMMAND} what="command" />
                  </span>
                </span>
              </div>
            ) : on ? (
              <span className="flex flex-wrap items-center gap-x-1.5" style={{ color: "var(--fg-faint)" }}>
                <SendState status={s} send={send} />
              </span>
            ) : null}
            {on && s.error && !noCli ? (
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
