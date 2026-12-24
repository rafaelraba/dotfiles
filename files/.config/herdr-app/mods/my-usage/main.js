// Subscription limits for the sidebar: every provider Omarchy finds signed in.
// Reads the records Omarchy writes to ~/.local/state/omarchy/agents/usage. Gemini falls back
// to asking `agy` (agy-usage.sh), whose sign-in Omarchy's collector may miss.
// Clicking the title folds the panel; `layout.toggle:usage` hides it.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, home, readTextFile, run, theme } from "herdr";

const FIRST = ["claude", "codex", "agy"];
const AGY_EVERY = 15 * 60000;
const HEADER = 31, ROW = 22;

function timeLeft(iso) {
  const minutes = Math.floor((Date.parse(iso) - Date.now()) / 60000);
  if (!(minutes > 0)) return "";
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function shortLabel(label) {
  if (label.includes("5-hour")) return "5h";
  if (label.includes("7-day")) return "7d";
  return label.replace(/\s*(weekly|session)$/i, "") || label;
}

// agy reports what remains, by model group; Omarchy's records hold what's used.
function agyLimits(text) {
  const groups = JSON.parse(text)?.command?.data?.groups ?? [];
  return groups.flatMap((group) => {
    const gemini = /gemini/i.test(group.name);
    return (group.buckets ?? []).filter((b) => typeof b.remaining_fraction === "number").map((b) => {
      const window = b.window === "5h" ? "5-hour" : "7-day";
      return { label: gemini ? window : `${group.name} ${window === "5-hour" ? "Session" : "Weekly"}`,
        percent: 1 - b.remaining_fraction, resetsAt: b.reset_time ?? "" };
    });
  }).sort((a, b) => (a.label === "5-hour" ? 0 : 1) - (b.label === "5-hour" ? 0 : 1));
}

export default class Usage extends View {
  init(_props, cx) {
    this.records = [];
    this.agy = null;
    this.agyAt = 0;
    this.busy = false;
    this.width = 310;
    this.folded = localStorage.getItem("folded") === "true";
    cx.timer.every(60000, (cx) => this.load(cx));
    this.load(cx);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      await this.read(false);
      cx.notify();
    });
  }

  async read(force) {
    const dir = `${home()}/.local/state/omarchy/agents/usage`;
    const found = [];
    try {
      const list = await exec("ls", [dir]);
      for (const file of list.stdout.split("\n").filter((f) => f.endsWith(".json"))) {
        try {
          const record = JSON.parse(await readTextFile(`${dir}/${file}`));
          if (record.ready) found.push(record);
        } catch (_error) { /* skip an unreadable record */ }
      }
    } catch (_error) { /* Omarchy has written nothing */ }
    const place = (r) => (FIRST.includes(r.id) ? FIRST.indexOf(r.id) : FIRST.length);
    found.sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name));

    const gemini = found.find((r) => r.id === "agy");
    if (gemini && !gemini.limits?.length) {
      if (!checking() && (force || Date.now() - this.agyAt > AGY_EVERY)) {
        this.agyAt = Date.now();
        try {
          const r = await exec("bash", [`${appHome()}/mods/my-usage/agy-usage.sh`], { timeout: 30000 });
          const limits = agyLimits(r.stdout);
          this.agy = limits.length ? limits : null;
        } catch (_error) { this.agy = null; }
      }
      if (this.agy) Object.assign(gemini, { limits: this.agy, usageStatusText: "", limitsStale: false });
    }
    this.records = found;
    this.fit();
  }

  refresh(cx) {
    if (this.busy || checking()) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ids = this.records.map((r) => r.id);
        await exec("omarchy", ["agent", "usage", "update", "--force", "--limits-only", ...ids], { timeout: 60000 });
      } catch (_error) { /* the rows keep their last state */ }
      await this.read(true);
      this.busy = false;
      cx.notify();
    });
  }

  toggle(cx) {
    this.folded = !this.folded;
    localStorage.setItem("folded", String(this.folded));
    this.fit();
    cx.notify();
  }

  // The block is as tall as its rows, or just the title when folded.
  fit() {
    if (checking()) return;
    const px = this.folded ? HEADER : HEADER + Math.max(1, this.rows().length) * ROW + 8;
    if (px === this.height) return;
    this.height = px;
    run("layout.resize", { id: "usage", px });
  }

  rows() {
    return this.records.flatMap((record) => {
      // An old number from a signed-out account would read as a real one.
      if (/auth/i.test(record.usageStatusText ?? "")) return [{ name: record.name, note: "inicia sesión de nuevo", help: record.authHelpText }];
      const limits = (record.limits ?? []).map((l) => ({ name: record.name, label: shortLabel(l.label), full: l.label,
        stale: Boolean(record.limitsStale), left: timeLeft(l.resetsAt),
        percent: Math.max(0, Math.min(100, Math.round(l.percent * 100))) }))
        // Limits on one model group only matter once they're in use.
        .filter((l) => l.label === "5h" || l.label === "7d" || l.percent > 0);
      return limits.length ? limits : [{ name: record.name, note: record.usageStatusText || "no informa límites" }];
    });
  }

  color(t, percent) {
    return percent >= 90 ? t.red ?? t.blocked : percent >= 70 ? t.yellow ?? t.accent : t.accent;
  }

  row(t, r, i) {
    const base = h_flex().id(`usage-${i}`).h(ROW).flex_none().px(8).gap(8).items_center().text_size(13)
      .child(div().w(68).flex_none().truncate().text_color(r.note ? t.dim : t.foreground).child(r.name + (r.stale ? "~" : "")));
    if (r.note) return base.when(Boolean(r.help), (el) => el.tooltip(r.help))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(r.note));
    const bar = Math.max(24, this.width - 286);
    return base.tooltip(r.full + (r.stale ? " (dato desactualizado)" : "")).when(r.stale, (el) => el.opacity(0.55))
      .child(div().w(34).flex_none().truncate().text_color(t.dim).child(r.label))
      .child(div().w(bar).h(5).flex_none().rounded(3).bg(t.selected)
        .child(div().w(bar * r.percent / 100).h(5).rounded(3).bg(this.color(t, r.percent))))
      .child(div().w(36).flex_none().text_color(t.foreground).child(`${r.percent}%`))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(r.left));
  }

  // Folded: each provider's fullest limit.
  summary(t, rows) {
    const top = new Map();
    for (const r of rows) if (!r.note) top.set(r.name, Math.max(top.get(r.name) ?? 0, r.percent));
    return h_flex().min_w(0).gap(10).text_size(12).children([...top].map(([name, percent]) =>
      h_flex().gap(4).child(name).child(div().text_color(this.color(t, percent)).child(`${percent}%`))));
  }

  render(_cx) {
    const t = theme();
    const rows = this.rows();
    const root = v_flex().id("usage-root").size_full().px(8).border_t(1).border_color(t.border)
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); });
    if (this.width < 200) return root;
    const title = h_flex().id("usage-title").gap(5).items_center().cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => this.toggle(cx)).child("Consumo")
      .child(svg(`mods/my-usage/chevron-${this.folded ? "right" : "down"}.svg`).size(12).text_color(t.dim));
    const side = this.folded ? this.summary(t, rows)
      : div().id("usage-refresh").text_size(12).cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => this.refresh(cx)).child(this.busy ? "Actualizando…" : "Actualizar");
    root.child(h_flex().h(30).flex_none().px(8).items_center().justify_between()
      .text_size(13.5).font_medium().text_color(t.dim).child(title).child(side));
    if (this.folded) return root;
    return root.children(rows.length ? rows.map((r, i) => this.row(t, r, i))
      : [div().px(8).text_size(13).text_color(t.dim).child("Sin datos de Omarchy")]);
  }
}
