import { linekeepMark } from "../admin-ui/brand";

/** The static shell of the employee app. All employee data is drawn by the client script after sign-in. */
export const webAppHtml = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="Linekeep for employees: your customers, WhatsApp chats and call history.">
  <meta name="color-scheme" content="light">
  <meta name="referrer" content="no-referrer">
  <title>Linekeep</title>
  <link rel="stylesheet" href="/app/styles.css">
  <script src="/app/client.js" defer></script>
</head>
<body>
  <a class="skip-link" href="#main">Skip to content</a>
  <div id="live" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
  <noscript><p class="notice error">Turn on JavaScript to use Linekeep on the web.</p></noscript>
  <section id="screen-loading" class="center-screen" aria-busy="true"><p class="muted">Loading…</p></section>
  <section id="screen-message" class="center-screen" hidden>
    <div class="auth-card"><div class="auth-brand">${linekeepMark}<span>Linekeep</span></div><div id="message-body"></div></div>
  </section>
  <section id="screen-signin" class="center-screen" hidden>
    <div class="auth-card"><div class="auth-brand">${linekeepMark}<span>Linekeep</span></div><div id="auth-body"></div></div>
  </section>
  <div id="screen-app" hidden>
    <header class="topbar"><div class="topbar-row">
      <a class="brand" href="#customers">${linekeepMark}<span>Linekeep</span></a>
      <nav class="main-nav" aria-label="Main">
        <a id="nav-customers" href="#customers">Customers</a>
        <a id="nav-whatsapp" href="#whatsapp">WhatsApp<span id="whatsapp-unread" class="tab-badge" hidden><span id="whatsapp-unread-count" aria-hidden="true"></span><span id="whatsapp-unread-text" class="sr-only"></span></span></a>
        <a id="nav-analytics" href="#analytics">Call analytics</a>
        <a id="nav-ai-calls" href="#ai-calls">AI calls</a>
      </nav>
      <div class="notif-menu">
        <button id="notif-button" class="icon-btn" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="notif-panel" aria-label="Notifications"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg><span id="notif-badge" class="tab-badge" hidden><span id="notif-count" aria-hidden="true"></span><span id="notif-count-text" class="sr-only"></span></span></button>
        <div id="notif-panel" class="menu notif-panel" role="menu" hidden>
          <div class="notif-panel-head"><span class="notif-panel-title">Notifications</span><button id="notif-mark-all" class="secondary menu-item notif-mark-all" type="button">Mark all read</button></div>
          <p id="notif-status" class="hint notif-status" role="status" aria-live="polite" aria-atomic="true"></p>
          <ul id="notif-list" class="notif-list"></ul>
          <p id="notif-empty" class="hint notif-empty" hidden>No notifications yet.</p>
          <button id="notif-more" class="secondary menu-item notif-more" type="button" hidden>Load more</button>
        </div>
      </div>
      <div class="user-menu">
        <button id="user-button" class="user-button secondary" type="button" aria-haspopup="menu" aria-expanded="false" aria-controls="user-menu"><span id="user-initial" class="user-initial" aria-hidden="true"></span><span id="user-name" class="user-name"></span></button>
        <div id="user-menu" class="menu" role="menu" hidden><button id="sign-out" class="secondary menu-item" type="button" role="menuitem">Sign out</button></div>
      </div>
    </div></header>
    <main id="main" tabindex="-1">
      <section id="view-customers" aria-label="Customers" hidden></section>
      <section id="view-whatsapp" aria-label="WhatsApp" hidden></section>
      <section id="view-analytics" aria-label="Call analytics" hidden></section>
      <section id="view-ai-calls" aria-label="AI calls" hidden></section>
    </main>
  </div>
  <p id="toast" class="toast" role="status" hidden></p>
</body>
</html>
`;
