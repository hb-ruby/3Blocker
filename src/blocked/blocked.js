document.addEventListener("DOMContentLoaded", () => {
  const params = new URLSearchParams(window.location.search);
  const targetUrl = params.get("url") || "";
  const reason = params.get("reason") || "main_blocklist";
  const matchedRule = params.get("match") || "";

  const targetUrlEl = document.getElementById("target-url");
  const blockReasonEl = document.getElementById("block-reason");
  const matchRuleEl = document.getElementById("match-rule");
  const matchRowEl = document.getElementById("match-row");
  const btnGoBack = document.getElementById("btn-go-back");
  const btnAllowSite = document.getElementById("btn-allow-site");

  // Headline: the user's own message from the options page, or the default "Not here."
  const titleEl = document.getElementById("blocked-title");
  browser.storage.local.get(BlocklistCore.BLOCK_MESSAGE_KEY)
    .then((data) => renderTitle(data[BlocklistCore.BLOCK_MESSAGE_KEY]))
    .catch(() => renderTitle(""));

  function renderTitle(message) {
    const parts = BlocklistCore.parseBlockMessage(message);
    titleEl.replaceChildren(...parts.map((part) => {
      if (!part.accent) return document.createTextNode(part.text);
      const span = document.createElement("span");
      span.className = "title-accent";
      span.textContent = part.text;
      return span;
    }));
    // Long messages get a smaller size of the same font so they still fit
    const length = parts.reduce((n, part) => n + part.text.length, 0);
    titleEl.classList.toggle("long", length > 24);
    titleEl.classList.remove("pending");
  }

  if (targetUrl) {
    targetUrlEl.textContent = targetUrl;
    targetUrlEl.title = targetUrl;
  } else {
    targetUrlEl.textContent = "Unknown website";
  }

  if (reason === "custom_block") {
    blockReasonEl.textContent = "Custom Blocklist Rule";
  } else if (reason === "main_blocklist") {
    blockReasonEl.textContent = "Adult / Explicit Domain List";
  } else {
    blockReasonEl.textContent = "Restricted Website";
  }

  if (matchedRule) {
    matchRuleEl.textContent = matchedRule;
  } else {
    matchRowEl.style.display = "none";
  }

  const allowNoteEl = document.getElementById("allow-note");
  const showNote = (text) => {
    allowNoteEl.textContent = text;
    allowNoteEl.hidden = !text;
  };

  // The allowlist wins over both the main blocklist and custom blocks
  if (reason === "custom_block" || reason === "main_blocklist") {
    btnAllowSite.hidden = false;
  }

  // A custom block added in the last 30 minutes can be undone without the challenge
  const btnUndo = document.getElementById("btn-undo-block");
  if (reason === "custom_block" && matchedRule) {
    browser.runtime.sendMessage({ type: "GET_USER_RULES" }).then((res) => {
      const until = res && res.success && res.customBlockGrace ? res.customBlockGrace[matchedRule] : 0;
      if (!until) return;
      const mins = Math.max(1, Math.ceil((until - Date.now()) / 60000));
      btnUndo.textContent = `Undo block (${mins} min left)`;
      btnUndo.hidden = false;
    }).catch(() => {});
  }

  btnUndo.addEventListener("click", async () => {
    btnUndo.disabled = true;
    showNote("");
    const res = await browser.runtime.sendMessage({ type: "REMOVE_CUSTOM_BLOCK", rule: matchedRule })
      .catch((e) => ({ success: false, error: String(e) }));
    if (res && res.success && res.grace) {
      if (targetUrl) window.location.href = targetUrl;
      return;
    }
    btnUndo.hidden = true;
    showNote("The 30 minutes to undo this block are up. Use \"Allow this site\" instead.");
  });

  btnGoBack.addEventListener("click", () => {
    if (window.history.length > 1) {
      window.history.back();
    } else {
      window.location.href = "about:blank";
    }
  });

  btnAllowSite.addEventListener("click", async () => {
    if (!targetUrl) return;

    let hostToAllow = matchedRule;
    if (!hostToAllow) {
      try {
        hostToAllow = new URL(targetUrl).hostname;
      } catch (e) {
        hostToAllow = targetUrl;
      }
    }

    // Allowing takes the typed paragraph and a reason (see challenge/challenge.js)
    const actions = document.querySelector(".actions-group");
    const box = document.getElementById("challenge-box");
    showNote("");
    const ch = await LoosenChallenge.start(box, {
      action: "allow",
      rule: hostToAllow,
      url: targetUrl,
      confirmLabel: "Allow this site",
      onDone: () => { window.location.href = targetUrl; },
      onCancel: () => { actions.hidden = false; }
    });
    if (ch && ch.success) {
      actions.hidden = true;
    } else {
      showNote((ch && ch.error) || "Could not allow this site.");
    }
  });
});
