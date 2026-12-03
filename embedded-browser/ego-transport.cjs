"use strict";

// The vendored SDK expects Ego Lite's native CDP transport. This adapter owns
// one hidden Electron view and implements only account identity observation.
const { WebContentsView } = require("electron");
const { randomBytes, randomInt } = require("node:crypto");

const ACCOUNT_URL = "https://baijiahao.baidu.com/builder/rc/settings/accountSet";
const PAGE_METHODS = new Set([
  "Page.enable",
  "Page.getFrameTree",
  "Page.stopLoading",
  "Network.enable",
  "Network.disable",
]);

function createEgoTransport({ session, protectContents, window }) {
  if (!session) throw new TypeError("An Electron session is required");
  if (typeof protectContents !== "function") throw new TypeError("Navigation protection is required");
  if (!window || window.isDestroyed()) throw new TypeError("An application window is required");

  let view;
  let space;
  let targetId;
  let attachedSessionId;
  let selected = false;
  let closed = false;

  function assertOpen() {
    if (closed || !view || view.webContents.isDestroyed()) {
      throw new Error("Temporary browser view is closed");
    }
  }

  function targetInfo() {
    assertOpen();
    return {
      targetId,
      type: "page",
      title: view.webContents.getTitle(),
      url: view.webContents.getURL() || "about:blank",
      attached: Boolean(attachedSessionId),
      canAccessOpener: false,
      browserContextId: "account-identity",
    };
  }

  function reply(message) {
    if (typeof ego.onCDPMessage === "function") {
      ego.onCDPMessage(JSON.stringify(message));
    }
  }

  function handleDebuggerMessage(_event, method, params, childSessionId) {
    // No child targets are attached by this adapter. Do not misroute their
    // events to the top-level page if Chromium emits one nonetheless.
    if (!attachedSessionId || childSessionId) return;
    reply({ method, params, sessionId: attachedSessionId });
  }

  function close() {
    if (closed) return;
    closed = true;
    selected = false;
    space = undefined;
    attachedSessionId = undefined;
    if (!view) return;
    const contents = view.webContents;
    if (!window.isDestroyed()) window.contentView.removeChildView(view);
    if (!contents.isDestroyed()) {
      contents.debugger.removeListener("message", handleDebuggerMessage);
      try {
        if (contents.debugger.isAttached()) contents.debugger.detach();
      } finally {
        if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
      }
    }
    view = undefined;
  }

  async function command(message) {
    const { method, params = {}, sessionId } = message;
    assertOpen();
    if (!selected) throw new Error("No task space selected");

    if (method === "Target.getTargets" && !sessionId) {
      return { targetInfos: [targetInfo()] };
    }
    if (method === "Target.attachToTarget" && !sessionId) {
      if (params.targetId !== targetId) throw new Error("Unknown target");
      if (!attachedSessionId) attachedSessionId = randomBytes(16).toString("hex");
      return { sessionId: attachedSessionId };
    }
    if (method === "Target.activateTarget" && !sessionId) {
      if (params.targetId !== targetId) throw new Error("Unknown target");
      return {};
    }
    if (method === "Target.detachFromTarget" && !sessionId) {
      if (!attachedSessionId || params.sessionId !== attachedSessionId) {
        throw new Error("Unknown target session");
      }
      attachedSessionId = undefined;
      return {};
    }
    if (method === "Target.closeTarget" && !sessionId) {
      if (params.targetId !== targetId) throw new Error("Unknown target");
      close();
      return { success: true };
    }
    if (!sessionId || sessionId !== attachedSessionId) {
      throw new Error("Unknown target session");
    }

    if (method === "Page.navigate") {
      if (params.url !== ACCOUNT_URL || params.referrer) {
        throw new Error("Navigation is limited to the account identity page");
      }
      return view.webContents.debugger.sendCommand(method, { url: ACCOUNT_URL });
    }
    if (method === "Runtime.evaluate") {
      if (typeof params.expression !== "string" || !params.expression) {
        throw new TypeError("A read-only expression is required");
      }
      // V8 rejects expressions which may produce side effects. Never forward
      // caller-supplied options that could disable this restriction.
      const evaluate = {
        expression: params.expression,
        returnByValue: true,
        awaitPromise: Boolean(params.awaitPromise),
        throwOnSideEffect: true,
      };
      if (Number.isFinite(params.timeout) && params.timeout > 0) {
        evaluate.timeout = Math.min(params.timeout, 30000);
      }
      return view.webContents.debugger.sendCommand(method, evaluate);
    }
    if (!PAGE_METHODS.has(method)) {
      throw new Error(`Unsupported read-only browser command: ${method}`);
    }
    return view.webContents.debugger.sendCommand(method, {});
  }

  const ego = {
    async listTaskSpaces() {
      return { taskSpaces: space ? [{ ...space }] : [] };
    },
    async createTaskSpace(name) {
      if (closed || space) throw new Error("Only one temporary task space is supported");
      if (typeof name !== "string" || !name.trim()) throw new TypeError("A task-space name is required");
      space = { id: randomInt(1, 2 ** 48 - 1), taskId: name, name, ownership: "agent" };
      targetId = randomBytes(16).toString("hex");
      try {
        view = new WebContentsView({
          webPreferences: { session, contextIsolation: true, nodeIntegration: false, sandbox: true },
        });
        view.setVisible(false);
        window.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
        protectContents(view.webContents);
        view.webContents.debugger.attach("1.3");
        view.webContents.debugger.on("message", handleDebuggerMessage);
        await view.webContents.loadURL("about:blank");
        return { ...space };
      } catch (error) {
        close();
        throw error;
      }
    },
    async useTaskSpace(id) {
      assertOpen();
      if (!space || id !== space.id) throw new Error("Unknown task space");
      selected = true;
      return {};
    },
    async listTabs() {
      assertOpen();
      if (!selected) throw new Error("No task space selected");
      const info = targetInfo();
      return { tabs: [{ targetId, title: info.title, url: info.url, active: true }] };
    },
    async createTab() {
      throw new Error("Only the default temporary page is supported");
    },
    async closeTaskSpace() {
      close();
      return {};
    },
    sendCDPMessage(payload) {
      let message;
      try {
        message = JSON.parse(payload);
      } catch {
        throw new Error("Invalid CDP request");
      }
      if (!Number.isSafeInteger(message.id) || typeof message.method !== "string") {
        throw new Error("Invalid CDP request");
      }
      Promise.resolve()
        .then(() => command(message))
        .then(
          (result) => reply({ id: message.id, result, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
          (error) => reply({ id: message.id, error: { code: -32000, message: String(error?.message || error) }, ...(message.sessionId ? { sessionId: message.sessionId } : {}) }),
        );
    },
  };

  return { ego, close };
}

module.exports = { createEgoTransport };
