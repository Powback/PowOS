/**
 * Loads searchdesk.css, the desktop search panel's one layout rule, the same way ui/desktop.tsx loads ui/desktop.css:
 * a stylesheet link added when the page is the desktop's, so the phone never parses it.
 *
 * HANDOFF (see searchdesk.css): this module exists only because ui/desktop.css and ui/desktop.tsx are another
 * agent's files this round. Once the rule is in ui/desktop.css, delete both files and the import in search.ts.
 */
if (new URLSearchParams(location.search).get("mode") === "desktop" && !document.querySelector("link[data-searchdesk]")) {
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = "./searchdesk.css";
  css.dataset.searchdesk = "";
  document.head.append(css);
}
