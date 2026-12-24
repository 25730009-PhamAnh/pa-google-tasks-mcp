/** HTML for the consent and error pages of the sign-in flow. */

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE = `
  body { font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #f6f6f4;
         color: #1f1f1f; display: flex; justify-content: center; padding: 48px 16px; margin: 0; }
  main { background: #fff; border: 1px solid #e3e3e0; border-radius: 12px; max-width: 460px;
         width: 100%; padding: 28px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { line-height: 1.5; margin: 0 0 12px; }
  .muted { color: #5f6368; font-size: 14px; }
  code { background: #f1f1ee; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
  .actions { display: flex; gap: 12px; margin-top: 20px; }
  button { font-size: 15px; padding: 10px 18px; border-radius: 8px; border: 1px solid #c9c9c4;
           background: #fff; cursor: pointer; }
  button.primary { background: #1a73e8; border-color: #1a73e8; color: #fff; }
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function consentPage(options: {
  clientName: string;
  clientIdHost?: string;
  redirectHost: string;
  consentId: string;
  csrf: string;
}): string {
  const from = options.clientIdHost
    ? `<p class="muted">App published at <code>${escapeHtml(options.clientIdHost)}</code>.</p>`
    : `<p class="muted">The app's name is what it registered itself as; it is not verified.</p>`;
  return layout(
    "Connect Google Tasks",
    `<h1>Connect Google Tasks?</h1>
<p><strong>${escapeHtml(options.clientName)}</strong> wants to read and change your Google Tasks.</p>
${from}
<p>After you approve, Google asks you to sign in, then you are sent to <code>${escapeHtml(options.redirectHost)}</code>.</p>
<p>Only approve if you started this connection yourself.</p>
<form method="post" action="/authorize">
  <input type="hidden" name="consent_id" value="${escapeHtml(options.consentId)}">
  <input type="hidden" name="csrf" value="${escapeHtml(options.csrf)}">
  <div class="actions">
    <button class="primary" type="submit" name="action" value="approve">Approve</button>
    <button type="submit" name="action" value="deny">Cancel</button>
  </div>
</form>`,
  );
}

export function messagePage(title: string, message: string): string {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}
