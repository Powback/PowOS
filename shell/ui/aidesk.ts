/**
 * PowOS AI's own stylesheet (ui/aidesk.css), appended here rather than listed in index.html so the AI page carries it
 * wherever it is mounted - the phone's page, the desktop's, the launcher's panel - and nothing else has to know.
 * ui/desktop.tsx loads ui/desktop.css the same way. data-hot: ui/hot.ts swaps it in place like the others.
 */
const href = "./ui/aidesk.css";
if (!document.querySelector(`link[href="${href}"]`)) {
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = href;
  css.dataset.hot = "";
  document.head.append(css);
}
export {};
