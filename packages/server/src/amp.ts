import { spawn } from "node:child_process";
import { fetchPullCommitMessages, viewerLoginAsync, keyToString, readMeta, stateRoot, writeMeta, type PrKey } from "@reviewer/core";
import { agentNotesNow } from "./agent-notes.js";
import { authoredByYou } from "./comment-audience.js";
import { commentEvents, markPickedUp, markWithdrawalsDelivered } from "./comments.js";
import { readConfig } from "./config.js";
import { headShaOf } from "./comment-sync.js";
import { log, shortKey } from "./log.js";

/**
 * Amp: notes for agents on a PR that names an Amp thread go to that thread as
 * they are saved, through the `amp` CLI, while the PR's switch is on (Settings'
 * `ampByDefault` until the reader flips it on the PR). The
 * thread runs where it lives, an Orb included, so it needs no way back to this
 * machine: Purview pushes, nothing pulls. One way only, for now.
 *
 * A PR names its thread the way Amp already does: an `Amp-Thread-ID:` trailer
 * (Amp writes one on every commit it makes) or a link to the thread in the
 * description. See `ampThreadIn` for the order.
 *
 * Only on the reader's own PRs (theirs, or an agent account they listed as
 * theirs): someone else's PR names someone else's thread, which is not the
 * reader's to steer, and Amp keeps other people's threads read-only anyway.
 */

/** The name a delivered note says it was picked up by. */
export const AMP_AGENT = "Amp";

const THREAD_ID = /\bT-[A-Za-z0-9][A-Za-z0-9-]{7,}/;
const TRAILER = /^Amp-Thread-ID:[ \t]*(\S+)/gim;
const THREAD_URL = /https?:\/\/(?:www\.)?ampcode\.com\/threads\/(T-[A-Za-z0-9][A-Za-z0-9-]{7,})/g;

export interface AmpThread {
  id: string;
  url: string;
  /** where it was named: the description's trailer, a commit's, or a link in the description */
  source: "description" | "commit" | "link";
}

const threadOf = (id: string, source: AmpThread["source"]): AmpThread => ({ id, url: `https://ampcode.com/threads/${id}`, source });

/** The thread an `Amp-Thread-ID:` trailer names, the last one in the text. */
function trailerIn(text: string): string | null {
  let found: string | null = null;
  for (const m of text.matchAll(TRAILER)) found = THREAD_ID.exec(m[1])?.[0] ?? found;
  return found;
}

/**
 * The thread a PR names: an `Amp-Thread-ID:` line in its description (the
 * author's explicit pick), else the trailer of its newest commit that has one
 * (the thread that last worked on it), else the last thread linked in the
 * description.
 */
export function ampThreadIn(description: string, commitMessages: string[]): AmpThread | null {
  const stated = trailerIn(description);
  if (stated) return threadOf(stated, "description");
  for (const message of [...commitMessages].reverse()) {
    const id = trailerIn(message);
    if (id) return threadOf(id, "commit");
  }
  const links = [...description.matchAll(THREAD_URL)];
  return links.length ? threadOf(links[links.length - 1][1], "link") : null;
}

/** Commit messages by PR and head commit: they only change when the head does. */
const commitCache = new Map<string, { head: string; messages: string[] }>();

/** Whether the PR is the reader's own: only those send to a thread. A listed account answers without asking GitHub who the reader is. */
export async function ampEligible(key: PrKey, root = stateRoot()): Promise<boolean> {
  const { author } = readMeta(key, root);
  const extra = readConfig(root).extraAuthors;
  if (authoredByYou(author, null, extra)) return true;
  return authoredByYou(author, await viewerLoginAsync(key.host, root).catch(() => null), extra);
}

/** The thread this PR names, reading its commits from GitHub once per head commit; none on someone else's PR. */
export async function ampThreadOf(key: PrKey, root = stateRoot()): Promise<AmpThread | null> {
  if (!(await ampEligible(key, root))) return null;
  const meta = readMeta(key, root);
  const description = meta.body ?? "";
  const stated = trailerIn(description);
  if (stated) return threadOf(stated, "description");
  const head = headShaOf(key, root) ?? "";
  const cacheKey = `${root}|${keyToString(key)}`;
  let cached = commitCache.get(cacheKey);
  if (!cached || cached.head !== head) {
    cached = { head, messages: await fetchPullCommitMessages(key) };
    commitCache.set(cacheKey, cached);
  }
  return ampThreadIn(description, cached.messages);
}

/** Whether this PR's notes go to its thread: its own switch, else Settings' default. */
export function ampSwitch(key: PrKey, root = stateRoot()): { on: boolean; override: boolean | null } {
  const override = readMeta(key, root).amp ?? null;
  return { on: override ?? readConfig(root).ampByDefault, override };
}

/** Flip the PR's switch; null goes back to Settings' default. */
export function setAmpSwitch(key: PrKey, on: boolean | null, root = stateRoot()): void {
  const { amp: _drop, ...rest } = readMeta(key, root);
  writeMeta(key, on === null ? rest : { ...rest, amp: on }, root);
}

/** Runs `amp` with `args`, `input` on stdin; rejects with what it said when it fails. */
export type AmpRunner = (args: string[], input: string) => Promise<void>;

const NOT_INSTALLED = "The amp CLI is not installed on this machine";

const defaultRunner: AmpRunner = (args, input) =>
  new Promise((resolve, reject) => {
    const child = spawn("amp", args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill(), 60_000);
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("error", (err) =>
      reject(new Error((err as NodeJS.ErrnoException).code === "ENOENT" ? NOT_INSTALLED : err.message)),
    );
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split("\n").pop() || `amp exited with ${code ?? "a signal"}`));
    });
    child.stdin.end(input);
  });

let runner: AmpRunner = defaultRunner;

/** Swap how `amp` runs (tests). */
export function setAmpRunner(next: AmpRunner | null): void {
  runner = next ?? defaultRunner;
  cli = null;
}

/** Whether `amp` runs here: once found it stays found; a miss is asked again after a while, in case it was just installed. */
let cli: { installed: boolean; at: number } | null = null;
const CLI_RECHECK_MS = 30_000;

export async function ampCliInstalled(): Promise<boolean> {
  if (cli && (cli.installed || Date.now() - cli.at < CLI_RECHECK_MS)) return cli.installed;
  const installed = await runner(["--version"], "").then(
    () => true,
    (err: Error) => err.message !== NOT_INSTALLED,
  );
  cli = { installed, at: Date.now() };
  return installed;
}

/** What the PR shows about its Amp thread: which, and how the last send went. */
export interface AmpStatus {
  thread: AmpThread | null;
  sending: boolean;
  sentAt?: string;
  /** how many notes the last send carried */
  sent?: number;
  error?: string;
}

const statuses = new Map<string, AmpStatus>();

export function ampStatus(key: PrKey, root = stateRoot()): AmpStatus | undefined {
  return statuses.get(`${root}|${keyToString(key)}`);
}

/** Sends in flight, by PR: one at a time, so two saves never deliver a note twice. */
const inFlight = new Map<string, Promise<AmpStatus>>();

/**
 * Hand the PR's pending notes (and withdrawals) to its Amp thread now. Marks
 * them picked up by Amp only once `amp` took the message; a failure leaves
 * them pending and says why. Nothing pending sends nothing.
 */
export function sendNotesToAmp(key: PrKey, root = stateRoot()): Promise<AmpStatus> {
  const id = `${root}|${keyToString(key)}`;
  const running = inFlight.get(id);
  if (running) return running.then(() => sendNotesToAmp(key, root));
  const send = (async (): Promise<AmpStatus> => {
    const before = statuses.get(id);
    let thread: AmpThread | null = before?.thread ?? null;
    try {
      thread = await ampThreadOf(key, root);
      if (!thread || !ampSwitch(key, root).on) return set(id, { ...before, thread, sending: false });
      const { pending, withdrawn, markdown } = agentNotesNow(key, root);
      if (!markdown) return set(id, { ...before, thread, sending: false });
      set(id, { ...before, thread, sending: true });
      await runner(["threads", "continue", thread.id, "-ox"], markdown);
      markPickedUp(key, pending.map((n) => n.id), AMP_AGENT, root);
      markWithdrawalsDelivered(key, withdrawn.map((w) => w.id), root);
      log.info("amp", `${shortKey(key)}  sent ${pending.length + withdrawn.length} notes to thread ${thread.id}`);
      return set(id, { thread, sending: false, sentAt: new Date().toISOString(), sent: pending.length + withdrawn.length });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log.warn("amp", `${shortKey(key)}  send failed`, { reason: error });
      return set(id, { ...before, thread, sending: false, error });
    }
  })().finally(() => inFlight.delete(id));
  inFlight.set(id, send);
  return send;
}

function set(id: string, status: AmpStatus): AmpStatus {
  statuses.set(id, status);
  return status;
}

/** How long a PR's notes settle before they go: a burst of saves is one message. */
export const AMP_SETTLE_MS = 4_000;

/**
 * Send each PR's notes to its Amp thread a few seconds after they stop
 * changing, while the PR's switch is on. A change Purview makes itself (the
 * pickup mark) finds nothing pending and sends nothing.
 */
export function startAmpDelivery(root = stateRoot(), settleMs = AMP_SETTLE_MS): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const onComments = ({ key }: { key: PrKey }) => {
    if (!ampSwitch(key, root).on) return;
    const id = keyToString(key);
    clearTimeout(timers.get(id));
    const timer = setTimeout(() => {
      timers.delete(id);
      void sendNotesToAmp(key, root);
    }, settleMs);
    timer.unref?.();
    timers.set(id, timer);
  };
  commentEvents.on("comments", onComments);
  return () => {
    commentEvents.off("comments", onComments);
    for (const t of timers.values()) clearTimeout(t);
  };
}
