import {
  type DeclaredTarget,
  type RejectReason,
  UiAction,
  type UiActionKind,
} from '@embedded-agent-kit/protocol';

/**
 * The page bridge runs agent page actions, but only after two independent
 * checks:
 *
 * 1. What the host declared: an allowlist of target ids (or roles) and the
 *    action kinds each one accepts, plus the session's server-side scope.
 * 2. The live DOM: the element exists exactly once, is visible, is enabled,
 *    and (for fill) is a field whose type matches the value. Password,
 *    hidden, file and payment fields are never filled.
 *
 * Clicks that submit a form or are marked as changing data need the user to
 * confirm. The checks run again after the confirmation, in case the page
 * changed meanwhile. Every outcome, including every refusal, is returned so
 * the caller can report it.
 */

export interface AllowRule {
  /** `data-agent-id` of the element. */
  id?: string;
  /** Or any element with a `data-agent-id` and this ARIA role. */
  role?: string;
  actions: UiActionKind[];
  /** Always ask the user before running a click on this target. */
  confirm?: boolean;
  label?: string;
}

export interface ConfirmRequest {
  action: UiAction;
  label: string;
}

export interface BridgeOptions {
  rules: AllowRule[] | (() => AllowRule[]);
  /** Ask the user. Resolve true to run the action. */
  confirm: (request: ConfirmRequest) => Promise<boolean>;
  /** Session scope from the server. */
  scope?: () => { enabled: boolean; kinds: UiActionKind[] };
  root?: Document;
  navigate?: (url: URL, element: HTMLAnchorElement) => void;
  highlight?: (element: HTMLElement) => void;
  /** 'strict' also requires a rendered box; jsdom has no layout, so tests use 'skip'. */
  geometry?: 'strict' | 'skip';
}

export type BridgeResult =
  | { actionId: string; outcome: 'executed' }
  | { actionId: string; outcome: 'rejected'; reason: RejectReason; detail?: string };

type Check =
  | { ok: true; element: HTMLElement; needsConfirmation: boolean; label: string }
  | { ok: false; reason: RejectReason; detail?: string };

const UNSAFE_INPUT_TYPES = new Set(['password', 'hidden', 'file']);
const UNSAFE_AUTOCOMPLETE = /(^|\s)(cc-|current-password|new-password|one-time-code)/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TEL = /^[+()\d\s.-]{3,32}$/;

function cssEscape(value: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

/** Explicit role, or the implicit ARIA role for common elements. */
export function roleOf(element: Element): string {
  const explicit = element.getAttribute('role');
  if (explicit) return explicit.trim().split(/\s+/)[0]!;
  const tag = element.tagName.toLowerCase();
  if (tag === 'a') return element.hasAttribute('href') ? 'link' : '';
  if (tag === 'button') return 'button';
  if (tag === 'textarea') return 'textbox';
  if (tag === 'select') return (element as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
  if (tag === 'input') {
    const type = (element as HTMLInputElement).type;
    if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
    if (type === 'checkbox' || type === 'radio') return type;
    if (type === 'number') return 'spinbutton';
    if (type === 'search') return 'searchbox';
    if (type === 'range') return 'slider';
    return 'textbox';
  }
  if (tag === 'nav') return 'navigation';
  if (tag === 'form') return 'form';
  return '';
}

function labelOf(element: HTMLElement): string {
  const aria = element.getAttribute('aria-label');
  if (aria) return aria.trim();
  const label = (element as HTMLInputElement).labels?.[0];
  if (label) {
    // The label's own words, without the text of controls nested inside it (select options, for one).
    const copy = label.cloneNode(true) as HTMLElement;
    for (const nested of copy.querySelectorAll('input, select, textarea, button, option, output')) nested.remove();
    const own = copy.textContent?.replace(/\s+/g, ' ').trim();
    if (own) return own.slice(0, 80);
  }
  const text = element.textContent?.replace(/\s+/g, ' ').trim();
  if (text) return text.slice(0, 80);
  return (element as HTMLInputElement).value || element.getAttribute('data-agent-id') || 'this element';
}

function isHidden(element: HTMLElement, win: Window, geometry: 'strict' | 'skip'): boolean {
  for (let node: Element | null = element; node; node = node.parentElement) {
    if ((node as HTMLElement).hidden) return true;
    if (node.hasAttribute('inert')) return true;
    if (node.getAttribute('aria-hidden') === 'true') return true;
    const style = win.getComputedStyle(node);
    if (style.display === 'none') return true;
    if (style.opacity !== '' && Number(style.opacity) === 0) return true;
    if (style.getPropertyValue('content-visibility') === 'hidden') return true;
  }
  const visibility = win.getComputedStyle(element).visibility;
  if (visibility === 'hidden' || visibility === 'collapse') return true;
  const details = element.closest('details');
  if (details && !details.open && !element.closest('summary')) return true;
  if (geometry === 'strict') {
    if (element.getClientRects().length === 0) return true;
    const box = element.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) return true;
  }
  return false;
}

function isDisabled(element: HTMLElement): boolean {
  if ((element as HTMLButtonElement).disabled) return true;
  if (element.closest('fieldset[disabled]')) return true;
  if (element.closest('[aria-disabled="true"]')) return true;
  return false;
}

function isSubmitControl(element: HTMLElement): boolean {
  if (element instanceof HTMLButtonElement) return element.type === 'submit' && element.form !== null;
  if (element instanceof HTMLInputElement) return element.type === 'submit' || element.type === 'image';
  return false;
}

type FieldCheck = { ok: true; value: string } | { ok: false; reason: RejectReason; detail: string };

/** Does `value` fit the field? Returns the value to set (select options may map text to value). */
export function checkFieldValue(element: HTMLElement, value: string): FieldCheck {
  const mismatch = (detail: string): FieldCheck => ({ ok: false, reason: 'type_mismatch', detail });
  if (element.hasAttribute('data-agent-sensitive')) return { ok: false, reason: 'unsafe_field', detail: 'marked sensitive' };

  if (element instanceof HTMLSelectElement) {
    const options = [...element.options].filter((option) => !option.disabled);
    const byValue = options.find((option) => option.value === value);
    const byText = options.find((option) => option.text.trim().toLowerCase() === value.trim().toLowerCase());
    const match = byValue ?? byText;
    return match ? { ok: true, value: match.value } : mismatch('not one of the options');
  }

  if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
    return mismatch('not a form field');
  }
  if (element.readOnly) return { ok: false, reason: 'read_only', detail: 'read-only field' };
  const autocomplete = element.getAttribute('autocomplete') ?? '';
  if (UNSAFE_AUTOCOMPLETE.test(autocomplete)) return { ok: false, reason: 'unsafe_field', detail: 'credential or payment field' };
  if (element.maxLength >= 0 && value.length > element.maxLength) return mismatch(`longer than ${element.maxLength}`);

  if (element instanceof HTMLTextAreaElement) return { ok: true, value };

  const type = element.type;
  if (UNSAFE_INPUT_TYPES.has(type)) return { ok: false, reason: 'unsafe_field', detail: `${type} field` };
  switch (type) {
    case 'checkbox':
      return value === 'true' || value === 'false' ? { ok: true, value } : mismatch('checkbox needs true or false');
    case 'radio':
    case 'button':
    case 'submit':
    case 'reset':
    case 'image':
    case 'range':
    case 'color':
      return mismatch(`${type} inputs cannot be filled`);
    case 'email':
      if (!EMAIL.test(value)) return mismatch('not an email address');
      break;
    case 'tel':
      if (!TEL.test(value)) return mismatch('not a phone number');
      break;
    case 'url':
      try {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return mismatch('not an http(s) URL');
      } catch {
        return mismatch('not a URL');
      }
      break;
    case 'number': {
      const n = Number(value);
      if (value.trim() === '' || !Number.isFinite(n)) return mismatch('not a number');
      if (element.min !== '' && n < Number(element.min)) return mismatch(`below ${element.min}`);
      if (element.max !== '' && n > Number(element.max)) return mismatch(`above ${element.max}`);
      break;
    }
    case 'date': {
      if (!DATE.test(value) || Number.isNaN(Date.parse(value))) return mismatch('not a YYYY-MM-DD date');
      if (element.min && value < element.min) return mismatch(`before ${element.min}`);
      if (element.max && value > element.max) return mismatch(`after ${element.max}`);
      break;
    }
    default:
      break;
  }
  if (element.pattern) {
    try {
      if (!new RegExp(`^(?:${element.pattern})$`, 'u').test(value)) return mismatch('does not match the field pattern');
    } catch {
      // An invalid pattern is ignored, as browsers do.
    }
  }
  return { ok: true, value };
}

/** Fields the bridge never fills, whatever the value. */
function isUnsafeField(element: HTMLElement): boolean {
  if (element.hasAttribute('data-agent-sensitive')) return true;
  if (UNSAFE_AUTOCOMPLETE.test(element.getAttribute('autocomplete') ?? '')) return true;
  return element instanceof HTMLInputElement && UNSAFE_INPUT_TYPES.has(element.type);
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  // Use the prototype setter so framework-controlled inputs (React and others) see the change.
  const proto = Object.getPrototypeOf(element) as object;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(element, value);
  else element.value = value;
}

export class PageBridge {
  constructor(private readonly options: BridgeOptions) {}

  private get doc(): Document {
    return this.options.root ?? document;
  }

  private rules(): AllowRule[] {
    const { rules } = this.options;
    return typeof rules === 'function' ? rules() : rules;
  }

  private elementsFor(targetId: string): HTMLElement[] {
    return [...this.doc.querySelectorAll<HTMLElement>(`[data-agent-id="${cssEscape(targetId)}"]`)];
  }

  private ruleFor(targetId: string, element: HTMLElement | undefined): AllowRule | undefined {
    const rules = this.rules();
    const byId = rules.find((rule) => rule.id === targetId);
    if (byId) return byId;
    if (!element) return undefined;
    const role = roleOf(element);
    return rules.find((rule) => !rule.id && rule.role && rule.role === role);
  }

  /** Every check, no side effects. */
  check(input: unknown): Check & { action?: UiAction } {
    const parsed = UiAction.safeParse(input);
    if (!parsed.success) return { ok: false, reason: 'invalid_action', detail: parsed.error.issues[0]?.message };
    const action = parsed.data;
    const win = this.doc.defaultView ?? window;
    const geometry = this.options.geometry ?? 'strict';

    const scope = this.options.scope?.();
    if (scope && !scope.enabled) return { ok: false, reason: 'page_actions_disabled' };
    if (scope && !scope.kinds.includes(action.kind)) return { ok: false, reason: 'kind_not_allowed' };

    const elements = this.elementsFor(action.targetId);
    const rule = this.ruleFor(action.targetId, elements[0]);
    if (!rule) return { ok: false, reason: 'not_allowlisted' };
    if (!rule.actions.includes(action.kind)) return { ok: false, reason: 'kind_not_allowed' };
    if (elements.length === 0) return { ok: false, reason: 'not_found' };
    if (elements.length > 1) return { ok: false, reason: 'not_unique' };
    const element = elements[0]!;

    if (isHidden(element, win, geometry)) return { ok: false, reason: 'hidden' };
    const label = rule.label ?? labelOf(element);

    switch (action.kind) {
      case 'highlight':
        return { ok: true, element, needsConfirmation: false, label };
      case 'navigate': {
        if (!(element instanceof HTMLAnchorElement) || !element.hasAttribute('href')) {
          return { ok: false, reason: 'type_mismatch', detail: 'navigate needs a link' };
        }
        const url = new URL(element.getAttribute('href')!, this.doc.baseURI);
        if (url.origin !== new URL(this.doc.baseURI).origin) return { ok: false, reason: 'cross_origin' };
        return { ok: true, element, needsConfirmation: rule.confirm === true, label };
      }
      case 'fill': {
        if (isDisabled(element)) return { ok: false, reason: 'disabled' };
        const field = checkFieldValue(element, action.value);
        if (!field.ok) return { ok: false, reason: field.reason, detail: field.detail };
        return { ok: true, element, needsConfirmation: false, label };
      }
      case 'click': {
        if (isDisabled(element)) return { ok: false, reason: 'disabled' };
        if (element instanceof HTMLAnchorElement && element.hasAttribute('href')) {
          const url = new URL(element.getAttribute('href')!, this.doc.baseURI);
          if (url.origin !== new URL(this.doc.baseURI).origin) return { ok: false, reason: 'cross_origin' };
        }
        const needsConfirmation =
          rule.confirm === true ||
          isSubmitControl(element) ||
          element.hasAttribute('data-agent-confirm') ||
          element.getAttribute('data-agent-effect') === 'mutating';
        return { ok: true, element, needsConfirmation, label };
      }
    }
  }

  /** Check, confirm if needed, check again, then run. */
  async execute(input: unknown): Promise<BridgeResult> {
    const actionId =
      typeof input === 'object' && input !== null && typeof (input as { actionId?: unknown }).actionId === 'string'
        ? (input as { actionId: string }).actionId
        : 'unknown';
    const reject = (reason: RejectReason, detail?: string): BridgeResult => ({
      actionId,
      outcome: 'rejected',
      reason,
      ...(detail ? { detail } : {}),
    });

    let result = this.check(input);
    if (!result.ok) return reject(result.reason, result.detail);
    const action = UiAction.parse(input);

    if (result.needsConfirmation) {
      const approved = await this.options.confirm({ action, label: result.label });
      if (!approved) return reject('declined');
      // The page may have changed while the user decided.
      result = this.check(input);
      if (!result.ok) return reject(result.reason, result.detail);
    }

    const element = result.element;
    switch (action.kind) {
      case 'highlight':
        element.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        this.options.highlight?.(element);
        break;
      case 'navigate': {
        const anchor = element as HTMLAnchorElement;
        const url = new URL(anchor.getAttribute('href')!, this.doc.baseURI);
        if (this.options.navigate) this.options.navigate(url, anchor);
        else (this.doc.defaultView ?? window).location.assign(url.href);
        break;
      }
      case 'fill': {
        const field = element as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
        const checked = checkFieldValue(element, action.value);
        const value = checked.ok ? checked.value : action.value;
        if (field instanceof HTMLInputElement && field.type === 'checkbox') field.checked = value === 'true';
        else setNativeValue(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
        element.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        this.options.highlight?.(element);
        break;
      }
      case 'click':
        element.click();
        break;
    }
    return { actionId, outcome: 'executed' };
  }

  /**
   * Targets to send as page context: allowlisted elements present exactly
   * once. Elements hidden or disabled right now are still listed, because a
   * navigation earlier in the same turn may reveal them; the live checks in
   * `execute` decide. Fields that can never be filled are left out.
   */
  declaredTargets(kinds?: UiActionKind[]): DeclaredTarget[] {
    const seen = new Set<string>();
    const out: DeclaredTarget[] = [];
    const add = (id: string, element: HTMLElement, rule: AllowRule) => {
      if (seen.has(id) || this.elementsFor(id).length !== 1) return;
      const actions = rule.actions.filter(
        (kind) => (!kinds || kinds.includes(kind)) && !(kind === 'fill' && isUnsafeField(element)),
      );
      if (!actions.length) return;
      seen.add(id);
      const role = roleOf(element);
      out.push({ id, label: (rule.label ?? labelOf(element)).slice(0, 120), ...(role ? { role } : {}), actions });
    };
    for (const rule of this.rules()) {
      if (rule.id) {
        const [element] = this.elementsFor(rule.id);
        if (element) add(rule.id, element, rule);
      } else if (rule.role) {
        for (const element of this.doc.querySelectorAll<HTMLElement>('[data-agent-id]')) {
          const id = element.getAttribute('data-agent-id')!;
          if (roleOf(element) === rule.role && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !this.rules().some((r) => r.id === id)) {
            add(id, element, rule);
          }
        }
      }
    }
    return out.slice(0, 50);
  }
}
