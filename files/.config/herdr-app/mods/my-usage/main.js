// Subscription limits for the sidebar: every signed-in provider that reports its
// usage; the others are left out.
// Reads the records Omarchy writes to ~/.local/state/omarchy/agents/usage. Gemini falls back
// to asking `agy` (agy-usage.sh), whose sign-in Omarchy's collector may miss.
// NaN (nan.builders) is asked directly too (nan-usage.sh), with the key Pi keeps.
// Clicking the title folds the panel; `layout.toggle:usage` hides it.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { appHome, checking, exec, home, readTextFile, run, theme } from "herdr";

const FIRST = ["claude", "codex", "agy"];
const ASK_EVERY = 2 * 60000; // agy and NaN
const CLAUDE_EVERY = 5 * 60000; // Anthropic limits how often its usage can be asked
const KEEP = 15 * 60000; // how long the last numbers stand in for failed calls
// Icon and color per provider; the rest get the generic icon and the theme's accent.
const BRANDS = {
  claude: { icon: "icons/claude.svg", color: "#d97757" },
  codex: { icon: "icons/codex.svg", color: "#8f9bff", picture: true },
  agy: { icon: "icons/gemini.svg", color: "#5b9dff" },
  nan: { icon: "mods/my-usage/nan.svg", color: "#4fd6a5" },
};
// NaN's API reports the tokens used but not the plan's quotas: these come from the usage page of
// cloud.nan.builders. Update them if the plan changes. Models without a quota aren't shown.
const NAN_QUOTAS = { "glm5.3-flash": 500e6, "deepseek-v4-flash": 1000e6 };
const NAN_RENEWS = { day: 3, hour: 13, minute: 27 }; // every month, UTC
const HEADER = 32, TITLE = 22, METERS = 18, GAP = 12, BOTTOM = 12;

function timeLeft(iso) {
  const minutes = Math.floor((Date.parse(iso) - Date.now()) / 60000);
  if (!(minutes > 0)) return "";
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// The current NaN billing period: its first day, and when the next one starts.
function nanPeriod(now = new Date()) {
  const renewal = (month) => new Date(Date.UTC(now.getUTCFullYear(), month, NAN_RENEWS.day, NAN_RENEWS.hour, NAN_RENEWS.minute));
  const month = now.getUTCMonth() + (now >= renewal(now.getUTCMonth()) ? 1 : 0);
  return { start: renewal(month - 1).toISOString().slice(0, 10), resetsAt: renewal(month).toISOString() };
}

// Under 1% it keeps a decimal, so that some use doesn't read as none.
function percentText(percent) {
  return percent > 0 && percent < 0.95 ? `${Math.max(0.1, percent).toFixed(1)}%` : `${Math.round(percent)}%`;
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

function tokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(".0", "")}M`;
  return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

// "deepseek-v4-flash" → "DeepSeek V4 Flash", "glm5.3-flash" → "GLM 5.3 Flash"
function modelName(id) {
  return id.replace(/^glm(?=\d)/, "GLM ").replace(/^deepseek/, "DeepSeek").split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

// Accounts billed in credits have one allowance; the others have a token quota per model.
function nanRecord(text) {
  const report = JSON.parse(text);
  if (report.error === "no key") return null;
  const record = { id: "nan", name: "NaN", limits: [] };
  const credits = report.credits;
  if (credits?.allowance > 0) {
    record.limits = [{ label: "month", percent: credits.used / credits.allowance, resetsAt: credits.period_end ?? "" }];
  } else if (Array.isArray(report.data)) {
    record.resetsAt = nanPeriod().resetsAt;
    record.models = Object.entries(NAN_QUOTAS).map(([model, quota]) => {
      const used = report.data.filter((d) => d.model === model).reduce((n, d) => n + d.total_tokens, 0);
      return { name: modelName(model), used, quota, percent: Math.min(100, 100 * used / quota) };
    });
  }
  return record;
}

export default class Usage extends View {
  init(_props, cx) {
    this.records = [];
    this.agy = null;
    this.agyAt = 0;
    this.agyRead = 0;
    this.nan = null;
    this.nanAt = 0;
    this.nanRead = 0;
    this.claudeAt = Date.now();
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
    // Omarchy asks every 15 minutes; its own reuse window still applies here.
    if (!checking() && !force && Date.now() - this.claudeAt >= CLAUDE_EVERY - 5000) {
      this.claudeAt = Date.now();
      try {
        await exec("omarchy", ["agent", "usage", "update", "--limits-only", "claude"], { timeout: 30000 });
      } catch (_error) { /* the record keeps its last state */ }
    }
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
      if (!checking() && (force || Date.now() - this.agyAt >= ASK_EVERY - 5000)) {
        this.agyAt = Date.now();
        try {
          const r = await exec("bash", [`${appHome()}/mods/my-usage/agy-usage.sh`], { timeout: 30000 });
          const limits = agyLimits(r.stdout);
          if (limits.length) { this.agy = limits; this.agyRead = Date.now(); }
        } catch (_error) { /* a failed call keeps the last numbers for a while */ }
        if (Date.now() - this.agyRead > KEEP) this.agy = null;
      }
      if (this.agy) Object.assign(gemini, { limits: this.agy, usageStatusText: "", limitsStale: false });
    }

    if (!checking() && (force || Date.now() - this.nanAt >= ASK_EVERY - 5000)) {
      this.nanAt = Date.now();
      try {
        const r = await exec("bash", [`${appHome()}/mods/my-usage/nan-usage.sh`, nanPeriod().start], { timeout: 20000 });
        const record = nanRecord(r.stdout);
        if (!record || record.models || record.limits.length) { this.nan = record; this.nanRead = Date.now(); }
      } catch (_error) { /* a failed call keeps the last numbers for a while */ }
      if (Date.now() - this.nanRead > KEEP) this.nan = null;
    }
    if (this.nan) found.push(this.nan);
    this.records = found;
    this.fit();
  }

  refresh(cx) {
    if (this.busy || checking()) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const ids = this.records.map((r) => r.id).filter((id) => id !== "nan");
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

  // The block is as tall as its groups, or just the title when folded.
  fit() {
    if (checking()) return;
    const groups = this.groups();
    const body = groups.length
      ? groups.reduce((px, g) => px + TITLE + METERS * (g.models?.length ?? Math.ceil(g.limits.length / 2)), 0) + (groups.length - 1) * GAP + BOTTOM
      : TITLE + BOTTOM;
    const px = this.folded ? HEADER : HEADER + body;
    if (px === this.height) return;
    this.height = px;
    run("layout.resize", { id: "usage", px });
  }

  // One group per subscription that reports something.
  groups() {
    return this.records.flatMap((record) => {
      const group = { id: record.id, name: record.name, stale: Boolean(record.limitsStale), limits: [] };
      if (record.models) return [{ ...group, models: record.models, left: timeLeft(record.resetsAt) }];
      // An old number from a signed-out account would read as a real one.
      if (/auth/i.test(record.usageStatusText ?? "")) return [];
      group.limits = (record.limits ?? []).map((l) => ({ label: shortLabel(l.label), left: timeLeft(l.resetsAt),
        percent: Math.max(0, Math.min(100, Math.round(l.percent * 100))) }))
        // Limits on one model group only matter once they're in use.
        .filter((l) => ["5h", "7d", "month"].includes(l.label) || l.percent > 0);
      return group.limits.length ? [group] : [];
    });
  }

  brand(t, id) {
    return BRANDS[id] ?? { icon: "icons/program.svg", color: t.accent };
  }

  icon(t, id, size) {
    const brand = this.brand(t, id);
    return brand.picture ? image(brand.icon).size(size).flex_none() : svg(brand.icon).size(size).flex_none().text_color(brand.color);
  }

  // The brand's color until a limit gets close.
  color(t, id, percent) {
    return percent >= 90 ? t.red ?? t.blocked : percent >= 70 ? t.yellow ?? t.accent : this.brand(t, id).color;
  }

  meter(t, g, l) {
    const label = l.label.length <= 2 ? 16 : Math.min(48, l.label.length * 7);
    return h_flex().id(`meter-${g.id}-${l.label}`).flex_1().min_w(0).gap(7).items_center().text_size(12)
      .tooltip(`${l.label}: ${l.percent}% used${l.left ? `, resets in ${l.left}` : ""}`)
      .child(div().w(label).flex_none().truncate().text_color(t.dim).child(l.label))
      .child(h_flex().flex_1().min_w(0).h(4).rounded(2).bg(t.selected)
        .child(div().w(`${l.percent}%`).min_w(l.percent ? 4 : 0).h(4).rounded(2).bg(this.color(t, g.id, l.percent))))
      .child(div().w(29).flex_none().text_right().text_color(t.foreground).child(`${l.percent}%`));
  }

  // A model with its own quota gets a line to itself.
  model(t, g, m) {
    return h_flex().id(`model-${g.id}-${m.name}`).h(METERS).flex_none().gap(7).items_center().text_size(12)
      .tooltip(`${m.name}: ${tokens(m.used)} of ${tokens(m.quota)} tokens${g.left ? `, resets in ${g.left}` : ""}`)
      .child(div().w(112).flex_none().truncate().text_color(t.dim).child(m.name))
      .child(h_flex().flex_1().min_w(0).h(4).rounded(2).bg(t.selected)
        .child(div().w(`${m.percent}%`).min_w(m.percent ? 4 : 0).h(4).rounded(2).bg(this.color(t, g.id, m.percent))))
      .child(div().w(32).flex_none().text_right().text_color(t.foreground).child(percentText(m.percent)));
  }

  group(t, g) {
    const left = g.left ?? g.limits[0].left;
    const lines = [];
    for (let i = 0; i < g.limits.length; i += 2) lines.push(g.limits.slice(i, i + 2));
    return v_flex().flex_none().px(8).when(g.stale, (el) => el.opacity(0.55))
      .child(h_flex().h(TITLE).flex_none().gap(8).items_center()
        .child(this.icon(t, g.id, 14))
        .child(div().flex_1().min_w(0).truncate().text_size(13.5).font_medium().text_color(t.foreground).child(g.name))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(left)))
      .children(g.models ? g.models.map((m) => this.model(t, g, m))
        : lines.map((line) => h_flex().h(METERS).flex_none().gap(16).children(line.map((l) => this.meter(t, g, l)))));
  }

  // Folded: each subscription's fullest limit.
  summary(t, groups) {
    return h_flex().min_w(0).gap(12).text_size(12).children(groups.map((g) => {
      const top = Math.max(...(g.models ?? g.limits).map((l) => l.percent));
      return h_flex().gap(5).items_center()
        .child(this.icon(t, g.id, 12))
        .child(div().text_color(top >= 70 ? this.color(t, g.id, top) : t.foreground).child(percentText(top)));
    }));
  }

  render(_cx) {
    const t = theme();
    const groups = this.groups();
    const root = v_flex().id("usage-root").size_full().px(8).border_t(1).border_color(t.border)
      .on_size_change((size, cx) => { this.width = size.width; cx.notify(); });
    if (this.width < 200) return root;
    const title = h_flex().id("usage-title").gap(5).items_center().cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => this.toggle(cx)).child("Usage")
      .child(svg(`mods/my-usage/chevron-${this.folded ? "right" : "down"}.svg`).size(12).text_color(t.dim));
    const arrow = svg("mods/my-usage/refresh.svg").size(13).text_color(t.dim);
    const side = this.folded ? this.summary(t, groups)
      : h_flex().id("usage-refresh").size(22).items_center().justify_center().rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).tooltip("Refresh").on_click((_e, cx) => this.refresh(cx))
        .child(this.busy ? arrow.spin(900) : arrow);
    root.child(h_flex().h(HEADER - 1).flex_none().pl(8).pr(this.folded ? 8 : 4).items_center().justify_between()
      .text_size(13.5).font_medium().text_color(t.dim).child(title).child(side));
    if (this.folded) return root;
    return root.child(v_flex().gap(GAP).children(groups.length ? groups.map((g) => this.group(t, g))
      : [div().px(8).text_size(13).text_color(t.dim).child("No usage data")]));
  }
}
