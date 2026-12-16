// Presenter window: same-origin channel to the app window. It tells us the room; we send it questions to ask.
const ch = new BroadcastChannel("snowy-presenter");
let bank = null;
let room = new URLSearchParams(location.search).get("domain") || localStorage.getItem("snowy-domain") || "provider";
let linked = false;
document.documentElement.dataset.theme = localStorage.getItem("snowy-theme") === "dark" ? "dark" : "light";
const $ = (id) => document.getElementById(id);
function render() {
  $("room").textContent = room === "payer" ? "Payer room" : "Provider room";
  const root = $("groups");
  root.replaceChildren();
  for (const g of bank?.[room] ?? []) {
    const h = document.createElement("h2");
    h.textContent = g.name;
    const ol = document.createElement("ol");
    for (const item of g.questions) {
      const li = document.createElement("li");
      const b = document.createElement("button");
      b.type = "button";
      b.className = "q";
      const say = document.createElement("span");
      say.className = "say";
      say.textContent = item.q;
      const ex = document.createElement("span");
      ex.className = "expect";
      ex.textContent = item.expect ?? "";
      b.append(say, ex);
      b.onclick = () => {
        ch.postMessage({ type: "ask", q: item.q, domain: room });
        b.classList.add("done");
      };
      li.append(b);
      ol.append(li);
    }
    root.append(h, ol);
  }
}
ch.onmessage = (e) => {
  const m = e.data || {};
  if (m.type === "room") {
    linked = true;
    $("link").className = "";
    $("link").textContent = "Linked to the app window.";
    if (m.theme) document.documentElement.dataset.theme = m.theme;
    if (m.domain && m.domain !== room) { room = m.domain; render(); }
  }
};
ch.postMessage({ type: "hello" });
setTimeout(() => {
  if (linked) return;
  $("link").className = "off";
  $("link").textContent = "App window not found: open the app in this browser, then reload this window. You can still read the questions.";
}, 2500);
render();
fetch("/questions.json").then((r) => (r.ok ? r.json() : null)).then((b) => { bank = b; render(); }).catch(() => undefined);
