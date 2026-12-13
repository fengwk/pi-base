import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, MouseRegion, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { styleMuted, styleToolTitle } from "../../render.js";

export interface ReceiptStyle {
  theme: Theme;
  padding?: number;
}

export interface ReceiptTitle {
  type: string;
  role?: string;
  summary?: string;
  status?: string;
  priority?: string;
  exit?: string;
  elapsed?: string;
  id?: string;
}

function titleLine(title: ReceiptTitle, open: boolean, width: number, theme: Theme): string {
  const arrow = open ? "▾ " : "▸ ";
  const { type, role, summary, status, priority, exit, elapsed, id } = title;
  const name = styleToolTitle(theme, type);
  const label = role ? `${name} ${role}` : name;
  const suffix = (parts: (string | undefined)[]) => {
    const text = parts.filter(Boolean).join(" · ");
    return text ? styleMuted(theme, `  [${text}]`) : "";
  };
  const full = suffix([status, exit, elapsed, id]);
  const spare = width - visibleWidth(arrow + label + full);
  if (spare >= 0) {
    const separator = role ? " · " : " ";
    const detail = summary && spare > separator.length ? separator + truncateToWidth(summary, spare - separator.length, "…") : "";
    return arrow + label + detail + full;
  }
  // Never clip the status off the right edge to make room for identifying details.
  for (const parts of [[status, exit, elapsed], [status, exit], [status]]) {
    const line = arrow + label + suffix(parts);
    if (visibleWidth(line) <= width) return line;
  }
  const tail = suffix([status]);
  const available = width - visibleWidth(arrow + tail);
  if (available > 1) return arrow + truncateToWidth(label, available, "…") + tail;
  if (status && visibleWidth(arrow + status) <= width) return arrow + status;
  if (priority && visibleWidth(arrow + name + suffix([priority])) <= width) return arrow + name + suffix([priority]);
  const risk = priority || status || type;
  const compact = risk.replace("stop unconfirmed", "unconfirmed").replace("stop requested on exit", "exit request")
    .replace("timed out", "timeout").replace("not inherited", "not copied").replace("completed", "done");
  return truncateToWidth(arrow + (visibleWidth(arrow + risk) <= width ? risk : compact), width, "…");
}

/** Local overrides belong to this render instance, never to a session or a job. */
export class JobReceipt extends Container {
  constructor(private readonly title: ReceiptTitle, private readonly body: () => string,
    private readonly style: ReceiptStyle, private expanded: boolean) {
    super();
    this.refresh();
  }

  toggle(): boolean {
    this.setExpanded(!this.expanded);
    return this.expanded;
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return;
    this.expanded = expanded;
    this.refresh();
  }

  private refresh(): void {
    this.clear();
    const { theme, padding = 0 } = this.style;
    this.addChild(new MouseRegion({
      render: width => [" ".repeat(Math.min(width, padding)) + titleLine(this.title, this.expanded, Math.max(0, width - 2 * padding), theme)],
      invalidate() {},
    }, event => {
      if (event.type !== "click" || event.button !== "left") return;
      this.toggle();
      return { handled: true };
    }));
    if (this.expanded) this.addChild(new Text(this.body(), padding, 0));
  }
}
