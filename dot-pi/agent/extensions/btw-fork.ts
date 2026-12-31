/**
 * /btw [question] - side conversation in a new pane, branching from where you are now.
 * /btw:sync       - reload this session so side branches show up in /tree.
 *                   This also happens by itself when a side pane's pi exits,
 *                   or its herdr pane is closed.
 *
 * The pane opens the SAME session file, so the side conversation becomes another
 * branch of this session. This pane never moves, and both can run at once.
 * It opens in a herdr split, or a tmux split, or else the command is printed.
 * Both also share the working directory, so file edits are not isolated.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const MARKER = "btw-point";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

// The side pane creates this file, holding its herdr pane id, when its pi exits.
const doneFlag = (sessionFile: string) => `${sessionFile}.btw-done`;

// Kept on globalThis because a sync replaces this extension instance.
type Shared = { pi: ExtensionAPI; timer?: NodeJS.Timeout; panes: Set<string> };
const shared = ((globalThis as { __btw?: Shared }).__btw ??= { panes: new Set() } as unknown as Shared);

const herdrBin = () => process.env.HERDR_BIN_PATH || "herdr";

function unwatch() {
  clearInterval(shared.timer);
  shared.timer = undefined;
}

// A closed pane kills pi before it can write the flag, so also check the panes still exist.
async function sideExited(flag: string): Promise<boolean> {
  let exited = false;
  if (existsSync(flag)) {
    shared.panes.delete(readFileSync(flag, "utf8"));
    rmSync(flag, { force: true });
    exited = true;
  }
  for (const id of shared.panes) {
    const result = await shared.pi.exec(herdrBin(), ["pane", "get", id], { timeout: 5_000 });
    if (result.code !== 0) {
      shared.panes.delete(id);
      exited = true;
    }
  }
  return exited;
}

function watch(ctx: ExtensionCommandContext) {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (process.env.PI_BTW_SIDE || !sessionFile) return;
  unwatch();
  let checking = false;
  const timer = setInterval(async () => {
    if (checking) return;
    checking = true;
    try {
      if (!(await sideExited(doneFlag(sessionFile))) || shared.timer !== timer) return;
      unwatch();
      await sync(ctx);
    } catch (error) {
      ctx.ui.notify(`btw sync failed: ${error}. Run /btw:sync.`, "warning");
    } finally {
      checking = false;
    }
  }, 1_000);
  timer.unref();
  shared.timer = timer;
}

// Reload the session file so branches written by side panes are loaded.
async function sync(ctx: ExtensionCommandContext) {
  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile || !existsSync(sessionFile)) {
    ctx.ui.notify("This session isn't saved to disk.", "warning");
    return;
  }
  await ctx.waitForIdle();
  const draft = ctx.ui.getEditorText();
  shared.pi.appendEntry(MARKER);
  await ctx.switchSession(sessionFile, {
    withSession: async (next) => {
      next.ui.setEditorText(draft);
      next.ui.notify("Reloaded. Side branches are in /tree.", "info");
      watch(next); // other side panes may still be open
    },
  });
}

export default function (pi: ExtensionAPI) {
  shared.pi = pi;

  async function run(command: string, args: string[]): Promise<string> {
    const result = await pi.exec(command, args, { timeout: 10_000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || `${command} exited with ${result.code}`);
    return result.stdout.trim();
  }

  async function openInHerdr(cwd: string, command: string): Promise<void> {
    const herdr = herdrBin();
    const output = await run(herdr, [
      "pane", "split", process.env.HERDR_PANE_ID!,
      "--direction", "right", "--cwd", cwd, "--focus",
    ]);
    const paneId: string | undefined = JSON.parse(output).result?.pane?.pane_id;
    if (!paneId) throw new Error(`no pane id in herdr output: ${output}`);
    await run(herdr, ["pane", "run", paneId, command]);
    shared.panes.add(paneId);
  }

  // pi resumes a session at the last entry in its file. A marker (never sent to
  // the model) puts this pane's position last again after the side pane writes.
  // The side pane must not do this, or it would claim the resume position.
  pi.on("session_shutdown", async (event, ctx) => {
    unwatch();
    if (process.env.PI_BTW_SIDE) {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (event.reason === "quit" && sessionFile) writeFileSync(doneFlag(sessionFile), process.env.HERDR_PANE_ID ?? "");
      return;
    }
    const usedBtw = ctx.sessionManager.getBranch().some((e) => e.type === "custom" && e.customType === MARKER);
    if (usedBtw) pi.appendEntry(MARKER);
  });

  // In the side pane, label the first question after the branch point so /tree shows "[btw]".
  pi.on("agent_end", async (_event, ctx) => {
    if (!process.env.PI_BTW_SIDE) return;
    const branch = ctx.sessionManager.getBranch();
    const point = branch.findLastIndex((e) => e.type === "custom" && e.customType === MARKER);
    if (point < 0) return;
    const question = branch.slice(point + 1).find((e) => e.type === "message" && e.message.role === "user");
    if (question && !ctx.sessionManager.getLabel(question.id)) pi.setLabel(question.id, "btw");
  });

  pi.registerCommand("btw", {
    description: "Side conversation in a new pane, branching from the current point",
    handler: async (args, ctx) => {
      const sessionFile = ctx.sessionManager.getSessionFile();
      // pi writes a new session to disk only after its first exchange.
      if (!sessionFile || !existsSync(sessionFile)) {
        ctx.ui.notify("Nothing to branch from yet: this session isn't saved to disk.", "warning");
        return;
      }

      // The side pane starts from the last entry in the file, so make that ours.
      pi.appendEntry(MARKER);
      rmSync(doneFlag(sessionFile), { force: true });
      watch(ctx);

      const question = args.trim();
      const agentDir = process.env.PI_CODING_AGENT_DIR;
      const command = [
        "PI_BTW_SIDE=1",
        ...(agentDir ? [`PI_CODING_AGENT_DIR=${quote(agentDir)}`] : []),
        "pi", "--session", quote(sessionFile),
        ...(question ? ["--", quote(question)] : []),
      ].join(" ");

      const openers: [string, () => Promise<unknown>][] = [];
      if (process.env.HERDR_ENV === "1" && process.env.HERDR_PANE_ID) {
        openers.push(["herdr", () => openInHerdr(ctx.cwd, command)]);
      }
      if (process.env.TMUX) {
        openers.push(["tmux", () => run("tmux", ["split-window", "-h", "-c", ctx.cwd, command])]);
      }

      for (const [name, open] of openers) {
        try {
          await open();
          ctx.ui.notify(`Side conversation opened in a new ${name} pane.`, "info");
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.ui.notify(`${name} failed: ${message}`, "warning");
        }
      }

      ctx.ui.notify(`Run this in another terminal:\ncd ${quote(ctx.cwd)} && ${command}`, "info");
    },
  });

  pi.registerCommand("btw:sync", {
    description: "Reload this session so side branches show in /tree",
    handler: async (_args, ctx) => sync(ctx),
  });
}
