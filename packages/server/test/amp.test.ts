import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keyToString, readMeta, setGhAsyncRunner, writeMeta } from "@reviewer/core";
import { ampCliInstalled, ampThreadIn, sendNotesToAmp, setAmpRunner, setAmpSwitch, startAmpDelivery } from "../src/amp.js";
import { createApp } from "../src/app.js";
import { addComment, readComments } from "../src/comments.js";
import { writeConfig } from "../src/config.js";
import { buildFixture, key } from "./fixtures.js";

/** Amp: a PR's notes for agents go to the Amp thread it names, while its switch is on. */

const T1 = "T-0a1b2c3d-1111-4222-8333-444455556666";
const T2 = "T-9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";
const T3 = "T-12345678-0000-4000-8000-000000000000";

describe("ampThreadIn", () => {
  it("prefers the description's trailer, then the newest commit's, then a link in the description", () => {
    const link = `Built in https://ampcode.com/threads/${T3}.`;
    expect(ampThreadIn(`Fixes it.\n\nAmp-Thread-ID: https://ampcode.com/threads/${T1}\n${link}`, [`a\n\nAmp-Thread-ID: ${T2}`])).toEqual({
      id: T1,
      url: `https://ampcode.com/threads/${T1}`,
      source: "description",
    });
    expect(ampThreadIn(link, [`first\n\nAmp-Thread-ID: https://ampcode.com/threads/${T1}`, `second\n\nAmp-Thread-ID: https://ampcode.com/threads/${T2}\nCo-authored-by: Amp <amp@ampcode.com>`, "third, by hand"])).toMatchObject({ id: T2, source: "commit" });
    expect(ampThreadIn(`See https://ampcode.com/threads/${T1} and ${link}`, ["no trailer"])).toMatchObject({ id: T3, source: "link" });
    expect(ampThreadIn("Nothing here; T-shirt sizes aside.", ["amp-thread-id: nope"])).toBeNull();
  });
});

describe("sending notes", () => {
  let root: string;
  let sent: { args: string[]; input: string }[];
  let fail: string | null;
  let commits: string[];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "purview-amp-"));
    buildFixture(root);
    writeConfig({ ampByDefault: true }, root);
    sent = [];
    fail = null;
    commits = [];
    setAmpRunner(async (args, input) => {
      if (args[0] === "--version") return;
      if (fail) throw new Error(fail);
      sent.push({ args, input });
    });
    // The fixture's PR is the reader's own: they are "you" to GitHub, and its author.
    writeMeta(key, { ...readMeta(key, root), author: "you" }, root);
    setGhAsyncRunner(async (args) => {
      if (args[args.length - 1] === "user") return JSON.stringify({ login: "you" });
      if (args.some((a) => a.endsWith("/commits?per_page=100"))) return commits.map((m) => JSON.stringify(m)).join("\n") + "\n";
      throw new Error(`unexpected gh ${args.join(" ")}`);
    });
  });
  afterEach(() => {
    setAmpRunner(null);
    setGhAsyncRunner(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const describeWith = (body: string) => writeMeta(key, { ...readMeta(key, root), body }, root);
  const note = (body = "Rename this") =>
    addComment(key, { file: "src/foo.ts", line: 2, side: "RIGHT", body, audience: "agent" }, root);

  it("hands the pending notes to the thread a commit names, and marks them picked up by Amp", async () => {
    commits = [`Add widgets\n\nAmp-Thread-ID: https://ampcode.com/threads/${T1}`];
    const n = note();
    const status = await sendNotesToAmp(key, root);
    expect(sent).toHaveLength(1);
    expect(sent[0].args).toEqual(["threads", "continue", T1, "-ox"]);
    expect(sent[0].input).toContain("# Notes from the reviewer — acme/widgets#7");
    expect(sent[0].input).toContain("> Rename this");
    expect(status).toMatchObject({ thread: { id: T1, source: "commit" }, sending: false, sent: 1 });
    expect(readComments(key, root).find((c) => c.id === n.id)?.pickedUp?.by).toBe("Amp");
    // Nothing pending now: a second send hands nothing over.
    await sendNotesToAmp(key, root);
    expect(sent).toHaveLength(1);
  });

  it("leaves the notes pending and says why when amp fails, and sends nothing without a thread", async () => {
    describeWith(`Amp-Thread-ID: ${T2}`);
    const n = note();
    fail = "thread not found";
    const status = await sendNotesToAmp(key, root);
    expect(status).toMatchObject({ thread: { id: T2, source: "description" }, error: "thread not found" });
    expect(readComments(key, root).find((c) => c.id === n.id)?.pickedUp).toBeUndefined();

    describeWith("No thread named.");
    fail = null;
    expect(await sendNotesToAmp(key, root)).toMatchObject({ thread: null });
    expect(sent).toHaveLength(0);
  });

  it("sends nothing on someone else's PR, even one that names a thread, but does on an agent account listed as yours", async () => {
    describeWith(`Amp-Thread-ID: ${T1}`);
    writeMeta(key, { ...readMeta(key, root), author: "someone-else" }, root);
    note();
    expect(await sendNotesToAmp(key, root)).toMatchObject({ thread: null });
    expect(sent).toHaveLength(0);

    writeMeta(key, { ...readMeta(key, root), author: "amp-agent[bot]" }, root);
    writeConfig({ extraAuthors: ["amp-agent"] }, root);
    expect(await sendNotesToAmp(key, root)).toMatchObject({ thread: { id: T1 }, sent: 1 });
  });

  it("sends a burst of saves as one message once they settle, only while the PR's switch is on", async () => {
    describeWith(`Amp-Thread-ID: ${T1}`);
    const stop = startAmpDelivery(root, 20);
    try {
      note("one");
      note("two");
      await new Promise((r) => setTimeout(r, 120));
      expect(sent).toHaveLength(1);
      expect(sent[0].input).toContain("2 comments.");

      setAmpSwitch(key, false, root);
      note("three");
      await new Promise((r) => setTimeout(r, 120));
      expect(sent).toHaveLength(1);
      expect(await sendNotesToAmp(key, root)).toMatchObject({ thread: { id: T1 }, sent: 2 });
      expect(sent).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("serves the thread, the switch and the last send to the app, and refuses a send while the switch is off", async () => {
    describeWith(`Amp-Thread-ID: ${T1}`);
    const app = createApp({ stateDir: root, webDist: path.join(root, "none") });
    const url = `/api/prs/${encodeURIComponent(keyToString(key))}/amp`;
    note();
    const sendResponse = await app.request(`${url}/send`, { method: "POST", headers: { Host: "localhost:4779" } });
    expect(sendResponse.status).toBe(200);
    const status = await (await app.request(url)).json();
    expect(status).toMatchObject({ thread: { id: T1 }, on: true, override: null, cli: true, sent: 1, sending: false });

    // The PR's own switch beats Settings' default, both ways; null goes back to it.
    const flip = (on: boolean | null) =>
      app.request(url, { method: "POST", headers: { Host: "localhost:4779", "content-type": "application/json" }, body: JSON.stringify({ on }) });
    expect(await (await flip(false)).json()).toMatchObject({ on: false, override: false });
    expect((await app.request(`${url}/send`, { method: "POST", headers: { Host: "localhost:4779" } })).status).toBe(409);
    writeConfig({ ampByDefault: false }, root);
    expect(await (await flip(true)).json()).toMatchObject({ on: true, override: true });
    expect(await (await flip(null)).json()).toMatchObject({ on: false, override: null });

    writeMeta(key, { ...readMeta(key, root), author: "someone-else" }, root);
    expect(await (await app.request(url)).json()).toEqual({ mine: false, on: false, sending: false, thread: null });
  });

  it("says when the amp CLI is missing, and finds it once it is installed", async () => {
    let installed = false;
    setAmpRunner(async () => {
      if (!installed) throw new Error("The amp CLI is not installed on this machine");
    });
    expect(await ampCliInstalled()).toBe(false);
    installed = true;
    setAmpRunner(async () => {});
    expect(await ampCliInstalled()).toBe(true);
  });
});
