/**
 * Builds a PlaywrightBuilder test (pw.load / pw.click / pw.fill / pw.select2 ...) from Jam.dev recordings,
 * with no AI in the loop: the Jam's data is read from Jam's hosted MCP server (Jam has no public REST API)
 * and every recorded event is converted deterministically.
 *
 * Data rule: a value entered in the Jam is always used as is; when the Jam doesn't carry it (masked field,
 * select2 option without text, ...) the step falls back to the first available choice at run time:
 * `pw.select2(sel, 0)` = first option, `pw.select(sel, '')` = first non-placeholder option.
 */
import type { RecordedBuilderStep } from './preload';
import { disposeOcr, readChosenValue, type VideoPoint } from './jamVideo';

const JAM_MCP_URL = 'https://mcp.jam.dev/mcp';

export interface JamImportResult {
  steps: RecordedBuilderStep[];
  /** Jam title, when the details carry one (handy as the test name). */
  title: string | null;
  /** Steps that used the "first available" fallback, plus anything that couldn't be converted. */
  warnings: string[];
}

/* ------------------------------------------------------------------ minimal MCP (streamable HTTP) client */

class JamMcpClient {
  private sessionId: string | null = null;
  private nextId = 1;
  constructor(private token: string) {}

  private async post(body: Record<string, unknown>): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.token}`,
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    const res = await fetch(JAM_MCP_URL, { method: 'POST', headers, body: JSON.stringify(body) });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 401 || res.status === 403) throw new Error('Jam: token non valido o senza accesso a questa Jam (401/403).');
    if (!res.ok && res.status !== 202) throw new Error(`Jam: risposta HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    if (!('id' in body)) return null; // notification
    const text = await res.text();
    const messages: any[] = [];
    if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        try {
          messages.push(JSON.parse(line.slice(5).trim()));
        } catch {
          /* keep-alive or partial line */
        }
      }
    } else if (text.trim()) {
      const parsed = JSON.parse(text);
      messages.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    }
    const reply = messages.find((msg) => msg && msg.id === body.id);
    if (!reply) throw new Error('Jam: nessuna risposta dal server MCP.');
    if (reply.error) throw new Error(`Jam: ${reply.error.message ?? JSON.stringify(reply.error)}`);
    return reply.result;
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<any> {
    return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params });
  }

  async connect(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'insightest', version: '1.0.0' },
    });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async listTools(): Promise<{ name: string; inputSchema?: any }[]> {
    const result = await this.request('tools/list');
    return Array.isArray(result?.tools) ? result.tools : [];
  }

  /** Calls a tool and returns its whole result (images included), for getFrames. */
  async callRaw(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.request('tools/call', { name, arguments: args });
    if (result?.isError) {
      const text = (result?.content ?? []).map((c: any) => c?.text ?? '').join(' ');
      throw new Error(`Jam ${name}: ${text.slice(0, 200)}`);
    }
    return result;
  }

  /** Calls a tool and returns its content: parsed JSON when the text is JSON, else the raw text. */
  async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const result = await this.request('tools/call', { name, arguments: args });
    if (result?.structuredContent) return result.structuredContent;
    const text = (result?.content ?? [])
      .filter((c: any) => c?.type === 'text')
      .map((c: any) => String(c.text))
      .join('\n');
    if (result?.isError) throw new Error(`Jam ${name}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** Fills the tool's arguments from its schema: whatever identifies the Jam gets its id or its URL. */
function jamArgs(schema: any, url: string, id: string): Record<string, unknown> {
  const props = Object.keys(schema?.properties ?? {});
  const args: Record<string, unknown> = {};
  for (const p of props) {
    if (/url|link/i.test(p)) args[p] = url;
    else if (/^(jam)?_?id$|jamid|jam_id|^id$|^jam$/i.test(p)) args[p] = id;
  }
  if (!Object.keys(args).length) args[props.find((p) => /jam/i.test(p)) ?? 'jamId'] = id;
  return args;
}

export function jamIdFromUrl(url: string): string | null {
  const m = /jam\.dev\/c\/([A-Za-z0-9-]+)/.exec(url);
  return m ? m[1] : null;
}

/* ------------------------------------------------------------------ Jam events -> normalized events */

type Kind = 'click' | 'dblclick' | 'input' | 'select' | 'key' | 'nav';
interface JamEvent {
  kind: Kind;
  selector?: string;
  text?: string;
  value?: string;
  url?: string;
  key?: string;
  /** Page the event happened on: a change from the previous event's page is a navigation. */
  pageUrl?: string;
  /** Milliseconds from the start of the recording (Jam `elapsed_ms`): where to look in the video. */
  elapsedMs?: number;
  /** Click position, when the Jam carries it (lets the video reader crop the clicked control). */
  point?: VideoPoint;
  /** Value read from the video frames (see jamVideo.ts), used when the event itself doesn't carry one. */
  videoValue?: string;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined);

function pick(o: any, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const path = k.split('.');
    let cur = o;
    for (const p of path) cur = cur == null ? undefined : cur[p];
    const s = str(cur);
    if (s) return s;
  }
  return undefined;
}

function kindOf(raw: string): Kind | null {
  const s = raw.toLowerCase();
  if (/dbl|double/.test(s)) return 'dblclick';
  if (/nav|page_?view|pageload|load|url|route|location|visit|history/.test(s)) return 'nav';
  if (/select|choose|option/.test(s)) return 'select';
  if (/input|type|fill|change|enter|text/.test(s)) return 'input';
  if (/key/.test(s)) return 'key';
  if (/click|tap|press|submit/.test(s)) return 'click';
  return null;
}

/** A recorded selector built on framework-generated classes/ids (`span.ng-tns-c855695751-36`) won't exist next run. */
function isDynamicSelector(sel: string): boolean {
  return sel.split(/[\s>+~]+/).some((part) =>
    part.split(/(?=[.#\[])/).some((tok) => (tok.startsWith('.') && DYNAMIC_CLASS_RE.test(tok.slice(1))) || (tok.startsWith('#') && DYNAMIC_ID_RE.test(tok.slice(1))))
  );
}

/** Jam MCP getUserEvents row: {event_type, interactivity_action, interactivity_target_selector/_text/_tag, page_url, ...}. */
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** Click coordinates under whatever names the row uses (x / client_x / interactivity_x ...). */
function pointOf(o: any): VideoPoint | undefined {
  const keys = Object.keys(o);
  const find = (re: RegExp) => keys.map((k) => (re.test(k) ? num(o[k]) : undefined)).find((v) => v !== undefined);
  const x = find(/(^|_)(client_|page_|mouse_|coord_)?x$/i);
  const y = find(/(^|_)(client_|page_|mouse_|coord_)?y$/i);
  if (x === undefined || y === undefined) return undefined;
  return { x, y, viewportWidth: find(/viewport_?width|window_?width|inner_?width|screen_?width/i) };
}

function fromJamRow(o: any): JamEvent | null {
  const action = String(o.interactivity_action ?? o.navigation_type ?? o.event_type ?? '').toLowerCase();
  const pageUrl = str(o.page_url);
  const valueKey = Object.keys(o).find((k) => /value|input_text|typed/i.test(k) && str(o[k]) !== undefined);
  const value = valueKey ? str(o[valueKey]) : undefined;
  let selector = str(o.interactivity_target_selector);
  const text = str(o.interactivity_target_text);
  const raw = `${selector ?? ''} ${o.interactivity_target_class ?? ''} ${o.interactivity_target_id ?? ''}`;
  const id = str(o.interactivity_target_id);
  if (selector && isDynamicSelector(selector) && !/select2/.test(raw)) selector = id && !DYNAMIC_ID_RE.test(id) ? `#${id}` : undefined;
  if (/select2-selection|select2-[\w-]+-container/.test(raw) && !isSelect2Trigger(selector)) selector = '.select2-selection';
  if (/select2-results__option|select2-[\w-]+-result-/.test(raw) && !isSelect2Option(selector)) selector = '.select2-results__option';
  let kind: Kind | null;
  if (/nav|page|route|history|load|url/.test(action) && !/click|input|key|change/.test(action)) kind = 'nav';
  else kind = kindOf(action);
  if (!kind) return null;
  const elapsedMs = num(o.elapsed_ms);
  if (kind === 'nav') return { kind, url: str(o.url) ?? str(o.to_url) ?? str(o.navigation_url) ?? pageUrl, elapsedMs };
  return { kind, elapsedMs, point: pointOf(o), selector, text: kind === 'input' || kind === 'select' ? str(o.interactivity_target_placeholder) ?? str(o.interactivity_target_name) : text, value: kind === 'input' || kind === 'select' ? value ?? (kind === 'select' ? text : undefined) : undefined, key: str(o.interactivity_key) ?? (kind === 'key' ? value : undefined), pageUrl };
}

function fromObject(o: any): JamEvent | null {
  if (!o || typeof o !== 'object') return null;
  if ('event_type' in o || 'interactivity_action' in o) return fromJamRow(o);
  const type = pick(o, 'type', 'eventType', 'event', 'action', 'kind', 'name');
  const description = pick(o, 'description', 'message', 'summary', 'label');
  const kind = (type && kindOf(type)) || (description ? fromLine(description)?.kind : null);
  if (!kind) return description ? fromLine(description) : null;
  const ev: JamEvent = {
    kind,
    selector: pick(o, 'selector', 'cssSelector', 'target.selector', 'element.selector', 'target.cssSelector', 'xpath', 'target.xpath'),
    text: pick(o, 'text', 'innerText', 'target.text', 'element.text', 'target.innerText', 'elementText', 'targetText'),
    value: pick(o, 'value', 'inputValue', 'target.value', 'data.value', 'selectedText', 'option'),
    url: pick(o, 'url', 'href', 'to', 'location', 'page.url', 'data.url'),
    key: pick(o, 'key', 'keyCode'),
  };
  const id = pick(o, 'id', 'target.id', 'element.id', 'elementId');
  if (!ev.selector && id && !/^\d+$/.test(id) && pick(o, 'target.id', 'element.id', 'elementId')) ev.selector = `#${id}`;
  if (!ev.selector) {
    const name = pick(o, 'target.name', 'element.name', 'name');
    if (name && name !== type) ev.selector = `[name="${name}"]`;
  }
  // A description can still fill what the structured fields miss.
  if (description) {
    const d = fromLine(description);
    if (d) {
      ev.selector ??= d.selector;
      ev.text ??= d.text;
      ev.value ??= d.value;
      ev.url ??= d.url;
    }
  }
  return ev;
}

const QUOTED_RE = /["“”«»]([^"“”«»]*)["“”«»]|'([^']+)'/g;
const CSS_LIKE_RE = /^(#[\w-]+|\.[\w-]|\[[\w-]+|[a-z][\w-]*(#|\.|\[)|xpath=|\/\/)/i;

/** One plain-language line ("Clicked button "Save"", "Typed "abc" into input#email", "Navigated to https://...").
 * Exported for testing. */
export function fromLine(line: string): JamEvent | null {
  const el = fromElementLine(line);
  if (el) return el;
  const l = line.trim().replace(/^[-*\d.)\]\s]+/, '').replace(/^\[?\d{1,2}:\d{2}(:\d{2})?(\.\d+)?\]?\s*/, '');
  if (!l) return null;
  const url = /(https?:\/\/[^\s"'`<>)]+)/.exec(l)?.[1];
  const ticks = [...l.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const quoted = [...l.matchAll(QUOTED_RE)].map((m) => m[1] ?? m[2]).filter((q) => q !== undefined);
  const cssToken = [...ticks, ...l.split(/\s+/)].find((t) => CSS_LIKE_RE.test(t.replace(/[,;]$/, '')))?.replace(/[,;]$/, '');
  // Keywords are matched on the prose only: selectors like `.select2-...` must not read as "selected".
  const low = l.replace(/`[^`]*`/g, ' ').replace(QUOTED_RE, ' ').split(/\s+/).filter((t) => !CSS_LIKE_RE.test(t)).join(' ').toLowerCase();
  let kind: Kind | null = null;
  if (url && /navigat|visit|went to|opened|page ?view|load|redirect|url chang|vai a|navig|apert/.test(low)) kind = 'nav';
  else if (/double[- ]?click|doppio/.test(low)) kind = 'dblclick';
  else if (/\bselect|chose|choose|picked|selezion|scelt/.test(low)) kind = 'select';
  else if (/typed|entered|input|filled|changed|wrote|inserit|digitat|compilat/.test(low)) kind = 'input';
  else if (/pressed? (the )?(key )?["'`]?(enter|tab|escape|esc|arrow\w*|backspace)\b|premut/.test(low)) kind = 'key';
  else if (/click|tapped|pressed|submitted|cliccat/.test(low)) kind = 'click';
  else if (url && /^https?:\/\//.test(l)) kind = 'nav';
  if (!kind) return null;
  const ev: JamEvent = { kind, url };
  ev.selector = cssToken;
  if (kind === 'input' || kind === 'select') {
    // "Typed "abc" into "Email"" -> value first, field second; "Selected "Rome" in #city" -> value + selector.
    ev.value = quoted[0];
    ev.text = quoted[1];
  } else if (kind === 'key') {
    ev.key = /(enter|tab|escape|esc|backspace|arrow\w*)/i.exec(l)?.[1];
    if (ev.key) ev.key = ev.key[0].toUpperCase() + ev.key.slice(1).toLowerCase();
    if (ev.key === 'Esc') ev.key = 'Escape';
  } else {
    ev.text = quoted[0] ?? ticks.find((t) => !CSS_LIKE_RE.test(t));
  }
  return ev;
}

/* Jam's own format: `Clicked <span id="select2-6wqp-con..." class="select2-selectio..." +1 more>` -- attribute values
 * truncated with "...", and in some outputs the spaces are squashed (`Clicked<spanid="..."class="...">`). */
const ATTR_RE = /(aria-label|data-[\w-]+|placeholder|formcontrolname|class|title|value|name|type|role|href|for|id)\s*=\s*"([^"]*)"/g;
const DYNAMIC_CLASS_RE = /^(ng-|_ng|cdk-|mat-mdc|css-|sc-|jsx-)|\d{3,}/;
const DYNAMIC_ID_RE = /(select2|mat-|ng-|cdk-|ui-|react|:r\d)|\d{3,}/i;
const truncated = (v: string): boolean => /(\.\.\.|…)$/.test(v);

function fromElementLine(line: string): JamEvent | null {
  const m = /^\s*(double[- ]?clicked|clicked|typed|changed|input|selected|focused|pressed)?\s*(?:on\s*)?<([^>]*)>?(.*)$/i.exec(line);
  if (!m) return null;
  const verb = m[1].toLowerCase();
  if (verb === 'focused') return null;
  const inner = m[2];
  const attrs: Record<string, string> = {};
  let tag = '';
  for (const a of inner.matchAll(ATTR_RE)) {
    if (!tag) tag = inner.slice(0, a.index).trim().toLowerCase();
    attrs[a[1].toLowerCase()] ??= a[2];
  }
  if (!tag) tag = inner.replace(/\+\d+ more/i, '').trim().split(/\s/)[0].toLowerCase();
  tag = tag.replace(/[^a-z0-9-]/g, '');
  const rest = m[3].replace(/<\/\w+>.*$/, '').trim();
  const text = rest && !/^\+\d+ more/.test(rest) ? rest.replace(/^["“]|["”]$/g, '') : undefined;

  const raw = `${attrs.id ?? ''} ${attrs.class ?? ''}`; // kept for select2 detection even when truncated
  let selector: string | undefined;
  const stableAttr = (['data-test', 'data-testid', 'data-cy', 'formcontrolname', 'name', 'aria-label', 'placeholder'] as const).find(
    (k) => attrs[k] && !truncated(attrs[k])
  );
  if (attrs.id && !truncated(attrs.id) && !DYNAMIC_ID_RE.test(attrs.id)) selector = `#${attrs.id}`;
  else if (stableAttr) selector = `${tag}[${stableAttr}="${attrs[stableAttr]}"]`;
  else {
    const classes = (attrs.class ?? '').split(/\s+/).filter((c) => c && !truncated(c) && !DYNAMIC_CLASS_RE.test(c));
    const type = attrs.type && !truncated(attrs.type) ? `[type="${attrs.type}"]` : '';
    if (classes.length || type || attrs.href) selector = `${tag}${classes.map((c) => `.${c}`).join('')}${type}`;
  }
  const kind: Kind = /double/.test(verb) ? 'dblclick' : /typed|changed|input/.test(verb) ? 'input' : /selected/.test(verb) ? 'select' : verb === 'pressed' ? 'key' : 'click';
  // select2 markers survive truncation ("select2-selectio...", "select2-6wqp-con..."): keep them visible to the
  // select2 detection even when they can't be part of the selector.
  const select2Hint = /select2-selectio|select2-[\w]+-con|select2-container/i.test(raw) ? 'select2-selection ' : /select2-results__opt|select2-[\w]+-result/i.test(raw) ? 'select2-results__option ' : '';
  if (!selector && !text && !select2Hint) return { kind, selector: undefined, text: undefined };
  const select2Class = select2Hint.startsWith('select2-selection') ? '.select2-selection' : select2Hint ? '.select2-results__option' : '';
  const ev: JamEvent = { kind, selector: select2Class && !(selector ?? '').includes('select2') ? `${tag || ''}${select2Class}` : selector, text };
  if (kind === 'input' || kind === 'select') {
    ev.value = attrs.value && !truncated(attrs.value) ? attrs.value : text;
    ev.text = attrs.placeholder ?? attrs.name;
  }
  return ev;
}

export function toEvents(data: unknown): JamEvent[] {
  if (typeof data === 'string') {
    try {
      return toEvents(JSON.parse(data));
    } catch {
      return data.split(/\r?\n/).map(fromLine).filter((e): e is JamEvent => !!e);
    }
  }
  if (Array.isArray(data)) return data.map((d) => (typeof d === 'string' ? fromLine(d) : fromObject(d))).filter((e): e is JamEvent => !!e);
  if (data && typeof data === 'object') {
    const arr = Object.values(data as Record<string, unknown>).find((v) => Array.isArray(v));
    if (arr) return toEvents(arr);
  }
  return [];
}

/* ------------------------------------------------------------------ normalized events -> pw steps */

const MASKED_RE = /^(\*+|•+|●+|x{4,}|\[?(masked|redacted|hidden|private)\]?|<[^>]*>)$/i;
const hasValue = (v: string | undefined): v is string => v !== undefined && v !== '' && !MASKED_RE.test(v.trim());

const isSelect2Trigger = (s = ''): boolean => /select2-selection|select2-[\w-]+-container|select2-container|role=["']?combobox/i.test(s);
const isSelect2Option = (s = ''): boolean => /select2-results__option|select2-[\w-]+-result-/i.test(s);
const isSelect2Search = (s = ''): boolean => /select2-search/i.test(s);

/** `#select2-city-container` / `#select2-city-result-x-1` -> `#city`: the hidden <select> (stable id; pw.select2 opens
 * the widget rendered next to it). Anything else is kept as given. */
function select2Target(selector: string): string {
  const m = /select2-([\w-]+?)-(container|results|result-[\w-]+)\b/.exec(selector);
  if (!m) return selector;
  // select2 invents a short random id ("6wqp") when the <select> has none: that's no anchor, use the widget class.
  return /^[a-z0-9]{4}$/i.test(m[1]) && /\d/.test(m[1]) ? '.select2-selection' : `#${m[1]}`;
}

function selectorsFor(selector: string | undefined, text: string | undefined): RecordedBuilderStep['selectors'] {
  const out: RecordedBuilderStep['selectors'] = {};
  // Only tag/classes (`button.btn.btn-teal`) matches every similar button: the visible text is the better anchor.
  if (selector && text && text.length <= 60 && !/[#\[]|select2/.test(selector)) return { text };
  if (selector) {
    const s = selector.trim();
    if (s.startsWith('xpath=') || s.startsWith('//') || s.startsWith('(//')) out.xpath = s.replace(/^xpath=/, '');
    else if (/^#[\w-]+$/.test(s)) out.id = s;
    else if (/\[data-test/i.test(s)) out.testIdSelector = s;
    else out.generalSelector = s;
  }
  if (text && !out.xpath && !out.id && !out.testIdSelector && !out.generalSelector) out.text = text;
  else if (text && text.length <= 60) out.text = text;
  return out;
}

const base = (action: string, selector?: string, text?: string): RecordedBuilderStep => ({
  action,
  selectors: selectorsFor(selector, text),
  value: '',
  valueIsNumber: false,
  causesNavigation: false,
  ...(text ? { textHint: text } : {}),
});

/** Exported for testing. */
export function eventsToSteps(events: JamEvent[], warnings: string[]): RecordedBuilderStep[] {
  const steps: RecordedBuilderStep[] = [];
  let lastUrl: string | null = null;
  let pendingSelect2: { selector: string; text?: string; videoValue?: string } | null = null;

  const flushSelect2 = (option?: string): void => {
    if (!pendingSelect2) return;
    const step = base('select2', select2Target(pendingSelect2.selector));
    if (hasValue(option)) step.value = option;
    else if (hasValue(pendingSelect2.videoValue)) {
      step.value = pendingSelect2.videoValue;
      warnings.push(`select2 ${step.selectors.id ?? step.selectors.generalSelector ?? ''}: opzione "${pendingSelect2.videoValue}" letta dal video della Jam, verificala`);
    } else {
      step.value = '0';
      step.valueIsNumber = true;
      warnings.push(`select2 ${step.selectors.id ?? pendingSelect2.selector}: opzione non registrata nella Jam, uso la prima disponibile`);
    }
    steps.push(step);
    pendingSelect2 = null;
  };

  for (const raw of events) {
    // An event on a page different from the last one: that page was navigated to first.
    const queue: JamEvent[] = raw.kind !== 'nav' && raw.pageUrl && raw.pageUrl !== lastUrl ? [{ kind: 'nav', url: raw.pageUrl }, raw] : [raw];
    for (const ev of queue) {
    const sel = ev.selector ?? '';
    if (ev.kind === 'nav') {
      flushSelect2();
      if (!ev.url || ev.url === lastUrl) continue;
      const prev = steps[steps.length - 1];
      // A navigation right after an action is that action's consequence, not a separate pw.load.
      if (prev && prev.action !== 'load' && lastUrl) prev.causesNavigation = true;
      else steps.push({ ...base('load'), value: ev.url });
      lastUrl = ev.url;
      continue;
    }
    if (isSelect2Search(sel)) continue; // pw.select2 types in the search box by itself
    if (isSelect2Option(sel)) {
      if (!pendingSelect2) {
        if (!/select2-[\w-]+-result-/.test(sel)) {
          warnings.push(`opzione select2 ${JSON.stringify(ev.text ?? '')} senza il menu che la apre: saltata`);
          continue;
        }
        pendingSelect2 = { selector: sel };
      }
      flushSelect2(ev.text ?? ev.value);
      continue;
    }
    if ((ev.kind === 'click' || ev.kind === 'select') && isSelect2Trigger(sel)) {
      flushSelect2();
      pendingSelect2 = { selector: sel, text: ev.text, videoValue: ev.videoValue };
      if (ev.kind === 'select') flushSelect2(ev.value);
      continue;
    }
    flushSelect2();
    switch (ev.kind) {
      case 'click':
      case 'dblclick': {
        if (!sel && !ev.text) {
          warnings.push('click senza selettore né testo: saltato');
          continue;
        }
        steps.push(base(ev.kind === 'dblclick' ? 'doubleClick' : 'click', sel || undefined, ev.text));
        break;
      }
      case 'input': {
        if (!sel && !ev.text) {
          warnings.push(`input ${JSON.stringify(ev.value ?? '')} senza campo riconoscibile: saltato`);
          continue;
        }
        const target = sel || `[placeholder="${ev.text}"], [aria-label="${ev.text}"], [name="${ev.text}"]`;
        const prev = steps[steps.length - 1];
        // Jam logs keystrokes/changes one by one: keep only the final value of a field.
        const step = prev && prev.action === 'fill' && JSON.stringify(prev.selectors) === JSON.stringify(selectorsFor(target, undefined)) ? prev : base('fill', target);
        if (step !== prev) steps.push(step);
        if (hasValue(ev.value)) step.value = ev.value;
        else {
          step.value = '';
          warnings.push(`campo ${target}: valore non registrato nella Jam (mascherato), da completare`);
        }
        break;
      }
      case 'select': {
        if (!sel && !ev.text) {
          warnings.push(`selezione ${JSON.stringify(ev.value ?? '')} senza campo riconoscibile: saltata`);
          continue;
        }
        const step = base('select', sel || `select[name="${ev.text}"]`);
        if (hasValue(ev.value)) step.value = ev.value;
        else if (hasValue(ev.videoValue)) {
          step.value = ev.videoValue;
          warnings.push(`select ${sel || ev.text}: opzione "${ev.videoValue}" letta dal video della Jam, verificala`);
        } else warnings.push(`select ${sel || ev.text}: opzione non registrata nella Jam, uso la prima disponibile`);
        steps.push(step);
        break;
      }
      case 'key': {
        if (!ev.key) continue;
        steps.push({ ...base('keydown', sel || undefined), value: ev.key });
        break;
      }
    }
    }
  }
  flushSelect2();
  return steps;
}

/* ------------------------------------------------------------------ entry point */

/**
 * For every choice the events don't spell out (a select2 opened with no option click after it, a select without
 * value), reads what was picked from the video: the frame just before the user's next action.
 */
async function fillFromVideo(
  jamEvents: JamEvent[],
  frames: (atMs: number) => Promise<unknown>,
  warnings: string[],
  onProgress?: (line: string) => void
): Promise<void> {
  for (let i = 0; i < jamEvents.length; i++) {
    const ev = jamEvents[i];
    if (ev.elapsedMs === undefined) continue;
    const next = jamEvents.slice(i + 1).find((e) => e.elapsedMs !== undefined && !isSelect2Search(e.selector));
    const select2Open = (ev.kind === 'click' || ev.kind === 'select') && isSelect2Trigger(ev.selector);
    const optionFollows = !!next && isSelect2Option(next.selector) && hasValue(next.text ?? next.value);
    const needs = (select2Open && !optionFollows && !hasValue(ev.value)) || (ev.kind === 'select' && !select2Open && !hasValue(ev.value));
    if (!needs) continue;
    const afterMs = next?.elapsedMs !== undefined ? Math.max(ev.elapsedMs + 300, next.elapsedMs - 150) : ev.elapsedMs + 2500;
    onProgress?.(`Leggo dal video il valore scelto a ${(ev.elapsedMs / 1000).toFixed(1)}s...`);
    try {
      const value = await readChosenValue(frames, ev.elapsedMs, afterMs, ev.point);
      if (value) ev.videoValue = value;
    } catch (e) {
      warnings.push(`video: lettura fallita a ${(ev.elapsedMs / 1000).toFixed(1)}s (${e instanceof Error ? e.message : String(e)})`);
    }
  }
}

export async function importJam(urls: string[], token: string, opts: { useVideo?: boolean; onProgress?: (line: string) => void } = {}): Promise<JamImportResult> {
  try {
    return await importJamInner(urls, token, opts);
  } finally {
    await disposeOcr();
  }
}

async function importJamInner(urls: string[], token: string, opts: { useVideo?: boolean; onProgress?: (line: string) => void }): Promise<JamImportResult> {
  if (!token.trim()) throw new Error('Serve un token di accesso Jam (Jam → Settings → personal access token).');
  const client = new JamMcpClient(token.trim());
  await client.connect();
  const tools = await client.listTools();
  const tool = (name: string) => tools.find((t) => t.name.toLowerCase().endsWith(name.toLowerCase()));
  const eventsTool = tool('getUserEvents');
  if (!eventsTool) throw new Error('Jam: il server non espone getUserEvents.');
  const detailsTool = tool('getDetails');
  const framesTool = opts.useVideo === false ? undefined : tool('getFrames');

  const warnings: string[] = [];
  const events: JamEvent[] = [];
  let title: string | null = null;
  for (const url of urls) {
    const id = jamIdFromUrl(url);
    if (!id) {
      warnings.push(`link non valido: ${url}`);
      continue;
    }
    let startUrl: string | undefined;
    if (detailsTool) {
      const details = await client.call(detailsTool.name, jamArgs(detailsTool.inputSchema, url, id)).catch(() => null);
      if (details && typeof details === 'object') {
        title ??= pick(details, 'title', 'name', 'jam.title') ?? null;
        startUrl = pick(details, 'url', 'pageUrl', 'page.url', 'metadata.url', 'jam.url');
      } else if (typeof details === 'string') {
        title ??= /title:\s*(.+)/i.exec(details)?.[1]?.trim() ?? null;
        startUrl = /(https?:\/\/(?!(?:www\.)?jam\.dev)[^\s"'`<>)]+)/.exec(details)?.[1];
      }
    }
    const args = jamArgs(eventsTool.inputSchema, url, id);
    const rawEvents = await client.call(eventsTool.name, args);
    const jamEvents = toEvents(rawEvents);
    if (!jamEvents.length) {
      const sample = (typeof rawEvents === 'string' ? rawEvents : JSON.stringify(rawEvents)).slice(0, 500);
      warnings.push(`${url}: nessun evento utente riconosciuto. Argomenti ${JSON.stringify(args)}, risposta Jam: ${sample}`);
    }
    if (framesTool && jamEvents.length) {
      const baseArgs = jamArgs(framesTool.inputSchema, url, id);
      const frames = (atMs: number) => client.callRaw(framesTool.name, { ...baseArgs, at: Math.round(atMs), count: 1, size: 'large' });
      await fillFromVideo(jamEvents, frames, warnings, opts.onProgress);
    }
    // Every Jam starts from its page, unless the events already open with a navigation.
    if (startUrl && jamEvents[0]?.kind !== 'nav') events.push({ kind: 'nav', url: startUrl });
    events.push(...jamEvents);
  }
  return { steps: eventsToSteps(events, warnings), title, warnings };
}
